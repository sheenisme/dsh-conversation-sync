/**
 * OpenCode (opencode.ai) stores every session in one SQLite database:
 *   ${XDG_DATA_HOME:-~/.local/share}/opencode/opencode.db
 * Tables used here (from the official schema):
 *   session(id, title, directory, time_created, ...)      (older: session_v2)
 *   session_message(id, session_id, type, seq, time_created, data)
 * `type` is the role tag (user / assistant / system / ...); message content is
 * JSON in `data`. We read a *copy* of the database so a live OpenCode process
 * never contends with us for a lock, and open it read-only.
 */

import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

/** Read a message `data` blob into plain text, tolerating every known shape. */
function messageText(type, data) {
  if (!data) return ''
  let value
  try { value = typeof data === 'string' ? JSON.parse(data) : data } catch { return '' }
  const parts = []
  const push = text => { if (typeof text === 'string' && text.trim()) parts.push(text) }
  // user: { text }  |  assistant: { content: [ {type:'text'|'reasoning'|'tool', ...} ] }
  if (typeof value.text === 'string') push(value.text)
  if (typeof value.prompt === 'string') push(value.prompt)
  if (Array.isArray(value.content)) {
    for (const block of value.content) {
      if (!block || typeof block !== 'object') { push(block); continue }
      if (block.type === 'text') push(block.text)
      else if (block.type === 'reasoning') push(`[thinking] ${block.text ?? ''}`)
      else if (block.type === 'tool') {
        const state = block.state ?? {}
        const input = state.input ?? block.input
        push(`[tool_call ${block.name ?? 'tool'}] ${typeof input === 'string' ? input : JSON.stringify(input ?? {})}`)
        const out = state.content ?? state.output
        if (out) push(`[tool_result ${block.name ?? 'tool'}] ${typeof out === 'string' ? out : JSON.stringify(out)}`)
      }
    }
  }
  return parts.join('\n')
}

const ROLE_MAP = { user: 'user', assistant: 'assistant', system: 'system', shell: 'tool', skill: 'system', synthetic: 'system' }

/**
 * Older OpenCode releases keep messages as `message` rows plus `part` rows,
 * newer ones as `session_message` rows. Both may exist in one database, so we
 * detect which one actually carries data instead of trusting the schema alone.
 */
function hasRows(db, table) {
  try {
    return Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n) > 0
  } catch {
    return false
  }
}

/** Text of one `part` row (older layout). */
function partText(data) {
  let value
  try { value = typeof data === 'string' ? JSON.parse(data) : data } catch { return '' }
  if (!value || typeof value !== 'object') return ''
  switch (value.type) {
    case 'text': return value.text ?? ''
    case 'reasoning': return `[thinking] ${value.text ?? ''}`
    case 'tool': {
      const state = value.state ?? {}
      const input = state.input ?? value.input
      const out = state.content ?? state.output ?? state.error
      const lines = [`[tool_call ${value.tool ?? value.name ?? 'tool'}] ${typeof input === 'string' ? input : JSON.stringify(input ?? {})}`]
      if (out) lines.push(`[tool_result ${value.tool ?? value.name ?? 'tool'}] ${typeof out === 'string' ? out : JSON.stringify(out)}`)
      return lines.join('\n')
    }
    case 'file': return value.filename ? `[file ${value.filename}]` : ''
    default: return value.text ?? ''
  }
}

/** Copy the DB (plus WAL/SHM siblings) to a temp dir so we never lock it. */
async function withDatabaseCopy(file, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cs-opencode-'))
  const target = path.join(dir, 'opencode.db')
  try {
    await fs.copyFile(file, target)
    for (const suffix of ['-wal', '-shm']) {
      try { await fs.copyFile(file + suffix, target + suffix) } catch { /* absent */ }
    }
    return await fn(target)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

/** Pick the session table this database actually has (schema changed over time). */
function sessionTable(db) {
  const names = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => String(row.name)))
  for (const candidate of ['session', 'session_v2']) {
    if (names.has(candidate)) return candidate
  }
  return undefined
}

function openDb(dbFile) {
  // node:sqlite is built into Node >= 22.5; import lazily so older hosts that
  // only use the JSONL adapters never load it.
  const { DatabaseSync } = nodeRequire('node:sqlite')
  const db = new DatabaseSync(dbFile, { readOnly: true })
  return db
}

