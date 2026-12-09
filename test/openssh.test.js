import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { OpenSshTransport, classifySshFailure, shellQuote } from '../lib/openssh.js'

/**
 * The system-ssh transport is exercised through a stand-in `ssh` on PATH that
 * runs the remote command locally. That keeps these tests hermetic — no daemon,
 * no keys, no network — while still going through the real argument building,
 * stdin plumbing and exit-code handling, which is where bugs actually live.
 */
async function withStubSsh(body) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-openssh-'))
  const bin = path.join(root, 'bin')
  await fs.mkdir(bin, { recursive: true })
  await fs.writeFile(
    path.join(bin, 'ssh'),
    [
      '#!/bin/bash',
      'for a in "$@"; do if [ "$a" = "-V" ]; then echo "OpenSSH_10.3p1" >&2; exit 0; fi; done',
      'if [ "$1" = "-O" ]; then exit 0; fi',
      'args=("$@")',
      'script="${args[${#args[@]}-1]}"',
      'exec /bin/sh -c "$script"',
      '',
    ].join('\n'),
    { mode: 0o755 },
  )
  const previous = process.env.PATH
  process.env.PATH = `${bin}:${previous}`
  const remote = path.join(root, 'remote')
  await fs.mkdir(remote, { recursive: true })
  try {
    return await body({ root, remote })
  } finally {
    process.env.PATH = previous
    await fs.rm(root, { recursive: true, force: true })
  }
}

function transportFor(remote) {
  const transport = new OpenSshTransport({ host: 'stub', username: 'tester' })
  // `home()` is the one call the stub cannot answer sensibly (it would return
  // this machine's home), so it is supplied directly.
  transport._home = remote
  return transport
}

test('shellQuote: single quotes survive, injection cannot escape', () => {
  assert.equal(shellQuote('/tmp/a'), "'/tmp/a'")
  assert.equal(shellQuote("a'b"), `'a'"'"'b'`)
  assert.equal(shellQuote('$(rm -rf /)'), "'$(rm -rf /)'")
})

test('classifySshFailure: names the cause instead of echoing ssh', () => {
  assert.equal(classifySshFailure('Permission denied (publickey).', 255), 'EAUTH')
  assert.equal(classifySshFailure('Host key verification failed.', 255), 'EHOSTKEY')
  assert.equal(classifySshFailure('ssh: Could not resolve hostname nope: nodename nor servname provided', 255), 'ENOTFOUND')
  assert.equal(classifySshFailure('ssh: connect to host x port 22: Connection refused', 255), 'ECONNREFUSED')
  assert.equal(classifySshFailure('Connection timed out during banner exchange', 255), 'ETIMEDOUT')
  assert.equal(classifySshFailure('something else', 255), 'ESSH')
  assert.equal(classifySshFailure('anything', 7), 'ESSH:7')
})

test('OpenSshTransport: write, stat, read from an offset, append, list', async () => {
  await withStubSsh(async ({ remote }) => {
    const transport = transportFor(remote)
    const file = path.join(remote, 'a', 'b', 'log.jsonl')
    await transport.write(file, 'line1\nline2\n')
    const stat = await transport.stat(file)
    assert.equal(stat.size, 12)
    // Remote `stat` reports whole seconds, so compare at that resolution.
    assert.equal(Math.floor(stat.mtimeMs / 1000), Math.floor((await fs.stat(file)).mtime.getTime() / 1000))

    assert.equal((await transport.read(file)).toString(), 'line1\nline2\n')
    assert.equal((await transport.read(file, 6, 5)).toString(), 'line2')

    await transport.append(file, 'line3\n')
    assert.equal((await transport.read(file, 12)).toString(), 'line3\n')
    assert.equal((await transport.stat(file)).size, 18)

    assert.deepEqual(await transport.list(path.join(remote, 'a')), [{ name: 'b', isDirectory: true }])
    transport.close()
  })
})

test('OpenSshTransport: an absent path is undefined, not an exception', async () => {
  await withStubSsh(async ({ remote }) => {
    const transport = transportFor(remote)
    assert.equal(await transport.stat(path.join(remote, 'nope')), undefined)
    assert.equal(await transport.list(path.join(remote, 'nope')), undefined)
    // A missing file reads as empty: callers treat that as "nothing new yet".
    assert.equal((await transport.read(path.join(remote, 'nope'))).length, 0)
    transport.close()
  })
})

