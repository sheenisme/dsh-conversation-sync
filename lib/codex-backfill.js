/**
 * Making an exported Codex rollout visible in the tool's own picker.
 *
 * Writing `~/.codex/sessions/<date>/rollout-*.jsonl` is only half of an export.
 * Codex's UI does not list files: `thread/list` is called with
 * `useStateDbOnly: true` (verified in the VS Code extension bundle, 11 call
 * sites), so the conversation picker is a query against `state_5.sqlite`'s
 * `threads` table and a rollout with no row there is invisible — the file sits
 * on disk, the tool shows nothing.
 *
 * Measured on the reporting machine (0.174.0-alpha.17, 28 rows / 27 rollouts):
 *
 *  - app-server start-up: no rows written.
 *  - `thread/list` WITH `useStateDbOnly: true` (what the editor sends): none.
 *  - `thread/list` WITHOUT it — the "scanning" listing this module used to
 *    send: one row on the very first run and none afterwards. That is a
 *    one-shot migration, not a per-call behaviour: the run that created the row
 *    also flipped `backfill_state` to `complete`, and every later scan finds it
 *    complete and derives nothing. So a scan can rescue the rollouts that
 *    existed before the upgrade and can never rescue a rollout exported after
 *    it — which is every rollout this plugin writes.
 *  - `thread/read {threadId}`: upserts the `threads` row, and NOTHING else.
 *    That is not enough. Measured directly (a rollout with one user and one
 *    assistant message, then counting `thread_history_1.sqlite`):
 *
 *      after start-up   turns=0 items=0
 *      after list       turns=0 items=0
 *      after read       turns=0 items=0   <- the row is there, the projection is not
 *      after resume     turns=1 items=2
 *
 *    A thread with a `threads` row and no projection rows opens as an EMPTY
 *    conversation: the picker lists it (so it looks fixed) and the transcript
 *    pane has no turns to show. The earlier version of this module stopped at
 *    `thread/read` and shipped exactly that.
 *  - **`thread/resume`: one row AND the projection.** It is the only call that
 *    writes `thread_turns` / `thread_items`, which is what the transcript pane
 *    reads. The projection is persistent — measured across two processes: the
 *    one that resumes, and a second that only reads afterwards (turns=1,
 *    items=2, still there after the first process was killed).
 *
 * So this module issues `thread/resume` for the freshly written rollout and
 * then confirms with the DB-only listing the editor itself uses: the listing is
 * the receipt, and a row that is missing there is a row the user will not see.
 *
 * Two details make `resume` safe here:
 *
 *  - It takes a writer lock, and the editor refuses to resume a thread that
 *    already has one (`already has an active writer`). That is not a hazard for
 *    a file we just wrote: nobody has opened it yet. If the editor did get
 *    there first, the thread is already visible and the failure is harmless.
 *  - A header that names no `model_provider` (see `native.js`, and it must not:
 *    a pinned provider breaks resume on a machine configured differently) makes
 *    `resume` fail with `modelProviderNotConfigured` unless the CALL supplies
 *    one. Measured: `{"threadId"}` -> -32600 `modelProviderNotConfigured`;
 *    `{"threadId","modelProvider":"custom"}` -> ok. So the script reads the
 *    target machine's own `model_provider` out of its `config.toml` and passes
 *    it, which keeps the rollout portable and the resume local.
 *
 * Everything goes through the tool's own binary over JSON-RPC on stdin — no
 * reimplementation of its schema, no writing into a live SQLite database from a
 * plugin. The row is therefore byte-for-byte what Codex would have written.
 *
 * Best effort by design: the rollout is already correct on disk when this runs,
 * so a missing binary or a busy database must not fail the sync.
 */

import path from 'node:path'
import { spawn } from 'node:child_process'
import { shellQuote } from './openssh.js'

/** How long the tool gets to start, answer, and write its row. */
export const BACKFILL_TIMEOUT_MS = 25000

/**
 * Locate the Codex binary for a shell without assuming where it lives.
 *
 * There are three realistic installs and they disagree: a CLI on `PATH`, the
 * VS Code extension's bundled binary (`~/.vscode/extensions/openai.chatgpt-*`),
 * and the same thing on a remote host (`~/.vscode-server/extensions/...`). The
 * extension's copy is the one that matters for the picker — it is the build the
 * UI itself runs — so it is preferred over `PATH`, which is often an older
 * release that writes a different schema.
 */
