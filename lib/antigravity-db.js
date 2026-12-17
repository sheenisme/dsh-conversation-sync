import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

/**
 * Antigravity (the IDE) does not read the JSONL transcript we write: that file
 * is only a display mirror. A conversation is the `conversations/<id>.db`
 * SQLite database — one protobuf `Step` per row in `steps` — plus a row in
 * `conversation_summaries.db` and an entry in `agyhub_summaries_proto.pb` that
 * make it visible in the picker. This module appends the new user/model turns
 * to those stores, cloning the shape of the last real rows of the same kind so
 * the database keeps the format the installed build already wrote.
 *
 * The transcript's path is `.../antigravity/brain/<id>/.system_generated/logs/transcript.jsonl`,
 * so the data root is four levels up and the conversation id is the directory
 * under `brain/`.
 */
export function antigravityPaths(externalPath) {
  if (typeof externalPath !== 'string' || !externalPath) return undefined
  const normalized = externalPath.replace(/\\/g, '/')
  const parts = normalized.split('/')
  const logsIndex = parts.lastIndexOf('logs')
  if (logsIndex < 2 || parts[logsIndex + 1] !== 'transcript.jsonl') return undefined
  const systemGenerated = parts[logsIndex - 1]
  const cascadeId = parts[logsIndex - 2]
  const brain = parts[logsIndex - 3]
  if (systemGenerated !== '.system_generated' || brain !== 'brain' || !cascadeId) return undefined
  const base = parts.slice(0, logsIndex - 3).join('/') || '/'
  const join = (...rest) => path.posix.join(base, ...rest)
  return {
    base,
    cascadeId,
    conversationDb: join('conversations', `${cascadeId}.db`),
    summariesDb: join('conversation_summaries.db'),
    hubPb: join('agyhub_summaries_proto.pb'),
  }
}

// ---------------------------------------------------------- protobuf codec

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (value === undefined || value === null) return Buffer.alloc(0)
  return Buffer.from(value)
}

export function encodeVarint(value) {
  let n = typeof value === 'bigint' ? value : BigInt(Math.trunc(Number(value) || 0))
  if (n < 0n) n = BigInt.asUintN(64, n)
  const out = []
  do {
    let byte = Number(n & 0x7fn)
    n >>= 7n
    if (n > 0n) byte |= 0x80
    out.push(byte)
  } while (n > 0n)
  return Buffer.from(out)
}

function tag(no, wire) {
  return encodeVarint((no << 3) | wire)
}

export function fieldVarint(no, value) {
  return Buffer.concat([tag(no, 0), encodeVarint(value)])
}

export function fieldBytes(no, bytes) {
  const buffer = toBuffer(bytes)
  return Buffer.concat([tag(no, 2), encodeVarint(buffer.length), buffer])
}

function readVarint(buffer, pos) {
  let result = 0n
  let shift = 0n
  for (;;) {
    if (pos >= buffer.length) throw new Error('truncated varint')
    const byte = buffer[pos++]
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) break
    shift += 7n
    if (shift > 70n) throw new Error('varint too long')
  }
  return [result <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(result) : result, pos]
}

/** Decode one message level strictly: any malformed field throws. */
export function decodeFields(input) {
  const buffer = toBuffer(input)
  const fields = []
  let pos = 0
  while (pos < buffer.length) {
    const start = pos
    const [key, afterKey] = readVarint(buffer, pos)
    pos = afterKey
    const no = Number(key) >> 3
    const wire = Number(key) & 7
    if (!no) throw new Error('invalid field number 0')
    let value
    if (wire === 0) {
      const [v, next] = readVarint(buffer, pos)
      value = v
      pos = next
    } else if (wire === 1) {
      if (pos + 8 > buffer.length) throw new Error('truncated fixed64')
      value = buffer.subarray(pos, pos + 8)
      pos += 8
    } else if (wire === 2) {
      const [len, next] = readVarint(buffer, pos)
      const size = Number(len)
      if (!Number.isSafeInteger(size) || size < 0 || next + size > buffer.length) {
        throw new Error(`length ${len} exceeds buffer`)
      }
      value = buffer.subarray(next, next + size)
      pos = next + size
    } else if (wire === 5) {
      if (pos + 4 > buffer.length) throw new Error('truncated fixed32')
      value = buffer.subarray(pos, pos + 4)
      pos += 4
    } else {
      throw new Error(`invalid wire type ${wire}`)
    }
    fields.push({ no, wire, value, raw: buffer.subarray(start, pos) })
  }
  return fields
}

function firstField(fields, no) {
  return fields.find(field => field.no === no)
}

