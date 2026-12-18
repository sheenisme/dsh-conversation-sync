/**
 * TRAE IDE (international "Trae" / "TRAE SOLO", China "Trae CN" / "TRAE SOLO CN")
 * keeps its conversations in an encrypted SQLite database:
 *
 *   <appData>/ModularData/ai-agent/database.db     (newer builds)
 *   <appData>/ModularData/ai-chat/database.db      (older builds)
 *
 * TRAE IDE wraps SQLite with SQLCipher 4 defaults (AES-256-CBC, 4096-byte
 * pages, reserve 80 = 16-byte IV + 64-byte HMAC-SHA512) and encrypts every page
 * with TRAE's shared application key. The key is deterministic (not per-user),
 * which is why reading the user's OWN database works without their account
 * credentials. This module rebuilds a plaintext snapshot in memory (merging the
 * committed WAL frames), writes it to a private temp file, opens it read-only
 * with node:sqlite, and returns normalized session rows / message records for
 * the sync engine.
 *
 * TRAE IDE is IMPORT-ONLY here: the live encrypted page store is never written.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createDecipheriv, createHmac, pbkdf2Sync, timingSafeEqual } from 'node:crypto'
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

const PAGE_SIZE = 4096
const RESERVED = 80
const USABLE = PAGE_SIZE - RESERVED
const SQLITE_HEADER = Buffer.from('SQLite format 3\0', 'latin1')
// TRAE's shared SQLCipher application key (public reverse engineering; same
// value in the CN and international builds).
const TRAE_SQLCIPHER_KEY = '3605f6691095a993f03d5009c918352ef5be31ae31e8f000212b81ff058da773'
// App-data directory names used by the IDE builds. The four roots cover the
// international IDE, the China IDE (this is what `traectl` users on Linux have
// under ~/.config/Trae CN) and the SOLO variants.
const TRAE_APP_NAMES = ['Trae', 'Trae CN', 'TRAE SOLO', 'TRAE SOLO CN']

/** Candidate database paths on a machine, in probe order. */
export function traeIdeDatabaseCandidates(root, env = process.env) {
  const bases = [
    path.posix.join(root, '.config'),
    path.posix.join(root, 'Library', 'Application Support'),
  ]
  if (env?.APPDATA && path.isAbsolute(env.APPDATA)) bases.push(env.APPDATA.replace(/\\/g, '/'))
  const candidates = []
  for (const base of bases) {
    for (const name of TRAE_APP_NAMES) {
      candidates.push(path.posix.join(base, name, 'ModularData', 'ai-agent', 'database.db'))
      candidates.push(path.posix.join(base, name, 'ModularData', 'ai-chat', 'database.db'))
    }
  }
  return [...new Set(candidates)]
}

export function isPlainSqlite(buffer) {
  return Boolean(buffer) && buffer.length >= 16 && buffer.subarray(0, 16).equals(SQLITE_HEADER)
}

/** hmac_key = PBKDF2-HMAC-SHA512(encKey, salt ^ 0x3a, 2, 32). */
function deriveHmacKey(encKey, salt) {
  const masked = Buffer.from(salt.subarray(0, 16).map(byte => byte ^ 0x3a))
  return pbkdf2Sync(encKey, masked, 2, 32, 'sha512')
}

function decryptPage(encKey, hmacKey, page, pageNo) {
  if (page.length !== PAGE_SIZE) throw new Error(`TRAE SQLCipher page ${pageNo} is truncated`)
  const start = pageNo === 1 ? 16 : 0
  const iv = page.subarray(USABLE, USABLE + 16)
  const tag = page.subarray(USABLE + 16, PAGE_SIZE)
  const number = Buffer.alloc(4)
  number.writeUInt32LE(pageNo)
  const expected = createHmac('sha512', hmacKey)
    .update(page.subarray(start, USABLE + 16))
    .update(number)
    .digest()
  if (tag.length !== expected.length || !timingSafeEqual(expected, tag)) {
    const error = new Error(pageNo === 1
      ? 'TRAE database decryption failed: the key does not match this build (TRAE may have rotated its application key)'
      : `TRAE database page ${pageNo} failed the SQLCipher integrity check`)
    error.code = 'TRAE_IDE_BAD_KEY'
    throw error
  }
  const decipher = createDecipheriv('aes-256-cbc', encKey, iv)
  decipher.setAutoPadding(false)
  const plain = Buffer.concat([decipher.update(page.subarray(start, USABLE)), decipher.final()])
  const out = Buffer.alloc(PAGE_SIZE)
  if (pageNo === 1) SQLITE_HEADER.copy(out, 0)
  plain.copy(out, start)
  return out
}