/** List OpenCode sessions with a first-user-message preview. */
export async function listOpenCodeSessions({ file, limit = 2000 } = {}) {
  if (!file) return []
  return withDatabaseCopy(file, async dbFile => {
    const db = openDb(dbFile)
    try {
      const table = sessionTable(db)
      if (!table) return []
      const modern = hasRows(db, 'session_message')
      const counter = modern
        ? '(SELECT COUNT(*) FROM session_message m WHERE m.session_id = s.id)'
        : 'COALESCE((SELECT COUNT(*) FROM message m WHERE m.session_id = s.id), 0)'
      const rows = db.prepare(
        `SELECT s.id AS id, s.title AS title, s.time_created AS created,
                ${counter} AS count
           FROM ${table} s
          ORDER BY s.time_created DESC
          LIMIT ?`,
      ).all(limit)
      const sessions = []
      for (const row of rows) {
        let preview = ''
        try {
          if (modern) {
            const first = db.prepare(
              `SELECT type, data FROM session_message WHERE session_id = ? ORDER BY seq ASC LIMIT 1`,
            ).get(row.id)
            if (first) preview = messageText(first.type, first.data).slice(0, 80)
          } else {
            const first = db.prepare(
              `SELECT p.data AS data FROM part p
                 JOIN message m ON m.id = p.message_id
                WHERE m.session_id = ? ORDER BY m.time_created ASC, p.time_created ASC LIMIT 20`,
            ).all(row.id)
            preview = first.map(part => partText(part.data)).filter(Boolean).join(' ').slice(0, 80)
          }
        } catch { /* preview is best-effort */ }
        const title = String(row.title ?? '').trim() || String(row.id)
        sessions.push({
          id: String(row.id),
          kind: 'opencode',
          name: title,
          // OpenCode stores a real title, unlike the file-based tools, so the
          // human label and the internal id happen to agree here.
          title,
          path: String(row.id), // the DB row id, resolved with the machine's db path
          dbPath: file,
          size: 0,
          mtimeMs: Number(row.created ?? 0),
          count: Number(row.count ?? 0),
          countTruncated: false,
          preview,
        })
      }
      return sessions
    } finally {
      try { db.close() } catch { /* already closed */ }
    }
  })
}

/**
 * Read messages starting at `fromSeq`, where `fromSeq` is the first seq not yet
 * consumed (same convention as DSH's own session reads). The returned cursor is
 * the next `fromSeq` to pass on the following poll.
 */
export async function readOpenCodeMessages({ file, sessionId, fromSeq = 0 } = {}) {
  if (!file) return { records: [], cursor: fromSeq }
  return withDatabaseCopy(file, async dbFile => {
    const db = openDb(dbFile)
    try {
      if (!hasRows(db, 'session_message')) return readOpenCodeParts(db, sessionId, fromSeq)
      const rows = db.prepare(
        `SELECT seq, type, time_created, data FROM session_message
          WHERE session_id = ? AND seq >= ? ORDER BY seq ASC`,
      ).all(sessionId, fromSeq)
      const records = []
      let cursor = fromSeq
      for (const row of rows) {
        cursor = Math.max(cursor, Number(row.seq ?? 0) + 1)
        records.push(...opencodeRecords(row.type, row.data, {
          sessionId, seq: Number(row.seq ?? 0), ts: Number(row.time_created ?? 0) || null,
        }))
      }
      return { records, cursor }
    } finally {
      try { db.close() } catch { /* already closed */ }
    }
  })
}

/** Parse a JSON column that may already be an object. */
function jsonValue(data) {
  if (data && typeof data === 'object') return data
  try { return JSON.parse(data) } catch { return undefined }
}

/** Tool output as plain text: state.content/output/error, string or block array. */
function toolOutputText(state) {
  const out = state?.content ?? state?.output ?? state?.error
  if (typeof out === 'string') return out
  if (Array.isArray(out)) return out.map(block => (typeof block === 'string' ? block : block?.type === 'text' ? block.text ?? '' : JSON.stringify(block ?? ''))).filter(Boolean).join('\n')
  if (out === undefined || out === null) return ''
  return JSON.stringify(out)
}

/**
 * Convert one OpenCode message into DSH-shaped records.
 *
 * The old reader flattened thinking, tool calls and tool results into a
 * single text blob. Imported into DSH that produced an assistant message that
 * merely *talked about* using tools: no tool/call -> tool/result lifecycle, no
 * reasoning block, and on resume the model saw prose like
 * "[tool_call bash] ..." instead of its own tool history. Here the parts stay
 * structured:
 *   text                -> assistant/user text
 *   reasoning           -> assistant reasoning block
 *   tool                -> advertised call + its paired result record
 *   file/patch/subtask  -> honest text placeholder (images are not fetched)
 */
