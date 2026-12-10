import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  readScanCache,
  writeScanCache,
  describeCacheAge,
  SCAN_CACHE_VERSION,
  SCAN_CACHE_STALE_MS,
} from '../lib/scan-cache.js'

// The scan cache exists because an in-memory one made the scan a property of
// the panel being open: closing it discarded a minute of SSH work. The cases
// worth pinning down are therefore the ones where a disk round trip could lose
// that work or, worse, serve something wrong.

const tmpFile = async name => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'scan-cache-'))
  return path.join(dir, name)
}

const sample = () => ({
  at: 1_800_000_000_000,
  byMachine: {
    local: [{ id: 's1', title: 'one' }],
    'ssh:box': [{ id: 's2', title: 'two' }],
  },
  errors: { 'ssh:dead': ['connection timed out'] },
})

test('readScanCache(): a file that was never written is null, not an error', async () => {
  const file = await tmpFile('missing.json')
  assert.equal(await readScanCache(file), null)
})

test('readScanCache(): a corrupt file is null so the caller does a cold scan', async () => {
  const file = await tmpFile('corrupt.json')
  await fs.writeFile(file, '{"version": 1, "at": 1800000')
  assert.equal(await readScanCache(file), null)
})

test('readScanCache(): a file from another version is ignored, not half-read', async () => {
  const file = await tmpFile('old.json')
  await fs.writeFile(file, JSON.stringify({ version: SCAN_CACHE_VERSION - 1, ...sample() }))
  assert.equal(await readScanCache(file), null)
})

test('readScanCache(): a write survives the round trip intact', async () => {
  const file = await tmpFile('roundtrip.json')
  const cache = sample()
  assert.equal(await writeScanCache(file, cache), true)
  const restored = await readScanCache(file)
  assert.deepEqual(restored, cache)
})

test('readScanCache(): a cache with no finish time is discarded', async () => {
  // `at: 0` is what an in-flight scan holds. Restoring it would tell the panel
  // "scanned in 1970" and make the TTL think everything is due.
  const file = await tmpFile('noat.json')
  await fs.writeFile(file, JSON.stringify({ version: SCAN_CACHE_VERSION, at: 0, byMachine: {}, errors: {} }))
  assert.equal(await readScanCache(file), null)
})

test('readScanCache(): entries that are not session arrays are dropped, not trusted', async () => {
  const file = await tmpFile('junk.json')
  await fs.writeFile(file, JSON.stringify({
    version: SCAN_CACHE_VERSION,
    at: 1,
    byMachine: { good: [{ id: 'x' }], bad: 'not-an-array', worse: { id: 'x' } },
    errors: { good: ['oops'], bad: 'not-an-array' },
  }))
  const restored = await readScanCache(file)
  assert.deepEqual(Object.keys(restored.byMachine), ['good'])
  assert.deepEqual(Object.keys(restored.errors), ['good'])
})

test('writeScanCache(): an unwritable directory reports false instead of throwing', async () => {
  // A read-only data dir must not stop the plugin from scanning in memory.
  const file = '/proc/definitely-not-writable/scan-cache.json'
  assert.equal(await writeScanCache(file, sample()), false)
})

test('writeScanCache(): never leaves a temporary file behind', async () => {
  const file = await tmpFile('clean.json')
  await writeScanCache(file, sample())
  const entries = await fs.readdir(path.dirname(file))
  assert.deepEqual(entries.filter(name => name.includes('.tmp')), [])
})

test('describeCacheAge(): a fresh cache is known and not stale', () => {
  const now = 1_800_000_000_000
  const age = describeCacheAge(now - 60_000, now)
  assert.equal(age.known, true)
  assert.equal(age.stale, false)
  assert.equal(age.ageMs, 60_000)
})

test('describeCacheAge(): a cache older than a day is stale but still usable', () => {
  const now = 1_800_000_000_000
  const age = describeCacheAge(now - SCAN_CACHE_STALE_MS - 1, now)
  assert.equal(age.known, true)
  assert.equal(age.stale, true)
})

test('describeCacheAge(): a missing timestamp is reported as unknown', () => {
  const age = describeCacheAge(0)
  assert.equal(age.known, false)
  assert.equal(age.stale, true)
  assert.equal(age.ageMs, null)
})

test('describeCacheAge(): a clock that went backwards does not produce a negative age', () => {
  // The file can be written by a machine whose clock is ahead of this one.
  const age = describeCacheAge(2_000, 1_000)
  assert.equal(age.ageMs, 0)
})
