// The DSH session listing cache, on disk.
//
// Listing the DSH side means opening every session log to derive its title,
// message count and preview. On a profile with hundreds of sessions that took
// minutes and blocked the `sessions` route on every panel poll. The listing is
// now built incrementally in the background and this file keeps the finished
// rows between restarts, keyed by a cheap snapshot fingerprint (revision or
// size). A log that did not change is never read again.

import fs from 'node:fs/promises'
import path from 'node:path'
import { mkdirp } from './mkdir.js'

export const DSH_LIST_CACHE_VERSION = 1

export function emptyDshListCache() {
  return { version: DSH_LIST_CACHE_VERSION, entries: {} }
}

export async function readDshListCache(file, { logger } = {}) {
  try {
    const text = await fs.readFile(file, 'utf8')
    const parsed = JSON.parse(text)
    if (parsed?.version !== DSH_LIST_CACHE_VERSION) return emptyDshListCache()
    const entries = {}
    for (const [id, entry] of Object.entries(parsed.entries ?? {})) {
      if (!entry || typeof entry.fingerprint !== 'string' || !entry.row || typeof entry.row !== 'object') continue
      entries[id] = { fingerprint: entry.fingerprint, row: entry.row }
    }
    return { version: DSH_LIST_CACHE_VERSION, entries }
  } catch (error) {
    if (error?.code !== 'ENOENT') logger?.debug?.(`[conversation-sync] DSH listing cache unreadable: ${error?.message ?? error}`)
    return emptyDshListCache()
  }
}

export async function writeDshListCache(file, cache, { logger } = {}) {
  try {
    await mkdirp(path.dirname(file))
    const body = JSON.stringify({ version: DSH_LIST_CACHE_VERSION, entries: cache?.entries ?? {} })
    const temporary = `${file}.${process.pid}.tmp`
    await fs.writeFile(temporary, `${body}\n`, 'utf8')
    await fs.rename(temporary, file)
    return true
  } catch (error) {
    logger?.debug?.(`[conversation-sync] DSH listing cache not written: ${error?.message ?? error}`)
    return false
  }
}
