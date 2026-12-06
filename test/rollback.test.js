import test from 'node:test'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import assert from 'node:assert/strict'
import { SyncRollback, diagnoseFailure, preflight } from '../lib/rollback.js'
import { memoryTransport } from './helpers.js'

test('diagnoseFailure(): maps common errors to reason + retry conditions', () => {
  assert.match(diagnoseFailure(Object.assign(new Error('getaddrinfo ENOTFOUND host'), { code: 'ENOTFOUND' })).reason, /SSH connection or authentication failed/)
  assert.match(diagnoseFailure(Object.assign(new Error('EACCES'), { code: 'EACCES' })).reason, /permission denied/)
  assert.match(diagnoseFailure(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })).reason, /no space left/)
  assert.match(diagnoseFailure(new Error('invalid zip data (code 13)')).reason, /not a valid export_format_version 3/)
  const s = diagnoseFailure(new Error('SessionAlreadyOwnedError'))
  assert.match(s.reason, /inconsistent/)
  assert.ok(s.conditions.some(c => /reopen it in DSH/.test(c)))
  assert.ok(diagnoseFailure(new Error('weird')).conditions.some(c => /backup was kept/.test(c)))
})

test('SyncRollback.begin(): backs up external file before write (out direction)', async () => {
  const t = memoryTransport({ '/remote/s.jsonl': 'original\n' })
  const backupRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-backup-'))
  const rb = new SyncRollback()
  const snap = await rb.begin({
    bindingId: 'b/1', direction: 'out', externalPath: '/remote/s.jsonl',
    backupRoot, externalTransport: t,
  })
  assert.equal(snap.external.existed, true)
  assert.equal(snap.external.bytes, 'original\n'.length)
  assert.match(snap.external.backupPath, /b_1\//)
  // The backup lands on the LOCAL disk even when the source is remote: a
  // transport-side copy tried to mkdir the local backup root on the remote host.
  assert.equal(await fs.readFile(snap.external.backupPath, 'utf8'), 'original\n')
  assert.equal(t._store.has(snap.external.backupPath), false)
})

test('SyncRollback.begin(): an SSH backup never asks the remote to create the local root', async () => {
  const t = memoryTransport({ '/home/u/.codex/s.jsonl': 'remote\n' })
  t.kind = 'ssh'
  const calls = []
  const realMkdir = t.mkdir.bind(t)
  t.mkdir = async dir => { calls.push(dir); return realMkdir(dir) }
  const backupRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-backup-'))
  const rb = new SyncRollback()
  const snap = await rb.begin({
    bindingId: 'b-ssh', direction: 'out', externalPath: '/home/u/.codex/s.jsonl',
    backupRoot, externalTransport: t,
  })
  assert.deepEqual(calls, [])
  assert.equal(await fs.readFile(snap.external.backupPath, 'utf8'), 'remote\n')
})

test('SyncRollback.begin(): no backup attempted for import (in direction)', async () => {
  const t = memoryTransport({ '/local/s.jsonl': 'x' })
  const rb = new SyncRollback()
  const snap = await rb.begin({
    bindingId: 'b2', direction: 'in', externalPath: '/local/s.jsonl',
    backupRoot: '/backups', externalTransport: t,
  })
  assert.equal(snap.external, null)
})

test('SyncRollback.fail(): restores external bytes and reports failure', async () => {
  const t = memoryTransport({ '/remote/s.jsonl': 'original\n' })
  const backupRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-backup-'))
  const rb = new SyncRollback()
  const snap = await rb.begin({
    bindingId: 'b3', direction: 'out', externalPath: '/remote/s.jsonl',
    backupRoot, externalTransport: t,
  })
  await t.write('/remote/s.jsonl', 'corrupted\n') // simulate failed partial write
  const { failure, report } = await rb.fail(snap, new Error('network dropped'), { path: '/remote/s.jsonl' }, { externalTransport: t })
  assert.equal(report.restored.external, true)
  assert.equal(t._store.get('/remote/s.jsonl').toString(), 'original\n')
  assert.match(failure.reason, /network dropped/)
  assert.ok(failure.conditions.length > 0)
  assert.ok(failure.conditions.some(c => /backup was kept/.test(c)))
})

test('SyncRollback.fail(): backup failure aborts begin before any write', async () => {
  const t = memoryTransport({ '/remote/s.jsonl': 'x' })
  t.read = async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }) }
  const backupRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-backup-'))
  const rb = new SyncRollback()
  await assert.rejects(
    rb.begin({ bindingId: 'b4', direction: 'out', externalPath: '/remote/s.jsonl', backupRoot, externalTransport: t }),
    /backup failed/,
  )
})

test('SyncRollback.fail(): a session created by the failed sync is removed', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-rollback-'))
  const sessionId = 'conversation-created'
  const dir = path.join(home, 'sessions', '--slug--', sessionId)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'session.v4.jsonl'), '{}\n')

  const rb = new SyncRollback({ dshHome: home })
  const snap = {
    id: 'rb-x', direction: 'in', status: 'pending',
    dsh: { sessionId, fromSeq: 0, existed: false },
  }
  const { report } = await rb.fail(snap, new Error('boom'), {}, {
    dshFacade: { getSeq: async () => 0 },
  })
  assert.equal(report.restored.dsh, true)
  assert.equal(report.errors.length, 0)
  await assert.rejects(fs.stat(dir), /ENOENT/)
  await fs.rm(home, { recursive: true, force: true })
})