function walChecksum(data, bigEndian, state = [0, 0]) {
  let [a, b] = state
  for (let offset = 0; offset + 8 <= data.length; offset += 8) {
    const x = bigEndian ? data.readUInt32BE(offset) : data.readUInt32LE(offset)
    const y = bigEndian ? data.readUInt32BE(offset + 4) : data.readUInt32LE(offset + 4)
    a = (a + x + b) >>> 0
    b = (b + y + a) >>> 0
  }
  return [a, b]
}

/** Committed WAL frames (page number → encrypted page bytes) and final page count. */
function readCommittedWalPages(wal) {
  const frames = new Map()
  if (!wal || wal.length < 32) return { frames, pageCount: null }
  const magic = wal.readUInt32BE(0)
  if (magic !== 0x377f0682 && magic !== 0x377f0683) throw new Error('Unsupported TRAE WAL format')
  if (wal.readUInt32BE(4) !== 3007000 || wal.readUInt32BE(8) !== PAGE_SIZE) throw new Error('Unsupported TRAE WAL version or page size')
  const bigEndian = magic === 0x377f0683
  let sum = walChecksum(wal.subarray(0, 24), bigEndian)
  if (sum[0] !== wal.readUInt32BE(24) || sum[1] !== wal.readUInt32BE(28)) throw new Error('TRAE WAL header checksum failed')
  const salt = wal.subarray(16, 24)
  const frameSize = 24 + PAGE_SIZE
  let pending = new Map()
  let pageCount = null
  for (let offset = 32; offset + frameSize <= wal.length; offset += frameSize) {
    const header = wal.subarray(offset, offset + 24)
    if (!header.subarray(8, 16).equals(salt)) break
    sum = walChecksum(wal.subarray(offset + 24, offset + frameSize), bigEndian,
      walChecksum(header.subarray(0, 8), bigEndian, sum))
    if (sum[0] !== header.readUInt32BE(16) || sum[1] !== header.readUInt32BE(20)) break
    const pageNo = header.readUInt32BE(0)
    const commit = header.readUInt32BE(4)
    if (!pageNo || pageNo === 0xffffffff || commit === 0xffffffff) break
    pending.set(pageNo, wal.subarray(offset + 24, offset + frameSize))
    if (commit) {
      for (const [page, bytes] of pending) frames.set(page, bytes)
      pending = new Map()
      pageCount = commit
      for (const page of [...frames.keys()]) if (page > commit) frames.delete(page)
    }
  }
  return { frames, pageCount }
}

/**
 * Decrypt a TRAE (SQLCipher 4) database buffer page by page, and merge the
 * committed WAL frames when present. An already-plain SQLite export is
 * returned as-is (some users keep a decrypted copy).
 */
