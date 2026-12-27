#!/usr/bin/env node
/**
 * Functional scenarios that exercise the real user journey against a booted
 * DeepSeek Harness, over the same HTTP RPC surface the panel uses.
 *
 * Each scenario is independent and boots its own throwaway profile, so one
 * failure does not hide the others and a stale home cannot mask a bug.
 *
 * Usage:
 *   node scripts/ci/scenario.mjs --scenario <name> --dsh <bin.js> \
 *     --tarball <tgz> --home <dir> [--port 5399] [--fixtures <dir>] [--keep]
 *
 * Scenarios:
 *   import    a real Claude Code rollout becomes a DSH session with its text
 *   export    a DSH session is written back out as a native tool transcript
 *   native    every format survives export -> re-import unchanged
 *   formats   every supported tool format imports through the same path
 *   failure   a broken source fails with a reason and recovery conditions
 *   empty     a source with no conversation is refused, not imported as a shell
 *   reimport  syncing twice does not duplicate already-imported content
 *   keys      SSH keys resolve credential -> IdentityFile -> ~/.ssh defaults
 *   ssh       a session on a "remote" host is discovered and imported over ssh
 *   safety    pre-flight refusal, pre-sync backup, append continuation, "both"
 *   placements the two entry switches default on and toggle independently
 *   bindings  manual sync, hourly status-only refresh, checkbox gates syncing, auto is two-way incremental
 *   continuation  repeated follow-ups import on Codex, Claude Code, Antigravity, WorkBuddy, TRAE and Kimi Code
 *   traeide   TRAE IDE (international + China) encrypted database is scanned, imported and exported offline
 *   traeideRounds  TRAE IDE bidirectional continuation over three rounds
 *   codex     the export shape the Codex plugin reads, and its round trip
 *   panel     the panel paints from cache and never waits for a slow machine
 *   scan      SSH hosts are not scanned until their switch is ticked
 */
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { assert, parseCommonArgs, sleep, withHarness } from './harness.mjs'

const log = (...parts) => console.log('[scenario]', ...parts)

/** Every format the plugin claims to read, with the text it must produce. */
const FORMATS = [
  { kind: 'claude', file: 'claude-basic.jsonl', expect: 'List the files in the current directory.' },
  { kind: 'codex', file: 'codex-basic.jsonl', expect: 'Show the git status.' },
  { kind: 'workbuddy', file: 'workbuddy-basic.jsonl', expect: 'Add a license header.' },
  { kind: 'trae', file: 'trae-basic.jsonl', expect: 'Refactor the parser.' },
  { kind: 'antigravity', file: 'antigravity-basic.jsonl', expect: 'Explain the build script.' },
  { kind: 'gemini', file: 'gemini-basic.jsonl', expect: 'Summarise the release notes.' },
  { kind: 'kimi', file: 'kimi-basic.jsonl', expect: 'Why is the build slow?' },
]

/** Import one file and return the DSH row that received it. */
async function importFile(rpc, args, { kind, file }, extra = {}) {
  const externalPath = path.join(args.fixtures, file)
  await fs.access(externalPath)
  const paired = await rpc({
    action: 'pair',
    binding: { machineId: 'local', externalPath, kind, direction: 'in', dshSessionIds: [], ...extra },
  })
  const result = paired.result ?? paired
  assert(!result.error, `${kind} import failed: ${JSON.stringify(result)}`)
  const imported = result.imported ?? 0
  assert(imported > 0, `${kind} imported no records: ${JSON.stringify(paired)}`)
  const listing = await rpc({ action: 'sessions', force: true })
  const rows = listing.dsh ?? []
  const row = rows.find(item => (item.count ?? 0) > 0 && item.id === paired.binding?.dshSessionIds?.[0])
    ?? rows.find(item => (item.count ?? 0) > 0)
  assert(row, `${kind} produced no readable DSH session: ${JSON.stringify(rows.slice(0, 2))}`)
  return { row, binding: paired.binding, imported }
}

/** Run a call and report how long it took, which is the whole point of `panel`. */
async function timed(body) {
  const started = Date.now()
  const value = await body()
  return { value, ms: Date.now() - started }
}