test('OpenSshTransport: a file where a directory belongs is explained', async () => {
  await withStubSsh(async ({ remote }) => {
    const transport = transportFor(remote)
    const file = path.join(remote, 'plain')
    await fs.writeFile(file, 'x')
    await assert.rejects(() => transport.mkdir(file), /a file is in the way/)
    transport.close()
  })
})

test('OpenSshTransport: copyToBackup makes the parent directory', async () => {
  await withStubSsh(async ({ remote }) => {
    const transport = transportFor(remote)
    const file = path.join(remote, 'src.jsonl')
    await transport.write(file, 'data\n')
    const backup = path.join(remote, 'backups', 'deep', 'src.bak')
    await transport.copyToBackup(file, backup)
    assert.equal((await transport.read(backup)).toString(), 'data\n')
    transport.close()
  })
})

test('OpenSshTransport: a closed transport refuses to run commands', async () => {
  await withStubSsh(async ({ remote }) => {
    const transport = transportFor(remote)
    transport.close()
    await assert.rejects(() => transport.home(), /closed/)
  })
})

test('OpenSshTransport: a connection failure surfaces the ssh error, not a hang', { timeout: 30000 }, async () => {
  // Port 1 on loopback refuses immediately: this exercises the real `ssh`
  // binary end to end without needing a server.
  const transport = new OpenSshTransport({ host: '127.0.0.1', port: 1, username: 'nobody' })
  await assert.rejects(() => transport.home(), error => {
    assert.equal(error.code, 'ECONNREFUSED')
    assert.match(error.message, /Connection refused/)
    return true
  })
  transport.close()
})

test('OpenSshTransport: an unreachable host fails once, not once per command', async () => {
  // A scan calls home() and then several roots. Re-dialling a host that already
  // refused wastes a timeout each time and multiplies the same error.
  const transport = new OpenSshTransport({ host: '127.0.0.1', port: 1, username: 'nobody' })
  await assert.rejects(() => transport.home(), /Connection refused/)
  const started = Date.now()
  await assert.rejects(() => transport.stat('/anything'), /Connection refused/)
  await assert.rejects(() => transport.list('/anything'), /Connection refused/)
  // The remembered failure returns immediately rather than reconnecting.
  assert.ok(Date.now() - started < 1000, 'the second and third calls must not reconnect')
  transport.close()
})

test('inspect(): size, mtime, line count and the head of the file in one call', async () => {
  await withStubSsh(async ({ remote }) => {
    const transport = new OpenSshTransport({ host: 'h' })
    transport._home = remote
    const file = path.join(remote, 'rollout.jsonl')
    await fs.writeFile(file, '{"a":1}\n{"b":2}\n{"c":3}\n')
    const info = await transport.inspect(file)
    assert.equal(info.size, 24)
    assert.equal(info.count, 3)
    assert.ok(info.mtimeMs > 0)
    assert.match(info.head.toString(), /"a":1/)
    // The head must not be the whole file when the file is bigger than the cap.
    const big = path.join(remote, 'big.jsonl')
    await fs.writeFile(big, 'x'.repeat(50) + '\n')
    const capped = await transport.inspect(big, 8)
    assert.equal(capped.head.length, 8)
    assert.equal(capped.count, 1)
    assert.equal(await transport.inspect(path.join(remote, 'nope.jsonl')), undefined)
  })
})

test('inspect(): the head window grows to fit a long first line, in the same call', async () => {
  // Codex keeps its whole `session_meta` on line one — measured at 19.7–22.3 KB
  // on a real machine — and `thread_source` lives in it. A window that stops
  // inside that line reads no field of it at all, which is how 12 automated
  // guardian reviews came to be listed as conversations the user had written.
  // The window is therefore widened on the REMOTE side, where asking costs
  // nothing, instead of paying a second round trip to finish the line.
  await withStubSsh(async ({ remote }) => {
    const transport = new OpenSshTransport({ host: 'h' })
    transport._home = remote
    const file = path.join(remote, 'long-header.jsonl')
    const header = `{"thread_source":"guardian_review","pad":"${'x'.repeat(40000)}"}`
    await fs.writeFile(file, `${header}\n{"type":"event_msg"}\n`)
    const info = await transport.inspect(file)
    assert.ok(info.head.length > 40000, `head must cover the whole first line, got ${info.head.length}`)
    assert.match(info.head.toString(), /"thread_source":"guardian_review"/)
    // A small file is read whole: then no probe can ever need a second trip.
    const small = path.join(remote, 'small.jsonl')
    await fs.writeFile(small, '{"a":1}\n{"b":2}\n')
    const whole = await transport.inspect(small)
    assert.equal(whole.head.length, whole.size)
  })
})