test('SyncRollback.fail(): a session that existed is restored from its directory backup', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-rollback-'))
  const backupRoot = path.join(home, 'backups')
  const sessionId = 'conversation-existing'
  const dir = path.join(home, 'sessions', '--slug--', sessionId)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'session.v4.jsonl'), 'original\n')

  const rb = new SyncRollback({ dshHome: home })
  const snap = await rb.begin({ bindingId: 'b5', direction: 'in', dshSessionId: sessionId, backupRoot, dshFacade: { getSeq: async () => 3 } })
  assert.ok(snap.dsh.existed, 'the session directory must be backed up before the append')
  // Simulate a sync that appended and then failed.
  await fs.writeFile(path.join(dir, 'session.v4.jsonl'), 'original\nappended\n')

  const { report } = await rb.fail(snap, new Error('boom'), {}, { dshFacade: { getSeq: async () => 9 } })
  assert.equal(report.restored.dsh, true)
  assert.equal(await fs.readFile(path.join(dir, 'session.v4.jsonl'), 'utf8'), 'original\n')
  await fs.rm(home, { recursive: true, force: true })
})

test('diagnoseFailure: a mkdir failure names the plugin data directory, not the conversation file', () => {
  const error = Object.assign(new Error("EPERM: operation not permitted, mkdir '/Users/x/.dsh/conversation-sync'"), { code: 'EPERM' })
  const { reason, conditions } = diagnoseFailure(error, {
    path: '/home/u/session.jsonl', transportKind: 'local', dataRoot: '/Users/x/.dsh/conversation-sync',
  })
  assert.match(reason, /plugin data directory/)
  assert.ok(!/session\.jsonl/.test(reason), 'reason must not blame the conversation file')
  assert.ok(conditions.some(c => /DSH_HOME/.test(c)), 'conditions must mention DSH_HOME')
})

// The same EPERM-on-mkdir text also appears when a plugin cannot create the
// parent of an external conversation file. Blaming the plugin data directory
// there sends the user to the wrong fix, so the branch must distinguish them.
test('diagnoseFailure: a mkdir failure outside the data root blames the destination', () => {
  const error = Object.assign(new Error("EPERM: operation not permitted, mkdir '/proc/nope'"), { code: 'EPERM' })
  const { reason, conditions } = diagnoseFailure(error, {
    path: '/proc/nope/out.jsonl', transportKind: 'local', dataRoot: '/Users/x/.dsh/conversation-sync',
  })
  assert.match(reason, /cannot create the directory for \/proc\/nope\/out\.jsonl/)
  assert.ok(!/plugin data directory/.test(reason), 'must not blame the plugin data dir for an external path')
  assert.ok(conditions.some(c => /\/proc\/nope/.test(c)), 'conditions must name the real directory')
  assert.ok(conditions.every(c => !/DSH_HOME/.test(c)), 'an external path is not fixed by DSH_HOME')
})

test('diagnoseFailure: local permission denial does not tell the user to check an SSH account', () => {
  const error = Object.assign(new Error('EACCES: permission denied, open \'/home/u/s.jsonl\''), { code: 'EACCES' })
  const local = diagnoseFailure(error, { path: '/home/u/s.jsonl', transportKind: 'local' })
  assert.ok(local.conditions.every(c => !/SSH user/.test(c)))
  const ssh = diagnoseFailure(error, { path: '/home/u/s.jsonl', transportKind: 'ssh' })
  assert.ok(ssh.conditions.some(c => /SSH user/.test(c)))
})

test('diagnoseFailure(): a file where a directory belongs is explained, not raw errno', () => {
  // Reproduced for real: exporting to `<a-file>/out.jsonl` failed the backup with
  // "backup failed: ENOTDIR: not a directory, stat ...". That tells the user
  // nothing actionable, and it is not a permission problem either.
  const error = Object.assign(
    new Error("ENOTDIR: not a directory, stat '/tmp/blocker/out.jsonl'"),
    { code: 'ENOTDIR' },
  )
  const diagnosis = diagnoseFailure(error, { path: '/tmp/blocker/out.jsonl', transportKind: 'local' })
  assert.match(diagnosis.reason, /a file is in the way of a directory/)
  assert.ok(diagnosis.conditions.length > 0)
  assert.ok(
    diagnosis.conditions.some(condition => /must be a directory, not a file/.test(condition)),
    `conditions should name the real fix, got ${JSON.stringify(diagnosis.conditions)}`,
  )
})

test('diagnoseFailure(): EEXIST from mkdir takes the same file-in-the-way path', () => {
  const error = Object.assign(new Error("EEXIST: file already exists, mkdir '/tmp/blocker'"), { code: 'EEXIST' })
  assert.match(diagnoseFailure(error, { path: '/tmp/blocker/out.jsonl' }).reason, /a file is in the way of a directory/)
})

test('preflight(): the data root is created with local fs, never through the SSH transport', async () => {
  // A real SSH import failed with "mkdir: cannot create directory '/Users':
  // Permission denied" because the pre-flight asked the REMOTE transport to
  // create the LOCAL DSH_HOME. Every local home under /tmp hid it, since /tmp
  // exists on both machines. The transport must not be asked at all.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-preflight-'))
  const transport = memoryTransport({ '/remote/rollout.jsonl': '{"a":1}\n' })
  const asked = []
  transport.mkdir = async target => { asked.push(target); throw new Error("mkdir: cannot create directory '/Users': Permission denied") }

  const ready = await preflight({
    direction: 'in',
    binding: { kind: 'codex', externalPath: '/remote/rollout.jsonl' },
    transport,
    machine: { id: 'ssh:remote', kind: 'ssh' },
    dataRoot: path.join(root, 'conversation-sync'),
  })

  assert.equal(ready.ok, true, JSON.stringify(ready.failure))
  assert.deepEqual(asked, [], 'the SSH transport must not be used for a local path')
  await fs.access(path.join(root, 'conversation-sync', 'backups'))
  await fs.rm(root, { recursive: true, force: true })
})