/** Rebuild a message, replacing only the fields the mapper returns bytes for. */
function mapFields(input, mapper) {
  const parts = []
  for (const field of decodeFields(input)) {
    const replacement = mapper(field)
    if (replacement === undefined) parts.push(field.raw)
    else if (replacement) parts.push(replacement)
  }
  return Buffer.concat(parts)
}

function timestampParts(ms) {
  const total = Math.max(0, Math.trunc(Number(ms) || 0))
  return { sec: Math.floor(total / 1000), nano: (total % 1000) * 1_000_000 }
}

function timestampBytes(ms) {
  const { sec, nano } = timestampParts(ms)
  return Buffer.concat([fieldVarint(1, sec), fieldVarint(2, nano)])
}

function numeric(value) {
  return typeof value === 'bigint' ? Number(value) : Number(value)
}

// ----------------------------------------------------------- row building

function patchMetadata(template, { idx, gen, nowMs, uuid }) {
  const stamp = timestampBytes(nowMs)
  return mapFields(template, field => {
    if (field.no === 1) return fieldBytes(1, stamp)
    if (field.no === 12) return fieldBytes(12, Buffer.from(uuid))
    if (field.no === 20) {
      const sub = mapFields(field.value, inner => {
        if (inner.no === 2) return fieldVarint(2, idx)
        if (inner.no === 3) return fieldVarint(3, gen)
        return undefined
      })
      return fieldBytes(20, sub)
    }
    if (field.no === 26) {
      // Repeated transition wrapper {1: {1: status, 2: timestamp}}.
      const wrapped = mapFields(field.value, innerWrapper => {
        if (innerWrapper.no !== 1) return undefined
        const inner = mapFields(innerWrapper.value, entry => {
          if (entry.no === 2) return fieldBytes(2, stamp)
          return undefined
        })
        return fieldBytes(1, inner)
      })
      return fieldBytes(26, wrapped)
    }
    if (field.no === 6 || field.no === 7 || field.no === 8 || field.no === 32) return fieldBytes(field.no, stamp)
    return undefined
  })
}

function buildUserPayload(templatePayload, metadata, text, uuid) {
  const templateFields = decodeFields(templatePayload)
  const input = firstField(templateFields, 19)
  if (!input) throw new Error('user step template has no field 19')
  const textBytes = Buffer.from(text, 'utf8')
  const rebuiltInput = mapFields(input.value, field => {
    if (field.no === 2) return fieldBytes(2, textBytes)
    // Field 3 is itself a message {1: text}; its length prefix must match the
    // new text, never the template's prefix (a stale prefix is exactly the
    // "cannot parse invalid wire-format data" failure).
    if (field.no === 3) return fieldBytes(3, fieldBytes(1, textBytes))
    if (field.no === 4) return fieldBytes(4, Buffer.alloc(0))
    if (field.no === 19) return fieldBytes(19, Buffer.from(uuid))
    return undefined
  })
  return mapFields(templatePayload, field => {
    if (field.no === 5) return fieldBytes(5, metadata)
    if (field.no === 19) return fieldBytes(19, rebuiltInput)
    return undefined
  })
}

function buildPlannerPayload(templatePayload, metadata, text) {
  const templateFields = decodeFields(templatePayload)
  const response = firstField(templateFields, 20)
  if (!response) throw new Error('planner step template has no field 20')
  const textBytes = Buffer.from(text, 'utf8')
  const rebuiltResponse = mapFields(response.value, field => {
    if (field.no === 1 || field.no === 8) return fieldBytes(field.no, textBytes)
    return undefined
  })
  return mapFields(templatePayload, field => {
    if (field.no === 5) return fieldBytes(5, metadata)
    if (field.no === 20) return fieldBytes(20, rebuiltResponse)
    return undefined
  })
}

function parseRow(raw) {
  return {
    idx: Number(raw.idx),
    stepType: Number(raw.step_type),
    status: Number(raw.status ?? 3),
    metadata: toBuffer(raw.metadata),
    payload: toBuffer(raw.step_payload),
  }
}

function userTextFromPayload(payload) {
  const input = firstField(decodeFields(payload), 19)
  if (!input) return undefined
  const fields = decodeFields(input.value)
  const direct = firstField(fields, 2)
  if (direct && Buffer.isBuffer(direct.value) && direct.value.length) return direct.value.toString('utf8')
  const wrapped = firstField(fields, 3)
  if (wrapped && Buffer.isBuffer(wrapped.value)) {
    try {
      const inner = firstField(decodeFields(wrapped.value), 1)
      if (inner) return toBuffer(inner.value).toString('utf8')
    } catch { /* corrupt wrapper: fall through */ }
  }
  return undefined
}