const scenarios = {
  async import(args, rpc) {
    const { row, imported, binding } = await importFile(rpc, args, FORMATS[0])
    assert(/List the files/.test(row.preview ?? ''), `preview lost the user text: ${row.preview}`)
    // A session's name is what a person picks it by, so an import must not
    // leave it as a bare filename.
    assert(row.title && row.title !== row.id, `import left the session unnamed: ${JSON.stringify(row.title)}`)
    assert(!row.title.includes('/'), `the session is still named after its path: ${JSON.stringify(row.title)}`)
    // The external row is what the user chooses from, so it needs a readable
    // title and a preview too, not just a UUID. A fixture outside the tool
    // roots is never scanned, so one is placed where a real rollout lives.
    const scanned = path.join(args.home, '.claude', 'projects', 'proj', 'scanned.jsonl')
    await fs.mkdir(path.dirname(scanned), { recursive: true })
    await fs.copyFile(path.join(args.fixtures, FORMATS[0].file), scanned)
    const listing = await rpc({ action: 'sessions', force: true })
    const external = (listing.external?.local ?? []).find(item => item.path === scanned)
    assert(external, `the scanned file is missing from the external list: ${JSON.stringify((listing.external?.local ?? []).map(i => i.path))}`)
    assert(external.title, `the external row has no title: ${JSON.stringify(external)}`)
    assert((external.preview ?? '').includes('\n'), `the external preview shows only one line: ${JSON.stringify(external.preview)}`)
    assert(external.title !== external.name, `the row is still named by its id: ${external.title}`)
    // The panel groups DSH sessions by workspace, and a workspace needs a
    // directory for its group to be clickable. DSH 0.4 moved that directory
    // from `workspace.path` into the default environment; this must still
    // resolve after the import (it catches a null path in the sessions RPC).
    const grouping = (listing.workspaces ?? []).find(workspace => Array.isArray(workspace.sessionIds) && workspace.sessionIds.includes(row.id))
    assert(grouping && typeof grouping.path === 'string' && grouping.path.length > 0,
      `the imported session is not grouped under a workspace with a readable directory: ${JSON.stringify(listing.workspaces)}`)
    log(`import ok: ${imported} record(s), ${row.count} message(s), title "${row.title}"`)
    return { imported, messages: row.count }
  },

  async export(args, rpc) {
    const { row } = await importFile(rpc, args, FORMATS[0])
    const target = path.join(args.home, 'exported.jsonl')
    const paired = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: target, kind: 'claude', direction: 'out', dshSessionIds: [row.id] },
    })
    const result = paired.result ?? paired
    assert(!result.error, `export failed: ${JSON.stringify(result)}`)
    assert((result.written ?? 0) > 0, `export wrote nothing: ${JSON.stringify(result)}`)
    const text = await fs.readFile(target, 'utf8')
    const lines = text.split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert(lines.length > 0, 'exported file is empty')
    // The file must be a CLAUDE CODE transcript, not our own private shape:
    // the CLI reopens the session itself, so the envelope it depends on
    // (parentUuid chain, cwd, model-bearing assistant message, real blocks)
    // has to be there.
    // Real Claude Code transcripts open with the mode/permission-mode header
    // lines and store a title as a custom-title record; those are not part of
    // the message chain. The chain is the user/assistant lines themselves.
    assert(lines[0]?.type === 'mode' && lines[1]?.type === 'permission-mode',
      `the Claude Code header lines are missing: ${JSON.stringify(lines.slice(0, 2).map(line => line.type))}`)
    assert(lines.some(line => line.type === 'custom-title' && line.customTitle),
      'the exported Claude Code file lost its custom-title record')
    const chain = lines.filter(line => line.type === 'user' || line.type === 'assistant')
    assert(chain.length > 0, 'the exported Claude Code file has no conversation lines')
    const first = chain[0]
    assert(first.parentUuid === null, `the first line does not start the parent chain: ${JSON.stringify(first.parentUuid)}`)
    assert(first.cwd, `exported lines carry no cwd: ${JSON.stringify(first.cwd)}`)
    assert(first.sessionId, `exported lines carry no sessionId`)
    for (let i = 1; i < chain.length; i += 1) {
      assert(chain[i].parentUuid === chain[i - 1].uuid,
        `line ${i} does not chain to the line before it: ${JSON.stringify({ prev: chain[i - 1].uuid, self: chain[i].parentUuid })}`)
    }
    const assistant = lines.find(line => line.type === 'assistant')
    assert(assistant?.message?.model, `the assistant line has no model: ${JSON.stringify(assistant?.message)}`)
    assert(lines.some(line => line.message?.role === 'user'), 'exported rows lost their roles')
    assert(lines.every(line => line.dshSyncId), 'an exported row lost its source tag and would be re-imported')
    log(`export ok: ${result.written} message(s), ${lines.length} row(s)`)
    return { written: result.written, rows: lines.length }
  },

  /**
   * The strongest claim this plugin makes: what it writes, the tool can read.
   * Export a DSH session into a Claude Code file, then import that same file
   * back as a SECOND session and compare the conversations. A flattened or
   * mis-shaped line fails here, while a plain "the file is not empty" check
   * would pass.
   */
  async native(args, rpc) {
    const results = {}
    for (const format of FORMATS) {
      if (format.kind === 'trae') continue
      const { row } = await importFile(rpc, args, format)
      const target = path.join(args.home, `native-${format.kind}.jsonl`)
      const out = await rpc({
        action: 'pair',
        binding: { machineId: 'local', externalPath: target, kind: format.kind, direction: 'out', dshSessionIds: [row.id] },
      })
      const outResult = out.result ?? out
      assert(!outResult.error, `${format.kind} export failed: ${JSON.stringify(outResult)}`)
      assert((outResult.written ?? 0) > 0, `${format.kind} export wrote nothing`)
      const text = await fs.readFile(target, 'utf8')
      const lines = text.split('\n').filter(Boolean).map(line => JSON.parse(line))
      assert(lines.length >= 2, `${format.kind} export produced ${lines.length} line(s)`)

      // Now read our own output back, with the source tag removed first so the
      // import path does not deliberately skip it. This is exactly what the
      // real tool would do: a reader that knows nothing about dshSyncId.
      const stripped = target.replace('.jsonl', '-stripped.jsonl')
      await fs.writeFile(stripped, lines.map(line => {
        const copy = { ...line }
        delete copy.dshSyncId
        delete copy.dshTitle
        return JSON.stringify(copy)
      }).join('\n') + '\n')
      const back = await rpc({
        action: 'pair',
        binding: { machineId: 'local', externalPath: stripped, kind: format.kind, direction: 'in', dshSessionIds: [] },
      })
      const backResult = back.result ?? back
      assert(!backResult.error, `${format.kind} re-import failed: ${JSON.stringify(backResult)}`)
      assert((backResult.imported ?? 0) > 0, `${format.kind} re-import found no records`)
      const secondId = backResult.dshSessionIds?.[0] ?? back.binding?.dshSessionIds?.[0]
      const listing = await rpc({ action: 'sessions', force: true })
      const backRow = (listing.dsh ?? []).find(item => item.id === secondId)
      assert(backRow, `${format.kind} re-import produced no session`)
      // Same words in, same words out: the round trip must not invent or drop
      // a message, which is what a flattened tool call would do.
      assert(backRow.count === row.count,
        `${format.kind} round trip changed the message count: ${row.count} -> ${backRow.count}`)
      results[format.kind] = { messages: row.count, rows: lines.length }
      log(`${format.kind} native ok: ${lines.length} row(s), round trip kept ${backRow.count} message(s)`)
    }
    return results
  },

  async formats(args, rpc) {
    const results = {}
    for (const format of FORMATS) {
      const { row, imported } = await importFile(rpc, args, format)
      const preview = JSON.stringify(row.preview ?? '')
      assert(preview.includes(format.expect), `${format.kind}: expected ${JSON.stringify(format.expect)} in preview, got ${preview}`)
      results[format.kind] = { imported, messages: row.count }
      log(`${format.kind} ok: ${imported} record(s)`)
    }
    return results
  },

  async failure(args, rpc) {
    const missing = path.join(args.home, 'definitely-missing.jsonl')
    const paired = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: missing, kind: 'claude', direction: 'in', dshSessionIds: [] },
    })
    const result = paired.result ?? paired
    // Failing must be REPORTED, not thrown, and must tell the user what to fix.
    assert(result.error, `a missing source did not report an error: ${JSON.stringify(paired)}`)
    assert(result.failure?.reason, `failure has no reason: ${JSON.stringify(result)}`)
    assert(Array.isArray(result.failure.conditions) && result.failure.conditions.length > 0,
      `failure has no recovery conditions: ${JSON.stringify(result.failure)}`)
    log(`failure ok: ${result.failure.reason}`)

    // A stale session id must not look like a successful no-op export: it used
    // to return written: 0 and no error, which hides a missing source.
    const stale = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: path.join(args.home, 'stale-out.jsonl'), kind: 'claude', direction: 'out', dshSessionIds: ['does-not-exist'] },
    })
    const staleResult = stale.result ?? stale
    assert(staleResult.error, `a stale DSH session id reported success: ${JSON.stringify(stale)}`)
    log(`stale session id reported: ${staleResult.error}`)

    // The other half of the failure surface: a real session, unwritable target.
    // The blocker is a FILE where a directory must go: portable across macOS and
    // Linux, and deterministic (no permissions or /proc quirks involved). Using
    // /proc here was a mistake - on Linux the recursive mkdir Node performs for
    // such a path can loop forever, which is what hung this scenario in CI.
    const { row } = await importFile(rpc, args, FORMATS[0])
    const blocker = path.join(args.home, 'a-file-not-a-directory')
    await fs.writeFile(blocker, 'this is deliberately a file\n')
    const blocked = path.join(blocker, 'out.jsonl')
    const write = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: blocked, kind: 'claude', direction: 'out', dshSessionIds: [row.id] },
    })
    const writeResult = write.result ?? write
    assert(writeResult.error, `an unwritable path reported no error: ${JSON.stringify(write)}`)
    log(`unwritable destination reported: ${writeResult.error}`)
    return { reason: result.failure.reason, stale: staleResult.error }
  },

  /**
   * An import that would produce nothing must be REFUSED, not silently turned
   * into an empty session. Codex writes a 3-line rollout after compaction
   * (`session_meta` + an encrypted `compaction` + `thread_settings_applied`);
   * importing one used to create a DSH session holding only a title, which looks
   * like a successful import and shows nothing at all.
   */
  async empty(args, rpc) {
    const source = path.join(args.home, 'compacted-rollout.jsonl')
    await fs.writeFile(source, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'compacted', cwd: '/tmp' } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'compaction', encrypted_content: 'gAAAAA' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'thread_settings_applied' } }),
    ].join('\n') + '\n')

    const before = await rpc({ action: 'sessions', force: true })
    const paired = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: source, kind: 'codex', direction: 'in', dshSessionIds: [] },
    })
    const result = paired.result ?? paired
    assert(result.error, `an empty rollout imported without an error: ${JSON.stringify(paired)}`)
    assert(/no importable messages/.test(result.error), `the error does not explain the cause: ${result.error}`)

    // It must also leave nothing behind: no empty session, no dead binding.
    const after = await rpc({ action: 'sessions', force: true })
    assert((after.dsh?.length ?? 0) === (before.dsh?.length ?? 0),
      `an empty import created a session: ${JSON.stringify(after.dsh?.slice(0, 2))}`)
    const bindings = await rpc({ action: 'bindings' })
    const dead = (bindings.bindings ?? []).filter(item => item.externalPath === source)
    assert(dead.length === 0, `a failed first import left a binding behind: ${JSON.stringify(dead)}`)

    // A real source still imports, and every machine's sessions share ONE
    // workspace (DSH requires cwd === workspace path, so per-machine folders
    // would each have to be a separate workspace).
    const first = await importFile(rpc, args, FORMATS[0])
    const second = await importFile(rpc, args, FORMATS[1])
    const workspaces = await rpc({ action: 'sessions', force: true })
    const titles = new Set([first.row.title, second.row.title])
    assert(titles.size === 2, `the two imports collapsed into one session: ${[...titles]}`)
    log(`empty ok: refused with "${result.error.slice(0, 60)}…"; 2 imports, ${workspaces.dsh.length} row(s)`)
    return { reason: result.error }
  },

  /**
   * "Sync all" with an explicit direction must honour that direction for every
   * binding, rather than falling back to each binding's stored direction. The
   * UI's per-direction buttons call exactly this, so a regression here means the
   * user clicks Export and gets an Import.
   */
  async direction(args, rpc) {
    const { row, binding } = await importFile(rpc, args, FORMATS[0])
    const target = path.join(args.home, 'direction-out.jsonl')
    // Re-point the existing binding at a fresh file, keeping direction 'in' so a
    // stray fallback is visible: an import would write nothing to the file.
    await rpc({ action: 'pair', binding: { id: binding.id, machineId: 'local', externalPath: target, kind: 'claude', direction: 'in', dshSessionIds: [row.id] } })
    const all = await rpc({ action: 'sync', direction: 'out' })
    const result = all.results?.find(item => item.id === binding.id) ?? all.results?.[0]
    assert(result, `sync-all returned nothing for the binding: ${JSON.stringify(all)}`)
    assert(!result.error, `directional sync failed: ${JSON.stringify(result)}`)
    assert(result.direction === 'out', `sync-all ignored the requested direction: ${JSON.stringify(result)}`)
    assert((result.written ?? 0) > 0, `sync-all wrote nothing to ${target}: ${JSON.stringify(result)}`)
    const text = await fs.readFile(target, 'utf8')
    assert(text.trim().length > 0, 'the exported file is empty')
    log(`direction ok: sync-all honoured "out" for a binding stored as "in" (${result.written} message(s))`)
    return { written: result.written, direction: result.direction }
  },

  /**
   * SSH key resolution order, over the same RPC the panel uses. A host that
   * already works from a terminal must not need a hand-typed key: the plugin
   * prefers a saved credential, then the host's IdentityFile, then the
   * conventional ~/.ssh defaults.
   */
  async keys(args, rpc) {
    const sshDir = path.join(args.home, '.ssh')
    await fs.mkdir(sshDir, { recursive: true })
    await fs.writeFile(path.join(sshDir, 'config'), [
      'Host prod',
      '  HostName 10.0.0.5',
      '  User deploy',
      '  IdentityFile ~/.ssh/prod_ed25519',
      '',
      'Host bastion',
      '  HostName 10.0.0.1',
      '  User jump',
      '',
      'Host db',
      '  HostName 10.0.0.9',
      '  User dba',
      '  ProxyJump bastion',
      '',
    ].join('\n'))
    await fs.writeFile(path.join(sshDir, 'prod_ed25519'), 'NOT-A-REAL-KEY')
    await fs.writeFile(path.join(sshDir, 'id_ed25519'), 'NOT-A-REAL-KEY')

    // The profile booted before ~/.ssh/config existed, so ask for a re-read —
    // this is the same path the panel's refresh button takes.
    const { machines, keys } = await rpc({ action: 'machines', refresh: true })
    const byId = Object.fromEntries(machines.map(machine => [machine.id, machine]))
    assert(byId['ssh:prod'], `prod was not discovered: ${JSON.stringify(machines.map(m => m.id))}`)
    assert(byId['ssh:db']?.via?.includes('ssh:bastion'), 'the jump host was not linked to the target')
    assert(keys['ssh:prod']?.endsWith('prod_ed25519'), `prod should use its IdentityFile, got ${keys['ssh:prod']}`)
    assert(keys['ssh:bastion']?.endsWith('id_ed25519'), `bastion should fall back to the default key, got ${keys['ssh:bastion']}`)

    // Saving a key used to write `conversation-sync/ssh-key/ssh:prod` into the
    // credential store. The store brand-checks names and validates the whole
    // file when it loads, so that write did not fail here — it failed the NEXT
    // launch of DSH, with the plugin unable to run and therefore unable to
    // repair anything. Assert on the file itself, not just on the call.
    const saved = await rpc({ action: 'setKey', machineId: 'ssh:prod', path: path.join(sshDir, 'prod_ed25519') })
    assert(saved.ok, `setKey failed: ${JSON.stringify(saved)}`)
    assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(saved.ref), `invalid credential name written: ${saved.ref}`)
    const store = await fs.readFile(path.join(args.home, '.credentials.yaml'), 'utf8')
    assert(!store.includes('conversation-sync/ssh-key'), 'the store still holds the invalid reference scheme')
    // Only `refs:` holds references. `records:` is addressed as `<scope>/<id>`,
    // where a slash is legal — checking those would reject valid entries.
    let section = ''
    for (const line of store.split('\n')) {
      const top = /^([A-Za-z_][A-Za-z0-9_]*):\s*$/.exec(line)
      if (top) { section = top[1]; continue }
      if (section !== 'refs') continue
      const entry = /^ {2}(\S.*?):(?:\s|$)/.exec(line)
      if (!entry) continue
      assert(/^[A-Za-z_][A-Za-z0-9_]*$/.test(entry[1]), `the credential store holds an invalid reference: ${entry[1]}`)
    }
    const afterSave = await rpc({ action: 'machines' })
    assert(afterSave.keys['ssh:prod'] === path.join(sshDir, 'prod_ed25519'), 'the saved key is not reported back')

    log(`keys ok: prod -> ${keys['ssh:prod']}, bastion -> ${keys['ssh:bastion']}, saved as ${saved.ref}`)
    return { prod: keys['ssh:prod'], bastion: keys['ssh:bastion'], ref: saved.ref }
  },

  /**
   * The whole remote path, without a server to depend on.
   *
   * A stand-in `ssh` on PATH runs the remote command locally with HOME pointed
   * at a fake remote home. That is enough to prove the parts that actually
   * break: the system-ssh transport is selected at all (not the missing ssh2
   * module), `home`/`list`/`read`/`stat` round-trip through the real argument
   * building and shell quoting, discovery finds rollouts under that home, and a
   * session found over "ssh" imports into DSH exactly like a local one. Every
   * other scenario talks to the local filesystem, so without this the remote
   * half would only ever be unit-tested.
   */
  /**
   * Runs before the harness boots: the stand-in `ssh` must already be on PATH,
   * because the child process inherits PATH at spawn time.
   */
  prepare: {
    async ssh(args) {
      const remoteHome = path.join(args.home, 'remote-home')
      const rollout = path.join(remoteHome, '.claude', 'projects', 'proj', 'session.jsonl')
      await fs.mkdir(path.dirname(rollout), { recursive: true })
      await fs.copyFile(path.join(args.fixtures, 'claude-basic.jsonl'), rollout)
      const binDir = path.join(args.home, 'fakebin')
      await fs.mkdir(binDir, { recursive: true })
      await fs.writeFile(path.join(binDir, 'ssh'), [
        '#!/bin/sh',
        'for a in "$@"; do if [ "$a" = "-V" ]; then echo "OpenSSH_10.0p1" >&2; exit 0; fi; done',
        'if [ "$1" = "-O" ]; then exit 0; fi',
        'last=""',
        'for a in "$@"; do last="$a"; done',
        `export HOME=${JSON.stringify(remoteHome)}`,
        'exec /bin/sh -c "$last"',
        '',
      ].join('\n'), { mode: 0o755 })
      // The harness child inherits PATH, so this is how the plugin finds the
      // stand-in instead of the real ssh.
      process.env.PATH = `${binDir}:${process.env.PATH}`
    },
    /**
     * Same reason as `ssh`: the stand-in must be on PATH before the harness
     * boots. It also records every call, so "this host was never dialled" is
     * proven by an empty log instead of by a stopwatch.
     */
    async scan(args) {
      const remoteHome = path.join(args.home, 'remote-home')
      const rollout = path.join(remoteHome, '.claude', 'projects', 'proj', 'session.jsonl')
      await fs.mkdir(path.dirname(rollout), { recursive: true })
      await fs.copyFile(path.join(args.fixtures, 'claude-basic.jsonl'), rollout)
      const binDir = path.join(args.home, 'fakebin')
      await fs.mkdir(binDir, { recursive: true })
      await fs.writeFile(path.join(binDir, 'ssh'), [
        '#!/bin/sh',
        `printf '%s\\n' "$*" >> ${JSON.stringify(path.join(args.home, 'ssh-calls.log'))}`,
        'for a in "$@"; do if [ "$a" = "-V" ]; then echo "OpenSSH_10.0p1" >&2; exit 0; fi; done',
        'if [ "$1" = "-O" ]; then exit 0; fi',
        'last=""',
        'for a in "$@"; do last="$a"; done',
        `export HOME=${JSON.stringify(remoteHome)}`,
        'exec /bin/sh -c "$last"',
        '',
      ].join('\n'), { mode: 0o755 })
      process.env.PATH = `${binDir}:${process.env.PATH}`
    },
    async traeide(args) {
      // TRAE IDE keeps its conversations in an encrypted SQLite database under
      // the app's data directory. Drop the encrypted fixture where the scan
      // looks for the China IDE build, before the harness boots.
      const db = path.join(args.home, '.config', 'Trae CN', 'ModularData', 'ai-agent', 'database.db')
      await fs.mkdir(path.dirname(db), { recursive: true })
      await fs.copyFile(path.join(args.fixtures, 'trae-ide-cn.db'), db)
    },
    async traeideRounds(args) {
      const db = path.join(args.home, '.config', 'Trae CN', 'ModularData', 'ai-agent', 'database.db')
      await fs.mkdir(path.dirname(db), { recursive: true })
      await fs.copyFile(path.join(args.fixtures, 'trae-ide-cn.db'), db)
    },
  },

  async ssh(args, rpc) {
    const remoteHome = path.join(args.home, 'remote-home')
    const rollout = path.join(remoteHome, '.claude', 'projects', 'proj', 'session.jsonl')
    await fs.mkdir(path.dirname(rollout), { recursive: true })
    await fs.copyFile(path.join(args.fixtures, 'claude-basic.jsonl'), rollout)

    await fs.mkdir(path.join(args.home, '.ssh'), { recursive: true })
    await fs.writeFile(path.join(args.home, '.ssh', 'config'), [
      'Host fake-remote',
      '  HostName 127.0.0.1',
      '  User tester',
      '  IdentityFile ~/.ssh/id_ed25519',
      '',
    ].join('\n'))
    await fs.writeFile(path.join(args.home, '.ssh', 'id_ed25519'), 'NOT-A-REAL-KEY')

    const listed = await rpc({ action: 'machines', refresh: true })
    const machine = listed.machines.find(item => item.id === 'ssh:fake-remote')
    assert(machine, `fake-remote was not discovered: ${JSON.stringify(listed.machines.map(m => m.id))}`)
    assert(listed.keys['ssh:fake-remote']?.endsWith('id_ed25519'),
      `the key was not resolved: ${listed.keys['ssh:fake-remote']}`)

    // SSH hosts are opt-in, so the switch has to be ticked before this host is
    // dialled at all. That default is the point: a real ~/.ssh/config lists every
    // host ever configured, and scanning them all is what made the panel slow.
    await rpc({ action: 'setPreferences', scanMachines: { 'ssh:fake-remote': true } })
    const scan = await rpc({ action: 'sessions', force: true })
    const rows = scan.external['ssh:fake-remote'] ?? []
    const errors = scan.errors['ssh:fake-remote'] ?? []
    assert(!errors.some(item => /Cannot find package .ssh2./.test(item)),
      `the system ssh backend was not used: ${errors.join(' ; ')}`)
    const found = rows.find(row => /session\.jsonl$/.test(row.path))
    assert(found, `no rollout was discovered over ssh (rows ${rows.length}, errors ${JSON.stringify(errors)})`)

    const paired = await rpc({
      action: 'pair',
      binding: { machineId: 'ssh:fake-remote', externalPath: found.path, kind: 'claude', direction: 'in', dshSessionIds: [] },
    })
    const result = paired.result ?? paired
    assert(!result.error, `import over ssh failed: ${JSON.stringify(result)}`)
    assert((result.imported ?? 0) > 0, `import over ssh brought nothing in: ${JSON.stringify(paired)}`)
    const after = await rpc({ action: 'sessions', force: true })
    const row = (after.dsh ?? []).find(item => item.id === paired.binding?.dshSessionIds?.[0])
    assert(row?.count > 0, `the ssh import produced no readable DSH session: ${JSON.stringify(row)}`)
    assert(/List the files/.test(row.preview ?? ''), `the ssh import lost its text: ${row.preview}`)
    log(`ssh ok: discovered ${rows.length} rollout(s), imported ${result.imported} record(s), ${row.count} message(s)`)
    return { discovered: rows.length, imported: result.imported, messages: row.count }
  },

  /**
   * Pre-flight + backup + verification + rollback, in both directions.
   *
   * These are the guarantees the user asked for, and each one is invisible in a
   * unit test: the checks run inside a live sync against a real session store.
   */
  async safety(args, rpc) {
    const { row, binding } = await importFile(rpc, args, FORMATS[0])

    // 1. A sync whose source is gone must be REFUSED before anything is touched,
    //    and the refusal must name the check that failed.
    const missing = path.join(args.home, 'vanished.jsonl')
    const refused = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: missing, kind: 'claude', direction: 'in', dshSessionIds: [] },
    })
    const refusedResult = refused.result ?? refused
    assert(refusedResult.error, `a missing source was not refused: ${JSON.stringify(refused)}`)
    assert(refusedResult.failure?.preflight === true, `the refusal did not come from the pre-flight: ${JSON.stringify(refusedResult.failure)}`)
    assert(refusedResult.failure?.check === 'source-read', `unexpected failing check: ${refusedResult.failure?.check}`)
    assert((refusedResult.failure?.checks ?? []).some(item => item.id === 'data-root' && item.ok),
      'the pre-flight did not report the checks it ran')
    log(`preflight ok: refused at check "${refusedResult.failure.check}"`)

    // 2. An export that cannot be written must leave the target byte-identical,
    //    and must have taken a backup first.
    const target = path.join(args.home, 'protected.jsonl')
    const original = '{"keep":"me"}\n'
    await fs.writeFile(target, original)
    await fs.chmod(target, 0o444)
    const blocked = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: target, kind: 'claude', direction: 'out', dshSessionIds: [row.id] },
    })
    const blockedResult = blocked.result ?? blocked
    const afterText = await fs.readFile(target, 'utf8')
    await fs.chmod(target, 0o644)
    assert(blockedResult.error, `an unwritable target reported success: ${JSON.stringify(blocked)}`)
    assert(afterText === original, `the failed export modified the target: ${JSON.stringify(afterText)}`)
    assert((blockedResult.failure?.backupPaths ?? []).length > 0,
      `a failed sync kept no backup: ${JSON.stringify(blockedResult.failure)}`)
    for (const backupPath of blockedResult.failure.backupPaths) {
      await fs.access(backupPath)
    }
    log(`backup ok: ${blockedResult.failure.backupPaths.length} backup(s) before the write`)

    // 3. Appending to an existing session must continue its turns, not restart
    //    them at 1 - the backend refuses that with "turn/start does not open the
    //    expected turn". Two different sources into one session proves it.
    const second = await rpc({
      action: 'pair',
      binding: {
        machineId: 'local', externalPath: path.join(args.fixtures, FORMATS[1].file),
        kind: FORMATS[1].kind, direction: 'in', dshSessionIds: [row.id],
      },
    })
    const secondResult = second.result ?? second
    assert(!secondResult.error, `appending to an existing session failed: ${JSON.stringify(secondResult)}`)
    assert((secondResult.imported ?? 0) > 0, `the append imported nothing: ${JSON.stringify(second)}`)
    const listing = await rpc({ action: 'sessions', force: true })
    const grown = (listing.dsh ?? []).find(item => item.id === row.id)
    assert(grown, 'the appended session disappeared')
    assert(grown.count > row.count, `the session did not grow: ${row.count} -> ${grown.count}`)
    log(`append ok: ${row.count} -> ${grown.count} message(s) in one session`)

    // 4. Both directions in one call, so the import and the export share a
    //    backup and a verification.
    const bothTarget = path.join(args.home, 'both.jsonl')
    await fs.writeFile(bothTarget, '')
    const both = await rpc({
      action: 'pair',
      binding: {
        machineId: 'local', externalPath: bothTarget,
        kind: 'claude', direction: 'both', dshSessionIds: [row.id],
      },
    })
    const bothResult = both.result ?? both
    assert(!bothResult.error, `a "both" sync failed: ${JSON.stringify(bothResult)}`)
    assert((bothResult.written ?? 0) > 0, `a "both" sync wrote nothing: ${JSON.stringify(bothResult)}`)
    const exported = await fs.readFile(bothTarget, 'utf8')
    assert(exported.trim().length > 0, 'the "both" export is empty')
    log(`both ok: ${bothResult.imported ?? 0} imported, ${bothResult.written} written`)

    // 5. "Both" means each side catches up, so running it again must be a
    //    no-op rather than a loop: the export just written carries dshSyncId
    //    markers, and importing them back must not duplicate anything.
    const again = await rpc({ action: 'sync', id: bothResult.id })
    const againResult = again.results?.[0] ?? again
    assert(!againResult.error, `a repeated "both" sync failed: ${JSON.stringify(againResult)}`)
    assert((againResult.imported ?? 0) === 0,
      `a repeated "both" sync duplicated ${againResult.imported} record(s): ${JSON.stringify(againResult)}`)
    assert((againResult.written ?? 0) === 0,
      `a repeated "both" sync rewrote ${againResult.written} message(s): ${JSON.stringify(againResult)}`)
    log('both ok: the second pass appended nothing on either side')

    return {
      preflight: refusedResult.failure.check,
      backups: blockedResult.failure.backupPaths.length,
      messages: grown.count,
      written: bothResult.written,
    }
  },

  /**
   * The two placement switches. Both entries must default to ON, and turning
   * one off must leave the other alone - in the host's stored preferences, which
   * is what the panel reads before it registers anything.
   */
  async placements(args, rpc) {
    const initial = await rpc({ action: 'preferences' })
    assert(initial.preferences?.sidebarEntry !== false, `the sidebar entry is off by default: ${JSON.stringify(initial)}`)
    assert(initial.preferences?.settingsEntry !== false, `the Settings entry is off by default: ${JSON.stringify(initial)}`)
    // The session-tree height is a saved preference: 240px by default, and
    // clamped to 120..640px so a drag cannot collapse or explode the trees.
    assert(initial.preferences?.treeHeight === 240, `the session trees do not default to 240px: ${JSON.stringify(initial)}`)
    const resized = await rpc({ action: 'setPreferences', treeHeight: 320 })
    assert(resized.preferences?.treeHeight === 320, `the tree height did not persist: ${JSON.stringify(resized)}`)
    const clampedLow = await rpc({ action: 'setPreferences', treeHeight: 10 })
    assert(clampedLow.preferences?.treeHeight === 120, `a tiny tree height was not clamped: ${JSON.stringify(clampedLow)}`)
    const clampedHigh = await rpc({ action: 'setPreferences', treeHeight: 9999 })
    assert(clampedHigh.preferences?.treeHeight === 640, `a huge tree height was not clamped: ${JSON.stringify(clampedHigh)}`)
    const resizedBack = await rpc({ action: 'setPreferences', treeHeight: 240 })
    assert(resizedBack.preferences?.treeHeight === 240, `the tree height could not be restored: ${JSON.stringify(resizedBack)}`)

    const off = await rpc({ action: 'setPreferences', sidebarEntry: false })
    assert(off.preferences?.sidebarEntry === false, `setPreferences did not persist: ${JSON.stringify(off)}`)
    assert(off.preferences?.settingsEntry === true, `turning off the sidebar also turned off Settings: ${JSON.stringify(off)}`)

    const reread = await rpc({ action: 'preferences' })
    assert(reread.preferences?.sidebarEntry === false, 'the preference did not survive a re-read')
    assert(reread.preferences?.settingsEntry === true, 'the other preference changed on its own')

    // It must survive a restart, not just a round trip.
    const stored = JSON.parse(await fs.readFile(path.join(args.home, 'conversation-sync', 'preferences.json'), 'utf8'))
    assert(stored.sidebarEntry === false, `the preferences file does not hold the change: ${JSON.stringify(stored)}`)

    const back = await rpc({ action: 'setPreferences', sidebarEntry: true, settingsEntry: true })
    assert(back.preferences?.sidebarEntry === true && back.preferences?.settingsEntry === true,
      `restoring both switches failed: ${JSON.stringify(back)}`)
    log(`placements ok: defaults on, sidebar toggled off and back`)
    return { defaults: initial.preferences, stored }
  },

  async bindings(args, rpc) {
    const format = FORMATS[0]
    const { row, binding } = await importFile(rpc, args, format)

    // A fresh binding is checked and its status refresh runs hourly. The
    // hourly cadence only re-compares the two sides; it must never sync. The
    // session scan has its own independent 12-hour preference.
    const listed = await rpc({ action: 'bindings' })
    const stored = (listed.bindings ?? []).find(item => item.id === binding.id)
    assert(stored, `the binding disappeared: ${JSON.stringify(listed.bindings)}`)
    assert(stored.autoSync !== true, `background auto-sync must be off: ${JSON.stringify(stored)}`)
    assert(stored.pollMs === 3_600_000, `a new binding does not default to an hourly refresh: ${JSON.stringify(stored)}`)
    assert(stored.checked !== false, `a new binding starts unchecked: ${JSON.stringify(stored)}`)
    const prefs = await rpc({ action: 'preferences' })
    assert(prefs.preferences?.bindingRefreshHours === 1, `binding status refresh does not default to 1h: ${JSON.stringify(prefs)}`)
    assert(prefs.preferences?.scanRefreshHours === 12, `session refresh does not default to 12h: ${JSON.stringify(prefs)}`)

    // The binding-refresh control offers five intervals: 10m, 30m, 1h, 3h and
    // 6h. The host snaps whatever it is given to one of them, and restores the
    // 1h default afterwards.
    const snapped = []
    for (const minutes of [10, 30, 60, 180, 360]) {
      const saved = await rpc({ action: 'setPreferences', bindingRefreshHours: minutes / 60 })
      snapped.push(Math.round((saved.preferences?.bindingRefreshHours ?? 0) * 60))
    }
    assert(JSON.stringify(snapped) === JSON.stringify([10, 30, 60, 180, 360]),
      `the five binding refresh intervals did not round-trip: ${JSON.stringify(snapped)}`)
    await rpc({ action: 'setPreferences', bindingRefreshHours: 1 })

    // The panel's own "Refresh bindings" button: explicit, unconditional and
    // status-only. It returns a fresh comparison for every binding and must not
    // sync anything.
    const refreshed = await rpc({ action: 'refreshBindings' })
    assert(refreshed.refreshed >= 1, `refreshBindings refreshed nothing: ${JSON.stringify(refreshed)}`)
    assert(refreshed.comparisons?.[binding.id]?.newer,
      `refreshBindings returned no comparison for the binding: ${JSON.stringify(refreshed)}`)

    // The info bar needs a version and an activity trail: without them a stale
    // host (client reloaded, host not restarted) is invisible, and a click has
    // no visible outcome.
    const status = await rpc({ action: 'status' })
    assert(status.version && status.version !== 'unknown',
      `the status must report the running plugin version: ${JSON.stringify(status)}`)
    assert(Array.isArray(status.activity), `the status must carry an activity list: ${JSON.stringify(status)}`)
    const pairNote = (status.activity ?? []).find(entry => /imported|wrote|skipped/i.test(entry.text))
    assert(pairNote, `pairing must leave a line in the activity trail: ${JSON.stringify(status.activity)}`)
    assert(listed.comparisons?.[binding.id], 'the listing must say which side is newer')

    // Unchecking must stop a bulk run from touching it. Pairing itself performs
    // the first sync (that is what makes a binding useful immediately), so the
    // witness is the binding's own lastSyncAt: a gated binding keeps the stamp
    // it had, an included one gets a new one.
    const target = path.join(args.home, 'gated.jsonl')
    const paired = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: target, kind: 'claude', direction: 'out', dshSessionIds: [row.id] },
    })
    const outBinding = paired.binding ?? paired.result?.binding
    const outId = outBinding?.id ?? paired.result?.id
    assert(outId, `pairing an export did not return a binding: ${JSON.stringify(paired)}`)
    const stampOf = async id => {
      const listing = await rpc({ action: 'bindings' })
      return (listing.states ?? []).find(item => item.bindingId === id)?.lastSyncAt
    }
    // Background refresh only updates status. Give the timer several ticks and
    // assert the binding's lastSyncAt did not move, then uncheck it.
    await new Promise(resolve => setTimeout(resolve, 2500))
    await rpc({ action: 'setBinding', id: outId, checked: false })
    const stampBefore = await stampOf(outId)
    const stillManual = await rpc({ action: 'bindings' })
    assert(stillManual.comparisons?.[outId]?.newer, `status refresh did not produce a comparison: ${JSON.stringify(stillManual.comparisons)}`)
    const skipped = await rpc({ action: 'sync' })
    assert(!(skipped.results ?? []).some(entry => entry.id === outId),
      `an unchecked binding was synced by a bulk run: ${JSON.stringify(skipped.results)}`)
    const stampAfter = await stampOf(outId)
    assert(stampAfter === stampBefore, `an unchecked binding synced anyway (${stampBefore} -> ${stampAfter})`)

    // Checked again, the bulk run must include it.
    await rpc({ action: 'setBinding', id: outId, checked: true })
    const ran = await rpc({ action: 'sync' })
    const entry = (ran.results ?? []).find(item => item.id === outId)
    assert(entry, `a checked binding was skipped by a bulk run: ${JSON.stringify(ran.results)}`)
    // After a sync completes, the binding's status is refreshed automatically
    // once, so the panel's "newer side" column cannot keep showing the state
    // from before the write.
    assert(ran.comparisons?.[outId]?.newer,
      `sync did not refresh the binding status afterwards: ${JSON.stringify(ran.comparisons)}`)
    const text = await fs.readFile(target, 'utf8')
    assert(text.trim().length > 0, 'the checked binding reported a sync but wrote nothing')

    // Direction "auto" must follow the comparison. The export above has just
    // finished, so nothing has moved since: the honest answer is to do nothing
    // rather than rewrite a file that is already correct.
    await rpc({ action: 'setBinding', id: outId, direction: 'auto' })
    const auto = await rpc({ action: 'sync', id: outId })
    const autoResult = auto.results?.[0] ?? auto
    assert(!autoResult.error, `an auto sync failed: ${JSON.stringify(autoResult)}`)
    assert(autoResult.comparison?.newer, `an auto sync did not report a comparison: ${JSON.stringify(autoResult)}`)
    assert(autoResult.direction === 'none' && autoResult.skipped,
      `a repeat auto sync did work when nothing had changed: ${JSON.stringify(autoResult)}`)

    // Then the source is edited, so auto must catch up. Auto is a two-way
    // incremental sync: it runs both legs (export anything DSH added, import
    // anything the source added) instead of picking a single winner.
    await fs.appendFile(target, JSON.stringify({
      type: 'user', timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'edited on the machine' }] },
    }) + '\n')
    const auto2 = await rpc({ action: 'sync', id: outId })
    const auto2Result = auto2.results?.[0] ?? auto2
    assert(auto2Result.direction === 'both',
      `auto did not run both incremental legs after the source was edited: ${JSON.stringify(auto2Result)}`)
    assert((auto2Result.imported ?? 0) > 0,
      `auto did not import the edited source: ${JSON.stringify(auto2Result)}`)
    const autoResult2 = auto2Result

    // "Newer overwrites older": when the sides are in step nothing runs; after
    // an edit on the source the newer side's change is imported with direction
    // 'in' (not both legs, unlike auto).
    await rpc({ action: 'setBinding', id: outId, direction: 'newer' })
    const newerNoop = await rpc({ action: 'sync', id: outId })
    const newerNoopResult = newerNoop.results?.[0] ?? newerNoop
    assert(newerNoopResult.direction === 'none' && newerNoopResult.skipped,
      `newer-wins did work when nothing had changed: ${JSON.stringify(newerNoopResult)}`)
    await fs.appendFile(target, JSON.stringify({
      type: 'user', timestamp: new Date().toISOString(),
      message: { role: 'user', content: [{ type: 'text', text: 'newer wins edit' }] },
    }) + '\n')
    const newerImport = await rpc({ action: 'sync', id: outId })
    const newerImportResult = newerImport.results?.[0] ?? newerImport
    assert(!newerImportResult.error, `a newer-wins sync failed: ${JSON.stringify(newerImportResult)}`)
    assert(newerImportResult.direction === 'in',
      `newer-wins did not import from the newer source: ${JSON.stringify(newerImportResult)}`)
    assert((newerImportResult.imported ?? 0) > 0,
      `newer-wins imported nothing from the edited source: ${JSON.stringify(newerImportResult)}`)

    // Select-all is one round trip and must be reversible.
    const allOff = await rpc({ action: 'setBindingAll', checked: false })
    assert((allOff.bindings ?? []).every(item => item.checked === false),
      `select-all-off left a binding checked: ${JSON.stringify(allOff.bindings)}`)
    const allOn = await rpc({ action: 'setBindingAll', checked: true })
    assert((allOn.bindings ?? []).every(item => item.checked !== false),
      `select-all-on left a binding unchecked: ${JSON.stringify(allOn.bindings)}`)

    // A session may be bound more than once: that is how two conversations get
    // merged, so a second binding to the same DSH session must be allowed.
    const mergeTarget = path.join(args.home, 'merged.jsonl')
    const merged = await rpc({
      action: 'pair',
      binding: {
        machineId: 'local', externalPath: path.join(args.fixtures, FORMATS[1].file),
        kind: FORMATS[1].kind, direction: 'in', dshSessionIds: [row.id],
      },
    })
    const mergedResult = merged.result ?? merged
    assert(!mergedResult.error, `a second binding to one session was refused: ${JSON.stringify(mergedResult)}`)
    const all = await rpc({ action: 'bindings' })
    const onSameSession = (all.bindings ?? []).filter(item => item.dshSessionIds?.includes(row.id))
    assert(onSameSession.length >= 2,
      `the same DSH session should carry several bindings (merge), got ${onSameSession.length}`)
    log(`merge ok: ${onSameSession.length} bindings on one DSH session`)

    // A brand-new destination: the host must suggest a path inside the tool's
    // own rollout directory, and a "both" sync on it must export rather than
    // fail trying to import from a file that does not exist yet.
    const suggested = await rpc({ action: 'suggestPath', machineId: 'local', kind: 'claude' })
    assert(suggested.path, `suggestPath returned no path: ${JSON.stringify(suggested)}`)
    assert(suggested.path.endsWith('.jsonl'), `the suggested path is not a rollout file: ${suggested.path}`)
    assert(suggested.path.includes('.claude'), `the suggested path is outside the tool's own layout: ${suggested.path}`)
    // Claude Code's picker takes the session id FROM THE FILE NAME and filters
    // stems with a strict UUID regex, so a pretty name is an invisible session.
    const stem = path.basename(suggested.path).replace(/\.jsonl$/, '')
    assert(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(stem),
      `the suggested file name is not a canonical UUID, so Claude Code would never list it: ${stem}`)
    const fresh = await rpc({
      action: 'pair',
      binding: {
        machineId: 'local', externalPath: suggested.path, kind: 'claude',
        direction: 'both', dshSessionIds: [row.id],
      },
    })
    const freshResult = fresh.result ?? fresh
    assert(!freshResult.error, `pairing a brand-new destination failed: ${JSON.stringify(freshResult)}`)
    assert((freshResult.written ?? 0) > 0, `a brand-new destination received nothing: ${JSON.stringify(freshResult)}`)
    await fs.access(suggested.path)
    log(`bindings ok: new destination written to ${path.basename(suggested.path)}`)

    // Gemini and Kimi are only discoverable inside a directory named after the
    // project, so the suggestion has to reproduce that naming rather than drop
    // the file into a folder we invented (verified live: Codex and Claude Code
    // accept ours, and the layout rules come from real files on this machine).
    const gem = await rpc({ action: 'suggestPath', machineId: 'local', kind: 'gemini' })
    assert(gem.path.includes('/.gemini/tmp/') && gem.path.includes('/chats/'),
      `gemini suggestion is outside the CLI's project layout: ${gem.path}`)
    assert(/(^|\/)session-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-[0-9a-f-]{36}\.jsonl$/.test(gem.path),
      `gemini suggestion does not follow session-<time>-<id>.jsonl: ${gem.path}`)
    const kim = await rpc({ action: 'suggestPath', machineId: 'local', kind: 'kimi' })
    assert(/\/wd_[a-z0-9]+_[0-9a-f]{12}\/ses_[0-9a-f-]{36}\/agents\/main\/wire\.jsonl$/.test(kim.path),
      `kimi suggestion is outside wd_<project>_<hash>/ses_<id>/agents/main: ${kim.path}`)
    assert(kim.stateDir, `kimi suggestion carries no state directory: ${JSON.stringify(kim)}`)
    log(`bindings ok: 12h sessions / 1h status-only bindings, manual refresh, post-sync refresh, checkbox gated, repeat auto was a no-op, edited source imported`)
    return {
      autoSync: stored.autoSync,
      pollMs: stored.pollMs,
      checked: stored.checked,
      repeatAuto: autoResult.direction,
      newPath: path.basename(suggested.path),
      mergeBindings: onSameSession.length,
      editedAuto: autoResult2.direction,
      newer: autoResult2.comparison.newer,
      geminiPath: gem.path.includes('/.gemini/tmp/'),
      kimiPath: kim.path.includes('/wd_'),
    }
  },

  /**
   * The Codex contract, which no unit test can prove: Codex's own picker reads
   * `state_5.sqlite`, not the rollouts, so an exported conversation is invisible
   * until a `threads` row exists — and the transcript only renders if each turn
   * opens with `task_started` and each message closes with `item_completed`.
   * Measured on codex-cli 0.173/0.174: without `history_mode: 'paginated'` every
   * assistant message silently disappears, and a turn without `task_started`
   * does not exist at all. This scenario asserts the SHAPE that makes those
   * three failures impossible, on the real export path rather than a fixture.
   */
  async codex(args, rpc) {
    const format = FORMATS.find(item => item.kind === 'codex')
    const { row } = await importFile(rpc, args, format)
    // Codex resolves a thread id from the FILE NAME, so the destination has to
    // carry a canonical UUID — a pretty name is an unopenable conversation.
    const suggested = await rpc({ action: 'suggestPath', machineId: 'local', kind: 'codex' })
    const target = suggested.path
    const uuid = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(path.basename(target))?.[1]
    assert(uuid, `the suggested Codex path carries no UUID, so Codex would never open it: ${target}`)

    const paired = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: target, kind: 'codex', direction: 'out', dshSessionIds: [row.id] },
    })
    const result = paired.result ?? paired
    assert(!result.error, `codex export failed: ${JSON.stringify(result)}`)
    assert((result.written ?? 0) > 0, `codex export wrote nothing: ${JSON.stringify(result)}`)

    const lines = (await fs.readFile(target, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
    const meta = lines[0]
    assert(meta.type === 'session_meta', `the rollout does not open with session_meta: ${meta.type}`)
    // A rollout whose header id differs from its file name is never found by
    // `thread/resume` ("no rollout found for thread id …") and never listed.
    assert(meta.payload.id === uuid, `the header id ${meta.payload.id} does not match the file name ${uuid}`)
    assert(meta.payload.session_id === uuid, `the header session_id ${meta.payload.session_id} does not match ${uuid}`)
    // 'legacy' (and an absent key) drops every assistant message; 'paginated'
    // is what the Codex CLI itself writes.
    assert(meta.payload.history_mode === 'paginated',
      `history_mode must be "paginated" or Codex hides every answer: ${meta.payload.history_mode}`)

    const payloads = lines.map(line => line.payload ?? {})
    const turns = payloads.filter(payload => payload.type === 'task_started')
    // One turn per user message: a turn that never opens does not exist to
    // Codex, and an extra one shows a phantom turn in the picker.
    const userMessages = payloads.filter(payload => payload.type === 'message' && payload.role === 'user')
    assert(turns.length === userMessages.length,
      `${userMessages.length} user message(s) produced ${turns.length} turn(s)`)
    assert(turns.length >= 1, 'the export produced no turn at all')
    for (const turn of turns) {
      assert(turn.turn_id && turn.root_turn_id === turn.turn_id,
        `a turn is missing its ids: ${JSON.stringify(turn)}`)
      assert(turn.turn_attribution?.turn_id === turn.turn_id, 'turn_attribution disagrees with turn_id')
    }
    // Item events are what make a message exist. A user item without a matching
    // assistant item is the exact shape that lost every answer.
    const completed = payloads.filter(payload => payload.type === 'item_completed')
    // `thread_id` sits on the event, not inside the item; Codex uses it to
    // attach the item to a thread, so a stale value silently orphans it.
    for (const payload of completed) {
      assert(payload.thread_id === uuid, `an item points at ${payload.thread_id} instead of the thread ${uuid}`)
    }
    const items = completed.map(payload => payload.item)
    const users = items.filter(item => item.type === 'UserMessage')
    const answers = items.filter(item => item.type === 'AgentMessage')
    assert(users.length >= 1, 'no UserMessage item was written')
    assert(answers.length >= 1, 'no AgentMessage item was written')
    for (const item of answers) {
      assert(item.phase, `an AgentMessage carries no phase, so Codex marks the turn unfinished: ${JSON.stringify(item)}`)
      assert(item.content?.[0]?.type === 'Text', `the assistant block must be capital-T Text: ${JSON.stringify(item.content?.[0])}`)
    }
    for (const item of users) {
      assert(item.content?.[0]?.type === 'text', `the user block must be lowercase text: ${JSON.stringify(item.content?.[0])}`)
    }
    // The ordinal is a sequence, not a decoration: Codex refuses to resume a
    // paginated rollout whose last record has no ordinal, and duplicates make
    // the projection replay the same message twice.
    const ordinals = lines.map(line => line.ordinal)
    assert(ordinals.every(value => Number.isInteger(value)), 'a record carries no ordinal')
    assert(new Set(ordinals).size === ordinals.length, `duplicate ordinals in the rollout: ${ordinals.length} records`)

    // A "both" binding imports and exports in the same run. The import used to
    // leave the export cursor behind, so the freshly imported records were
    // rendered straight back — a 6-record import produced 14 duplicate ordinals.
    const bothUuid = 'aaaaaaaa-bbbb-7ccc-8ddd-eeeeffff0001'
    const bothTarget = path.join(args.home, 'codex-both', `rollout-2026-01-02T03-04-05-${bothUuid}.jsonl`)
    // Seed the file with our own export, then strip the echo guard so it looks
    // like a rollout written by Codex itself. That is what a "both" binding
    // meets in the field: records the plugin has never seen, sitting in a file
    // it also owns.
    const seed = await rpc({
      action: 'pair',
      binding: { machineId: 'local', externalPath: bothTarget, kind: 'codex', direction: 'out', dshSessionIds: [row.id] },
    })
    const seedId = (seed.binding ?? seed.result?.binding)?.id
    assert(seedId, `the seed export returned no binding: ${JSON.stringify(seed)}`)
    const seeded = lines.length
    const stripped = (await fs.readFile(bothTarget, 'utf8')).split('\n').filter(Boolean).map(line => {
      const copy = JSON.parse(line)
      delete copy.dshSyncId
      delete copy.dshTitle
      return JSON.stringify(copy)
    })
    await fs.writeFile(bothTarget, stripped.join('\n') + '\n')
    const before = await rpc({ action: 'sessions', force: true })
    const beforeCount = (before.dsh ?? []).find(item => item.id === row.id)?.count ?? 0

    await rpc({ action: 'setBinding', id: seedId, direction: 'both' })
    const both = await rpc({ action: 'sync', id: seedId })
    const bothResult = both.results?.[0] ?? both
    assert(!bothResult.error, `a both-direction codex sync failed: ${JSON.stringify(bothResult)}`)
    // The import half must have read the stripped records …
    assert((bothResult.imported ?? 0) > 0, `the import half of a both sync read nothing: ${JSON.stringify(bothResult)}`)
    const after = await rpc({ action: 'sessions', force: true })
    const afterCount = (after.dsh ?? []).find(item => item.id === row.id)?.count ?? 0
    assert(afterCount > beforeCount,
      `the import half of a both sync appended nothing (${beforeCount} -> ${afterCount})`)
    // … and the export half must NOT hand them straight back. The cursor used to
    // stay at zero, so a 6-record import produced 14 duplicate ordinals and a
    // second copy of every message in the file Codex then reads.
    const roundTrip = (await fs.readFile(bothTarget, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
    // A stripped rollout can lose an unverifiable reasoning row to the official
    // backend repair, so the count may shrink by one; it must never GROW from
    // re-exporting what was just imported.
    assert(roundTrip.length <= seeded,
      `a both-direction sync appended a second copy of what it just imported: ${seeded} -> ${roundTrip.length} record(s)`)
    const roundTripUsers = roundTrip
      .filter(line => line.payload?.type === 'message' && line.payload.role === 'user')
      .map(line => JSON.stringify(line.payload.content))
    assert(new Set(roundTripUsers).size === roundTripUsers.length,
      `a both-direction sync duplicated a user message in the rollout: ${JSON.stringify(roundTripUsers)}`)
    const again = roundTrip.map(line => line.ordinal)
    assert(again.every(value => Number.isInteger(value)), 'the re-written rollout lost an ordinal')
    assert(new Set(again).size === again.length,
      `a both-direction sync duplicated ${again.length - new Set(again).size} ordinal(s)`)
    // A deleted rollout must be rebuilt from DSH. The export cursor used to
    // survive the deletion, so every later sync reported success while writing
    // nothing — the conversation silently never came back.
    await fs.rm(bothTarget, { force: true })
    const rebuilt = await rpc({ action: 'sync', id: seedId })
    const rebuiltResult = rebuilt.results?.[0] ?? rebuilt
    assert(!rebuiltResult.error, `rebuilding a deleted rollout failed: ${JSON.stringify(rebuiltResult)}`)
    assert((rebuiltResult.written ?? 0) > 0, `a deleted rollout was not rebuilt: ${JSON.stringify(rebuiltResult)}`)
    const again2 = (await fs.readFile(bothTarget, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
    // The rebuild re-renders the whole DSH session, which by now also holds the
    // records this scenario imported, so the count grows; what must hold is that
    // the file is a complete, ordered rollout again rather than empty or short.
    assert(again2.length >= seeded, `the rebuilt rollout is incomplete: ${seeded} -> ${again2.length} record(s)`)
    assert(again2[0].type === 'session_meta', 'the rebuilt rollout lost its header')
    const rebuiltOrdinals = again2.map(line => line.ordinal)
    assert(new Set(rebuiltOrdinals).size === rebuiltOrdinals.length, 'the rebuilt rollout has duplicate ordinals')
    assert(again2.some(line => line.payload?.type === 'item_completed'),
      'the rebuilt rollout has no item_completed, so Codex would show no messages')

    log(`codex ok: ${lines.length} row(s), ${turns.length} turn(s), ${items.length} item(s), ordinals unique`)
    return { rows: lines.length, turns: turns.length, items: items.length, historyMode: meta.payload.history_mode }
  },

  /**
   * Bidirectional continuation, multiple rounds, on the real sync engine.
   *
   * Codex, Claude Code, Antigravity, WorkBuddy, TRAE and Kimi Code each get a
   * native transcript that keeps growing in BOTH directions:
   *   - the external tool continues: two native follow-up rows are appended;
   *   - DSH continues: another small transcript is imported into the same DSH
   *     session (exactly what a user's own turn does to the log);
   *   - every sync runs in the default "auto" direction, which must behave as a
   *     two-way incremental sync and carry each new turn to the other side once.
   * Each round also asserts that a repeat sync is a no-op and that neither side
   * gained a duplicate, so repeated continuation converges instead of echoing.
   */
  async continuation(args, rpc) {
    const stamp = offset => new Date(Date.UTC(2026, 0, 2, 3, 5, offset)).toISOString()
    const countOf = async id => {
      const listing = await rpc({ action: 'sessions', force: true })
      return (listing.dsh ?? []).find(item => item.id === id)?.count ?? 0
    }
    // Count a text in the tool's CANONICAL message rows only. Codex, for
    // example, writes every user message twice on purpose: a response_item
    // message and an event_msg item_completed projection. Counting raw lines
    // would call that a duplicate even though Codex reads one message.
    const canonicalCount = (text, kind, needle) => {
      let count = 0
      for (const line of text.split('\n')) {
        if (!line || !line.includes(needle)) continue
        let obj
        try { obj = JSON.parse(line) } catch { continue }
        const canonical = kind === 'codex' || kind === 'trae'
          ? obj.type === 'response_item' && obj.payload?.type === 'message'
          : kind === 'claude'
            ? (obj.type === 'user' && obj.message?.role === 'user') || obj.type === 'assistant'
            : kind === 'workbuddy'
              ? obj.type === 'message' && (obj.role === 'user' || obj.role === 'assistant')
              : kind === 'kimi'
                ? obj.type === 'context.append_message' && (obj.message?.role === 'user' || obj.message?.role === 'assistant')
                : obj.type === 'USER_INPUT' || obj.type === 'PLANNER_RESPONSE'
        if (canonical && JSON.stringify(obj).includes(needle)) count += 1
      }
      return count
    }
    const followUps = {
      codex: (round, text) => [
        JSON.stringify({ timestamp: stamp(round * 10), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${text} question ${round}` }] } }),
        JSON.stringify({ timestamp: stamp(round * 10 + 1), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `${text} answer ${round}` }] } }),
      ].join('\n') + '\n',
      claude: (round, text) => [
        JSON.stringify({ type: 'user', uuid: `u-${round}`, sessionId: 'c0000000-0000-4000-8000-000000000001', timestamp: stamp(round * 10), message: { role: 'user', content: `${text} question ${round}` } }),
        JSON.stringify({ type: 'assistant', uuid: `a-${round}`, sessionId: 'c0000000-0000-4000-8000-000000000001', timestamp: stamp(round * 10 + 1), message: { role: 'assistant', content: [{ type: 'text', text: `${text} answer ${round}` }] } }),
      ].join('\n') + '\n',
      antigravity: (round, text, nextStep) => [
        JSON.stringify({ step_index: nextStep, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: stamp(round * 10), content: `<USER_REQUEST>${text} question ${round}</USER_REQUEST>` }),
        JSON.stringify({ step_index: nextStep + 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: stamp(round * 10 + 1), content: `${text} answer ${round}`, model: 'gemini-pro' }),
      ].join('\n') + '\n',
      workbuddy: (round, text) => {
        const ms = offset => Date.UTC(2026, 0, 2, 3, 5, offset)
        return [
          JSON.stringify({ type: 'message', id: `wb-${round}-u`, role: 'user', content: [{ type: 'input_text', text: `${text} question ${round}` }], timestamp: ms(round * 10) }),
          JSON.stringify({ type: 'message', id: `wb-${round}-a`, role: 'assistant', content: [{ type: 'output_text', text: `${text} answer ${round}` }], timestamp: ms(round * 10 + 1) }),
        ].join('\n') + '\n'
      },
      // TRAE's CLI writes Codex-style rollouts; real user input also carries an
      // event_msg.user_message row (see docs/FORMATS.md). Emit the same shape.
      trae: (round, text) => [
        JSON.stringify({ timestamp: stamp(round * 10), type: 'event_msg', payload: { type: 'user_message', message: `${text} question ${round}` } }),
        JSON.stringify({ timestamp: stamp(round * 10), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${text} question ${round}` }] } }),
        JSON.stringify({ timestamp: stamp(round * 10 + 1), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `${text} answer ${round}` }] } }),
      ].join('\n') + '\n',
      kimi: (round, text) => [
        JSON.stringify({ type: 'context.append_message', timestamp: stamp(round * 10), message: { role: 'user', content: [{ type: 'text', text: `${text} question ${round}` }] } }),
        JSON.stringify({ type: 'context.append_message', timestamp: stamp(round * 10 + 1), message: { role: 'assistant', content: [{ type: 'text', text: `${text} answer ${round}` }] } }),
      ].join('\n') + '\n',
    }
    // A tiny Claude transcript used only to make DSH grow between two syncs,
    // the same way a user typing a follow-up in DSH does.
    const dshFollowUp = (kind, round) => [
      JSON.stringify({ type: 'user', uuid: `dsh-u-${kind}-${round}`, sessionId: 'd0000000-0000-4000-8000-000000000001', timestamp: stamp(round * 10 + 5), message: { role: 'user', content: `DSH follow-up ${kind} question ${round}` } }),
      JSON.stringify({ type: 'assistant', uuid: `dsh-a-${kind}-${round}`, sessionId: 'd0000000-0000-4000-8000-000000000001', timestamp: stamp(round * 10 + 6), message: { role: 'assistant', content: [{ type: 'text', text: `DSH follow-up ${kind} answer ${round}` }] } }),
    ].join('\n') + '\n'

    const summary = {}
    const labels = {
      codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity',
      workbuddy: 'WorkBuddy', trae: 'TRAE', kimi: 'Kimi',
    }
    for (const kind of ['codex', 'claude', 'antigravity', 'workbuddy', 'trae', 'kimi']) {
      const format = FORMATS.find(item => item.kind === kind)
      const label = labels[kind]
      const dir = path.join(args.home, `continuation-${kind}`)
      await fs.mkdir(dir, { recursive: true })
      // Kimi's wire log lives at <session>/agents/main/wire.jsonl and its
      // state.json sits two levels up; give it that layout so the export's
      // state file lands inside the scenario directory.
      const target = kind === 'claude'
        ? path.join(dir, 'c0000000-0000-4000-8000-000000000001.jsonl')
        : kind === 'kimi'
          ? path.join(dir, 'wd_ci', 'ses_ci', 'agents', 'main', 'wire.jsonl')
          : path.join(dir, `${kind}-native.jsonl`)
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.copyFile(path.join(args.fixtures, format.file), target)
      let nextStep = 0
      if (kind === 'antigravity') {
        const lines = (await fs.readFile(target, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line))
        nextStep = Math.max(...lines.map(line => Number(line.step_index) || 0)) + 1
      }
      const paired = await rpc({ action: 'pair', binding: { machineId: 'local', externalPath: target, kind, direction: 'auto', dshSessionIds: [] } })
      const first = paired.result ?? paired
      assert(!first.error, `${kind}: first auto sync failed: ${JSON.stringify(first)}`)
      assert((first.imported ?? 0) > 0, `${kind}: first auto sync imported nothing: ${JSON.stringify(first)}`)
      const id = (paired.binding ?? first.binding)?.id
      const sessionId = (paired.binding ?? first.binding)?.dshSessionIds?.[0]
      assert(id && sessionId, `${kind}: pairing returned no binding/session: ${JSON.stringify(paired)}`)
      let previous = await countOf(sessionId)
      assert(previous > 0, `${kind}: the imported DSH session is empty`)
      let rounds = 0
      for (const round of [1, 2, 3]) {
        // (a) The external tool continues: append two native rows.
        const extra = followUps[kind](round, label, nextStep)
        await fs.appendFile(target, extra)
        if (kind === 'antigravity') nextStep += 2
        const synced = await rpc({ action: 'sync', id })
        const result = synced.results?.[0] ?? synced
        assert(!result.error, `${kind}: external follow-up ${round} sync failed: ${JSON.stringify(result)}`)
        assert(result.direction === 'both', `${kind}: auto follow-up did not run both legs: ${JSON.stringify(result)}`)
        assert((result.imported ?? 0) === 2, `${kind}: follow-up ${round} should import exactly one user+assistant pair: ${JSON.stringify(result)}`)
        const afterImport = await countOf(sessionId)
        assert(afterImport > previous, `${kind}: DSH did not grow after follow-up ${round} (${previous} -> ${afterImport})`)

        // (b) Nothing changed now: auto must be a no-op (and must not echo the
        // rows it just imported back into the external file).
        const beforeNoop = await fs.readFile(target, 'utf8')
        const noop = await rpc({ action: 'sync', id })
        const noopResult = noop.results?.[0] ?? noop
        assert(!noopResult.error, `${kind}: repeat sync failed: ${JSON.stringify(noopResult)}`)
        assert(noopResult.direction === 'none' && noopResult.skipped,
          `${kind}: repeat sync was not a no-op after follow-up ${round}: ${JSON.stringify(noopResult)}`)
        assert(await fs.readFile(target, 'utf8') === beforeNoop, `${kind}: a no-op sync modified the external file`)

        // (c) DSH continues: another transcript imports a user+assistant turn
        // into the same DSH session (what a user typing in DSH does to the log).
        const growPath = path.join(dir, `dsh-followup-${round}.jsonl`)
        await fs.writeFile(growPath, dshFollowUp(kind, round))
        const grown = await rpc({
          action: 'pair',
          binding: { machineId: 'local', externalPath: growPath, kind: 'claude', direction: 'in', dshSessionIds: [sessionId] },
        })
        const grownResult = grown.result ?? grown
        assert(!grownResult.error && (grownResult.imported ?? 0) > 0,
          `${kind}: growing DSH between imports failed: ${JSON.stringify(grownResult)}`)
        const afterGrow = await countOf(sessionId)
        assert(afterGrow > afterImport, `${kind}: DSH did not grow after its own follow-up (${afterImport} -> ${afterGrow})`)

        // (d) The primary binding must now export the DSH-side turn in the
        // tool's own native shape, exactly once, and must not import an echo.
        const beforeExport = await fs.readFile(target, 'utf8')
        const exported = await rpc({ action: 'sync', id })
        const exportResult = exported.results?.[0] ?? exported
        assert(!exportResult.error, `${kind}: DSH follow-up ${round} export failed: ${JSON.stringify(exportResult)}`)
        assert(exportResult.direction === 'both',
          `${kind}: auto did not run both legs after DSH grew: ${JSON.stringify(exportResult)}`)
        assert((exportResult.written ?? 0) === 2,
          `${kind}: DSH follow-up ${round} should write exactly one user+assistant pair to ${kind}: ${JSON.stringify(exportResult)}`)
        const afterExport = await fs.readFile(target, 'utf8')
        assert(afterExport.length > beforeExport.length, `${kind}: the external file did not grow after exporting DSH's follow-up`)
        const needle = `DSH follow-up ${kind} question ${round}`
        assert(canonicalCount(afterExport, kind, needle) === 1,
          `${kind}: DSH follow-up ${round} appears ${canonicalCount(afterExport, kind, needle)} time(s) in the external file`)
        assert(canonicalCount(afterExport, kind, `${label} question ${round}`) === 1,
          `${kind}: external follow-up ${round} appears ${canonicalCount(afterExport, kind, `${label} question ${round}`)} time(s) in the external file`)
        assert(canonicalCount(afterExport, kind, `DSH follow-up ${kind} answer ${round}`) === 1,
          `${kind}: DSH follow-up ${round} answer appears ${canonicalCount(afterExport, kind, `DSH follow-up ${kind} answer ${round}`)} time(s) in the external file`)
        assert(canonicalCount(afterExport, kind, `${label} answer ${round}`) === 1,
          `${kind}: external follow-up ${round} answer appears ${canonicalCount(afterExport, kind, `${label} answer ${round}`)} time(s) in the external file`)
        const afterExportCount = await countOf(sessionId)
        assert(afterExportCount === afterGrow,
          `${kind}: exporting DSH's own follow-up changed the DSH message count (${afterGrow} -> ${afterExportCount})`)
        previous = afterExportCount
        rounds += 1
      }
      summary[kind] = { rounds, messages: previous }
      log(`${kind} continuation ok: ${rounds} round(s) in both directions, DSH now ${previous} message(s)`)
    }
    return summary
  },

  /**
   * TRAE IDE bidirectional continuation, three rounds on the real sync engine.
   *
   * TRAE IDE is a SQLCipher database, not a JSONL file: each "external tool
   * follow-up" is written with the same native-shape writer (history_v2 +
   * agent_run + complete finish plan item) the plugin uses for export, exactly
   * as the IDE would write a turn while stopped. Each round then:
   *   a) syncs that TRAE-side turn into DSH (auto, exactly 2 records);
   *   b) verifies a repeat sync is a no-op;
   *   c) grows DSH with a user+assistant follow-up (imported through a tiny
   *      Claude transcript into the same DSH session, like a user typing);
   *   d) syncs DSH's turn back into the TRAE database (auto/both, exactly 2
   *      written), checks the text appears once, the assistant reply is
   *      readable from history_v2, and the DSH echo did not loop back;
   *   e) rescans and checks the TRAE IDE row count grew by exactly 2.
   */
  async traeideRounds(args, rpc) {
    const { appendTraeIdeTurns, readTraeMessagesFromSnapshot } = await import('../../lib/trae-ide.js')
    const { LocalTransport } = await import('../../lib/transports.js')
    const dbPath = path.join(args.home, '.config', 'Trae CN', 'ModularData', 'ai-agent', 'database.db')
    const countDsh = async id => {
      const listing = await rpc({ action: 'sessions', force: true })
      return (listing.dsh ?? []).find(item => item.id === id)?.count ?? 0
    }
    const listing = await rpc({ action: 'sessions', force: true })
    const rows = (listing.external?.local ?? []).filter(session => session.kind === 'traeIde')
    assert(rows.length === 2, `TRAE IDE rounds: expected 2 fixture sessions, got ${rows.length}`)
    const target = rows.find(row => row.title === 'Fix the build')
    assert(target && target.id === 's1' && target.count === 4,
      `TRAE IDE rounds: unexpected target row: ${JSON.stringify(target)}`)
    assert(target.path === target.id && target.dbPath === dbPath,
      `TRAE IDE rounds: row identity must be the session id with dbPath as the store: ${JSON.stringify(target)}`)

    const paired = await rpc({
      action: 'pair',
      binding: {
        machineId: 'local', externalPath: target.path, externalSessionId: target.id,
        dbPath: target.dbPath, kind: 'traeIde', direction: 'auto', dshSessionIds: [],
      },
    })
    const first = paired.result ?? paired
    assert(!first.error, `TRAE IDE rounds: first auto sync failed: ${JSON.stringify(first)}`)
    const binding = paired.binding ?? first.binding
    const bindingId = binding?.id
    const dshId = binding?.dshSessionIds?.[0]
    assert(bindingId && dshId, `TRAE IDE rounds: pair returned no binding/session: ${JSON.stringify(paired)}`)
    let dshCount = await countDsh(dshId)
    assert(dshCount > 0, 'TRAE IDE rounds: the imported DSH session is empty')
    let traeCount = target.count
    let rounds = 0

    for (const round of [1, 2, 3]) {
      // (a) TRAE IDE continues: write a native-shaped turn into the encrypted store.
      const appended = await appendTraeIdeTurns({
        transport: new LocalTransport(), dbPath, sessionId: target.id,
        turns: [{
          userText: `TRAE IDE follow-up round ${round} question`,
          assistantText: `TRAE IDE follow-up round ${round} answer`,
          assistantReasoning: `TRAE IDE follow-up round ${round} thinking`,
          time: Date.now() + round * 1000,
        }],
        backupDir: path.join(args.home, 'traeide-rounds-backups'),
        isRunning: async () => false,
      })
      assert(appended.appendedTurns === 1 && appended.addedMessageIds.length === 2,
        `TRAE IDE rounds: native append failed: ${JSON.stringify(appended)}`)
      traeCount += 2

      // (b) auto sync: import that turn into DSH, exactly one pair.
      const imported = await rpc({ action: 'sync', id: bindingId })
      const importedResult = imported.results?.[0] ?? imported
      assert(!importedResult.error, `TRAE IDE rounds: TRAE follow-up ${round} sync failed: ${JSON.stringify(importedResult)}`)
      assert(importedResult.direction === 'both', `TRAE IDE rounds: auto follow-up did not run both legs: ${JSON.stringify(importedResult)}`)
      assert((importedResult.imported ?? 0) === 2,
        `TRAE IDE rounds: TRAE follow-up ${round} should import exactly 2 records: ${JSON.stringify(importedResult)}`)
      const afterImport = await countDsh(dshId)
      assert(afterImport > dshCount, `TRAE IDE rounds: DSH did not grow after TRAE follow-up ${round}`)

      // (c) nothing changed: auto must be a no-op.
      const noop = await rpc({ action: 'sync', id: bindingId })
      const noopResult = noop.results?.[0] ?? noop
      assert(!noopResult.error && noopResult.direction === 'none' && noopResult.skipped,
        `TRAE IDE rounds: repeat sync was not a no-op after TRAE follow-up ${round}: ${JSON.stringify(noopResult)}`)

      // (d) DSH continues: import a tiny Claude transcript into the same DSH session.
      const growPath = path.join(args.home, `traeide-dsh-grow-${round}.jsonl`)
      await fs.writeFile(growPath, [
        JSON.stringify({ type: 'user', uuid: `traeide-dsh-u-${round}`, sessionId: 'c0000000-0000-4000-8000-000000000001', timestamp: new Date(Date.UTC(2026, 0, 3, 4, round * 10)).toISOString(), message: { role: 'user', content: `DSH follow-up round ${round} question` } }),
        JSON.stringify({ type: 'assistant', uuid: `traeide-dsh-a-${round}`, sessionId: 'c0000000-0000-4000-8000-000000000001', timestamp: new Date(Date.UTC(2026, 0, 3, 4, round * 10 + 1)).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: `DSH follow-up round ${round} answer` }] } }),
      ].join('\n') + '\n')
      const grown = await rpc({
        action: 'pair',
        binding: { machineId: 'local', externalPath: growPath, kind: 'claude', direction: 'in', dshSessionIds: [dshId] },
      })
      const grownResult = grown.result ?? grown
      assert(!grownResult.error && (grownResult.imported ?? 0) > 0,
        `TRAE IDE rounds: growing DSH for round ${round} failed: ${JSON.stringify(grownResult)}`)
      const afterGrow = await countDsh(dshId)
      assert(afterGrow > afterImport, `TRAE IDE rounds: DSH did not grow after its own follow-up ${round}`)

      // (e) auto sync: export DSH's turn into the TRAE IDE database, no echo loop.
      const exported = await rpc({ action: 'sync', id: bindingId })
      const exportResult = exported.results?.[0] ?? exported
      assert(!exportResult.error, `TRAE IDE rounds: DSH follow-up ${round} export failed: ${JSON.stringify(exportResult)}`)
      assert(exportResult.direction === 'both', `TRAE IDE rounds: auto did not run both legs after DSH grew: ${JSON.stringify(exportResult)}`)
      assert((exportResult.written ?? 0) === 2,
        `TRAE IDE rounds: DSH follow-up ${round} should write exactly one pair: ${JSON.stringify(exportResult)}`)
      traeCount += 2 // the exported DSH pair is two new TRAE chat_message rows
      const afterExport = await countDsh(dshId)
      assert(afterExport === afterGrow, `TRAE IDE rounds: exporting the DSH follow-up echoed back (${afterGrow} -> ${afterExport})`)

      // The written database must contain each text once, and the assistant
      // reply must be readable through the history_v2 + finish-shaped reader.
      const bytes = await fs.readFile(dbPath)
      const messages = await readTraeMessagesFromSnapshot({ dbBuffer: bytes, sessionId: target.id, fromSeq: 0 })
      const texts = messages.records.map(record => record.text).filter(Boolean)
      for (const needle of [
        `TRAE IDE follow-up round ${round} question`,
        `TRAE IDE follow-up round ${round} answer`,
        `DSH follow-up round ${round} question`,
        `DSH follow-up round ${round} answer`,
      ]) {
        assert(texts.filter(text => text === needle).length === 1,
          `TRAE IDE rounds: "${needle}" appears ${texts.filter(text => text === needle).length} time(s) in TRAE`)
      }
      assert(texts.includes(`DSH follow-up round ${round} answer`), 'TRAE IDE rounds: exported DSH assistant answer is missing')
      assert(messages.records.some(record => record.role === 'assistant' && record.text === `DSH follow-up round ${round} answer` && String(record.reasoning ?? '').length >= 0),
        'TRAE IDE rounds: exported DSH answer is not readable as an assistant message')

      // Rescan the database as the panel would: the row count grew by exactly 2.
      const listingNow = await rpc({ action: 'sessions', force: true })
      const shown = (listingNow.external?.local ?? []).find(session => session.kind === 'traeIde' && session.id === target.id)
      assert(shown && shown.count === traeCount,
        `TRAE IDE rounds: rescan count mismatch after round ${round}: expected ${traeCount}, got ${JSON.stringify(shown?.count)}`)
      const noop2 = await rpc({ action: 'sync', id: bindingId })
      const noop2Result = noop2.results?.[0] ?? noop2
      assert(!noop2Result.error && noop2Result.direction === 'none' && noop2Result.skipped,
        `TRAE IDE rounds: repeat sync after export ${round} was not a no-op: ${JSON.stringify(noop2Result)}`)
      dshCount = afterExport
      rounds += 1
    }
    log(`traeide rounds ok: ${rounds} round(s) in both directions, TRAE DB now ${traeCount} message(s), DSH ${dshCount} message(s)`)
    return { rounds, traeMessages: traeCount, dshMessages: dshCount }
  },

  /**
   * TRAE IDE (international "Trae" and China "Trae CN") stores conversations in
   * an encrypted SQLite database under ModularData. The fixture uses the real
   * SQLCipher page layout (reserved 80, HMAC-SHA512) with fabricated rows;
   * scanning must discover its sessions and importing must create DSH turns.
   */
  async traeide(args, rpc) {
    const listing = await rpc({ action: 'sessions', force: true })
    const rows = (listing.external?.local ?? []).filter(session => session.kind === 'traeIde')
    assert(rows.length === 2, `expected 2 TRAE IDE sessions, got ${rows.length}: ${JSON.stringify(rows.map(r => r.kind))}`)
    const fixed = rows.find(row => row.title === 'Fix the build')
    assert(fixed, `the session title is missing: ${JSON.stringify(rows.map(r => r.title))}`)
    assert(/Why does the build fail/.test(fixed.preview), `preview missing: ${JSON.stringify(fixed.preview)}`)
    assert(fixed.count === 4, `TRAE IDE message count is ${fixed.count}`)
    assert(fixed.path === fixed.id, `TRAE IDE rows must use the session id as path, got ${fixed.path}`)
    assert(fixed.dbPath.endsWith('/Trae CN/ModularData/ai-agent/database.db'), `unexpected database path: ${fixed.dbPath}`)
    assert(new Set(rows.map(row => row.path)).size === rows.length, 'TRAE IDE rows in one database must have distinct paths')

    // A brand-new TRAE IDE session cannot be created from DSH: the panel hides
    // the "new session on this machine" row and the host rejects the pair
    // before any sync/rollback (a jsonl export path is never a TRAE database).
    let refusedSuggest = ''
    try { await rpc({ action: 'suggestPath', machineId: 'local', kind: 'traeIde' }) } catch (error) { refusedSuggest = String(error?.message ?? error) }
    assert(/TRAE IDE sessions cannot be created from DSH/.test(refusedSuggest),
      `suggestPath for traeIde should be refused: ${refusedSuggest}`)
    let refusedPair = ''
    try {
      await rpc({
        action: 'pair',
        binding: {
          machineId: 'local', kind: 'traeIde', direction: 'out', dshSessionIds: [],
          externalPath: path.join(args.home, '.dsh-conversation-sync', 'exports', 'not-a-trae-session.jsonl'),
        },
      })
    } catch (error) { refusedPair = String(error?.message ?? error) }
    assert(/TRAE IDE sessions cannot be created from DSH/.test(refusedPair),
      `pairing a new TRAE IDE session should be refused: ${refusedPair}`)

    const paired = await rpc({
      action: 'pair',
      binding: {
        machineId: 'local', externalPath: fixed.path, externalSessionId: fixed.id,
        dbPath: fixed.dbPath, kind: 'traeIde', direction: 'auto', dshSessionIds: [],
      },
    })
    const result = paired.result ?? paired
    assert(!result.error, `TRAE IDE import failed: ${JSON.stringify(result)}`)
    assert((result.imported ?? 0) > 0, `TRAE IDE import imported nothing: ${JSON.stringify(result)}`)
    const binding = paired.binding ?? result.binding
    assert(binding?.dshSessionIds?.length, `TRAE IDE pair returned no DSH session: ${JSON.stringify(paired)}`)
    const dshId = binding.dshSessionIds[0]

    const after = await rpc({ action: 'sessions', force: true })
    const dsh = (after.dsh ?? []).find(row => row.id === dshId)
    assert(dsh && dsh.count >= 4, `the imported DSH session is missing or short: ${JSON.stringify(dsh)}`)

    // A repeat sync after the import is a no-op (no duplicated turns).
    const again = await rpc({ action: 'sync', id: binding.id })
    const againResult = again.results?.[0] ?? again
    assert((againResult.imported ?? 0) === 0, `a repeat TRAE IDE sync duplicated records: ${JSON.stringify(againResult)}`)

    // Offline export: append a DSH session (created from the Claude fixture) as
    // new turns of the second TRAE IDE session (no TRAE process runs in CI).
    const { row: sourceRow } = await importFile(rpc, args, FORMATS[0])
    const second = rows.find(row => row.id !== fixed.id)
    const exported = await rpc({
      action: 'pair',
      binding: {
        machineId: 'local', externalPath: second.path, externalSessionId: second.id,
        dbPath: second.dbPath, kind: 'traeIde', direction: 'out', dshSessionIds: [sourceRow.id],
      },
    })
    const exportResult = exported.result ?? exported
    assert(!exportResult.error, `TRAE IDE export failed: ${JSON.stringify(exportResult)}`)
    assert((exportResult.written ?? 0) > 0, `TRAE IDE export wrote nothing: ${JSON.stringify(exportResult)}`)
    const updated = await rpc({ action: 'sessions', force: true })
    const grown = (updated.external?.local ?? []).find(row => row.kind === 'traeIde' && row.id === second.id)
    assert(grown && grown.count > second.count,
      `the TRAE IDE session count did not grow: ${second.count} -> ${grown?.count}`)

    // Re-import the session the plugin just wrote: the appended turns must be
    // readable through the normal decrypting import path.
    const roundTrip = await rpc({
      action: 'pair',
      binding: {
        machineId: 'local', externalPath: second.path, externalSessionId: second.id,
        dbPath: second.dbPath, kind: 'traeIde', direction: 'in', dshSessionIds: [],
      },
    })
    const roundResult = roundTrip.result ?? roundTrip
    assert(!roundResult.error, `re-import of the exported TRAE IDE session failed: ${JSON.stringify(roundResult)}`)
    assert((roundResult.imported ?? 0) > 1,
      `the re-imported TRAE IDE session lost the appended turns: ${JSON.stringify(roundResult)}`)

    log(`traeide ok: ${rows.length} scanned, ${result.imported} imported, ${exportResult.written} exported, ${roundResult.imported} re-imported`)
    return {
      sessions: rows.length, imported: result.imported, exported: exportResult.written,
      roundTrip: roundResult.imported, second: second?.title,
    }
  },

  /**
   * The panel must never wait for the slowest machine.
   *
   * A user reported the panel sitting on "loading sessions… (the plugin host is
   * still starting)" indefinitely. The host was ready in 12 milliseconds; what
   * took 119 SECONDS was the `sessions` route, which awaited a full scan of
   * every machine, and it sat inside the panel's `Promise.all`, so nothing at
   * all painted — not even the version number, which arrives instantly.
   *
   * One machine was the reason: a jump host where a single round trip measured
   * 2.5 seconds and which holds 81 rollouts. This scenario pins the contract
   * that made that harmless: a `wait:false` call returns the cached snapshot at
   * once, says honestly that a scan is running, and names the machines it has
   * not heard from yet. A separate fake machine with an unusable address stands
   * in for the slow host — it must not delay the answer either.
   */
  async panel(args, rpc) {
    // The bug this pins: the panel sat on "loading sessions… (the plugin host is
    // still starting)" forever. The host was ready in 12 milliseconds. What took
    // 119 SECONDS was the `sessions` route, which awaited a full scan of every
    // machine, and it sat inside the panel's `Promise.all` — so nothing painted
    // at all, not even the version number, which arrives instantly.
    //
    // The scan is made genuinely slow here the way it was slow in the field: a
    // host whose SSH connection never completes. In the field that was a jump
    // host 700 ms away holding 81 rollouts; a server that accepts the TCP
    // connection and then says nothing reproduces the same stall portably, and
    // it fails fast enough for CI (one ConnectTimeout, not a hang). Volume alone
    // does NOT work: 1500 local rollouts scan in 70 ms, which is why this uses a
    // real stalled connection instead of many files.
    // Every accepted socket must be tracked: `server.close()` waits for open
    // connections, and this server's whole purpose is to hold one open forever.
    // Without this the scenario passes and then never exits.
    const sockets = new Set()
    const silent = net.createServer(socket => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      socket.on('error', () => {})
    })
    await new Promise(resolve => silent.listen(0, '127.0.0.1', resolve))
    try {
      // A key must exist, or the transport refuses before it ever dials (and a
      // refusal is instant, which would hide the very stall this proves). The
      // content never matters: the connection dies at the banner exchange.
      const keyFile = path.join(args.home, '.ssh', 'ci-slow.key')
      await fs.mkdir(path.dirname(keyFile), { recursive: true })
      await fs.writeFile(keyFile, 'not a real key\n', { mode: 0o600 })
      const sshConfig = path.join(args.home, '.ssh', 'config')
      await fs.writeFile(sshConfig, [
        'Host ci-slow',
        '  HostName 127.0.0.1',
        `  Port ${silent.address().port}`,
        '  User nobody',
        `  IdentityFile ${keyFile}`,
        '  IdentitiesOnly yes',
        '  ConnectTimeout 6',
        '',
      ].join('\n'))
      // `refresh`, not `force`: this route re-reads the SSH config on demand, and
      // the harness runs with HOME pointed at its own directory.
      const discovered = await rpc({ action: 'machines', refresh: true })
      assert((discovered.machines ?? []).some(machine => machine.id === 'ssh:ci-slow'),
        `the harness did not pick up the stalled host: ${JSON.stringify((discovered.machines ?? []).map(m => m.id))}`)

      // SSH hosts are opt-in, so the stalled host must be ticked before it is
      // ever dialled. The tick is what makes this scenario slow on purpose.
      await rpc({ action: 'setPreferences', scanMachines: { 'ssh:ci-slow': true } })

      // The first call of a cold process: no cache at all. It must still answer
      // immediately, because that is the call the panel makes while painting.
      const first = await timed(() => rpc({ action: 'sessions', wait: false }))
      assert(first.ms < 5000, `the panel's first sessions call blocked for ${first.ms} ms`)
      assert(first.value.dsh, 'the DSH side is missing from a partial snapshot')
      assert(Array.isArray(first.value.pending),
        `the snapshot must name the machines it is still waiting for: ${JSON.stringify(first.value.pending)}`)
      // Honesty is the contract: while a scan runs the snapshot says so and names
      // what it has not heard from; once it is done it claims nothing is pending.
      if (first.value.scanning) {
        assert(first.value.pending.length > 0,
          `a scanning snapshot named no pending machine: ${JSON.stringify(first.value)}`)
      } else {
        assert(first.value.pending.length === 0,
          `a finished snapshot still lists pending machines: ${JSON.stringify(first.value.pending)}`)
      }

      // Every other route the panel needs paints on its own, so a slow scan can
      // never hide them: this is what turns the loading text into a usable window.
      for (const action of ['status', 'machines', 'bindings', 'preferences']) {
        const call = await timed(() => rpc({ action }))
        assert(call.ms < 5000, `${action} blocked for ${call.ms} ms`)
      }

      // A forced refresh starts the scan and returns: a refresh button must not
      // freeze the window until the slowest machine answers.
      const refresh = await timed(() => rpc({ action: 'sessions', force: true, wait: false }))
      assert(refresh.ms < 5000, `a forced refresh blocked for ${refresh.ms} ms`)
      const during = await timed(() => rpc({ action: 'sessions', wait: false }))
      assert(during.ms < 5000, `polling during a scan blocked for ${during.ms} ms`)
      assert(during.value.scanning === true,
        `a scan in flight must be reported as scanning: ${JSON.stringify({ scanning: during.value.scanning })}`)
      assert(during.value.pending.includes('ssh:ci-slow'),
        `the machine being dialled is missing from pending: ${JSON.stringify(during.value.pending)}`)

      // Waiting is still available for callers that need a finished scan, and the
      // wait must terminate on its own: a stalled host gives up at its timeout.
      const settledCall = await timed(() => rpc({ action: 'sessions', force: true }))
      const settled = settledCall.value
      // The stall has to be real, or this test could never have caught the bug.
      // A green run on a machine where the answer was always going to be fast is
      // worse than a red one, so the cost is asserted, not assumed.
      assert(settledCall.ms > 1000,
        `the stalled host cost only ${settledCall.ms} ms: the scan was not slow enough to prove anything`)
      assert(first.ms * 5 < settledCall.ms,
        `the cold answer (${first.ms} ms) was not meaningfully faster than the scan it must not wait for (${settledCall.ms} ms)`)
      assert(settled.scanning === false,
        `a finished scan still reports scanning: ${JSON.stringify({ scanning: settled.scanning })}`)
      assert(Array.isArray(settled.pending) && settled.pending.length === 0,
        `a finished scan still lists pending machines: ${JSON.stringify(settled.pending)}`)
      assert(Array.isArray(settled.external?.local),
        `the finished scan lost its per-machine results: ${JSON.stringify(Object.keys(settled.external ?? {}))}`)

      log(`panel ok: cold ${first.ms} ms, refresh ${refresh.ms} ms, during ${during.ms} ms, stalled scan ${settledCall.ms} ms`)
      return { coldMs: first.ms, refreshMs: refresh.ms, duringMs: during.ms, scanMs: settledCall.ms }
    } finally {
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => silent.close(resolve))
    }
  },

  /**
   * The per-machine scan switch.
   *
   * `~/.ssh/config` is a list of every host ever configured, not a list of hosts
   * whose conversations the user wants to see. Scanning them all by default cost
   * 110 seconds on a real machine (one jump host alone needed 100) and filled the
   * panel with other people's sessions. So: SSH hosts are off until ticked, the
   * local machine is always on, and a switch that is off must say so instead of
   * looking like an empty machine.
   */
  async scan(args, rpc) {
    // Two hosts, one of which must never be dialled. The stand-in ssh logs every
    // call (set up in prepare), so "off" is proven by an empty log rather than
    // by a stopwatch.
    const marker = path.join(args.home, 'ssh-calls.log')
    await fs.mkdir(path.join(args.home, '.ssh'), { recursive: true })
    await fs.writeFile(path.join(args.home, '.ssh', 'config'), [
      'Host wanted',
      '  HostName 127.0.0.1',
      '  User tester',
      '  IdentityFile ~/.ssh/id_ed25519',
      '',
      'Host unwanted',
      '  HostName 127.0.0.2',
      '  User tester',
      '  IdentityFile ~/.ssh/id_ed25519',
      '',
    ].join('\n'))
    await fs.writeFile(path.join(args.home, '.ssh', 'id_ed25519'), 'NOT-A-REAL-KEY')

    const listed = await rpc({ action: 'machines', refresh: true })
    const ids = listed.machines.map(item => item.id)
    assert(ids.includes('ssh:wanted') && ids.includes('ssh:unwanted'),
      `the two hosts were not discovered: ${JSON.stringify(ids)}`)

    // Default: nothing is ticked, and only the local machine is scanned.
    const initial = await rpc({ action: 'preferences' })
    assert(initial.preferences?.scanMachines && Object.keys(initial.preferences.scanMachines).length === 0,
      `SSH hosts are scanned by default: ${JSON.stringify(initial.preferences?.scanMachines)}`)

    const cold = await rpc({ action: 'sessions', force: true })
    const coldMachines = Object.keys(cold.external ?? {})
    assert(!coldMachines.includes('ssh:wanted') && !coldMachines.includes('ssh:unwanted'),
      `an unticked host was scanned: ${JSON.stringify(coldMachines)}`)
    assert(coldMachines.includes('local'), `the local machine must always be scanned: ${JSON.stringify(coldMachines)}`)
    const coldCalls = await fs.readFile(marker, 'utf8').catch(() => '')
    assert(coldCalls === '', `an unticked host was dialled: ${JSON.stringify(coldCalls.slice(0, 300))}`)

    // Tick one host. It must be scanned, and the other must stay untouched.
    const on = await rpc({ action: 'setPreferences', scanMachines: { 'ssh:wanted': true } })
    assert(on.preferences?.scanMachines?.['ssh:wanted'] === true, `the switch did not stick: ${JSON.stringify(on)}`)
    assert(!on.preferences.scanMachines['ssh:unwanted'], `ticking one host also ticked the other: ${JSON.stringify(on.preferences.scanMachines)}`)

    const warm = await rpc({ action: 'sessions', force: true })
    const rows = warm.external?.['ssh:wanted'] ?? []
    assert(rows.some(row => /session\.jsonl$/.test(row.path)),
      `the ticked host was not scanned (rows ${rows.length}, errors ${JSON.stringify(warm.errors?.['ssh:wanted'] ?? [])})`)
    assert(!('ssh:unwanted' in (warm.external ?? {})),
      `the unticked host was scanned anyway: ${JSON.stringify(Object.keys(warm.external ?? {}))}`)
    const warmCalls = await fs.readFile(marker, 'utf8')
    assert(!/127\.0\.0\.2|unwanted/.test(warmCalls), `the unticked host was dialled: ${warmCalls.slice(0, 300)}`)

    // Unticking drops the rows it produced instead of leaving them on screen.
    const off = await rpc({ action: 'setPreferences', scanMachines: { 'ssh:wanted': false } })
    assert(!off.preferences?.scanMachines?.['ssh:wanted'], `the switch did not clear: ${JSON.stringify(off)}`)
    const afterOff = await rpc({ action: 'sessions', force: true })
    assert(!('ssh:wanted' in (afterOff.external ?? {})),
      `a switched-off host kept its rows: ${JSON.stringify(Object.keys(afterOff.external ?? {}))}`)

    // The stored file is what a restart reads, so it has to be right too.
    const stored = JSON.parse(await fs.readFile(path.join(args.home, 'conversation-sync', 'preferences.json'), 'utf8'))
    assert(stored.scanMachines && stored.scanMachines['ssh:wanted'] !== true,
      `the preferences file does not hold the switch: ${JSON.stringify(stored)}`)

    log(`scan ok: local scanned, ${ids.length - 1} ssh host(s) off, one ticked and scanned, then switched off`)
    return { machines: ids.length, scanned: rows.length }
  },

  async reimport(args, rpc) {
    const format = FORMATS[0]
    const { row, binding } = await importFile(rpc, args, format)
    const before = row.count
    // Syncing again with no new data must be a no-op, not a duplicate import.
    const again = await rpc({ action: 'sync', id: binding.id })
    const result = again.results?.[0] ?? again
    assert(!result.error, `second sync failed: ${JSON.stringify(result)}`)
    assert((result.imported ?? 0) === 0, `second sync re-imported ${result.imported} record(s)`)
    const listing = await rpc({ action: 'sessions', force: true })
    const updated = (listing.dsh ?? []).find(item => item.id === row.id)
    assert(updated, 'the imported session disappeared')
    assert(updated.count === before, `message count changed on a no-op sync: ${before} -> ${updated.count}`)
    log(`reimport ok: still ${updated.count} message(s)`)
    return { messages: updated.count, reimported: result.imported ?? 0 }
  },
}

