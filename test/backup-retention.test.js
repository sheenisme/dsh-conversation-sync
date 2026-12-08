import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pruneBackups } from '../lib/dsh-store.js'

const tempRoot = () => fs.mkdtemp(path.join(os.tmpdir(), 'cs-prune-'))

/**
 * Write a backup in the exact shape begin() produces.
 *
 * The two shapes differ in where the epoch sits - a DSH session copy is
 * `<label>-<sessionId>-<epoch>` (directory) while an external file copy is
 * `<epoch>-<basename>` (file). pruneBackups() has to recognise both, so the
 * tests build both rather than a convenient third shape.
 */
async function writeSessionBackup(backupRoot, label, sessionId, epochMs, bytes = 'log') {
  const dir = path.join(backupRoot, 'dsh', `${label}-${sessionId}-${epochMs}`)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'session.v4.jsonl.zstd'), bytes)
  return dir
}

async function writeExternalBackup(backupRoot, label, epochMs, basename = 's.jsonl', bytes = 'file') {
  const dir = path.join(backupRoot, label)
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `${epochMs}-${basename}`)
  await fs.writeFile(file, bytes)
  return file
}

test('pruneBackups(): keeps the newest N copies of one session and deletes the rest', async () => {
  const root = await tempRoot()
  const now = Date.now()
  const made = []
  for (let i = 0; i < 12; i++) {
    made.push(await writeSessionBackup(root, 'bnd', 'conversation-x', now - i * 1000))
  }

  const report = await pruneBackups({ backupRoot: root, keep: 3, maxAgeMs: 365 * 24 * 3600 * 1000, now })

  assert.equal(report.kept, 3)
  assert.equal(report.removed.length, 9)
  // The three newest survive; the rest are gone from disk, not just from the report.
  for (const [index, dir] of made.entries()) {
    const exists = await fs.stat(dir).then(() => true, () => false)
    assert.equal(exists, index < 3, `backup ${index} (newest first) ${index < 3 ? 'kept' : 'removed'}`)
  }
  await fs.rm(root, { recursive: true, force: true })
})

test('pruneBackups(): the age limit removes copies a small keep count would have kept', async () => {
  const root = await tempRoot()
  const now = Date.now()
  const fresh = await writeSessionBackup(root, 'bnd', 'conversation-a', now - 1000)
  const stale = await writeSessionBackup(root, 'bnd', 'conversation-b', now - 30 * 24 * 3600 * 1000)

  const report = await pruneBackups({ backupRoot: root, keep: 10, maxAgeMs: 7 * 24 * 3600 * 1000, now })

  assert.equal(await fs.stat(fresh).then(() => true, () => false), true, 'a fresh backup stays')
  assert.equal(await fs.stat(stale).then(() => true, () => false), false, 'a 30-day-old backup goes')
  assert.deepEqual(report.removed, [stale])
  await fs.rm(root, { recursive: true, force: true })
})

test('pruneBackups(): groups per session, so one busy session cannot evict another', async () => {
  const root = await tempRoot()
  const now = Date.now()
  for (let i = 0; i < 8; i++) await writeSessionBackup(root, 'bnd', 'busy', now - i * 1000)
  const quiet = await writeSessionBackup(root, 'bnd', 'quiet', now - 60_000)

  const report = await pruneBackups({ backupRoot: root, keep: 2, maxAgeMs: 365 * 24 * 3600 * 1000, now })

  assert.equal(report.kept, 3, 'two copies of the busy session plus the single quiet one')
  assert.equal(await fs.stat(quiet).then(() => true, () => false), true)
  await fs.rm(root, { recursive: true, force: true })
})

test('pruneBackups(): external file copies use the epoch-first name and are pruned too', async () => {
  const root = await tempRoot()
  const now = Date.now()
  const made = []
  for (let i = 0; i < 5; i++) {
    made.push(await writeExternalBackup(root, 'bnd_ext', now - i * 1000))
  }

  const report = await pruneBackups({ backupRoot: root, keep: 2, maxAgeMs: 365 * 24 * 3600 * 1000, now })

  assert.equal(report.removed.length, 3)
  for (const [index, file] of made.entries()) {
    assert.equal(await fs.stat(file).then(() => true, () => false), index < 2)
  }
  await fs.rm(root, { recursive: true, force: true })
})

test('pruneBackups(): an entry with no epoch in its name is never deleted', async () => {
  const root = await tempRoot()
  // A user's own file dropped into the backup root, and a directory whose name
  // carries no timestamp: guessing would be how a cleanup becomes data loss.
  await fs.writeFile(path.join(root, 'notes.txt'), 'mine')
  const foreign = path.join(root, 'dsh', 'keep-me')
  await fs.mkdir(foreign, { recursive: true })
  await fs.writeFile(path.join(foreign, 'session.v4.jsonl.zstd'), 'x')

  const report = await pruneBackups({ backupRoot: root, keep: 0, maxAgeMs: 1, now: Date.now() })

  assert.deepEqual(report.removed, [])
  assert.equal(await fs.stat(path.join(root, 'notes.txt')).then(() => true, () => false), true)
  assert.equal(await fs.stat(foreign).then(() => true, () => false), true)
  await fs.rm(root, { recursive: true, force: true })
})

test('pruneBackups(): a missing backup root is a no-op, not a throw', async () => {
  const root = await tempRoot()
  const missing = path.join(root, 'never-created')
  const report = await pruneBackups({ backupRoot: missing, keep: 3, maxAgeMs: 1000 })
  assert.deepEqual(report.removed, [])
  assert.equal(report.kept, 0)
  await fs.rm(root, { recursive: true, force: true })
})

test('pruneBackups(): reports the bytes it reclaimed', async () => {
  const root = await tempRoot()
  const now = Date.now()
  const payload = 'x'.repeat(1024)
  for (let i = 0; i < 4; i++) {
    await writeSessionBackup(root, 'bnd', 'conversation-x', now - i * 1000, payload)
  }

  const report = await pruneBackups({ backupRoot: root, keep: 1, maxAgeMs: 365 * 24 * 3600 * 1000, now })

  assert.equal(report.removed.length, 3)
  assert.equal(report.bytes, 3 * payload.length, 'reclaimed bytes match the three deleted copies')
  await fs.rm(root, { recursive: true, force: true })
})

test('pruneBackups(): the real 2646-copy shape collapses to the configured keep count', async () => {
  // The incident this policy exists for: one import loop wrote a backup every
  // 7.6 seconds for hours. A sample of that shape must end at `keep`.
  const root = await tempRoot()
  const now = Date.now()
  const copies = 40
  for (let i = 0; i < copies; i++) {
    await writeSessionBackup(root, 'bnd-ef989048-conversation', 'ef989048', now - i * 7600)
  }

  const report = await pruneBackups({ backupRoot: root, keep: 10, maxAgeMs: 365 * 24 * 3600 * 1000, now })

  assert.equal(report.kept, 10)
  assert.equal(report.removed.length, copies - 10)
  const left = await fs.readdir(path.join(root, 'dsh'))
  assert.equal(left.length, 10)
  await fs.rm(root, { recursive: true, force: true })
})
