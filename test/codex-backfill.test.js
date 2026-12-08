import test from 'node:test'
import assert from 'node:assert/strict'
import { codexHomeOf, triggerCodexBackfill, shellExecFor, BACKFILL_TIMEOUT_MS } from '../lib/codex-backfill.js'

const ROLLOUT = '/home/dev/.codex/sessions/2026/12/06/rollout-2026-12-06T18-00-00-01a33333-1111-7ccc-8ddd-eeeeffff0009.jsonl'

/** A fake shell that records what it was asked to run. */
const recorder = (result = 'listed') => {
  const calls = []
  const exec = async (script, options) => {
    calls.push({ script, options })
    if (result instanceof Error) throw result
    return Buffer.from(result)
  }
  exec.calls = calls
  return exec
}

test('codexHomeOf(): finds the home a rollout belongs to, both separators', () => {
  // The scan Codex performs walks `<home>/sessions/<Y>/<M>/<D>`, so the home is
  // everything above `sessions` - and a directory that merely happens to be
  // called `sessions` somewhere else must not be mistaken for one.
  assert.equal(codexHomeOf(ROLLOUT, { posix: true }), '/home/dev/.codex')
  assert.equal(codexHomeOf('/Users/me/.codex/sessions/2026/12/06/rollout-x.jsonl'), '/Users/me/.codex')
  assert.equal(codexHomeOf('/sessions/2026/12/06/rollout-x.jsonl', { posix: true }), undefined, 'no home above the root')
  assert.equal(codexHomeOf('/home/dev/.codex/sessions/2026/12/rollout-x.jsonl', { posix: true }), undefined, 'not a date tail')
  assert.equal(codexHomeOf('/home/dev/.codex/archived_sessions/rollout-x.jsonl', { posix: true }), undefined, 'not the sessions tree')
  assert.equal(codexHomeOf('/home/dev/.codex/sessions/2026/12/06/deep/nested/rollout.jsonl', { posix: true }), undefined)
  assert.equal(codexHomeOf('', { posix: true }), undefined)
  assert.equal(codexHomeOf(undefined), undefined)
})

test('triggerCodexBackfill(): reads the rollout so Codex materialises its row', async () => {
  const exec = recorder()
  const result = await triggerCodexBackfill({ exec, rolloutPath: ROLLOUT, posix: true })
  assert.deepEqual(result, { attempted: true, listed: true, reason: 'listed' })
  assert.equal(exec.calls.length, 1)
  const { script, options } = exec.calls[0]
  assert.equal(options.timeoutMs, BACKFILL_TIMEOUT_MS)
  // The home comes from the rollout, and it is EXPORTED: `codex app-server`
  // reads CODEX_HOME, not the shell variable we happen to have set.
  assert.match(script, /CODEX_HOME='\/home\/dev\/\.codex'; export CODEX_HOME/)
  assert.match(script, /"method":"initialize"/)
  // `thread/read` is the call that upserts the `threads` row without taking a
  // writer lock. Measured against 0.174.0-alpha.17: 0 rows from start-up, 0
  // from a scanning `thread/list`, 1 from `thread/read` — while `thread/resume`
  // also writes one but refuses with "already has an active writer" whenever
  // the editor holds the thread, so it cannot be the mechanism.
  assert.match(script, /"method":"thread\/read","params":\{"threadId":"01a33333-1111-7ccc-8ddd-eeeeffff0009"\}/)
  assert.doesNotMatch(script, /thread\/resume/, 'resume would fight the editor for the writer lock')
  // The receipt is the listing the picker itself runs, so `useStateDbOnly` must
  // be there: a row that only shows up in a scanning listing is still invisible.
  assert.match(script, /"method":"thread\/list","params":\{"limit":200,"useStateDbOnly":true\}/)
  // Matching the listing's own response line, not the whole stream: thread
  // notifications carry the id too and would make every run look successful.
  assert.match(script, /grep '"id":2'/)
  // The pipe has to stay open for the write to land: closing stdin right after
  // the request kills the process mid-write (measured - the row never appears).
  assert.match(script, /sleep 1/)
  assert.match(script, /sleep 3/)
  assert.match(script, /sleep 4/)
})