/** Repair the malformed field-3 wrapper left by older hand-written rows. */
function repairUserPayload(payload) {
  const templateFields = decodeFields(payload)
  const input = firstField(templateFields, 19)
  if (!input) return undefined
  let fields
  try { fields = decodeFields(input.value) } catch { return undefined }
  const wrapped = firstField(fields, 3)
  if (wrapped && Buffer.isBuffer(wrapped.value)) {
    try {
      decodeFields(wrapped.value)
      return undefined // already valid
    } catch { /* needs repair */ }
  }
  const text = userTextFromPayload(payload)
  if (text === undefined) return undefined
  const textBytes = Buffer.from(text, 'utf8')
  const rebuiltInput = mapFields(input.value, field => {
    if (field.no === 3) return fieldBytes(3, fieldBytes(1, textBytes))
    return undefined
  })
  return mapFields(payload, field => {
    if (field.no === 19) return fieldBytes(19, rebuiltInput)
    return undefined
  })
}

function readGen(metadata) {
  try {
    const f20 = firstField(decodeFields(metadata), 20)
    if (!f20) return undefined
    const value = firstField(decodeFields(f20.value), 3)
    return value === undefined ? undefined : numeric(value.value)
  } catch {
    return undefined
  }
}

function writeGen(metadata, payload, gen) {
  const nextMeta = mapFields(metadata, field => {
    if (field.no !== 20) return undefined
    const sub = mapFields(field.value, inner => {
      if (inner.no === 3) return fieldVarint(3, gen)
      return undefined
    })
    return fieldBytes(20, sub)
  })
  const nextPayload = mapFields(payload, field => {
    if (field.no !== 5) return undefined
    return fieldBytes(5, nextMeta)
  })
  return { metadata: nextMeta, payload: nextPayload }
}

// ------------------------------------------------------------- sqlite i/o

async function withDatabase(transport, dbPath, mutate) {
  const stat = await transport.stat(dbPath)
  if (!stat) return undefined
  const { DatabaseSync } = nodeRequire('node:sqlite')
  if (transport.kind === 'local') {
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      return mutate(db)
    } finally {
      db.close()
    }
  }
  // Remote (or any non-local transport): edit a private copy and upload it
  // back, so the plugin does not depend on sqlite3/python being installed on
  // the other machine.
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-antigravity-'))
  try {
    const local = path.join(directory, 'work.db')
    const bytes = await transport.read(dbPath)
    if (!bytes?.length) return undefined
    await fs.writeFile(local, bytes)
    const db = new DatabaseSync(local)
    let result
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      result = mutate(db)
    } finally {
      db.close()
    }
    if (result?.changed !== false) await transport.write(dbPath, await fs.readFile(local))
    return result
  } finally {
    await fs.rm(directory, { recursive: true, force: true })
  }
}

function ensureGenMetadata(db, maxGen) {
  const existing = new Set(db.prepare('SELECT idx FROM gen_metadata').all().map(row => Number(row.idx)))
  if (existing.has(maxGen)) return 0
  const template = db.prepare('SELECT data FROM gen_metadata ORDER BY length(data) ASC LIMIT 1').get()
  if (!template) return 0
  const insert = db.prepare('INSERT INTO gen_metadata (idx, data, size) VALUES (?, ?, 0)')
  let inserted = 0
  for (let gen = 0; gen <= maxGen; gen += 1) {
    if (existing.has(gen)) continue
    let data = toBuffer(template.data)
    // Give the cloned row its own generation id where the schema carries one.
    try {
      data = mapFields(data, field => (field.no === 4 ? fieldBytes(4, Buffer.from(randomUUID())) : undefined))
    } catch { /* keep the template bytes */ }
    insert.run(gen, data)
    inserted += 1
  }
  return inserted
}