function opencodeRecords(type, data, context) {
  const value = jsonValue(data)
  if (!value || typeof value !== 'object') return []
  const { sessionId, seq, ts } = context
  const meta = { sessionId, seq, kind: type }
  if (type === 'user') {
    const parts = []
    if (typeof value.text === 'string' && value.text.trim()) parts.push(value.text)
    if (typeof value.prompt === 'string' && value.prompt.trim()) parts.push(value.prompt)
    if (Array.isArray(value.content)) {
      for (const block of value.content) {
        if (typeof block === 'string') parts.push(block)
        else if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      }
    }
    const text = parts.join('\n')
    return text.trim() ? [{ role: 'user', text, ts, meta }] : []
  }
  if (type !== 'assistant') {
    // system / shell / skill / synthetic rows are not part of the dialogue.
    return []
  }
  const texts = []
  const reasoning = []
  const calls = []
  const results = []
  const blocks = Array.isArray(value.content) ? value.content : []
  let index = 0
  for (const block of blocks) {
    index += 1
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string' && block.text) texts.push(block.text)
    else if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()) reasoning.push(block.text)
    else if (block.type === 'tool') {
      const state = block.state && typeof block.state === 'object' ? block.state : {}
      const name = block.name ?? block.tool ?? 'tool'
      const callId = String(block.callID ?? block.callId ?? block.id ?? `opencode-${sessionId}-${seq}-${index}`)
      let input = state.input ?? block.input ?? {}
      const args = typeof input === 'string' ? input : JSON.stringify(input)
      calls.push({ id: callId, name, arguments: args })
      const output = toolOutputText(state)
      const isError = state.status === 'error'
      if (output || isError) {
        results.push({
          role: 'tool', text: output, ts,
          meta: { ...meta, callId, kind: 'tool_result', content: [{ type: 'text', text: output }], ...(isError ? { isError: true } : {}) },
        })
      }
    } else if (block.type === 'file') {
      const filename = block.filename ?? block.name ?? 'unknown'
      texts.push(`[image: ${filename}]`)
    } else if (block.type === 'patch') {
      texts.push(`[patch: ${Array.isArray(block.files) ? block.files.length : 0} files]`)
    } else if (block.type === 'subtask') {
      texts.push(`[subtask: ${block.command ?? ''} — ${block.description ?? ''}]`)
    }
    // step-start / step-finish / compaction and unknown structural blocks are skipped.
  }
  const text = texts.join('\n')
  if (!text && !reasoning.length && !calls.length) return []
  return [
    {
      role: 'assistant', text, ts,
      meta: { ...meta, calls, ...(reasoning.length ? { reasoning: reasoning.join('\n') } : {}) },
    },
    ...results,
  ]
}

/** Read the older `message` + `part` layout, keeping its parts structured. */
function readOpenCodeParts(db, sessionId, fromSeq) {
  let messages
  try {
    messages = db.prepare(
      `SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC`,
    ).all(sessionId)
  } catch {
    return { records: [], cursor: fromSeq }
  }
  const partsOf = db.prepare(
    `SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC`,
  )
  const records = []
  let cursor = fromSeq
  messages.forEach((message, index) => {
    if (index < fromSeq) return // `fromSeq` doubles as a message index here
    cursor = index + 1
    const info = jsonValue(message.data) ?? {}
    const ts = Number(message.time_created ?? 0) || null
    const role = info.role === 'assistant' ? 'assistant' : info.role === 'user' ? 'user' : undefined
    if (!role) return
    const parts = partsOf.all(message.id).map(row => jsonValue(row.data)).filter(Boolean)
    if (role === 'user') {
      const text = parts.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
      if (text.trim()) records.push({ role: 'user', text, ts, meta: { sessionId, messageId: message.id } })
      return
    }
    const content = []
    for (const part of parts) {
      if (part.type === 'text' && typeof part.text === 'string') content.push({ type: 'text', text: part.text })
      else if (part.type === 'reasoning' && typeof part.text === 'string') content.push({ type: 'reasoning', text: part.text })
      else if (part.type === 'tool') {
        const state = part.state && typeof part.state === 'object' ? part.state : {}
        const callId = String(part.callID ?? part.callId ?? part.id ?? `opencode-${sessionId}-${message.id}-${content.length}`)
        const input = state.input ?? part.input ?? {}
        content.push({ type: 'tool', callID: callId, name: part.tool ?? part.name ?? 'tool', state: { ...state, input } })
      } else if (part.type === 'file') {
        content.push({ type: 'text', text: `[image: ${part.filename ?? part.name ?? 'unknown'}]` })
      } else if (part.type === 'patch') {
        content.push({ type: 'text', text: `[patch: ${Array.isArray(part.files) ? part.files.length : 0} files]` })
      } else if (part.type === 'subtask') {
        content.push({ type: 'text', text: `[subtask: ${part.command ?? ''} — ${part.description ?? ''}]` })
      }
    }
    records.push(...opencodeRecords('assistant', { content }, { sessionId, seq: index, ts }))
  })
  return { records, cursor }
}

/** Render a DSH-origin record as an OpenCode session_message row payload. */
export function renderOpenCodeRecord(record, syncId) {
  const type = record.role === 'assistant' ? 'assistant' : 'user'
  const data = type === 'user'
    ? { text: record.text }
    : { content: [{ type: 'text', text: record.text }] }
  return { id: `msg_${syncId}`, type, seq: 0, time_created: record.ts ?? Date.now(), data: JSON.stringify({ ...data, dshSyncId: syncId }) }
}
