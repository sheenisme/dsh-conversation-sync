import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  decryptTraeDatabase, encryptTraeDatabase, listTraeSessionsFromSnapshot, readTraeMessagesFromSnapshot,
  traeIdeDatabaseCandidates, isPlainSqlite, turnsFromExchanges, appendTraeIdeTurns,
  traeIdeProcessesRunning,
} from '../lib/trae-ide.js'
import { LocalTransport } from '../lib/transports.js'

const fixture = fileURLToPath(new URL('./fixtures/trae-ide-cn.db', import.meta.url))
const encrypted = await fs.readFile(fixture)

test('trae-ide: decrypts SQLCipher pages back to a valid plaintext SQLite file', async () => {
  assert.equal(isPlainSqlite(encrypted), false, 'the fixture must be the encrypted form')
  const plain = decryptTraeDatabase(encrypted)
  assert.equal(isPlainSqlite(plain), true)
  // Decrypted output is itself accepted as a plain snapshot (some users keep one).
  assert.deepEqual(decryptTraeDatabase(plain), plain)
})

test('trae-ide: lists sessions with title, project directory, counts and preview', async () => {
  const rows = await listTraeSessionsFromSnapshot({
    dbBuffer: encrypted,
    dbPath: '/home/u/.config/Trae CN/ModularData/ai-agent/database.db',
    stat: { size: encrypted.length, mtimeMs: 99 },
  })
  assert.equal(rows.length, 2)
  const s1 = rows.find(row => row.id === 's1')
  assert.equal(s1.kind, 'traeIde')
  assert.equal(s1.title, 'Fix the build')
  assert.equal(s1.directory, '/home/u/proj')
  assert.equal(s1.count, 4)
  assert.equal(s1.path, s1.id, 'the row identity is the TRAE session id, unique inside one database')
  assert.match(s1.dbPath, /\/Trae CN\/ModularData\/ai-agent\/database\.db$/)
  assert.notEqual(rows[0].path, rows[1].path, 'two sessions in one database must not share a path')
  assert.match(s1.preview, /Why does the build fail/)
  assert.equal(s1.importable, true)
  const s2 = rows.find(row => row.id === 's2')
  assert.equal(s2.title, '探索 TRAE')
  assert.equal(s2.count, 1)
})

test('trae-ide: reads user/assistant turns with reasoning and finish summary, incrementally', async () => {
  const first = await readTraeMessagesFromSnapshot({ dbBuffer: encrypted, sessionId: 's1', fromSeq: 0 })
  assert.equal(first.title, 'Fix the build')
  assert.equal(first.cursor, 4)
  assert.deepEqual(first.records.map(record => record.role), ['user', 'assistant', 'user', 'assistant'])
  assert.equal(first.records[0].text, 'Why does the build fail?')
  assert.equal(first.records[1].text, 'Pinned pybind11 and fixed the build.')
  assert.match(first.records[1].reasoning, /Look at the build script first/)
  assert.equal(first.records[2].text, 'Thanks, commit it.')
  assert.equal(first.records[3].text, 'Committed.')
  assert.match(first.records[3].reasoning, /Check git status/)
  assert.equal(first.records[0].ts, 1797493723000)

  const none = await readTraeMessagesFromSnapshot({ dbBuffer: encrypted, sessionId: 's1', fromSeq: 4 })
  assert.deepEqual(none.records, [])
  assert.equal(none.cursor, 4)
  const tail = await readTraeMessagesFromSnapshot({ dbBuffer: encrypted, sessionId: 's1', fromSeq: 2 })
  assert.deepEqual(tail.records.map(record => record.text), ['Thanks, commit it.', 'Committed.'])
})

test('trae-ide: a tampered page is rejected instead of returning garbage', async () => {
  const tampered = Buffer.from(encrypted)
  tampered[100] ^= 0xff
  assert.throws(() => decryptTraeDatabase(tampered), /integrity check|decryption failed/)
})

test('trae-ide: candidate paths cover international, China and SOLO app-data roots', () => {
  const candidates = traeIdeDatabaseCandidates('/home/u')
  assert.ok(candidates.includes('/home/u/.config/Trae CN/ModularData/ai-agent/database.db'))
  assert.ok(candidates.includes('/home/u/.config/Trae/ModularData/ai-agent/database.db'))
  assert.ok(candidates.includes('/home/u/.config/TRAE SOLO/ModularData/ai-agent/database.db'))
  assert.ok(candidates.includes('/home/u/.config/TRAE SOLO CN/ModularData/ai-agent/database.db'))
  assert.ok(candidates.includes('/home/u/Library/Application Support/Trae CN/ModularData/ai-chat/database.db'))
})


test('trae-ide: encrypting the plaintext snapshot again round-trips', () => {
  const plain = decryptTraeDatabase(encrypted)
  const again = encryptTraeDatabase(plain, encrypted.subarray(0, 16))
  assert.equal(isPlainSqlite(again), false)
  assert.deepEqual(decryptTraeDatabase(again), plain)
})