test('triggerCodexBackfill(): a listing that omits the thread is not a success', async () => {
  // A build that answers `thread/read` but never writes the row must be
  // reported as absent, not as "the picker was refreshed".
  const result = await triggerCodexBackfill({
    exec: recorder('absent'),
    rolloutPath: ROLLOUT,
    posix: true,
  })
  assert.equal(result.attempted, true)
  assert.equal(result.listed, false)
})

test('triggerCodexBackfill(): prefers the editor\'s own binary over PATH', async () => {
  const exec = recorder()
  await triggerCodexBackfill({ exec, rolloutPath: ROLLOUT, posix: true })
  const { script } = exec.calls[0]
  // The extension bundles the build its UI runs; a CLI on PATH is often older
  // and writes a different schema, so the extension copies are searched first.
  assert.ok(script.indexOf('.vscode-server/extensions') < script.indexOf('command -v codex'))
  // `find`, not a glob: the hosts this runs on use zsh, where an unmatched glob
  // aborts the whole script with "no matches found" before `command -v codex`
  // is reached — that is what made every export skip the picker refresh.
  assert.match(script, /find "\$d" -maxdepth 4 -type f -name codex -path "\*\/openai\.chatgpt-\*\/bin\/\*"/)
  assert.doesNotMatch(script, /"\$d"\/openai\.chatgpt-\*/, 'no bare glob that zsh would abort on')
})

test('triggerCodexBackfill(): a non-Codex path costs nothing', async () => {
  const exec = recorder()
  const result = await triggerCodexBackfill({ exec, rolloutPath: '/home/dev/.claude/projects/p/sess.jsonl', posix: true })
  assert.equal(result.attempted, false)
  assert.equal(result.listed, false)
  assert.equal(exec.calls.length, 0, 'no shell for a file Codex would never scan')
})

test('triggerCodexBackfill(): a failure is reported, never thrown', async () => {
  // The rollout is already correct on disk when this runs. A missing binary, an
  // older build without `app-server`, or a database the running editor holds
  // exclusively must not turn a good export into a failed sync.
  const warnings = []
  const result = await triggerCodexBackfill({
    exec: recorder(Object.assign(new Error('no codex binary'), { code: 'EFAILED' })),
    rolloutPath: ROLLOUT,
    posix: true,
    logger: { warn: message => warnings.push(message) },
  })
  assert.equal(result.attempted, true)
  assert.equal(result.listed, false)
  assert.match(result.reason, /no codex binary/)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /picker refresh skipped/)
})

test('triggerCodexBackfill(): a transport with no shell is skipped, not faked', async () => {
  const result = await triggerCodexBackfill({ exec: undefined, rolloutPath: ROLLOUT, posix: true })
  assert.deepEqual(result, { attempted: false, listed: false, reason: 'no shell on this transport' })
})

test('shellExecFor(): uses the transport shell when it has one', async () => {
  const seen = []
  const transport = { async _exec(script, options) { seen.push({ script, options }); return Buffer.from('ok') } }
  const exec = shellExecFor(transport)
  const out = await exec('echo hi', { timeoutMs: 1234 })
  assert.equal(out, 'ok')
  assert.deepEqual(seen, [{ script: 'echo hi', options: { timeoutMs: 1234 } }])
})

test('shellExecFor(): a remote transport without a shell yields nothing', () => {
  // LocalTransport and SshTransport have no exec at all, and running a local
  // `sh -c` against a REMOTE path would scan the wrong machine's home - worse
  // than skipping.
  assert.equal(shellExecFor({ kind: 'ssh' }, { posix: true }), undefined)
})

test('shellExecFor(): a local transport runs the script itself', async () => {
  const exec = shellExecFor({ kind: 'local' })
  assert.equal(typeof exec, 'function')
  const out = await exec('printf %s local-ok')
  assert.equal(out, 'local-ok')
})
