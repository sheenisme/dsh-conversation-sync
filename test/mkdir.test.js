import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { mkdirp } from '../lib/mkdir.js'

// The bug this module exists for cannot be reproduced on macOS, because macOS
// has no /proc. A test that only fails on Linux is a test nobody runs, so the
// filesystem is faked instead: `linuxProcMkdir` answers ENOENT for every
// component, exactly as Linux does for `/proc/anything` — including for the
// parent that demonstrably exists. Node's `{recursive: true}` spins forever on
// that answer; the component walk gives up on the first component.

const linuxProcMkdir = calls => async target => {
  calls.push(target)
  const error = new Error(`ENOENT: no such file or directory, mkdir '${target}'`)
  error.code = 'ENOENT'
  throw error
}

test('mkdirp(): a filesystem that reports ENOENT forever fails instead of spinning', async () => {
  const calls = []
  const started = Date.now()
  await assert.rejects(
    () => mkdirp('/proc/definitely-not-writable/x', {
      mkdir: linuxProcMkdir(calls),
      stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
    }),
    error => error.code === 'ENOENT',
  )
  // One call per component, then it stops. A recursive implementation would
  // keep calling mkdir on the same path for as long as the test let it.
  assert.equal(calls.length, 1, `expected one attempt, saw ${calls.length}: ${calls.join(', ')}`)
  assert.ok(Date.now() - started < 1000, 'mkdirp took too long; did it start looping?')
})

test('mkdirp(): stops at the first component that fails, not at the leaf', async () => {
  const calls = []
  await assert.rejects(
    () => mkdirp('/a/b/c/d', {
      mkdir: async target => {
        calls.push(target)
        if (target === '/a') return
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
      },
      stat: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
    }),
    error => error.code === 'EACCES',
  )
  assert.deepEqual(calls, ['/a', '/a/b'], 'the walk must not continue past the failure')
})

test('mkdirp(): an existing directory is not an error', async () => {
  const calls = []
  await mkdirp('/a/b', {
    mkdir: async target => {
      calls.push(target)
      throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' })
    },
    stat: async () => ({ isDirectory: () => true }),
  })
  assert.deepEqual(calls, ['/a', '/a/b'])
})

test('mkdirp(): a file where a directory belongs is reported, not swallowed as EEXIST', async () => {
  await assert.rejects(
    () => mkdirp('/a/b', {
      mkdir: async () => { throw Object.assign(new Error('EEXIST'), { code: 'EEXIST' }) },
      stat: async () => ({ isDirectory: () => false }),
    }),
    /a file is in the way/,
  )
})

test('mkdirp(): creates a real nested directory', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mkdirp-'))
  try {
    const target = path.join(root, 'one', 'two', 'three')
    await mkdirp(target)
    assert.equal((await fs.stat(target)).isDirectory(), true)
    // Calling it again must be a no-op rather than an EEXIST failure.
    await mkdirp(target)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('mkdirp(): the real scan cache writer survives an unwritable directory', async () => {
  // The exact call that hung the CI unit suite for six hours: writeScanCache
  // into a path under /proc. On Linux this must return false quickly.
  const { writeScanCache } = await import('../lib/scan-cache.js')
  const started = Date.now()
  const written = await writeScanCache('/proc/definitely-not-writable/scan-cache.json', {
    at: 1, byMachine: {}, errors: {},
  })
  assert.equal(written, false)
  assert.ok(Date.now() - started < 5000, 'writeScanCache took too long; is mkdir looping again?')
})