const BINARY_PROBE = [
  // `find`, not a glob: the remote hosts here run zsh, where an unmatched glob
  // is a hard error ("no matches found") that aborts the whole script before
  // `command -v codex` is ever reached. That is what made every export on the
  // reporting machine skip the picker refresh.
  'for d in "$HOME/.vscode-server/extensions" "$HOME/.vscode/extensions" "$HOME/.cursor-server/extensions" "$HOME/.cursor/extensions"; do',
  '  [ -d "$d" ] || continue;',
  '  b=$(find "$d" -maxdepth 4 -type f -name codex -path "*/openai.chatgpt-*/bin/*" 2>/dev/null | head -n 1)',
  '  [ -n "$b" ] && [ -x "$b" ] && { printf %s "$b"; exit 0; };',
  'done',
  'command -v codex 2>/dev/null || true',
].join('\n')

/**
 * The Codex home a rollout belongs to, or undefined when it is not in one.
 *
 * A rollout lives at `<home>/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl`. Only
 * files in that layout are scanned by Codex at all, so anything else cannot be
 * made visible by this helper and the caller should not pay for a probe.
 */
export function codexHomeOf(rolloutPath, { posix = false } = {}) {
  if (!rolloutPath) return undefined
  const sep = posix ? '/' : path.sep
  const parts = (posix ? path.posix.dirname(rolloutPath) : path.dirname(rolloutPath)).split(sep)
  // An archived rollout lives flat in `<home>/archived_sessions/`. It still
  // belongs to the same Codex home and is addressed by the same thread id, so
  // a binding created from the archived listing must be probed and backfilled
  // like any other. Without this it kept writing to the archived copy while
  // the live thread under `sessions/` never grew — and the editor, which reads
  // the live thread, showed the old conversation.
  if (parts[parts.length - 1] === 'archived_sessions') {
    const archivedHome = parts.slice(0, -1).join(sep)
    return archivedHome || undefined
  }
  const at = parts.lastIndexOf('sessions')
  if (at <= 0) return undefined
  // A date-shaped tail is what the scanner walks; a `sessions` directory
  // somewhere else in the tree is not a Codex home.
  const tail = parts.slice(at + 1)
  if (tail.length !== 3 || !tail.every(part => /^\d{2,4}$/.test(part))) return undefined
  // A `/sessions/...` at the filesystem root has no home above it.
  const home = parts.slice(0, at).join(sep)
  return home || undefined
}

/**
 * The script that makes Codex materialise the row for one rollout.
 *
 * Three details are load-bearing. The pipe has to stay open long enough for the
 * tool to answer and flush its database write: closing stdin right after the
 * request kills it mid-write (measured — the row never appeared, and the same
 * script with the sleeps writes it in five seconds). The pipeline has to be one
 * line, because a `{ ... }` group followed by a newline and a `|` is a shell
 * syntax error. And the tool's chatty stderr has to go somewhere other than the
 * caller's log, because it always prints sandbox and PATH warnings that are not
 * failures.
 *
 * The receipt is the DB-only listing the editor itself runs, not the exit
 * status: `thread/resume` can answer `ok` on a build that never writes the row,
 * and "the file is there but the picker is empty" is exactly the bug being
 * fixed. Matching is done on the JSON-RPC response of the listing rather than on
 * the whole stream, because event notifications from the resumed thread also
 * carry the id and would make every run look successful.
 */