export function decryptTraeDatabase(dbBuffer, walBuffer = null) {
  if (!dbBuffer || dbBuffer.length < PAGE_SIZE) throw new Error('TRAE database is empty or truncated')
  if (isPlainSqlite(dbBuffer)) return Buffer.from(dbBuffer)
  const encKey = Buffer.from(TRAE_SQLCIPHER_KEY, 'hex')
  const hmacKey = deriveHmacKey(encKey, dbBuffer.subarray(0, 16))
  const dbPages = Math.floor(dbBuffer.length / PAGE_SIZE)
  const pages = new Map()
  for (let pageNo = 1; pageNo <= dbPages; pageNo++) {
    pages.set(pageNo, decryptPage(encKey, hmacKey,
      dbBuffer.subarray((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE), pageNo))
  }
  let finalPages = dbPages
  if (walBuffer && walBuffer.length >= 32) {
    const wal = readCommittedWalPages(walBuffer)
    for (const [pageNo, encrypted] of wal.frames) {
      pages.set(pageNo, decryptPage(encKey, hmacKey, encrypted, pageNo))
    }
    if (wal.pageCount) finalPages = wal.pageCount
  }
  const out = Buffer.alloc(finalPages * PAGE_SIZE)
  for (let pageNo = 1; pageNo <= finalPages; pageNo++) {
    const page = pages.get(pageNo)
    if (page) page.copy(out, (pageNo - 1) * PAGE_SIZE)
  }
  // Present the merged snapshot as a standalone rollback-mode database.
  out[18] = 1
  out[19] = 1
  out.writeUInt32BE(finalPages, 28)
  out.writeUInt32BE(out.readUInt32BE(24), 92)
  return out
}

// Discovery runs every few minutes while the panel is open; keep the last
// decrypted snapshot and session list per database so an unchanged database is
// not fetched and decrypted again. Only a couple of snapshots are retained.
const snapshotCache = new Map()
const sessionCache = new Map()
const MAX_SNAPSHOTS = 2

export function clearTraeIdeCache() {
  snapshotCache.clear()
  sessionCache.clear()
}

function fingerprintOf(stat, walStat) {
  return [stat?.size ?? 0, stat?.mtimeMs ?? 0, walStat?.size ?? 0, walStat?.mtimeMs ?? 0].join(':')
}

async function loadSnapshot(transport, dbPath, cacheKey = dbPath) {
  const stat = await transport.stat(dbPath)
  if (!stat) return null
  let walStat = null
  try { walStat = await transport.stat(`${dbPath}-wal`) } catch { /* no WAL is normal */ }
  const fingerprint = fingerprintOf(stat, walStat)
  const cached = snapshotCache.get(cacheKey)
  if (cached && cached.fingerprint === fingerprint) return cached
  for (let attempt = 0; attempt < 2; attempt++) {
    const dbBuffer = await transport.read(dbPath)
    const walBuffer = walStat ? await transport.read(`${dbPath}-wal`) : null
    const after = await transport.stat(dbPath)
    const afterWal = walStat ? await transport.stat(`${dbPath}-wal`).catch(() => null) : null
    if (after && fingerprintOf(after, afterWal) === fingerprint) {
      const entry = { fingerprint, stat, dbBuffer, walBuffer, dbPath }
      snapshotCache.set(cacheKey, entry)
      while (snapshotCache.size > MAX_SNAPSHOTS) snapshotCache.delete(snapshotCache.keys().next().value)
      return entry
    }
  }
  throw new Error('TRAE database changed while it was being read; retry when TRAE is idle')
}

function parseJson(text) {
  if (text && typeof text === 'object') return text
  if (typeof text !== 'string') return null
  try { return JSON.parse(text) } catch { return null }
}

function secondsToMs(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return undefined
  return number < 100000000000 ? Math.trunc(number * 1000) : Math.trunc(number)
}

function tableExists(db, name) {
  try {
    return Boolean(db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
  } catch {
    return false
  }
}

/** User text from chat_message_general.content (JSON array of text blocks). */
function generalContentText(content) {
  const value = parseJson(content)
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value.map(part => {
      if (typeof part === 'string') return part
      if (!part || typeof part !== 'object') return ''
      if (part.type && part.type !== 'text') return ''
      return typeof part.text_content === 'string' ? part.text_content : (typeof part.text === 'string' ? part.text : '')
    }).filter(Boolean).join('\n')
  }
  return ''
}

/** Assistant thinking and final reply from chat_message_task.content. */
function taskContentParts(content) {
  const value = parseJson(content)
  if (!value || !Array.isArray(value.messages)) return { thinking: '', answer: '' }
  const thinking = []
  const answers = []
  for (const entry of value.messages) {
    if (!entry || entry.type !== 'plan_item' || !entry.plan_item) continue
    const item = entry.plan_item
    for (const key of ['reasoning_content', 'thought']) {
      if (typeof item[key] === 'string' && item[key].trim()) thinking.push(item[key].trim())
    }
    const tool = item.tool_call_info && typeof item.tool_call_info === 'object' ? item.tool_call_info : null
    if (tool?.name === 'finish') {
      const summary = tool.params?.summary ?? tool.params?.text
      if (typeof summary === 'string' && summary.trim()) answers.push(summary.trim())
    }
  }
  return { thinking: thinking.join('\n\n'), answer: answers.join('\n\n') }
}

/** Older databases store the raw OpenAI-style messages per request in history_v2. */
function historyRecords(db, sessionId, fromSeq) {
  if (!tableExists(db, 'history_v2')) return { records: [], cursor: fromSeq }
  const rows = db.prepare(
    `SELECT id, messages, created_at FROM history_v2
      WHERE session_id = ? AND (deleted_at IS NULL OR deleted_at = 0)
      ORDER BY id ASC`,
  ).all(sessionId)
  const records = []
  let cursor = 0
  for (const row of rows) {
    const value = parseJson(row.messages)
    const raw = Array.isArray(value?.raw_messages) ? value.raw_messages : []
    const ts = secondsToMs(row.created_at)
    for (const message of raw) {
      const role = message?.role
      if (role !== 'user' && role !== 'assistant') continue
      const text = generalContentText(message.content)
      if (!text.trim()) continue
      // A user turn's system-reminder wrapper is not part of what the person said.
      const clean = role === 'user' ? text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, '').trim() : text.trim()
      if (!clean) continue
      cursor += 1
      if (cursor <= fromSeq) continue
      records.push({
        role, text: clean, ts,
        meta: { sessionId, kind: 'trae-ide-history', messageId: String(row.id) },
      })
    }
  }
  return { records, cursor }
}

