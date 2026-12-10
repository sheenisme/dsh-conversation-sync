/**
 * Apply the reasoning repair across a thread's WHOLE lineage, not one file.
 *
 * A Codex thread is not one file. Measured on the reporting machine, the thread
 * the user is bound to had five rollout files:
 *
 *   2026/12/06/rollout-…-02a68af0-f096-4b7a-b8cb-8ecffa6a6708.jsonl          148 lines, 242310 B
 *   2026/12/10/rollout-…-02a68af0-…._01a25fe9-3fb1-7f00-8ade-f1cc177b0bba.jsonl   8 lines,  29196 B
 *   2026/12/10/rollout-…-02a68af0-…._01a25fe9-d454-7c33-b29e-d2d3f4583dfb.jsonl   8 lines,  29205 B
 *   2026/12/10/rollout-…-02a68af0-…._01a25fea-5283-7892-bf98-65494caceb1e.jsonl  14 lines, 131828 B
 *   2026/12/10/rollout-…-02a68af0-…._01a25fec-8be0-7303-9e29-db2f3d311acb.jsonl  92 lines, 395502 B  (current)
 *
 * Codex re-reads the lineage in order when it replays the conversation, so ONE
 * unreplayable row in the OLDEST segment poisons every later turn on an official
 * model just as effectively as one in the current file. Repairing only
 * `threads.rollout_path` therefore left the reported 400 in place while looking
 * completely successful — the file it edited had nothing wrong with it.
 *
 * Segments are found by name: Codex writes `rollout-<timestamp>-<threadId>.jsonl`
 * for the first one and `rollout-<timestamp>-<threadId>_<segmentId>.jsonl` for
 * every later one, all under `<home>/sessions/<Y>/<M>/<D>/`. So one `find` on the
 * thread id enumerates the whole lineage without this plugin having to know how
 * the tool stores it — no history table has a lineage column (checked: the
 * history DB holds only projection state, never a source path).
 */

import { stripUnverifiableReasoning } from './codex-reasoning-repair.js'

/** A thread id is a UUID; anything else must never reach the shell. */
const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The shell command that lists the segments of one thread.
 *
 * `-type f` and the `.jsonl` suffix keep the backup copies this plugin itself
 * leaves behind (`.probe-damage-*.bak`, `.bak`) out of the set — rewriting a
 * backup is pointless and rewriting it from a repaired original would destroy
 * the record of what the file looked like before.
 */
export function lineageFindScript(home, threadId) {
  // Quoted so a home directory with spaces still works; the id is validated
  // separately, so it cannot inject anything into this string.
  return `find '${home.replace(/'/g, "'\\''")}/sessions' -type f -name 'rollout-*${threadId}*.jsonl' 2>/dev/null`
}

/**
 * Repair every rollout file belonging to one thread.
 *
 * Read-modify-write per file, and only when a file actually needed a change:
 * a lineage with nothing wrong is left byte-identical and never rewritten, so
 * the common case costs one `find` and a few reads.
 *
 * A file that cannot be read or written is reported and skipped, never fatal.
 * The caller is mid-sync; one unreadable old segment must not turn a working
 * export into a failure.
 *
 * @returns {Promise<{files: number, dropped: number, repaired: string[]}>}
 */
export async function repairThreadLineage({ exec, home, threadId, transport, logger }) {
  const out = { files: 0, dropped: 0, repaired: [] }
  if (typeof exec !== 'function' || !home || !THREAD_ID.test(threadId ?? '')) return out
  if (typeof transport?.read !== 'function' || typeof transport?.write !== 'function') return out

  let listing
  try {
    listing = await exec(lineageFindScript(home, threadId))
  } catch (error) {
    logger?.debug?.(`[conversation-sync] lineage scan skipped: ${error?.message ?? error}`)
    return out
  }
  const paths = String(listing ?? '')
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  out.files = paths.length
  for (const file of paths) {
    let before
    try {
      before = String(await transport.read(file))
    } catch (error) {
      logger?.debug?.(`[conversation-sync] lineage read skipped (${file}): ${error?.message ?? error}`)
      continue
    }
    const result = stripUnverifiableReasoning(before)
    if (result.dropped === 0) continue
    try {
      await transport.write(file, result.content)
    } catch (error) {
      logger?.warn?.(`[conversation-sync] lineage repair could not rewrite ${file}: ${error?.message ?? error}`)
      continue
    }
    out.dropped += result.dropped
    out.repaired.push(file)
  }
  return out
}
