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
  assert.equal(codexHomeOf('/home/dev/.codex/archived_sessions/rollout-x.jsonl', { posix: true }), '/home/dev/.codex', 'an archived rollout belongs to the same home')
  assert.equal(codexHomeOf('/archived_sessions/rollout-x.jsonl', { posix: true }), undefined, 'no home above the root')
  assert.equal(codexHomeOf('/home/dev/.codex/sessions/2026/12/06/deep/nested/rollout.jsonl', { posix: true }), undefined)
  assert.equal(codexHomeOf('', { posix: true }), undefined)
  assert.equal(codexHomeOf(undefined), undefined)
})

test('triggerCodexBackfill(): resumes the rollout so Codex materialises its projection', async () => {
  const exec = recorder()
  const result = await triggerCodexBackfill({ exec, rolloutPath: ROLLOUT, posix: true })
  assert.deepEqual(result, { attempted: true, listed: true, locked: false, reason: 'listed' })
  assert.equal(exec.calls.length, 1)
  const { script, options } = exec.calls[0]
  assert.equal(options.timeoutMs, BACKFILL_TIMEOUT_MS)
  // The home comes from the rollout, and it is EXPORTED: `codex app-server`
  // reads CODEX_HOME, not the shell variable we happen to have set.
  assert.match(script, /CODEX_HOME='\/home\/dev\/\.codex'; export CODEX_HOME/)
  assert.match(script, /"method":"initialize"/)
  // `thread/resume` is the ONLY call that writes the projection. Measured on
  // 0.174.0-alpha.17 against one user + one assistant message, counting
  // `thread_history_1.sqlite` after each call: start-up 0/0, list 0/0,
  // `thread/read` 0/0, `thread/resume` 1 turn / 2 items. A `threads` row with
  // no projection rows opens as an EMPTY conversation — the picker lists it and
  // the transcript pane shows nothing, which is the exact bug this fixes.
  assert.match(script, /"method":"thread\/resume"/, 'resume is what builds the projection')
  // The id travels as the printf argument, so the literal appears after the
  // template rather than inside it.
  assert.match(script, /'01a33333-1111-7ccc-8ddd-eeeeffff0009'/, 'resumes the thread named by the rollout filename')
  assert.doesNotMatch(script, /thread\/read/, 'read writes the row but never the projection')
  // The receipt is the listing the picker itself runs, so `useStateDbOnly` must
  // be there: a row that only shows up in a scanning listing is still invisible.
  assert.match(script, /"method":"thread\/list","params":\{"limit":200,"useStateDbOnly":true\}/)
  // Matching the listing's own response line, not the whole stream: thread
  // notifications carry the id too and would make every run look successful.
  assert.match(script, /grep '"id":2'/)
  // The pipe has to stay open for the write to land: closing stdin right after
  // the request kills the process mid-write (measured - the row never appears).
  assert.match(script, /sleep 1/)
  // …but only just. `thread/resume` takes the per-thread entry in
  // `thread-writer-locks/` and holds it until the process exits, so every
  // second of pipe after it is a second in which the editor's own resume of the
  // same thread answers `thread-store conflict: … already has an active writer`
  // and the conversation refuses to open. The old shape kept the pipe open for
  // 4 s after the resume plus 4 s more after the listing — ~8 s of exposure that
  // reproduced the conflict every time. Measured on 0.174.0-alpha.17: resume
  // plus 0.5 s already leaves all 9 turns / 18 items written, so 1 s is margin.
  assert.doesNotMatch(script, /sleep 4/, 'the writer lock is not held for four seconds')
  // The resume must be CONDITIONAL on an empty projection. This is the whole
  // fix for the writer conflict, so it is asserted on structure, not on prose:
  // a probe that reads the projection without the lock, a branch that only
  // resumes when that probe says empty, and no resume outside the branch.
  assert.match(script, /"method":"thread\/turns\/list"/, 'the projection is probed without taking the lock')
  // The probe result is compared with the number of turns the rollout on disk
  // declares: a non-empty answer can still be STALE (Codex only advances the
  // projection on resume), so "data non-empty" is not enough.
  assert.match(script, /expected=\$\(grep -o '"type"\[\[:space:\]\]\*:\[\[:space:\]\]\*"task_started"'/, 'counts turns on disk')
  assert.match(script, /got=\$\(printf '%s\\n' "\$turns" \| grep -o '"rootTurnId"' \| wc -l/, 'counts turns the probe returned')
  assert.match(script, /if \[ "\$\{got:-0\}" -gt 0 \] && \[ "\$\{got:-0\}" -ge "\$\{expected:-0\}" \]; then need=0; fi/, 'only a current projection skips resume')
  assert.match(script, /if \[ "\$need" = 1 \]; then[^\n]*"\$resume"/, 'the resume is inside the stale-projection branch')
  assert.match(script, /already has an active writer'; then echo locked; exit 0; fi/, 'an active-writer refusal from resume is reported as locked')
  // And exactly once: a resume outside the branch is the blind resume this
  // replaced, which is what took the lock on every export.
  assert.strictEqual((script.match(/\$resume/g) ?? []).length, 1, 'the resume is sent from exactly one place')
  // The PROBE comes first, because it is also what creates the `threads` row:
  // measured on a rollout with no row, `thread/turns/list` makes the thread
  // visible to the picker's own `thread/list`, and does it without taking the
  // writer lock. Listing first would build nothing and report `absent` for a
  // thread that is about to be listable.
  const pipeline = script.split('\n').find(line => line.includes('out=$({'))
  assert.ok(pipeline, 'the request pipeline is present')
  const listAt = pipeline.indexOf('"method":"thread/list"')
  const probeAt = pipeline.indexOf('"method":"thread/turns/list"')
  assert.ok(listAt !== -1 && probeAt !== -1 && probeAt < listAt, 'probe before list')
  assert.ok(!pipeline.includes('$resume'), 'the blind pipeline never resumes')
  // `timeout` is coreutils and macOS has no `gtimeout` by default, so the guard
  // is probed instead of assumed: a plain `timeout 20 …` there fails with
  // "command not found" and takes the whole refresh with it.
  assert.match(script, /command -v timeout \|\| command -v gtimeout/, 'probes for the guard')
  assert.match(script, /if \[ -n "\$guard" \]; then "\$guard" 20 "\$bin" app-server; else "\$bin" app-server; fi/, 'runs without one')
  assert.doesNotMatch(script, /\| timeout 20/, 'a bare timeout is not portable')
})

test('triggerCodexBackfill(): preflights the writer lock and skips a thread held by another app', async () => {
  // The reported bug: a DSH export resumed a thread that the desktop / VS Code
  // instance already held open, and the UI then refused to open it with
  // "This is open in another app". A non-blocking flock probe against
  // `<home>/thread-writer-locks/<id>.lock` detects that BEFORE any resume.
  const exec = recorder('locked')
  const result = await triggerCodexBackfill({ exec, rolloutPath: ROLLOUT, posix: true })
  assert.deepEqual(result, { attempted: true, listed: false, locked: true, reason: 'locked by another app' })
  const { script } = exec.calls[0]
  // The lock path is the thread's own, under the Codex home being written into.
  assert.match(script, /lock="\$CODEX_HOME\/thread-writer-locks\/01a33333-1111-7ccc-8ddd-eeeeffff0009\.lock"/)
  // `flock -n` is non-blocking; on a held lock it exits 1 and we bail out with
  // `locked`, WITHOUT touching the rollout or sending a resume.
  assert.match(script, /flock -n "\$lock" true 2>\/dev\/null/)
  assert.match(script, /then echo locked; exit 0; fi/)
  // The preflight must come before the header strip, so a held thread's file
  // stays byte-for-byte untouched.
  assert.ok(script.indexOf('flock -n') < script.indexOf('sub(/,[[:space:]]*"model_provider"'), 'lock check before strip')
  // And before the resume pipeline itself.
  const pipeline = script.split('\n').find(line => line.includes('out=$({'))
  assert.ok(script.indexOf('flock -n') < script.indexOf(pipeline), 'lock check before the RPC pipeline')
  // `flock` is absent on macOS local exports; the guard must not fail there.
  assert.match(script, /command -v flock >\/dev\/null 2>&1 && \[ -f "\$lock" \]/, 'only probes where flock exists and the lock file exists')
})

test('triggerCodexBackfill(): the resume names the TARGET machine\'s provider, not one baked in at export', async () => {
  // A rollout header must NOT pin a provider (a pinned value breaks resume on a
  // machine configured differently — see native.js), so `thread/resume` fails
  // with -32600 `modelProviderNotConfigured` unless the CALL supplies one:
  //   {"threadId"}                                  -> -32600, modelProvider ""
  //   {"threadId","modelProvider":"custom"}         -> ok
  // So the script reads the provider out of the target's own config.toml at run
  // time. Baking a provider into the rollout would defeat the portability the
  // header was written for.
  const exec = recorder()
  await triggerCodexBackfill({ exec, rolloutPath: ROLLOUT, posix: true })
  const { script } = exec.calls[0]
  assert.match(script, /model_provider/, 'reads the machine\'s configured provider')
  assert.match(script, /\$CODEX_HOME\/config\.toml/, 'from the Codex home being exported into')
  assert.match(script, /\[ -n "\$prov" \] \|\| prov=openai/, 'openai is Codex\'s own default when the config says nothing')
  assert.match(script, /"modelProvider":"%s"/, 'the provider travels as a resume PARAMETER')
  // The provider comes from config.toml ALONE. Reading the rollout header first
  // and falling back to config was tried and is wrong in a way that looks right:
  // a legacy file pins `openai`, so the header wins, the resume writes
  // `threads.model_provider='openai'`, and the picker then hides the thread on
  // any machine whose config has another provider active. The header is not an
  // input here - it is cleared below.
  assert.doesNotMatch(script, /prov=\$\(sed -n '[^']*"\$rollout"/, 'the header is not consulted for the provider')
})

test('triggerCodexBackfill(): a legacy header pin is cleared, because it is what hides the thread', async () => {
  // The picker lists a thread only when `threads.model_provider` equals the
  // provider the machine has active. Measured on one real rollout, changing only
  // that column: `custom` (active) -> listed / 30 rows; `openai` -> absent / 29;
  // `codex-deepseek` (defined in config.toml, not active) -> absent. Switching
  // config.toml instead moved the answer with it. `source`, `originator` and
  // `threadSource` never mattered.
  //
  // A file written before `codexWritesModelProvider()` returned false pins a
  // provider, and the resume is checked against that pin:
  //   header `openai` + resume `openai` -> ok, row `openai`, ABSENT on a custom machine
  //   header `openai` + resume `custom` -> -32600, row `custom`, listed
  //   header none     + resume `custom` -> ok, row `custom`, listed
  // So deleting the row is not enough (the resume writes it back from the
  // header), and resuming under the header's value hides the thread again. The
  // pin has to go, and then the first case becomes the third.
  const exec = recorder()
  await triggerCodexBackfill({ exec, rolloutPath: ROLLOUT, posix: true })
  const { script } = exec.calls[0]
  assert.match(script, /rollout='\/home\/dev\/\.codex\/sessions\/2026\/12\/06\/rollout-2026-12-06T18-00-00-01a33333-1111-7ccc-8ddd-eeeeffff0009\.jsonl'/)
  // Line 1 only. The shape is matched with `[[:space:]]*` around the colon
  // because both shapes reach a target: this module writes compact JSON, but a
  // rollout that arrived some other way (older build, hand edit, pretty-printer)
  // carries `"model_provider": "openai"` WITH a space. Measured: the
  // compact-only pattern left that pin in place, the resume then wrote the stale
  // provider into the row, and the thread stayed hidden while nothing reported a
  // problem.
  assert.match(script, /sub\(\/,\[\[:space:\]\]\*"model_provider"\[\[:space:\]\]\*:\[\[:space:\]\]\*"\[\^"\]\*"\/,""\)/, 'strips the pin from line 1')
  // `sed -i` is NOT portable and this used to be it: BSD sed (macOS, where a
  // local export runs) reads the next word as the backup suffix, so the script
  // became the suffix and the edit silently did nothing under `|| true` —
  // measured on this machine, `/usr/bin/sed -i '1s/…' f` exits 1 with
  // "unescaped newline inside substitute pattern". The rewrite goes through a
  // temp file instead.
  assert.doesNotMatch(script, /sed -i/, 'BSD sed has no portable -i')
  assert.match(script, /cat "\$tmp" > "\$rollout"/, 'writes back through the same inode')
  // A file that does not have the pin is not rewritten at all, and a read-only
  // one must not fail the export.
  assert.match(script, /grep -q ',\[\[:space:\]\]\*"model_provider"\[\[:space:\]\]\*:\[\[:space:\]\]\*"'/, 'only touches a file that carries the pin')
  // Order matters: the file is cleaned BEFORE the resume reads it, or the
  // resume writes the stale pin straight back into the row.
  assert.ok(script.indexOf('sub(/,[[:space:]]*"model_provider"') < script.indexOf('"method":"thread/resume"'), 'strip runs before the resume')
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