function backfillScript(binary, threadId, rolloutPath) {
  const rpc = (id, method, params) => shellQuote(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
  const init = rpc(0, 'initialize', { clientInfo: { name: 'dsh-conversation-sync', version: '1' } })
  // Which provider to resume under, and why it is the TARGET MACHINE's and never
  // the file's own.
  //
  // The picker lists a thread only when `threads.model_provider` in
  // `state_5.sqlite` equals the provider the machine's `config.toml` has active.
  // Measured on one rollout, changing only that column:
  //
  //   row `custom` (machine active) -> listed, 30 rows
  //   row `openai`                  -> absent, 29 rows
  //   row `codex-deepseek` (defined in config, not active) -> absent
  //   row `nonexistent-xyz`         -> absent
  //
  // and with `config.toml` switched instead: active `codex-deepseek` + row
  // `codex-deepseek` -> listed; active `custom` + row `codex-deepseek` -> absent.
  // So `source`, `originator` and `threadSource` were never the filter; a
  // provider the machine does not have active is.
  //
  // The resume both writes that column (from the value passed here) and is
  // checked against the rollout's header:
  //
  //   header `openai`, resume `openai` -> ok, row `openai`, ABSENT on a `custom` machine
  //   header `openai`, resume `custom` -> -32600, row `custom`, listed
  //   header none,     resume `custom` -> ok, row `custom`, listed
  //
  // The middle line is why the header is rewritten below: the row would be right
  // but the thread would fail to open every time. With the header cleared, the
  // first and third cases collapse into the third.
  const provider = [
    'prov=$(sed -n \'s/^[[:space:]]*model_provider[[:space:]]*=[[:space:]]*"\\([^"]*\\)".*/\\1/p\' "$CODEX_HOME/config.toml" 2>/dev/null | head -n 1)',
    'prov=$(printf %s "$prov" | tr -cd "A-Za-z0-9._-")',
    '[ -n "$prov" ] || prov=openai',
  ].join('\n')
  // Files written before `codexWritesModelProvider()` returned false carry a
  // pinned provider, and that pin is exactly what hides them. Only line 1 is
  // touched, and only our own compact JSON shape can match, so a file this
  // module did not write is left alone.
  //
  // Written without `sed -i` on purpose. `-i` is not portable: BSD sed (macOS,
  // which is where a local export runs) requires an argument for it and reads
  // the next word as the backup suffix, so `sed -i '1s/…'` there treats the
  // script as the suffix and fails — silently, under the `|| true` this used to
  // have, leaving the pin in place and the conversation hidden. Rewriting
  // through a temp file and `cat` back also preserves the inode, which a `mv`
  // would not.
  const strip = [
    `rollout=${shellQuote(rolloutPath)}`,
    // Whitespace-tolerant on purpose, on BOTH sides of the comma. This module
    // writes compact JSON (`JSON.stringify`), but a file that reached the target
    // some other way — an older build, a hand-edited rollout, a tool that
    // pretty-prints — carries `, "model_provider": "openai"`. An exact-shape
    // match leaves the pin in place and the thread hidden while reporting
    // nothing wrong. Measured twice: first the space after the colon slipped
    // through, then the space after the comma did.
    'if [ -f "$rollout" ] && head -n 1 "$rollout" 2>/dev/null | grep -q \',[[:space:]]*"model_provider"[[:space:]]*:[[:space:]]*"\'; then',
    '  tmp="$rollout.dsh-tmp.$$"',
    '  if awk \'NR==1{sub(/,[[:space:]]*"model_provider"[[:space:]]*:[[:space:]]*"[^"]*"/,"")}1\' "$rollout" > "$tmp" 2>/dev/null; then',
    '    cat "$tmp" > "$rollout" && rm -f "$tmp" || rm -f "$tmp"',
    '  else rm -f "$tmp"; fi',
    'fi',
  ].join('\n')
  // The call that writes the PROJECTION, not just the row: `thread/read` leaves
  // `thread_turns`/`thread_items` empty and the conversation opens blank.
  const resume = [
    'resume=$(printf \'{"jsonrpc":"2.0","id":1,"method":"thread/resume","params":{"threadId":"%s","modelProvider":"%s"}}\' '
      + `${shellQuote(threadId)} "$prov")`,
  ].join('\n')
  // The call that creates the `threads` row for a rollout the tool has not seen
  // yet, and doubles as the projection probe. It takes NO entry in
  // `thread-writer-locks/` (measured on 0.174.0-alpha.17: neither
  // `thread/turns/list` nor `thread/list` nor `thread/read` ever appears there,
  // while `thread/resume` takes one and holds it until the process exits).
  //
  // Measured, on a rollout with no row: `thread/turns/list` creates the row with
  // `model_provider` already resolved, answers `{"data":[]}`, and the picker's
  // own `thread/list` sees the thread immediately afterwards. So ONE unlocked
  // call both makes the thread listable and tells us whether the transcript is
  // there.
  const probe = rpc(2, 'thread/turns/list', { threadId, limit: 200 })
  // The editor's own listing: the same query the picker makes. Sent AFTER the
  // probe, because before it the row does not exist and the receipt would say
  // `absent` for a thread that is about to be perfectly listable.
  const list = rpc(3, 'thread/list', { limit: 200, useStateDbOnly: true })
  const locate = binary ? `bin=${shellQuote(binary)}` : `bin=$(${BINARY_PROBE})`
  // `timeout` is coreutils, not POSIX: GNU/Linux has it, macOS does not before
  // very recent releases, so the guard is probed rather than assumed. Without
  // one the run still works — the `sleep`s bound it — it just cannot kill a
  // build that hangs, which is a skipped refresh rather than a failed export.
  const guard = 'guard=$(command -v timeout || command -v gtimeout || true)'
  const serve = '{ if [ -n "$guard" ]; then "$guard" 20 "$bin" app-server; else "$bin" app-server; fi; } 2>/dev/null'
  // Writer-lock preflight. Codex takes a per-thread `flock` in
  // `<home>/thread-writer-locks/<id>.lock` when a thread is opened, and holds
  // it for as long as that app-server (desktop / VS Code) is alive. Resuming a
  // thread that another instance already holds makes the UI refuse to open it
  // with "This is open in another app" (`writerConflict.title`). A non-blocking
  // `flock -n` probe tells us whether that is the case WITHOUT taking the lock
  // ourselves or disturbing the other instance: exit 1 means held, 0 means
  // free, and a missing lock file means nobody has opened the thread yet.
  // `flock` is Linux-only (there is none on macOS local exports), so the probe
  // degrades to "cannot tell, proceed" where the tool is unavailable — the
  // conflict only ever occurs on the Linux app-servers that do have it.
  // Placed BEFORE `strip` so a held thread's rollout is left byte-for-byte
  // untouched: if the editor already owns it, there is nothing to backfill.
  const lockCheck = [
    `lock="$CODEX_HOME/thread-writer-locks/${threadId}.lock"`,
    'if command -v flock >/dev/null 2>&1 && [ -f "$lock" ] && ! flock -n "$lock" true 2>/dev/null; then echo locked; exit 0; fi',
  ].join('\n')
  return [
    locate,
    'if [ -z "$bin" ]; then exit 4; fi',
    guard,
    lockCheck,
    provider,
    strip,
    resume,
    // Pass 1 — no lock is taken anywhere in here: create the row and ask
    // whether the projection is already there.
    `out=$({ printf '%s\\n' ${init}; sleep 1; printf '%s\\n' ${probe}; sleep 1; printf '%s\\n' ${list}; sleep 1; } | ${serve})`,
    `turns=$(printf '%s\\n' "$out" | grep '"id":2' | tail -n 1)`,
    // A non-empty `data` array is NOT proof the projection is current: Codex
    // only advances the projection when the thread is resumed or opened, so a
    // rollout we just appended to keeps answering with the OLD turns (measured
    // on 0.177.4: a rollout with four turns, probe answered one until resume
    // ran; the offset in thread_history_1.sqlite never moved). Compare the
    // number of turns the probe returned with the number of `task_started`
    // records on disk: fewer means stale, zero means empty, anything
    // unexpected means resume rather than risk a blank conversation.
    `expected=$(grep -o '"type"[[:space:]]*:[[:space:]]*"task_started"' "$rollout" 2>/dev/null | wc -l | tr -d ' ')`,
    `got=$(printf '%s\\n' "$turns" | grep -o '"rootTurnId"' | wc -l | tr -d ' ')`,
    'need=1',
    'if [ "${got:-0}" -gt 0 ] && [ "${got:-0}" -ge "${expected:-0}" ]; then need=0; fi',
    // Pass 2 — only for an empty projection. `thread/resume` is the only call
    // that writes `thread_turns`/`thread_items`, and the only one that takes
    // the per-thread writer lock; any editor resume of the same thread inside
    // that window dies with `thread-store conflict: … already has an active
    // writer`. Re-exporting a conversation the tool already opened is the
    // common case and now takes no lock at all. The pipe closes one second
    // after the request: measured on 0.174.0-alpha.17, resume plus 0.5 s
    // already leaves all 9 turns / 18 items written, so the old 4 s was pure
    // exposure.
    `if [ "$need" = 1 ]; then out2=$({ printf '%s\\n' ${init}; sleep 1; printf '%s\\n' "$resume"; sleep 1; } | ${serve}); if printf '%s\\n' "$out2" | grep -q 'already has an active writer'; then echo locked; exit 0; fi; fi`,
    // Only the listing's own response line, so a notification cannot pass for it.
    `line=$(printf '%s\\n' "$out" | grep '"id":3' | tail -n 1)`,
    `case "$line" in *${shellQuote(threadId)}*) echo listed ;; *) echo absent ;; esac`,
  ].join('\n')
}

/**
 * Ask the tool to scan its own rollout directory, which creates the `threads`
 * row that makes an exported conversation appear in its picker.
 *
 * @param exec  `(script, options) => Promise<string>`, the transport's shell.
 * @param rolloutPath  The file that was just written.
 * @returns `{ attempted, listed, reason }` — never throws.
 */
export async function triggerCodexBackfill({ exec, rolloutPath, posix = false, timeoutMs = BACKFILL_TIMEOUT_MS, logger } = {}) {
  if (typeof exec !== 'function') return { attempted: false, listed: false, reason: 'no shell on this transport' }
  const home = codexHomeOf(rolloutPath, { posix })
  if (!home) return { attempted: false, listed: false, reason: 'not a Codex sessions layout' }
  const binary = process.env.CONVERSATION_SYNC_CODEX_BIN
  // The row Codex derives is keyed by the id in the rollout FILENAME, which is
  // how the tool locates a rollout at all (a file whose name does not parse
  // answers "no rollout found for thread id").
  const threadId = path.basename(rolloutPath).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)?.[1]
  if (!threadId) return { attempted: false, listed: false, reason: 'rollout filename carries no thread id' }
  const script = [
    `CODEX_HOME=${shellQuote(home)}; export CODEX_HOME`,
    backfillScript(binary, threadId, rolloutPath),
  ].join('\n')
  try {
    const out = String(await exec(script, { timeoutMs })).trim()
    // `locked` is a deliberate, non-error outcome: the thread is already open
    // in another Codex instance, so pushing a resume would trigger the
    // "This is open in another app" writer conflict. The rollout bytes are
    // still correct on disk; the user is warned instead of a silent no-op.
    if (out === 'locked') return { attempted: true, listed: false, locked: true, reason: 'locked by another app' }
    return { attempted: true, listed: out.endsWith('listed'), locked: false, reason: out || 'scanned' }
  } catch (error) {
    // A missing binary (exit 4), an older build without `app-server`, or a
    // database the running editor holds exclusively: all of them leave a
    // correct rollout behind, so none of them is worth failing the sync over.
    logger?.warn?.(`[conversation-sync] Codex picker refresh skipped for ${rolloutPath}: ${error?.message ?? error}`)
    return { attempted: true, listed: false, locked: false, reason: error?.message ?? String(error) }
  }
}