function messagesFromDb(db, { sessionId, fromSeq = 0 }) {
  const session = db.prepare(
    'SELECT session_title, created_at, updated_at, deleted_at FROM chat_session WHERE session_id = ?',
  ).get(sessionId)
  if (!session) throw new Error(`TRAE IDE session ${sessionId} no longer exists in the database`)
  const title = typeof session.session_title === 'string' && session.session_title.trim() ? session.session_title.trim() : undefined
  if (tableExists(db, 'chat_message') && tableExists(db, 'chat_message_general') && tableExists(db, 'chat_message_task')) {
    const rows = db.prepare(
      `SELECT m.message_id AS message_id, m.message_type AS message_type, m.message_role AS message_role,
              m.message_index AS message_index, m.created_at AS created_at,
              g.content AS general_content, t.content AS task_content
         FROM chat_message m
         LEFT JOIN chat_message_general g ON g.message_id = m.message_id
         LEFT JOIN chat_message_task t ON t.message_id = m.message_id
        WHERE m.session_id = ? AND (m.deleted_at IS NULL OR m.deleted_at = 0)
        ORDER BY CAST(m.message_index AS INTEGER) ASC, m.id ASC`,
    ).all(sessionId)
    const records = []
    for (const row of rows.slice(fromSeq)) {
      const ts = secondsToMs(row.created_at)
      const meta = { sessionId, kind: 'trae-ide', messageId: row.message_id }
      if (row.message_type === 'general') {
        const text = generalContentText(row.general_content)
        if (text.trim()) records.push({ role: 'user', text: text.trim(), ts, meta: { ...meta, kind: 'trae-ide-user' } })
      } else if (row.message_type === 'task') {
        const { thinking, answer } = taskContentParts(row.task_content)
        if (answer || thinking) {
          records.push({ role: 'assistant', text: answer, reasoning: thinking || undefined, ts, meta })
        }
      }
    }
    return { records, cursor: rows.length, title }
  }
  const fallback = historyRecords(db, sessionId, fromSeq)
  return { ...fallback, title }
}

