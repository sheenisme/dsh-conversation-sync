import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { LocalTransport } from '../lib/transports.js'
import {
  antigravityPaths,
  appendAntigravitySteps,
  decodeFields,
  fieldBytes,
  fieldVarint,
} from '../lib/antigravity-db.js'

const CASCADE = '470b38d2-1b36-4eba-8cfa-ca513ae32430'
const TRAJECTORY = '2c09b680-ba54-489e-9e4d-8a12d7e4843e'
const TS = Buffer.concat([fieldVarint(1, 1797232435), fieldVarint(2, 647998334)])
const stamp = () => fieldBytes(1, TS)

function bytes(text) { return Buffer.from(text, 'utf8') }

function metadataFor({ idx, gen, type }) {
  const f20 = Buffer.concat([
    fieldBytes(1, bytes(TRAJECTORY)),
    fieldVarint(2, idx),
    fieldVarint(3, gen),
    fieldBytes(4, bytes(CASCADE)),
  ])
  const parts = [fieldBytes(1, TS), fieldVarint(3, type === 15 ? 2 : 4)]
  if (type === 15) parts.push(fieldBytes(6, TS), fieldBytes(7, TS), fieldBytes(8, TS), fieldBytes(32, TS))
  parts.push(fieldBytes(12, bytes('a70c2d8b-22be-4279-9a65-5b48ccf282e3')), fieldBytes(20, f20), fieldBytes(26, fieldBytes(1, Buffer.concat([fieldVarint(1, 3), fieldBytes(2, TS)]))), fieldBytes(35, bytes('dc55d802b207435abca3ac81d1101b14')))
  return Buffer.concat(parts)
}

function userPayload(meta, text) {
  const textBytes = bytes(text)
  const input = Buffer.concat([
    fieldBytes(2, textBytes),
    fieldBytes(3, fieldBytes(1, textBytes)),
    fieldBytes(4, Buffer.alloc(0)),
    fieldBytes(12, bytes('ctx-template')),
    fieldBytes(19, bytes('29549778-ffa1-4476-8842-6403a6965175')),
  ])
  return Buffer.concat([fieldVarint(1, 14), fieldVarint(4, 3), fieldBytes(5, meta), fieldBytes(19, input)])
}

function plannerPayload(meta, text) {
  const textBytes = bytes(text)
  const response = Buffer.concat([
    fieldBytes(1, textBytes),
    fieldBytes(6, bytes('NZcfa6DCFomE0PEP3p7KmAg')),
    fieldBytes(8, textBytes),
    fieldVarint(12, 2),
    fieldBytes(14, fieldBytes(2, fieldBytes(1, Buffer.from([1, 2, 3, 4])))),
    fieldBytes(15, bytes('NZcfa6DCFomE0PEP3p7KmAg')),
  ])
  return Buffer.concat([
    fieldVarint(1, 15),
    fieldVarint(4, 3),
    fieldBytes(5, meta),
    fieldBytes(158, fieldBytes(113, fieldBytes(1, bytes('agent_misalignment_response')))),
    fieldBytes(20, response),
  ])
}

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agdb-test-'))
  const base = path.join(root, 'antigravity')
  fs.mkdirSync(path.join(base, 'conversations'), { recursive: true })
  const dbPath = path.join(base, 'conversations', `${CASCADE}.db`)
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, has_subtrajectory INTEGER,
    metadata BLOB, error_details BLOB, permissions BLOB, task_details BLOB, render_info BLOB, step_payload BLOB, step_format INTEGER);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);`)
  const insert = db.prepare(`INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format)
    VALUES (?, ?, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)`)
  const m0 = metadataFor({ idx: 0, gen: 0, type: 14 })
  insert.run(0, 14, m0, userPayload(m0, 'first question'))
  const m1 = metadataFor({ idx: 1, gen: 1, type: 15 })
  insert.run(1, 15, m1, plannerPayload(m1, 'first answer'))
  const gm = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)')
  gm.run(0, Buffer.concat([fieldBytes(4, bytes('11111111-1111-4111-8111-111111111111')), fieldBytes(1, bytes('prompt'))]))
  gm.run(1, Buffer.concat([fieldBytes(4, bytes('22222222-2222-4222-8222-222222222222')), fieldBytes(1, bytes('prompt'))]))
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 4, 1)').run(TRAJECTORY, CASCADE)
  db.close()

  const summaries = new DatabaseSync(path.join(base, 'conversation_summaries.db'))
  summaries.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
      last_modified_time TEXT, last_user_input_time TEXT, last_user_input_step_index INTEGER, raw_summary BLOB);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, chunk_index UNINDEXED, chunk_first_step UNINDEXED,
      chunk_last_step UNINDEXED, last_modified_time UNINDEXED, step_count UNINDEXED, last_step_created_at UNINDEXED, archived UNINDEXED,
      user_step_byte_offsets UNINDEXED, agent_step_byte_offsets UNINDEXED, title, workspace, project, user_body, agent_body);`)
  const raw = Buffer.concat([
    fieldBytes(1, bytes('Title')),
    fieldVarint(2, 2),
    fieldBytes(3, TS),
    fieldBytes(4, bytes(TRAJECTORY)),
    fieldBytes(10, TS),
    fieldVarint(16, 0),
  ])
  summaries.prepare(`INSERT INTO conversation_summaries (conversation_id, title, preview, step_count, last_modified_time, last_user_input_time, last_user_input_step_index, raw_summary)
    VALUES (?, 'Title', 'Title', 2, '2026-01-01 00:00:00.000000000+00:00', '2026-01-01 00:00:00.000000000+00:00', 0, ?)`).run(CASCADE, raw)
  summaries.prepare(`INSERT INTO conversations_fts (conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time, step_count, last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets, title, workspace, project, user_body, agent_body)
    VALUES (?, -1, 0, 0, 0, 2, 0, 0, '', '', 'Title', 'proj', 'proj', '', '')`).run(CASCADE)
  summaries.close()

  const hub = Buffer.concat([fieldBytes(1, Buffer.concat([fieldBytes(1, bytes(CASCADE)), fieldBytes(2, raw)]))])
  fs.writeFileSync(path.join(base, 'agyhub_summaries_proto.pb'), hub)
  const transcript = path.join(base, 'brain', CASCADE, '.system_generated', 'logs', 'transcript.jsonl')
  fs.mkdirSync(path.dirname(transcript), { recursive: true })
  fs.writeFileSync(transcript, '')
  return { root, base, transcript, dbPath }
}