test('trae-ide: turnsFromExchanges groups one user question with its assistant reply', () => {
  const { turns, lastSeq } = turnsFromExchanges([
    { role: 'user', text: 'Q1', seq: 1, time: 1000 },
    { role: 'assistant', text: '', calls: [{ id: 'c1' }], seq: 2, time: 2000 },
    { role: 'assistant', text: 'A1', reasoning: 'R1', seq: 3, time: 2000 },
    { role: 'assistant', text: 'A2', seq: 4, time: 2000 },
    { role: 'user', text: 'Q2', seq: 5, time: 3000 },
  ])
  assert.equal(turns.length, 1)
  assert.deepEqual(turns[0], { userText: 'Q1', assistantText: 'A1\n\nA2', assistantReasoning: 'R1', time: 1000 })
  assert.equal(lastSeq, 4, 'the trailing question without a reply is left for the next export')
})

test('trae-ide: a running TRAE process is detected (and an unreadable process list is an error)', async () => {
  assert.equal(await traeIdeProcessesRunning({ _exec: async () => 'node /tmp/dsh server\n' }), false)
  assert.equal(await traeIdeProcessesRunning({ _exec: async () => '/usr/share/trae-cn/trae-cn --ozone-platform=x11\n' }), true)
  assert.equal(await traeIdeProcessesRunning({ _exec: async () => 'electron --user-data-dir=/home/u/.config/Trae CN --type=utility\n' }), true)
  await assert.rejects(() => traeIdeProcessesRunning({ _exec: async () => { throw new Error('ssh down') } }), /cannot check whether TRAE is running/)
})

test('trae-ide: offline export appends turns, keeps a backup and verifies by re-reading', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trae-ide-export-test-'))
  try {
    const dbPath = path.join(dir, 'database.db')
    const backupDir = path.join(dir, 'backups')
    const original = Buffer.from(encrypted)
    await fs.writeFile(dbPath, original)
    const transport = new LocalTransport()
    const result = await appendTraeIdeTurns({
      transport, dbPath, sessionId: 's1', backupDir,
      turns: [{ userText: 'DSH follow-up question', assistantText: 'DSH follow-up answer', assistantReasoning: 'DSH thought', time: 1797494000000 }],
      isRunning: async () => false,
    })
    assert.equal(result.appendedTurns, 1)
    assert.equal(result.addedMessageIds.length, 2)
    assert.equal(result.previousCount, 4)
    assert.equal(result.totalMessages, 6)
    assert.ok(result.backupDir.startsWith(backupDir))
    assert.ok((await fs.readdir(result.backupDir)).includes('database.db'), 'the database backup was not kept')

    const updated = await fs.readFile(dbPath)
    assert.equal(updated.equals(original), false)
    assert.equal(isPlainSqlite(updated), false, 'the rewritten store must be encrypted again')
    const all = await readTraeMessagesFromSnapshot({ dbBuffer: updated, sessionId: 's1', fromSeq: 0 })
    assert.equal(all.records.length, 6)
    assert.equal(all.records[4].text, 'DSH follow-up question')
    assert.equal(all.records[5].text, 'DSH follow-up answer')
    assert.match(all.records[5].reasoning, /DSH thought/)
    const rows = await listTraeSessionsFromSnapshot({ dbBuffer: updated, dbPath, stat: { size: updated.length, mtimeMs: 1 } })
    assert.equal(rows.find(row => row.id === 's1').count, 6)
    // The finish plan item must look like one TRAE itself writes: the IDE does
    // not render a bare finish item (the first export showed a blank answer).
    const plainAfter = decryptTraeDatabase(updated).toString('utf8')
    assert.match(plainAfter, /"agent_id":"solo_agent"/)
    assert.match(plainAfter, /"agent_status":\{[^}]*"status":"completed"/)
    assert.match(plainAfter, /"name":"finish","params":\{[^}]*"summary":"DSH follow-up answer"/)
    assert.match(plainAfter, /"result":\{[^}]*"status":"success"/)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('trae-ide: export refuses while TRAE is running and leaves the file untouched', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trae-ide-guard-test-'))
  try {
    const dbPath = path.join(dir, 'database.db')
    await fs.writeFile(dbPath, encrypted)
    const before = await fs.readFile(dbPath)
    await assert.rejects(() => appendTraeIdeTurns({
      transport: new LocalTransport(), dbPath, sessionId: 's1', backupDir: path.join(dir, 'backups'),
      turns: [{ userText: 'x', assistantText: 'y' }], isRunning: async () => true,
    }), /TRAE IDE still appears to be using/)
    assert.deepEqual(await fs.readFile(dbPath), before)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('trae-ide: a failed export restores the encrypted database from its backup', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'trae-ide-restore-test-'))
  try {
    const dbPath = path.join(dir, 'database.db')
    const original = Buffer.from(encrypted)
    await fs.writeFile(dbPath, original)
    await assert.rejects(() => appendTraeIdeTurns({
      transport: new LocalTransport(), dbPath, sessionId: 'missing-session', backupDir: path.join(dir, 'backups'),
      turns: [{ userText: 'x', assistantText: 'y' }], isRunning: async () => false,
    }), /no longer exists/)
    assert.deepEqual(await fs.readFile(dbPath), original, 'the backup was not restored byte-for-byte')
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})
