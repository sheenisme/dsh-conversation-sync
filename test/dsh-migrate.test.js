import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { workspaceSlug, readHeader, rewriteCwd, migrateIntoSyncWorkspace } from '../lib/dsh-migrate.js'
import { findSessionDirs, backupSessionDir, restoreSessionDir, removeSessionDir } from '../lib/dsh-store.js'

// A DSH session log is multi-frame zstd: frame 1 is the header, every later
// frame holds events. These helpers write exactly that shape so the tests
// exercise the real file format rather than a single-frame stand-in.
function framesOf(header, events = []) {
  const parts = [zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`))]
  for (const event of events) parts.push(zlib.zstdCompressSync(Buffer.from(`${JSON.stringify(event)}\n`)))
  return Buffer.concat(parts)
}

async function makeSession(dir, id, cwd, events = []) {
  const target = path.join(dir, id)
  await fs.mkdir(target, { recursive: true })
  await fs.writeFile(
    path.join(target, 'session.v4.jsonl.zstd'),
    framesOf({ type: 'session', version: 4, id, createdAt: 1, cwd, isSeeded: false }, events),
  )
  return target
}

async function tempHome() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'cs-migrate-'))
}

test('workspaceSlug(): matches the directory names DSH actually creates', () => {
  assert.equal(
    workspaceSlug('/Users/me/.dsh/conversation-sync/workspaces/local'),
    '--Users-me-.dsh-conversation-sync-workspaces-local--',
  )
  assert.equal(workspaceSlug('/a/b'), '--a-b--')
})

test('readHeader(): reads frame one only, keeping the later frames', async () => {
  const home = await tempHome()
  const dir = path.join(home, 'sessions', '--slug--')
  await makeSession(dir, 'conversation-x', '/work', [{ type: 'user/message', seq: 1 }, { type: 'turn/end', seq: 2 }])
  const { header, frames } = await readHeader(path.join(dir, 'conversation-x', 'session.v4.jsonl.zstd'))
  assert.equal(header.cwd, '/work')
  assert.equal(frames.length, 3, 'one header frame plus two event frames')
  await fs.rm(home, { recursive: true, force: true })
})

test('rewriteCwd(): changes the header and leaves every event frame byte-identical', async () => {
  const home = await tempHome()
  const dir = path.join(home, 'sessions', '--slug--')
  await makeSession(dir, 'conversation-x', '/old', [{ type: 'user/message', seq: 1 }])
  const log = path.join(dir, 'conversation-x', 'session.v4.jsonl.zstd')
  const before = await fs.readFile(log)

  assert.equal(await rewriteCwd(log, '/new'), true)
  const after = await fs.readFile(log)
  const { header } = await readHeader(log)
  assert.equal(header.cwd, '/new')

  // The trailing event frame must survive verbatim; only the header changed.
  const magic = Buffer.from('28b52ffd', 'hex')
  const tail = buffer => buffer.subarray(buffer.indexOf(magic, 4))
  assert.deepEqual(tail(after), tail(before))
  // Rewriting again to the same path is a no-op.
  assert.equal(await rewriteCwd(log, '/new'), false)
  await fs.rm(home, { recursive: true, force: true })
})

test('migrateIntoSyncWorkspace(): moves this plugin\'s sessions and nothing else', async () => {
  const home = await tempHome()
  const ownedRoot = path.join(home, 'conversation-sync', 'workspaces')
  const syncDir = path.join(ownedRoot, 'sync')
  const oldLocal = path.join(ownedRoot, 'local')
  const foreignWs = path.join(home, 'another-plugin', 'ws')
  await fs.mkdir(syncDir, { recursive: true })

  const oldDir = path.join(home, 'sessions', workspaceSlug(oldLocal))
  const foreignDir = path.join(home, 'sessions', workspaceSlug(foreignWs))
  await makeSession(oldDir, 'conversation-mine', oldLocal)
  await makeSession(foreignDir, 'conversation-theirs', foreignWs)

  const report = await migrateIntoSyncWorkspace({ dshHome: home, ownedRoot, syncDir })
  assert.deepEqual(report.moved.map(entry => entry.sessionId), ['conversation-mine'])
  assert.equal(report.errors.length, 0)

  const moved = await readHeader(path.join(home, 'sessions', workspaceSlug(syncDir), 'conversation-mine', 'session.v4.jsonl.zstd'))
  assert.equal(moved.header.cwd, syncDir, 'the header cwd must equal the new workspace path')
  assert.equal(await exists(path.join(oldDir, 'conversation-mine')), false, 'the old directory is removed')
  assert.equal(await exists(path.join(foreignDir, 'conversation-theirs')), true, 'another plugin\'s session is untouched')

  // Idempotent: a second run finds nothing left to move.
  const again = await migrateIntoSyncWorkspace({ dshHome: home, ownedRoot, syncDir })
  assert.equal(again.moved.length, 0)
  await fs.rm(home, { recursive: true, force: true })
})

test('migrateIntoSyncWorkspace(): a session already in the sync workspace is left alone', async () => {
  const home = await tempHome()
  const ownedRoot = path.join(home, 'conversation-sync', 'workspaces')
  const syncDir = path.join(ownedRoot, 'sync')
  await fs.mkdir(syncDir, { recursive: true })
  const syncDirOnDisk = path.join(home, 'sessions', workspaceSlug(syncDir))
  await makeSession(syncDirOnDisk, 'conversation-here', syncDir)

  const report = await migrateIntoSyncWorkspace({ dshHome: home, ownedRoot, syncDir })
  assert.equal(report.moved.length, 0)
  assert.equal(await exists(path.join(syncDirOnDisk, 'conversation-here')), true)
  await fs.rm(home, { recursive: true, force: true })
})

test('findSessionDirs(): locates a session under whichever workspace slug holds it', async () => {
  const home = await tempHome()
  await makeSession(path.join(home, 'sessions', '--a--'), 'conversation-x', '/a')
  await makeSession(path.join(home, 'sessions', '--b--'), 'conversation-x', '/b')
  const dirs = await findSessionDirs(home, 'conversation-x')
  assert.equal(dirs.length, 2)
  assert.deepEqual(await findSessionDirs(home, 'conversation-missing'), [])
  await fs.rm(home, { recursive: true, force: true })
})

test('backupSessionDir()/restoreSessionDir(): a file-level undo of an append', async () => {
  const home = await tempHome()
  const backupRoot = path.join(home, 'backups')
  const dir = path.join(home, 'sessions', '--slug--')
  await makeSession(dir, 'conversation-x', '/work')
  const log = path.join(dir, 'conversation-x', 'session.v4.jsonl.zstd')
  const original = await fs.readFile(log)

  const backup = await backupSessionDir({ dshHome: home, sessionId: 'conversation-x', backupRoot, label: 'bnd' })
  assert.ok(backup?.backupPath)
  assert.equal(backup.existed, true)

  // Simulate an append that later has to be undone.
  await fs.writeFile(log, Buffer.concat([original, zlib.zstdCompressSync(Buffer.from('{"type":"turn/end"}\n'))]))
  assert.ok((await fs.stat(log)).size > original.length)

  await restoreSessionDir({ dshHome: home, sessionId: 'conversation-x', backupPath: backup.backupPath })
  assert.deepEqual(await fs.readFile(log), original, 'the log is byte-identical to before the append')
  await fs.rm(home, { recursive: true, force: true })
})

test('backupSessionDir(): a session not yet on disk is not an error', async () => {
  const home = await tempHome()
  const backup = await backupSessionDir({
    dshHome: home, sessionId: 'conversation-new', backupRoot: path.join(home, 'backups'), label: 'bnd',
  })
  assert.equal(backup, undefined)
  await fs.rm(home, { recursive: true, force: true })
})

test('removeSessionDir(): deletes every copy of a session this sync created', async () => {
  const home = await tempHome()
  await makeSession(path.join(home, 'sessions', '--a--'), 'conversation-x', '/a')
  await makeSession(path.join(home, 'sessions', '--b--'), 'conversation-x', '/b')
  const removed = await removeSessionDir({ dshHome: home, sessionId: 'conversation-x' })
  assert.equal(removed.length, 2)
  assert.deepEqual(await findSessionDirs(home, 'conversation-x'), [])
  await fs.rm(home, { recursive: true, force: true })
})

async function exists(target) {
  try {
    await fs.stat(target)
    return true
  } catch {
    return false
  }
}

// A live DSH session holds a flock on `session.lock`, and a POSIX lock names an
// INODE rather than a path. Deleting the directory therefore unlinks the locked
// inode while the lock stays held on the orphan, so the next writer locks a
// fresh file and two writers share one log. These two tests pin the fix: the
// restore must keep the lock inode, and a removal must refuse while a writer is
// resident.
test('restoreSessionDir(): the session lock inode survives a restore', async () => {
  const home = await tempHome()
  const backupRoot = path.join(home, 'backups')
  const dir = path.join(home, 'sessions', '--slug--')
  const target = await makeSession(dir, 'conversation-x', '/work')
  const lock = path.join(target, 'session.lock')
  await fs.writeFile(lock, '')
  const lockInode = (await fs.stat(lock)).ino

  const backup = await backupSessionDir({ dshHome: home, sessionId: 'conversation-x', backupRoot, label: 'bnd' })
  const log = path.join(target, 'session.v4.jsonl.zstd')
  await fs.writeFile(log, Buffer.concat([await fs.readFile(log), zlib.zstdCompressSync(Buffer.from('{"type":"turn/end"}\n'))]))

  await restoreSessionDir({ dshHome: home, sessionId: 'conversation-x', backupPath: backup.backupPath })

  assert.equal((await fs.stat(lock)).ino, lockInode, 'the lock file is the same inode, so the held flock still excludes')
  assert.ok(await exists(path.join(target, 'session.v4.jsonl.zstd')), 'the log was restored in place')
  await fs.rm(home, { recursive: true, force: true })
})

test('removeSessionDir(): refuses while a DSH session holds the lease', async () => {
  const home = await tempHome()
  await makeSession(path.join(home, 'sessions', '--a--'), 'conversation-x', '/a')
  // A resident session is what DSH hands out for an open conversation; the store
  // is the same object the plugin injects, so this is the real check.
  const sessions = { get: id => (id === 'conversation-x' ? { log: [] } : undefined) }
  await assert.rejects(
    () => removeSessionDir({ dshHome: home, sessionId: 'conversation-x', sessions }),
    /open in DSH/,
  )
  assert.equal((await findSessionDirs(home, 'conversation-x')).length, 1, 'the directory was left alone')
  await fs.rm(home, { recursive: true, force: true })
})

test('restoreSessionDir(): refuses to overwrite the log of a live writer', async () => {
  const home = await tempHome()
  const backupRoot = path.join(home, 'backups')
  const target = await makeSession(path.join(home, 'sessions', '--slug--'), 'conversation-x', '/work')
  const backup = await backupSessionDir({ dshHome: home, sessionId: 'conversation-x', backupRoot, label: 'bnd' })
  const log = path.join(target, 'session.v4.jsonl.zstd')
  const appended = Buffer.concat([await fs.readFile(log), zlib.zstdCompressSync(Buffer.from('{"type":"turn/end"}\n'))])
  await fs.writeFile(log, appended)

  const sessions = { get: id => (id === 'conversation-x' ? { log: [] } : undefined) }
  await assert.rejects(
    () => restoreSessionDir({ dshHome: home, sessionId: 'conversation-x', backupPath: backup.backupPath, sessions }),
    /close it before this rollback/,
  )
  assert.deepEqual(await fs.readFile(log), appended, 'the live log was not touched')
  await fs.rm(home, { recursive: true, force: true })
})
