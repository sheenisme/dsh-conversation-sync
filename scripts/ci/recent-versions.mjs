#!/usr/bin/env node
/**
 * Print the DSH version matrix as JSON for GitHub Actions.
 *
 * The matrix is not hardcoded: it asks the registry, so "the three newest
 * stable releases and the three newest dev releases" stays TRUE over time.
 * Stable means a release candidate or a final release (no prerelease suffix,
 * or `-rc.*`); dev means the alpha/beta line (`-alpha.*`, `-beta.*`, ...).
 *
 * Versions that are known broken upstream are skipped, but never silently: the
 * skip is printed to stderr and recorded in the generated matrix so a reviewer
 * sees exactly which release was left out and why. A skipped version does not
 * consume its channel's quota — the next usable version of that channel is
 * taken instead.
 *
 * Usage:
 *   node scripts/ci/recent-versions.mjs [--stable 3] [--dev 3]
 *     [--registry <url>] [--cache <dir>]
 * Prints JSON:
 *   {"include":[{"dsh":"...","node":"...","channel":"stable|dev"}],
 *    "stable":[...],"dev":[...],"skipped":[...]}
 */
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'

/**
 * Releases that cannot run at all, with the reason. Keep this list tiny and
 * always justified: a version that merely fails OUR plugin belongs in the
 * compatibility matrix as a failure, not here.
 */
export const BROKEN = {
  '0.2.3-alpha.1':
    'its dsh-app-boot imports EntryValidationError from @deepseek-ai/cordis-plugin-loader, '
    + 'but the peer range it declares (~1.1.0) has no such export, so the CLI cannot start',
  '0.3.0-rc.5':
    'npm install of the release fails: @deepseek-ai/dsh-client-ui-workspace@0.3.0-rc.5 '
    + 'returns 404 on npm, so the matrix cannot even install it (upstream packaging, not the plugin)',
  '0.4.0-alpha.1':
    'its built-in dsh-hmr still injects the old `timer` service while cordis-plugin-timer '
    + 'already provides `std:timer`, so the stock web profile reports "hmr: pending (waiting for service: timer)" '
    + '(upstream alpha, fixed in 0.4.0-alpha.2; not the plugin)',
}

/** 'stable' for final and rc releases, 'dev' for alpha/beta (and other prerelease) lines. */
export function channelOf(version) {
  const match = /-([0-9A-Za-z]+)/.exec(String(version))
  if (!match) return 'stable'
  return match[1].toLowerCase() === 'rc' ? 'stable' : 'dev'
}

export function parseArgs(argv) {
  const args = { stable: 3, dev: 3 }
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--stable') args.stable = Number(argv[++index])
    else if (arg === '--dev') args.dev = Number(argv[++index])
    else if (arg === '--count') {
      // Kept for older callers: "--count N" means N of each channel.
      const count = Number(argv[++index])
      args.stable = count
      args.dev = count
    } else if (arg === '--registry') args.registry = argv[++index]
    else if (arg === '--cache') args.cache = argv[++index]
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!Number.isInteger(args.stable) || args.stable < 0) throw new Error('--stable must be a non-negative integer')
  if (!Number.isInteger(args.dev) || args.dev < 0) throw new Error('--dev must be a non-negative integer')
  if (args.stable === 0 && args.dev === 0) throw new Error('at least one channel must be requested')
  return args
}

/**
 * Pick the newest `stable` and `dev` versions by publish time, skipping known
 * broken versions without letting them consume a channel slot.
 *
 * Pure so it can be unit-tested without npm: the caller supplies `versions`
 * (the registry's version list, any order) and `times` (the `npm view time`
 * map, used only for ordering).
 */