function appendToConversationDb(db, entries, nowMs) {
  const rawRows = db.prepare('SELECT idx, step_type, status, metadata, step_payload FROM steps ORDER BY idx').all()
  if (!rawRows.length) return { changed: false, written: 0, reason: 'empty' }
  const rows = rawRows.map(parseRow)
  let repaired = 0
  let changed = false
  const updateRow = db.prepare('UPDATE steps SET metadata = ?, step_payload = ? WHERE idx = ?')

  // Pass 1: repair malformed user rows and keep generation indices consistent.
  let lastGen = 0
  for (const row of rows) {
    let metadata = row.metadata
    let payload = row.payload
    let dirty = false
    if (row.stepType === 14) {
      const fixed = repairUserPayload(payload)
      if (fixed) {
        payload = fixed
        repaired += 1
        dirty = true
      }
    }
    const gen = readGen(metadata)
    if (gen !== undefined) {
      const expected = row.stepType === 15 ? lastGen + 1 : lastGen
      if (gen !== expected) {
        const next = writeGen(metadata, payload, expected)
        metadata = next.metadata
        payload = next.payload
        dirty = true
      }
      lastGen = Math.max(lastGen, expected)
    }
    if (dirty) {
      updateRow.run(metadata, payload, row.idx)
      row.metadata = metadata
      row.payload = payload
      changed = true
    }
  }
  const maxGen = lastGen

  // Templates: the newest valid real rows of each kind.
  const userTemplate = [...rows].reverse().find(row => {
    if (row.stepType !== 14) return false
    try { return userTextFromPayload(row.payload) !== undefined } catch { return false }
  })
  const plannerTemplate = [...rows].reverse().find(row => {
    if (row.stepType !== 15) return false
    try {
      const response = firstField(decodeFields(row.payload), 20)
      return !!response && !!firstField(decodeFields(response.value), 1)
    } catch { return false }
  })
  if (!userTemplate && entries.some(entry => entry.role === 'user')) {
    return { changed, written: 0, repaired, error: 'the Antigravity conversation has no user step to use as a template' }
  }
  if (!plannerTemplate && entries.some(entry => entry.role === 'assistant')) {
    return { changed, written: 0, repaired, error: 'the Antigravity conversation has no model step to use as a template' }
  }

  let nextIdx = Math.max(...rows.map(row => row.idx)) + 1
  const firstNewIdx = nextIdx
  const insert = db.prepare(`INSERT INTO steps
    (idx, step_type, status, has_subtrajectory, metadata, error_details, permissions, task_details, render_info, step_payload, step_format)
    VALUES (?, ?, 3, 0, ?, NULL, NULL, NULL, NULL, ?, 0)`)
  let written = 0
  let lastUserIdx
  const userTexts = []
  const assistantTexts = []
  db.exec('BEGIN IMMEDIATE')
  try {
    for (const entry of entries) {
      const text = String(entry.text ?? '')
      if (!text.trim()) continue
      if (entry.role === 'user') {
        const metadata = patchMetadata(userTemplate.metadata, { idx: nextIdx, gen: lastGen, nowMs: entry.time || nowMs, uuid: randomUUID() })
        const payload = buildUserPayload(userTemplate.payload, metadata, text, randomUUID())
        insert.run(nextIdx, 14, metadata, payload)
        lastUserIdx = nextIdx
        userTexts.push(text)
      } else if (entry.role === 'assistant') {
        lastGen += 1
        const metadata = patchMetadata(plannerTemplate.metadata, { idx: nextIdx, gen: lastGen, nowMs: entry.time || nowMs, uuid: randomUUID() })
        const payload = buildPlannerPayload(plannerTemplate.payload, metadata, text)
        insert.run(nextIdx, 15, metadata, payload)
        assistantTexts.push(text)
      } else continue
      nextIdx += 1
      written += 1
      changed = true
    }
    if (changed) ensureGenMetadata(db, Math.max(maxGen, lastGen))
    db.exec('COMMIT')
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* nothing to roll back */ }
    throw error
  }
  if (!written) return { changed, written: 0, repaired }
  return {
    changed: true,
    written,
    repaired,
    totalSteps: nextIdx,
    firstNewIdx,
    lastNewIdx: nextIdx - 1,
    lastUserIdx,
    userTexts,
    assistantTexts,
    nowMs,
  }
}

function utcTimestamp(ms) {
  const date = new Date(ms)
  const seconds = date.toISOString().slice(0, 19).replace('T', ' ')
  const nano = String((ms % 1000) * 1_000_000).padStart(9, '0')
  return `${seconds}.${nano}+00:00`
}

