/**
 * Making an exported Codex rollout visible in the tool's own picker.
 *
 * Writing `~/.codex/sessions/<date>/rollout-*.jsonl` is only half of an export.
 * Codex's UI does not list files: `thread/list` is called with
 * `useStateDbOnly: true` (verified in the VS Code extension bundle, 11 call
 * sites), so the conversation picker is a query against `state_5.sqlite`'s
 * `threads` table and a rollout with no row there is invisible — the file sits
 * on disk, the tool shows nothing. Measured on the machine this was reported
 * against: 16 rollout files, 16 `threads` rows, and only the 4 rows the user
 * had actually opened were ever listed for them.
 *
 * Codex fills that row in from the rollout in exactly two places, both of which
 * the user has to reach first: the *scanning* `thread/list` (the one without
 * `useStateDbOnly`) and `thread/resume`. Neither the app-server start-up nor the
 * database-only listing backfills anything (measured: 0 rows after start-up and
 * 0 after a DB-only list, 1 row after a scanning list). So a freshly exported
 * rollout is a dead end for the UI until something performs a scan.
 *
 * This module performs that scan. It is the tool's own binary — no
 * reimplementation of its schema, no writing into a live SQLite database from a
 * plugin — driven over JSON-RPC on stdin, which is the interface the tool
 * documents for embedding. The row it creates is therefore byte-for-byte what
 * Codex would have written itself, including the title, preview and history
 * mode derived from the rollout.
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
 * The script that makes Codex scan its own rollout directory.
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
 * The answer is read back from the listing rather than from the exit status: a
 * scan can succeed while the row is still missing (an older build, a rollout
 * Codex refused to parse), and that difference is what the caller reports.
 */
function scanScript(binary, threadId) {
  const init = JSON.stringify({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: { clientInfo: { name: 'dsh-conversation-sync', version: '1' } },
  })
  const list = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'thread/list', params: { limit: 200 } })
  const locate = binary ? `bin=${shellQuote(binary)}` : `bin=$(${BINARY_PROBE})`
  // The heredoc keeps the payload out of `ps` output on a shared host, and the
  // `timeout` guards against a build that starts but never exits.
  return [
    locate,
    'if [ -z "$bin" ]; then exit 4; fi',
    `out=$({ printf '%s\\n' ${shellQuote(init)}; sleep 1; printf '%s\\n' ${shellQuote(list)}; sleep 4; } | timeout 20 "$bin" app-server 2>/dev/null)`,
    // The listing is the receipt: it contains the row the scan just derived.
    `case "$out" in *${shellQuote(threadId)}*) echo listed ;; *) echo absent ;; esac`,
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
    scanScript(binary, threadId),
  ].join('\n')
  try {
    const out = String(await exec(script, { timeoutMs })).trim()
    return { attempted: true, listed: out.endsWith('listed'), reason: out || 'scanned' }
  } catch (error) {
    // A missing binary (exit 4), an older build without `app-server`, or a
    // database the running editor holds exclusively: all of them leave a
    // correct rollout behind, so none of them is worth failing the sync over.
    logger?.warn?.(`[conversation-sync] Codex picker refresh skipped for ${rolloutPath}: ${error?.message ?? error}`)
    return { attempted: true, listed: false, reason: error?.message ?? String(error) }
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