export function selectVersions({ versions, times = {}, stable = 3, dev = 3, broken = BROKEN }) {
  const list = [...versions]
  const ordered = [...list].sort((a, b) => {
    const ta = Date.parse(times?.[a] ?? '') || 0
    const tb = Date.parse(times?.[b] ?? '') || 0
    if (ta !== tb) return tb - ta
    // Same timestamp (or no time map): fall back to registry order, newest last.
    return list.indexOf(b) - list.indexOf(a)
  })
  const picked = []
  const skipped = []
  let stableCount = 0
  let devCount = 0
  for (const version of ordered) {
    const channel = channelOf(version)
    if (channel === 'stable' ? stableCount >= stable : devCount >= dev) continue
    if (broken?.[version]) {
      skipped.push({ dsh: version, channel, reason: broken[version] })
      continue
    }
    picked.push({ dsh: version, channel })
    if (channel === 'stable') stableCount += 1
    else devCount += 1
    if (stableCount >= stable && devCount >= dev) break
  }
  // Oldest first inside each channel, so the Actions matrix reads chronologically.
  const stablePicked = picked.filter(item => item.channel === 'stable').reverse()
  const devPicked = picked.filter(item => item.channel === 'dev').reverse()
  return { include: [...stablePicked, ...devPicked], stable: stablePicked, dev: devPicked, skipped }
}

function run(command, argv) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, argv, { stdio: ['ignore', 'pipe', 'pipe'] })
    let output = ''
    child.stdout.on('data', chunk => { output += chunk })
    child.stderr.on('data', chunk => { output += chunk })
    child.on('error', reject)
    child.on('close', code => resolve({ code, output }))
  })
}

/** Resolve the concrete Node version a release needs from its engines range. */
export function nodeVersionForEngines(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return 'lts/*'
  let range
  try { range = JSON.parse(text) } catch { range = text }
  // The engines range is a semver range like ">=24.9.0" or
  // "^24.22.3 || >=26.13.1"; setup-node needs one concrete version, so take
  // the lower bound of the first clause.
  const lower = String(range || '*').replace(/^[\^~>=<\s]+/, '').split(' ')[0].split('|')[0].trim()
  return /^\d+\.\d+\.\d+$/.test(lower) ? lower : 'lts/*'
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const registry = [
    ...(args.registry ? [`--registry=${args.registry}`] : []),
    // npm's default cache can be unusable (root-owned files from an older npm);
    // letting the caller point it somewhere writable keeps local runs working.
    ...(args.cache ? [`--cache=${args.cache}`] : []),
  ]

  const list = await run('npm', ['view', '@deepseek-ai/dsh', 'versions', '--json', ...registry])
  if (list.code !== 0) throw new Error(`npm view versions failed: ${list.output.trim()}`)
  const versions = JSON.parse(list.output)

  // Publish times order "newest" correctly even when a patch release of an
  // older line ships after a newer line's prerelease.
  let times = {}
  const timeResult = await run('npm', ['view', '@deepseek-ai/dsh', 'time', '--json', ...registry])
  if (timeResult.code === 0) {
    try { times = JSON.parse(timeResult.output) } catch { times = {} }
  }

  const selection = selectVersions({
    versions,
    times,
    stable: args.stable,
    dev: args.dev,
    broken: BROKEN,
  })
  for (const item of selection.skipped) {
    console.error(`[recent-versions] skipping ${item.dsh} (${item.channel}): ${item.reason}`)
  }

  const include = []
  for (const item of selection.include) {
    const engines = await run('npm', ['view', `@deepseek-ai/dsh@${item.dsh}`, 'engines.node', '--json', ...registry])
    if (engines.code !== 0) throw new Error(`npm view engines for ${item.dsh} failed: ${engines.output.trim()}`)
    const node = nodeVersionForEngines(engines.output)
    include.push({ ...item, node })
    console.error(`[recent-versions] ${item.dsh} (${item.channel}) -> node ${node}`)
  }
  if (include.length === 0) throw new Error('the registry returned no usable versions')
  if (selection.stable.length < args.stable || selection.dev.length < args.dev) {
    console.error(
      `[recent-versions] warning: asked for ${args.stable} stable + ${args.dev} dev, `
      + `the registry only had ${selection.stable.length} stable + ${selection.dev.length} dev`,
    )
  }
  console.log(JSON.stringify({
    include,
    stable: selection.stable.map(item => item.dsh),
    dev: selection.dev.map(item => item.dsh),
    skipped: selection.skipped,
  }))
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error('[recent-versions] fatal:', error.message)
    process.exit(1)
  })
}
