/**
 * Where Codex actually keeps a thread's rollout, and whether a write reached it.
 *
 * A Codex thread is NOT a file: `state_5.sqlite`'s `threads` table holds the
 * rollout path Codex will read, and the tool MOVES that pointer every time it
 * resumes a conversation — it appends a new `<session>-<turn>.jsonl` and updates
 * `rollout_path` to it. Measured on the reporting machine, one thread id had
 * five rollout files while only the newest was referenced:
 *
 *   2026/12/06/rollout-…-02a68af0….jsonl                       242310 B  (stale)
 *   2026/12/10/rollout-…-02a68af0…_01a25fe9-3fb1-….jsonl        29196 B  (stale)
 *   2026/12/10/rollout-…-02a68af0…_01a25fe9-d454-….jsonl        29205 B  (stale)
 *   2026/12/10/rollout-…-02a68af0…_01a25fea-5283-….jsonl       131828 B  (stale)
 *   2026/12/10/rollout-…-02a68af0…_01a25fec-8be0-….jsonl       394780 B  <- threads.rollout_path
 *
 * An export bound to the FIRST of those keeps appending to a file the tool no
 * longer reads. The sync reports success — the bytes really were written — and
 * the conversation in the editor never changes. That was the reported bug, and
 * it cannot be fixed by writing more carefully: the writer has to ask the tool
 * where the thread lives NOW.
 *
 * `thread/read` answers exactly that. Its `result.thread.path` is the same
 * `threads.rollout_path` the picker and the transcript pane use, so it is the
 * authoritative answer and it needs nothing but the binary we already locate
 * (`lib/codex-backfill.js`). `thread/turns/list` then answers how much of that
 * file the tool can actually see: it pages the projection, and a write that
 * landed shows up as more turns/items than before.
 *
 * Both calls are read-only and take no writer lock, so they are safe to run
 * while the editor is open — which is the only time this matters.
 */

import { spawn } from 'node:child_process'
import { shellQuote } from './openssh.js'

/** How long one probe may take: start, initialize, two reads, exit. */
export const THREAD_PROBE_TIMEOUT_MS = 25000

/**
 * The script that prints one JSON line describing a thread.
 *
 * Same shape as the backfill script on purpose (initialize → request → request),
 * for the same two reasons measured there: stdin must stay open long enough for
 * the tool to answer, and the pipeline must be a single line or the shell parses
 * `}` + newline + `|` as a syntax error. stderr is dropped because the binary
 * always prints sandbox/PATH warnings that are not failures.
 *
 * The id of each response is matched by its own JSON-RPC `id`, never by a
 * substring: `thread/turns/list` also emits notifications that carry the same
 * thread id, and a substring match would report a turn count that was never
 * sent.
 */
function probeScript(binary, threadId) {
  const rpc = (id, method, params) => shellQuote(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  const init = rpc(0, 'initialize', { clientInfo: { name: 'dsh-conversation-sync', version: '1' } })
  const read = rpc(1, 'thread/read', { threadId })
  const turns = rpc(2, 'thread/turns/list', { threadId, limit: 500 })
  const locate = binary ? `bin=${shellQuote(binary)}` : `bin=$(${BINARY_PROBE})`
  const guard = 'guard=$(command -v timeout || command -v gtimeout || true)'
  const serve = '{ if [ -n "$guard" ]; then "$guard" 20 "$bin" app-server; else "$bin" app-server; fi; } 2>/dev/null'
  return [
    locate,
    'if [ -z "$bin" ]; then exit 4; fi',
    guard,
    `out=$({ printf '%s\\n' ${init}; sleep 1; printf '%s\\n' ${read}; sleep 1; printf '%s\\n' ${turns}; sleep 1; } | ${serve})`,
    `printf '%s\\n' "$out" | grep '"id":1' | tail -n 1`,
    `printf '%s\\n' "$out" | grep '"id":2' | tail -n 1`,
  ].join('\n')
}

/**
 * The binary probe, duplicated from `codex-backfill.js` rather than imported.
 *
 * The two modules must be able to run on their own — a probe-only caller (the
 * settings panel measuring a binding) should not pull in the writer — and the
 * snippet is six lines of shell with a comment about zsh globs that belongs
 * where it is explained.
 */
const BINARY_PROBE = [
  'for d in "$HOME/.vscode-server/extensions" "$HOME/.vscode/extensions" "$HOME/.cursor-server/extensions" "$HOME/.cursor/extensions"; do',
  '  [ -d "$d" ] || continue;',
  '  b=$(find "$d" -maxdepth 4 -type f -name codex -path "*/openai.chatgpt-*/bin/*" 2>/dev/null | head -n 1)',
  '  [ -n "$b" ] && [ -x "$b" ] && { printf %s "$b"; exit 0; };',
  'done',
  'command -v codex 2>/dev/null || true',
].join('\n')

/** The first `${threadId}.jsonl` in a path, which is how Codex names a rollout. */
export function threadIdOfPath(rolloutPath) {
  return path_basename(rolloutPath).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1]
}

function path_basename(value) {
  const parts = String(value ?? '').split(/[\\/]/)
  return parts[parts.length - 1] ?? ''
}

