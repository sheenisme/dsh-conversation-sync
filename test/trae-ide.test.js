import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import {
  decryptTraeDatabase, listTraeSessionsFromSnapshot, readTraeMessagesFromSnapshot,
  traeIdeDatabaseCandidates, isPlainSqlite,
} from '../lib/trae-ide.js'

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
  assert.equal(s1.dbPath, s1.path, 'path is the database file so stat comparison sees the store')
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