test('readWhole(): the bytes and the stat in one round trip', async () => {
  // A compressed rollout cannot be read by offset, so it is read entire. Doing
  // that with `stat` + `read` cost two round trips for one answer; on a jump host
  // with 2.5-second round trips and 61 compressed rollouts that was minutes of
  // pure latency.
  await withStubSsh(async ({ remote }) => {
    const transport = new OpenSshTransport({ host: 'h' })
    transport._home = remote
    const file = path.join(remote, 'rollout.jsonl.zst')
    const payload = Buffer.from('compressed bytes here\n')
    await fs.writeFile(file, payload)
    const whole = await transport.readWhole(file)
    assert.equal(whole.size, payload.length)
    assert.ok(whole.mtimeMs > 0)
    assert.deepEqual(whole.bytes, payload)
    assert.equal(await transport.readWhole(path.join(remote, 'nope.zst')), undefined)
  })
})

test('findFiles(): the whole tree in one round trip, depth-limited', async () => {
  await withStubSsh(async ({ remote }) => {
    const transport = new OpenSshTransport({ host: 'h' })
    transport._home = remote
    await fs.mkdir(path.join(remote, 'sessions', '2026', '11'), { recursive: true })
    await fs.writeFile(path.join(remote, 'sessions', 'top.jsonl'), '{}\n')
    await fs.writeFile(path.join(remote, 'sessions', '2026', '11', 'deep.jsonl'), '{}\n')
    await fs.writeFile(path.join(remote, 'sessions', '2026', '11', 'note.txt'), 'x')
    const found = await transport.findFiles(path.join(remote, 'sessions'), 3, '.jsonl')
    const names = found.map(entry => entry.name).sort()
    assert.deepEqual(names, ['deep.jsonl', 'top.jsonl'])
    // A depth limit really limits, and an absent root is undefined rather than [].
    const shallow = await transport.findFiles(path.join(remote, 'sessions'), 1, '.jsonl')
    assert.deepEqual(shallow.map(entry => entry.name), ['top.jsonl'])
    assert.equal(await transport.findFiles(path.join(remote, 'missing'), 3, '.jsonl'), undefined)
  })
})

test('OpenSshTransport: a remembered failure expires instead of poisoning the transport', async () => {
  // Regression: one network blip stored the error forever, so every later scan
  // replayed the same stale message until the plugin was reloaded. The memory
  // must be short enough to heal on the next scan.
  const transport = new OpenSshTransport({ host: '127.0.0.1', port: 1, username: 'nobody' })
  const refused = new Error('ssh: connect to host 10.0.0.9 port 22: Network is unreachable')
  refused.code = 'ENETUNREACH'
  transport._rememberFatal(refused)
  assert.equal(transport.fatal, true)
  // Pretend the fault happened longer ago than its TTL.
  transport._fatalAt = Date.now() - (transport._fatalTtlMs + 1)
  assert.equal(transport.fatal, false)
  // And the stale error is not thrown at the next command.
  assert.doesNotThrow(() => transport._throwRememberedFatal())
  transport.close()
})

test('OpenSshTransport: a successful command clears the remembered failure', async () => {
  await withStubSsh(async () => {
    const transport = new OpenSshTransport({ host: 'h' })
    const blip = new Error('ssh: connect to host h port 22: Network is unreachable')
    blip.code = 'ENETUNREACH'
    transport._rememberFatal(blip)
    transport._fatalAt = 0 // already stale, so the next call is allowed through
    transport._home = '/tmp'
    await transport._exec('printf ok')
    assert.equal(transport.fatal, false)
    transport.close()
  })
})

test('classifySshFailure: a missing route is its own code, not the generic fallback', () => {
  // "Network is unreachable" is the failure a laptop sees when the VPN drops.
  // As ESSH it inherited the widest retry behaviour; as ENETUNREACH it can be
  // retried on a short timer.
  assert.equal(classifySshFailure('ssh: connect to host 10.123.68.211 port 90: Network is unreachable', 255), 'ENETUNREACH')
  assert.equal(classifySshFailure('ssh: connect to host h port 22: No route to host', 255), 'ENETUNREACH')
})