/**
 * Read a thread's authoritative location and visible size.
 *
 * @param exec  `(script, options) => Promise<string>` — the transport's shell.
 * @param home  The `CODEX_HOME` the rollout belongs to.
 * @param threadId  The UUID in the rollout's filename.
 * @returns `{ ok, path, historyMode, turns, items, source, originator, cliVersion, reason }`.
 *          Never throws: a probe failure is reported, not raised, because the
 *          caller's write is already correct on disk when this runs.
 */
export async function queryCodexThread({ exec, home, threadId, binary, timeoutMs = THREAD_PROBE_TIMEOUT_MS } = {}) {
  const fail = reason => ({ ok: false, reason })
  if (typeof exec !== 'function') return fail('no shell on this transport')
  if (!home) return fail('no Codex home')
  if (!threadId) return fail('no thread id')
  const script = [`CODEX_HOME=${shellQuote(home)}; export CODEX_HOME`, probeScript(binary, threadId)].join('\n')
  try {
    const out = String(await exec(script, { timeoutMs }))
    const lines = out.split('\n').filter(line => line.trim())
    const read = parseRpc(lines, 1)
    const turns = parseRpc(lines, 2)
    // A thread the tool has never opened has no row at all; `thread/read`
    // answers with an error rather than an empty object, and both mean the same
    // thing to a caller: nothing is there yet.
    if (!read) return { ok: false, reason: 'thread not known to the tool', missing: true }
    const thread = read?.result?.thread ?? {}
    const data = turns?.result?.data
    return {
      ok: true,
      path: typeof thread.path === 'string' ? thread.path : undefined,
      historyMode: thread.historyMode,
      source: thread.source,
      originator: thread.originator,
      cliVersion: thread.cliVersion,
      modelProvider: thread.modelProvider,
      // `data` is the page the tool WOULD render — rehydrated from the rollout,
      // not just the stored rows (`thread/turns/list` merges both: a 13-row
      // projection answered with 22 turns), so it is a fair measure of "can the
      // user see this".
      turns: Array.isArray(data) ? data.length : undefined,
      items: Array.isArray(data)
        ? data.reduce((total, turn) => total + (Array.isArray(turn?.items) ? turn.items.length : 0), 0)
        : undefined,
      reason: 'ok',
    }
  } catch (error) {
    return fail(error?.message ?? String(error))
  }
}

/** The response line with this JSON-RPC id, or undefined. */
function parseRpc(lines, id) {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (!line.startsWith('{')) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed?.id === id) return parsed
    } catch {
      // A truncated notification is not the response we are looking for.
    }
  }
  return undefined
}

/**
 * Whether a write is visible yet, and what to say when it is not.
 *
 * Three outcomes, and the difference between them is the whole point:
 *
 *   * `confirmed: true,  visible: true`   — the tool shows more than before.
 *   * `confirmed: true,  visible: false`  — it was asked twice and did not
 *                                           change. THIS is worth a warning.
 *   * `confirmed: false`                  — it could not be asked before the
 *                                           write (an older binary, a thread
 *                                           the tool had never opened, a
 *                                           timeout). Nothing may be claimed
 *                                           either way, and warning here would
 *                                           be noise dressed up as a check.
 *
 * Deliberately compares against the size BEFORE the write instead of asserting
 * a particular number: a thread the editor is also appending to grows on its
 * own, and that is not our success to claim. What matters is that our content
 * is in the part the tool can see — so a `before` that equals `after` after we
 * appended bytes is the failure worth reporting.
 */
export function describeVisibility({ before, after } = {}) {
  if (!after?.ok) {
    return { visible: false, confirmed: false, reason: after?.reason ?? 'not probed' }
  }
  // No usable baseline: the pre-write probe failed or never ran. "It grew from
  // nothing" is not an observation, it is an assumption.
  if (!before?.ok || !Number.isFinite(before.turns) && !Number.isFinite(before.items)) {
    return {
      visible: false,
      confirmed: false,
      turns: after.turns,
      items: after.items,
      reason: before?.ok === false
        ? `could not be compared: the thread could not be read before the write (${before.reason})`
        : 'could not be compared: nothing was measured before the write',
    }
  }
  const grew = (after.turns ?? 0) > (before.turns ?? 0) || (after.items ?? 0) > (before.items ?? 0)
  return {
    visible: grew,
    confirmed: true,
    turns: after.turns,
    items: after.items,
    reason: grew ? 'ok' : 'the tool still shows the same conversation after the write',
  }
}

/** A shell runner for whatever transport is in hand, mirroring `shellExecFor`. */
export function shellExecForProbe(transport, { posix = false } = {}) {
  if (typeof transport?._exec === 'function') {
    return async (script, options) => String(await transport._exec(script, options))
  }
  if (posix) return undefined
  return (script, { timeoutMs = THREAD_PROBE_TIMEOUT_MS } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn('sh', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'] })
      const out = []
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGKILL')
        reject(Object.assign(new Error(`Codex thread probe timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }))
      }, timeoutMs)
      child.stdout.on('data', chunk => out.push(chunk))
      child.stderr.on('data', () => {})
      child.on('error', error => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(error)
      })
      child.on('close', code => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (code === 0 || code === 4) resolve(Buffer.concat(out).toString('utf8'))
        else reject(Object.assign(new Error(`Codex thread probe exited ${code}`), { code: 'EFAILED' }))
      })
    })
}