test('antigravityPaths derives the data root and conversation id from the transcript path', () => {
  const paths = antigravityPaths(`/home/u/.gemini/antigravity/brain/${CASCADE}/.system_generated/logs/transcript.jsonl`)
  assert.equal(paths.base, '/home/u/.gemini/antigravity')
  assert.equal(paths.cascadeId, CASCADE)
  assert.equal(paths.conversationDb, `/home/u/.gemini/antigravity/conversations/${CASCADE}.db`)
  assert.equal(paths.summariesDb, '/home/u/.gemini/antigravity/conversation_summaries.db')
  assert.equal(paths.hubPb, '/home/u/.gemini/antigravity/agyhub_summaries_proto.pb')
  assert.equal(antigravityPaths('/tmp/elsewhere/transcript.jsonl'), undefined)
})

test('appendAntigravitySteps writes user and model steps the IDE can decode', async () => {
  const fixture = makeFixture()
  try {
    const transport = new LocalTransport()
    const result = await appendAntigravitySteps({
      transport,
      externalPath: fixture.transcript,
      entries: [
        { role: 'user', text: '新的问题 ✅', time: Date.now() },
        { role: 'assistant', text: '新的回答', time: Date.now() + 1000 },
        { role: 'user', text: 'second', time: Date.now() + 2000 },
      ],
    })
    assert.equal(result.written, 3)
    const db = new DatabaseSync(fixture.dbPath, { readOnly: true })
    const rows = db.prepare('SELECT idx, step_type, metadata, step_payload FROM steps ORDER BY idx').all()
    assert.deepEqual(rows.map(row => row.step_type), [14, 15, 14, 15, 14])
    // Every metadata and payload, including the nested user/model messages, parses strictly.
    for (const row of rows) {
      const meta = decodeFields(Buffer.from(row.metadata))
      decodeFields(Buffer.from(row.step_payload))
      const f20 = meta.find(field => field.no === 20)
      assert.ok(f20, `row ${row.idx} keeps the trajectory envelope`)
      decodeFields(f20.value)
    }
    const added = rows[2]
    const payload = decodeFields(Buffer.from(added.step_payload))
    const input = decodeFields(payload.find(field => field.no === 19).value)
    const wrapped = decodeFields(input.find(field => field.no === 3).value)
    assert.equal(Buffer.from(wrapped.find(field => field.no === 1).value).toString('utf8'), '新的问题 ✅')
    const planner = decodeFields(Buffer.from(rows[3].step_payload))
    const response = decodeFields(planner.find(field => field.no === 20).value)
    assert.equal(Buffer.from(response.find(field => field.no === 1).value).toString('utf8'), '新的回答')
    // Generation indices continue from the last one and gen_metadata keeps up.
    const genOf = row => Number(decodeFields(decodeFields(Buffer.from(row.metadata)).find(field => field.no === 20).value).find(field => field.no === 3).value)
    assert.deepEqual(rows.map(genOf), [0, 1, 1, 2, 2])
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM gen_metadata').get().count, 3)
    db.close()

    const summaries = new DatabaseSync(path.join(fixture.base, 'conversation_summaries.db'), { readOnly: true })
    const summary = summaries.prepare('SELECT step_count, last_user_input_step_index, raw_summary FROM conversation_summaries').get()
    assert.equal(summary.step_count, 5)
    assert.equal(summary.last_user_input_step_index, 4)
    const raw = decodeFields(Buffer.from(summary.raw_summary))
    assert.equal(raw.find(field => field.no === 2).value, 5)
    assert.equal(raw.find(field => field.no === 16).value, 4)
    const chunks = summaries.prepare('SELECT chunk_index, chunk_first_step, chunk_last_step, step_count, user_body, agent_body FROM conversations_fts ORDER BY chunk_index').all()
    assert.equal(chunks[0].step_count, 5)
    assert.equal(chunks[1].chunk_first_step, 2)
    assert.equal(chunks[1].chunk_last_step, 4)
    assert.match(chunks[1].user_body, /新的问题/)
    summaries.close()

    const hub = decodeFields(fs.readFileSync(path.join(fixture.base, 'agyhub_summaries_proto.pb')))
    const entry = decodeFields(hub[0].value)
    const hubRaw = decodeFields(entry.find(field => field.no === 2).value)
    assert.equal(hubRaw.find(field => field.no === 2).value, 5)
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})

test('appendAntigravitySteps repairs a malformed user wrapper and duplicate generation index', async () => {
  const fixture = makeFixture()
  try {
    const db = new DatabaseSync(fixture.dbPath)
    // A row written the way an older attempt did: field 3 declares 59 bytes but
    // the text is only 4 bytes long.
    const meta = metadataFor({ idx: 2, gen: 1, type: 14 })
    const badInput = Buffer.concat([
      fieldBytes(2, bytes('OK!!')),
      fieldBytes(3, Buffer.concat([Buffer.from([0x0a, 0x3b]), bytes('OK!!')])),
      fieldBytes(4, Buffer.alloc(0)),
    ])
    const badPayload = Buffer.concat([fieldVarint(1, 14), fieldVarint(4, 3), fieldBytes(5, meta), fieldBytes(19, badInput)])
    db.prepare(`INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (2, 14, 3, 0, ?, ?, 0)`).run(meta, badPayload)
    // A planner row that reused generation 1 instead of taking the next index.
    const dupMeta = metadataFor({ idx: 3, gen: 1, type: 15 })
    db.prepare(`INSERT INTO steps (idx, step_type, status, has_subtrajectory, metadata, step_payload, step_format) VALUES (3, 15, 3, 0, ?, ?, 0)`).run(dupMeta, plannerPayload(dupMeta, 'late answer'))
    db.close()

    const transport = new LocalTransport()
    const result = await appendAntigravitySteps({ transport, externalPath: fixture.transcript, entries: [] })
    assert.equal(result.written, 0)
    assert.equal(result.repaired, 1)

    const check = new DatabaseSync(fixture.dbPath, { readOnly: true })
    const row = check.prepare('SELECT step_payload FROM steps WHERE idx = 2').get()
    const payload = decodeFields(Buffer.from(row.step_payload))
    const input = decodeFields(payload.find(field => field.no === 19).value)
    const wrapped = decodeFields(input.find(field => field.no === 3).value)
    assert.equal(Buffer.from(wrapped.find(field => field.no === 1).value).toString('utf8'), 'OK!!')
    const fixed = check.prepare('SELECT metadata FROM steps WHERE idx = 3').get()
    const gen = decodeFields(decodeFields(Buffer.from(fixed.metadata)).find(field => field.no === 20).value).find(field => field.no === 3).value
    assert.equal(gen, 2, 'the duplicate generation index is advanced')
    assert.equal(check.prepare('SELECT COUNT(*) AS count FROM gen_metadata').get().count, 3, 'a gen_metadata row is added for the new generation')
    check.close()
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true })
  }
})