async function withDecryptedDb(dbBuffer, walBuffer, body) {
  const plain = decryptTraeDatabase(dbBuffer, walBuffer)
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-trae-ide-'))
  const file = path.join(dir, 'database.db')
  try {
    await fs.writeFile(file, plain, { mode: 0o600 })
    const { DatabaseSync } = nodeRequire('node:sqlite')
    const db = new DatabaseSync(file, { readOnly: true })
    try { return await body(db) } finally { try { db.close() } catch { /* already closed */ } }
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** List TRAE IDE sessions from one database (already fetched buffers). */
export async function listTraeSessionsFromSnapshot({ dbBuffer, walBuffer = null, dbPath, stat = {}, onFile = null }) {
  return withDecryptedDb(dbBuffer, walBuffer, db => {
    if (!tableExists(db, 'chat_session')) return []
    const projects = new Map()
    if (tableExists(db, 'project')) {
      try {
        for (const row of db.prepare('SELECT project_id, absolute_path FROM project').all()) projects.set(row.project_id, row.absolute_path)
      } catch { /* directory is a nice-to-have */ }
    }
    const sessions = []
    const rows = db.prepare(
      'SELECT session_id, session_title, project_id, created_at, updated_at, deleted_at FROM chat_session ORDER BY updated_at DESC, session_id ASC',
    ).all()
    for (const row of rows) {
      if (Number(row.deleted_at) > 0) continue
      const id = String(row.session_id)
      const title = String(row.session_title ?? '').trim() || id
      let count = 0
      let preview = ''
      try {
        const table = tableExists(db, 'chat_message') ? 'chat_message' : (tableExists(db, 'history_v2') ? 'history_v2' : null)
        if (table) {
          count = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE session_id = ?`).get(id)?.n ?? 0)
        }
        if (tableExists(db, 'chat_message_general')) {
          const first = db.prepare(
            `SELECT g.content AS content FROM chat_message m
               JOIN chat_message_general g ON g.message_id = m.message_id
              WHERE m.session_id = ? AND m.message_type = 'general'
              ORDER BY CAST(m.message_index AS INTEGER) ASC, m.id ASC LIMIT 1`,
          ).get(id)
          preview = generalContentText(first?.content).slice(0, 120).replace(/\s+/g, ' ').trim()
        }
      } catch { /* count and preview are best-effort */ }
      sessions.push({
        id,
        kind: 'traeIde',
        name: title,
        title,
        // `path` is what becomes the binding's externalPath: the database file,
        // so stat-based comparison sees changes to the store. The row id is the
        // session selector inside it.
        path: dbPath,
        dbPath,
        externalSessionId: id,
        directory: projects.get(row.project_id),
        size: onFile?.size ?? stat.size ?? 0,
        mtimeMs: secondsToMs(row.updated_at) ?? stat.mtimeMs ?? 0,
        count,
        countTruncated: false,
        preview,
        importable: count > 0,
      })
    }
    return sessions
  })
}

/** List sessions of a TRAE IDE database through a transport (local or SSH). */
export async function listTraeIdeSessions({ transport, dbPath, cacheKey = dbPath }) {
  const snapshot = await loadSnapshot(transport, dbPath, cacheKey)
  if (!snapshot) return []
  const cached = sessionCache.get(cacheKey)
  if (cached && cached.fingerprint === snapshot.fingerprint) return cached.rows
  const rows = await listTraeSessionsFromSnapshot({
    dbBuffer: snapshot.dbBuffer, walBuffer: snapshot.walBuffer, dbPath, stat: snapshot.stat,
  })
  sessionCache.set(cacheKey, { fingerprint: snapshot.fingerprint, rows })
  return rows
}

/** Read messages of one TRAE IDE session from already fetched buffers. */
export async function readTraeMessagesFromSnapshot({ dbBuffer, walBuffer = null, sessionId, fromSeq = 0 }) {
  return withDecryptedDb(dbBuffer, walBuffer, db => messagesFromDb(db, { sessionId, fromSeq }))
}

/** Read messages of one TRAE IDE session through a transport (local or SSH). */
export async function readTraeIdeMessages({ transport, dbPath, cacheKey = dbPath, sessionId, fromSeq = 0 }) {
  const snapshot = await loadSnapshot(transport, dbPath, cacheKey)
  if (!snapshot) throw new Error(`TRAE IDE database not found: ${dbPath}`)
  return readTraeMessagesFromSnapshot({
    dbBuffer: snapshot.dbBuffer, walBuffer: snapshot.walBuffer, sessionId, fromSeq,
  })
}
