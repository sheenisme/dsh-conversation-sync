// The scan cache, on disk.
//
// A scan is expensive: on a machine with a dozen SSH hosts it is a minute of
// round trips, and one jump host alone measured 70–106 seconds. The cache that
// holds its result used to be a plain in-memory object, which made the whole
// thing a session: the panel opened, the scan ran, the panel closed, the result
// vanished. Reopening it started from nothing and the user watched the same
// minute of scanning again — the reported "it only scans while I am looking at
// it" behaviour, which was literally true.
//
// So the result is written to disk as well. Three consequences, all of them the
// point:
//
//   * Opening the panel paints the last known state immediately; the rescan
//     that follows only ever corrects it.
//   * A plugin restart (an upgrade, a reload) no longer forgets which machines
//     answered and which failed.
//   * The 30-second timer keeps refreshing while nobody is looking, so a scan
//     that finishes at 3 a.m. is already there in the morning.
//
// What is NOT written: the DSH half. That side is local, costs milliseconds,
// and is re-read on every listing anyway — persisting it would put a stale copy
// of a conversation on screen instead of the live one.

import fs from 'node:fs/promises'
import path from 'node:path'
import { mkdirp } from './mkdir.js'

/** Bumped when the on-disk shape changes; an older file is simply ignored. */
export const SCAN_CACHE_VERSION = 1

/**
 * A cache older than this is still shown, but it is labelled.
 *
 * The user asked for a daily refresh by default; this constant is the line
 * between "recent enough to trust" and "here, but treat it as history". It is
 * not a deletion policy — a stale cache is still better than a cold start.
 */
export const SCAN_CACHE_STALE_MS = 24 * 60 * 60 * 1000

/**
 * Read the persisted scan cache.
 *
 * A missing, corrupt or version-mismatched file is not an error: the caller
 * gets `null` and does a normal cold scan. The file lives in the plugin's own
 * data directory, which a user may well have deleted, and failing a scan over
 * that would be absurd.
 *
 * @returns `{ at, byMachine, errors }` or null.
 */
export async function readScanCache(file, { logger } = {}) {
  try {
    const text = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(text)
    if (parsed?.version !== SCAN_CACHE_VERSION) return null
    if (!Number.isFinite(parsed?.at) || parsed.at <= 0) return null
    const byMachine = {}
    for (const [id, sessions] of Object.entries(parsed.byMachine ?? {})) {
      if (Array.isArray(sessions)) byMachine[id] = sessions
    }
    const errors = {}
    for (const [id, list] of Object.entries(parsed.errors ?? {})) {
      if (Array.isArray(list)) errors[id] = list.map(String)
    }
    return { at: parsed.at, byMachine, errors }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      logger?.debug?.(`[conversation-sync] scan cache unreadable: ${error?.message ?? error}`)
    }
    return null
  }
}

/**
 * Write the scan cache.
 *
 * Written through a temporary file and renamed, because the panel and the
 * 30-second timer can both trigger this and a half-written JSON file would be
 * discarded on the next read (see above) — silently losing exactly the cache
 * that exists to avoid a cold scan.
 *
 * Failures are swallowed on purpose: this is an optimisation. A read-only data
 * directory must not stop the plugin from scanning in memory.
 */
export async function writeScanCache(file, cache, { logger } = {}) {
  try {
    await mkdirp(path.dirname(file))
    const body = JSON.stringify({
      version: SCAN_CACHE_VERSION,
      at: cache.at,
      byMachine: cache.byMachine,
      errors: cache.errors,
    })
    const temporary = `${file}.${process.pid}.tmp`
    await fs.writeFile(temporary, `${body}\n`, 'utf8')
    await fs.rename(temporary, file)
    return true
  } catch (error) {
    logger?.debug?.(`[conversation-sync] scan cache not written: ${error?.message ?? error}`)
    return false
  }
}

/**
 * Is this cache old enough that the panel should say so?
 *
 * Returns the age in milliseconds alongside the verdict so the sentence can
 * name the actual age ("last scanned 2 days ago") instead of a vague "stale".
 */
export function describeCacheAge(at, now = Date.now()) {
  if (!Number.isFinite(at) || at <= 0) return { ageMs: null, stale: true, known: false }
  const ageMs = Math.max(0, now - at)
  return { ageMs, stale: ageMs > SCAN_CACHE_STALE_MS, known: true }
}