/**
 * A shell runner for whatever transport is in hand.
 *
 * The system-ssh transport already has one (`_exec`); the local transport and
 * the ssh2 fallback do not, so a local sync runs `sh -c` itself. A transport
 * with no shell at all returns undefined, and the caller skips the refresh
 * rather than pretending it happened.
 */
export function shellExecFor(transport, { posix = false } = {}) {
  if (typeof transport?._exec === 'function') {
    // `_exec` hands back a Buffer; every caller here wants text.
    return async (script, options) => String(await transport._exec(script, options))
  }
  if (posix) return undefined
  return (script, { timeoutMs = BACKFILL_TIMEOUT_MS } = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn('sh', ['-c', script], { stdio: ['ignore', 'pipe', 'pipe'] })
      const out = []
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill('SIGKILL')
        reject(Object.assign(new Error(`Codex refresh timed out after ${timeoutMs}ms`), { code: 'ETIMEDOUT' }))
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
        // Exit 4 is the documented "no binary here", not a failure worth a
        // message of its own; every other status is passed on to the caller.
        if (code === 0 || code === 4) resolve(Buffer.concat(out).toString('utf8'))
        else reject(Object.assign(new Error(`Codex refresh exited ${code}`), { code: 'EFAILED' }))
      })
    })
}
