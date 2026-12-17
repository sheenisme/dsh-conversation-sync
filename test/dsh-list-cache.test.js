import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readDshListCache, writeDshListCache, emptyDshListCache, DSH_LIST_CACHE_VERSION } from '../lib/dsh-list-cache.js'

test('dsh-list-cache: round-trips rows with their fingerprints', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-list-cache-'))
  const file = path.join(dir, 'dsh-list-cache.json')
  const cache = emptyDshListCache()
  cache.entries.s1 = { fingerprint: 'r:3', row: { id: 's1', title: 'Hello', createdAt: 10, count: 2, preview: 'hi', source: 'dsh' } }
  assert.equal(await writeDshListCache(file, cache), true)
  const restored = await readDshListCache(file)
  assert.deepEqual(restored, { version: DSH_LIST_CACHE_VERSION, entries: cache.entries })
  await fs.rm(dir, { recursive: true, force: true })
})

test('dsh-list-cache: missing, corrupt or old files yield an empty cache', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-list-cache-'))
  const file = path.join(dir, 'dsh-list-cache.json')
  assert.deepEqual(await readDshListCache(file), emptyDshListCache())
  await fs.writeFile(file, '{not json', 'utf8')
  assert.deepEqual(await readDshListCache(file), emptyDshListCache())
  await fs.writeFile(file, JSON.stringify({ version: 99, entries: { s1: { fingerprint: 'r:1', row: {} } } }), 'utf8')
  assert.deepEqual(await readDshListCache(file), emptyDshListCache())
  await fs.rm(dir, { recursive: true, force: true })
})

test('dsh-list-cache: malformed entries are dropped, valid ones kept', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-list-cache-'))
  const file = path.join(dir, 'dsh-list-cache.json')
  await fs.writeFile(file, JSON.stringify({ version: DSH_LIST_CACHE_VERSION, entries: {
    good: { fingerprint: 'r:1', row: { id: 'good', title: 'ok' } },
    noFingerprint: { row: { id: 'x' } },
    noRow: { fingerprint: 'r:2' },
  } }), 'utf8')
  const restored = await readDshListCache(file)
  assert.deepEqual(Object.keys(restored.entries), ['good'])
  await fs.rm(dir, { recursive: true, force: true })
})