/** A cheap content fingerprint of the fixture directory. */
async function fingerprint(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  const parts = []
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isFile()) continue
    const body = await fs.readFile(path.join(dir, entry.name))
    parts.push(`${entry.name}:${body.length}:${body.toString('base64').slice(0, 24)}`)
  }
  return parts.join('|')
}

async function main() {
  const argv = process.argv.slice(2)
  const index = argv.indexOf('--scenario')
  if (index < 0 || !argv[index + 1]) throw new Error('--scenario is required')
  const name = argv[index + 1]
  const args = parseCommonArgs(argv.filter((_, i) => i !== index && i !== index + 1), { requireFixtures: true })
  const scenario = scenarios[name]
  if (!scenario) throw new Error(`unknown scenario: ${name} (have ${Object.keys(scenarios).join(', ')})`)
  log(`scenario ${name}`)
  await scenarios.prepare?.[name]?.(args)
  // Fixtures are shared input. A scenario that writes into them would corrupt
  // later runs (and silently "fix" a failing assertion), so any change is a
  // failure rather than something to notice by eye in a diff.
  const before = await fingerprint(args.fixtures)
  const result = await withHarness(args, rpc => scenario(args, rpc))
  const after = await fingerprint(args.fixtures)
  assert(before === after, `the ${name} scenario modified the fixtures in ${args.fixtures}`)
  log(`OK ${name} ${JSON.stringify(result)}`)
}

main().catch(error => {
  console.error('[scenario] FAILED:', error.message)
  process.exit(1)
})