function updateSummariesDb(db, info) {
  const row = db.prepare(`SELECT conversation_id, step_count, last_user_input_time, last_user_input_step_index, raw_summary
    FROM conversation_summaries WHERE conversation_id = ?`).get(info.cascadeId)
  if (!row) return { changed: false, reason: 'summary row missing' }
  const nowMs = info.nowMs
  const stamp = timestampBytes(nowMs)
  let raw = toBuffer(row.raw_summary)
  raw = mapFields(raw, field => {
    if (field.no === 2) return fieldVarint(2, info.totalSteps)
    if (field.no === 3) return fieldBytes(3, stamp)
    if (field.no === 10 && info.lastUserIdx !== undefined) return fieldBytes(10, stamp)
    if (field.no === 16 && info.lastUserIdx !== undefined) return fieldVarint(16, info.lastUserIdx)
    return undefined
  })
  const userIdx = info.lastUserIdx ?? row.last_user_input_step_index
  const userTime = info.lastUserIdx !== undefined ? utcTimestamp(nowMs) : row.last_user_input_time
  db.prepare(`UPDATE conversation_summaries SET step_count = ?, last_modified_time = ?, last_user_input_time = ?,
    last_user_input_step_index = ?, raw_summary = ? WHERE conversation_id = ?`)
    .run(info.totalSteps, utcTimestamp(nowMs), userTime, userIdx, raw, info.cascadeId)

  // Search index: keep the metadata row current and add a chunk for the new
  // text so the conversation stays searchable without re-chunking history.
  try {
    const ns = BigInt(Math.trunc(nowMs)) * 1_000_000n
    db.prepare('UPDATE conversations_fts SET step_count = ?, last_modified_time = ?, last_step_created_at = ? WHERE conversation_id = ? AND chunk_index = -1')
      .run(info.totalSteps, ns, ns, info.cascadeId)
    if (info.firstNewIdx !== undefined) {
      const next = db.prepare('SELECT MAX(chunk_index) AS maxIndex FROM conversations_fts WHERE conversation_id = ?').get(info.cascadeId)
      const chunkIndex = Math.max(0, Number(next?.maxIndex ?? 0)) + 1
      db.prepare(`INSERT INTO conversations_fts
        (conversation_id, chunk_index, chunk_first_step, chunk_last_step, last_modified_time, step_count, last_step_created_at, archived, user_step_byte_offsets, agent_step_byte_offsets, title, workspace, project, user_body, agent_body)
        VALUES (?, ?, ?, ?, 0, 0, 0, 0, '', '', '', '', '', ?, ?)`)
        .run(info.cascadeId, chunkIndex, info.firstNewIdx, info.lastNewIdx, info.userTexts.join('\n') + (info.userTexts.length ? '\n' : ''), info.assistantTexts.join('\n') + (info.assistantTexts.length ? '\n' : ''))
    }
  } catch { /* the search index is optional for display */ }
  return { changed: true, rawSummary: raw }
}

function patchHubPb(buffer, cascadeId, rawSummary) {
  let changed = false
  const output = mapFields(buffer, field => {
    if (field.no !== 1) return undefined
    let entryFields
    try { entryFields = decodeFields(field.value) } catch { return undefined }
    const id = firstField(entryFields, 1)
    if (!id || toBuffer(id.value).toString('utf8') !== cascadeId) return undefined
    const rebuilt = mapFields(field.value, inner => (inner.no === 2 ? fieldBytes(2, rawSummary) : undefined))
    changed = true
    return fieldBytes(1, rebuilt)
  })
  return changed ? output : undefined
}

/**
 * Append DSH exchanges to an existing Antigravity conversation.
 *
 * `entries` is [{ role: 'user' | 'assistant', text, time }]. Returns
 * { written, repaired, missing? } — `missing` means the conversation has no
 * SQLite database (only the mirror transcript), so nothing could be shown in
 * the IDE.
 */
export async function appendAntigravitySteps({ transport, externalPath, entries }) {
  const paths = antigravityPaths(externalPath)
  if (!paths) return { written: 0, skipped: 'not-antigravity-path' }
  const usable = (entries ?? []).filter(entry => (entry.role === 'user' || entry.role === 'assistant') && String(entry.text ?? '').trim())
  // With no entries this still runs the repair pass over existing rows.
  const nowMs = Date.now()
  const conversation = await withDatabase(transport, paths.conversationDb, db => appendToConversationDb(db, usable, nowMs))
  if (conversation === undefined) return { written: 0, missing: true }
  if (conversation.error) throw new Error(conversation.error)
  if (!conversation.written) return { written: 0, repaired: conversation.repaired ?? 0 }
  let summary
  try {
    summary = await withDatabase(transport, paths.summariesDb, db => updateSummariesDb(db, { ...conversation, cascadeId: paths.cascadeId, nowMs }))
  } catch {
    summary = undefined
  }
  if (summary?.rawSummary) {
    try {
      const pb = await transport.read(paths.hubPb)
      if (pb?.length) {
        const updated = patchHubPb(pb, paths.cascadeId, summary.rawSummary)
        if (updated) await transport.write(paths.hubPb, updated)
      }
    } catch { /* the hub summary file is optional for opening a conversation */ }
  }
  return { written: conversation.written, repaired: conversation.repaired ?? 0 }
}

export const __test = { patchMetadata, buildUserPayload, buildPlannerPayload, patchHubPb, updateSummariesDb }
