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
import { createCipheriv, createDecipheriv, createHmac, pbkdf2Sync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)
const execFileAsync = promisify(execFile)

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
        // The row id is the unique external identity (like OpenCode):
        // `path` is the session selector so every row in one database has a
        // distinct key for selection and binding. The database file is carried
        // separately in `dbPath` and is what stat-based comparison reads.
        path: id,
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

/** Drop cached snapshots/lists for a database after it was modified. */
export function invalidateTraeCache(cacheKey) {
  snapshotCache.delete(cacheKey)
  sessionCache.delete(cacheKey)
}

/**
 * Encrypt a plaintext SQLite image back into SQLCipher 4 pages. `salt` is the
 * 16-byte salt from page 1 of the original store (it only seeds the HMAC key).
 */
export function encryptTraeDatabase(plain, salt = randomBytes(16)) {
  if (!isPlainSqlite(plain)) throw new Error('TRAE export needs a plaintext SQLite database')
  if (plain.length % PAGE_SIZE !== 0) throw new Error('TRAE database length is not page aligned')
  const encKey = Buffer.from(TRAE_SQLCIPHER_KEY, 'hex')
  const saltBytes = Buffer.from(salt).subarray(0, 16)
  const hmacKey = deriveHmacKey(encKey, saltBytes)
  const pages = plain.length / PAGE_SIZE
  const out = Buffer.alloc(plain.length)
  for (let pageNo = 1; pageNo <= pages; pageNo++) {
    const source = plain.subarray((pageNo - 1) * PAGE_SIZE, pageNo * PAGE_SIZE)
    const start = pageNo === 1 ? 16 : 0
    const iv = randomBytes(16)
    const cipher = createCipheriv('aes-256-cbc', encKey, iv)
    cipher.setAutoPadding(false)
    const encrypted = Buffer.concat([cipher.update(source.subarray(start, USABLE)), cipher.final()])
    const page = Buffer.alloc(PAGE_SIZE)
    if (pageNo === 1) saltBytes.copy(page, 0)
    encrypted.copy(page, start)
    iv.copy(page, USABLE)
    const number = Buffer.alloc(4)
    number.writeUInt32LE(pageNo)
    createHmac('sha512', hmacKey).update(page.subarray(start, USABLE + 16)).update(number).digest().copy(page, USABLE + 16)
    page.copy(out, (pageNo - 1) * PAGE_SIZE)
  }
  return out
}

const TRAE_PROCESS_PATTERN = /(?:^|\/)(?:trae-cn|Trae(?: CN| SOLO(?: CN)?)?(?:\.app)?)(?:\/|\s|$)|--user-data-dir=\S*\/Trae(?: CN| SOLO(?: CN)?)(?:\/|\s|$)/i

/**
 * Whether TRAE IDE appears to still be using its database. Export never writes
 * while the IDE holds the SQLite database open: its WAL/cache would be out of
 * sync with the replaced file.
 *
 * On SSH the process list is read through the transport (`ps`). Locally the
 * DSH process sandbox may deny spawning `ps` (EPERM), so the SQLite sidecar
 * files are used instead: while the database has an open WAL-mode connection,
 * `database.db-wal` and `database.db-shm` exist. A stray WAL/SHM from a crash
 * is treated conservatively as "still open" — launch and quit TRAE once to
 * recover it, then export.
 */
export async function traeIdeProcessesRunning(transport, { dbPath } = {}) {
  if (typeof transport?._exec === 'function') {
    let output
    try {
      output = String(await transport._exec('ps -eo args= 2>/dev/null'))
    } catch (error) {
      const wrapped = new Error(`cannot check whether TRAE is running: ${error?.message ?? error}`)
      wrapped.code = 'TRAE_IDE_PROCESS_CHECK'
      throw wrapped
    }
    return output.split('\n').some(line => {
      const value = line.trim()
      if (!value || /^ps -eo args=/.test(value)) return false
      return TRAE_PROCESS_PATTERN.test(value)
    })
  }
  if (dbPath) {
    for (const suffix of ['-wal', '-shm']) {
      try {
        if (await transport.stat(`${dbPath}${suffix}`)) return true
      } catch { /* absence is normal */ }
    }
    return false
  }
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-eo', 'args='], { timeout: 5000 })
    return String(stdout).split('\n').some(line => {
      const value = line.trim()
      if (!value || /^ps -eo args=/.test(value)) return false
      return TRAE_PROCESS_PATTERN.test(value)
    })
  } catch (error) {
    const wrapped = new Error(`cannot check whether TRAE is running: ${error?.message ?? error}`)
    wrapped.code = 'TRAE_IDE_PROCESS_CHECK'
    throw wrapped
  }
}

/**
 * Group DSH exchanges into TRAE turns (one user message + one task/finish
 * reply). A trailing user message without an assistant reply is left for a
 * later export: `lastSeq` only covers complete turns.
 */
export function turnsFromExchanges(exchanges) {
  const turns = []
  let user = null
  let assistant = null
  let lastSeq = -1
  const flush = () => {
    if (user && assistant && (assistant.text || assistant.reasoning)) {
      turns.push({
        userText: user.text,
        assistantText: assistant.text,
        assistantReasoning: assistant.reasoning,
        time: user.time || assistant.time || 0,
      })
      lastSeq = Math.max(lastSeq, user.seq ?? -1, assistant.seq ?? -1)
    }
    user = null
    assistant = null
  }
  for (const exchange of exchanges ?? []) {
    if (!exchange) continue
    if (exchange.role === 'user') {
      if (user && assistant) flush()
      else { user = null; assistant = null }
      const text = String(exchange.text ?? '').trim()
      if (!text) continue
      user = { ...exchange, text }
      assistant = null
      continue
    }
    if (exchange.role !== 'assistant' || !user) continue
    const text = String(exchange.text ?? '').trim()
    const reasoning = String(exchange.reasoning ?? '').trim()
    if (!text && !reasoning && !(exchange.calls?.length)) continue
    if (!assistant) assistant = { text: '', reasoning: '', seq: exchange.seq ?? -1, time: exchange.time }
    if (text) assistant.text = assistant.text ? `${assistant.text}\n\n${text}` : text
    if (reasoning) assistant.reasoning = assistant.reasoning ? `${assistant.reasoning}\n\n${reasoning}` : reasoning
    assistant.seq = Math.max(assistant.seq ?? -1, exchange.seq ?? -1)
    assistant.time = assistant.time || exchange.time
  }
  flush()
  return { turns, lastSeq }
}

function newTraeIds(nowMs) {
  const timestamp = Math.floor(nowMs / 1000).toString(16).padStart(8, '0')
  const base = timestamp + randomBytes(7).toString('hex')
  return { user: `${base}01`, assistant: `${base}02`, turn: `${base}03`, task: `${base}04`, pi: `${base}05` }
}

function newHexId(nowMs) {
  return Math.floor(nowMs / 1000).toString(16).padStart(8, '0') + randomBytes(8).toString('hex')
}

async function backupTraeFiles(transport, dbPath, backupDir) {
  const dir = path.join(backupDir, `trae-ide-${Date.now()}-${randomBytes(4).toString('hex')}`)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  const files = []
  for (const suffix of ['', '-wal', '-shm']) {
    const file = `${dbPath}${suffix}`
    let stat = null
    try { stat = await transport.stat(file) } catch { stat = null }
    if (!stat) { files.push({ suffix, existed: false }); continue }
    const bytes = await transport.read(file)
    const name = `database.db${suffix}`
    await fs.writeFile(path.join(dir, name), bytes, { mode: 0o600 })
    files.push({ suffix, existed: true, name, size: bytes.length })
  }
  return { dir, files }
}

async function restoreTraeFiles(transport, dbPath, backup) {
  for (const entry of backup.files) {
    const file = `${dbPath}${entry.suffix}`
    if (!entry.existed) {
      if (typeof transport.remove === 'function') await transport.remove(file)
      continue
    }
    const bytes = await fs.readFile(path.join(backup.dir, entry.name))
    await transport.write(file, bytes)
  }
}

/**
 * A real TRAE-generated `finish` plan item carries the agent fields and a
 * completed result; the IDE renders an assistant reply from that shape. Our
 * first export only wrote a bare finish item and TRAE showed the answer blank.
 * Use the newest complete finish item in the same session as a template.
 */
function findFinishTemplate(db, sessionId) {
  const candidates = db.prepare(
    `SELECT t.content AS content FROM chat_message_task t
       JOIN chat_message m ON m.message_id = t.message_id
      WHERE m.session_id = ? ORDER BY m.id DESC LIMIT 200`,
  ).all(sessionId)
  for (const row of candidates) {
    const value = parseJson(row.content)
    if (!value || !Array.isArray(value.messages)) continue
    for (const entry of value.messages) {
      const item = entry?.plan_item
      if (item?.tool_call_info?.name === 'finish' && item.agent_id) return item
    }
  }
  return null
}

/**
 * Append DSH turns to an EXISTING TRAE IDE session, with the offline guards:
 * the IDE must not be running, the database+WAL+SHM are backed up first, the
 * encrypted image is replaced atomically, and the result is re-read through the
 * same decrypting reader before reporting success. Any failure restores the
 * backup (database, WAL and SHM).
 */
export async function appendTraeIdeTurns({
  transport, dbPath, cacheKey = dbPath, sessionId, turns, backupDir,
  isRunning, now = Date.now(),
}) {
  if (!Array.isArray(turns) || turns.length === 0) {
    return { appendedTurns: 0, addedMessageIds: [], totalMessages: null, previousCount: null, encryptedBytes: 0, backupDir: null }
  }
  const running = typeof isRunning === 'function' ? await isRunning() : await traeIdeProcessesRunning(transport, { dbPath })
  if (running) {
    const error = new Error('TRAE IDE still appears to be using its database (running process or SQLite WAL/SHM files). Quit TRAE and retry the export.')
    error.code = 'TRAE_IDE_RUNNING'
    throw error
  }
  const snapshot = await loadSnapshot(transport, dbPath, cacheKey)
  if (!snapshot) throw new Error(`TRAE IDE database not found: ${dbPath}`)
  const backup = await backupTraeFiles(transport, dbPath, backupDir)
  const tmpPath = `${dbPath}.dsh-export-${process.pid}-${Date.now()}`
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-trae-ide-export-'))
  let renameAttempted = false
  try {
    const plain = decryptTraeDatabase(snapshot.dbBuffer, snapshot.walBuffer)
    const file = path.join(workDir, 'database.db')
    await fs.writeFile(file, plain, { mode: 0o600 })
    const { DatabaseSync } = nodeRequire('node:sqlite')
    const db = new DatabaseSync(file)
    let addedMessageIds = []
    let previousCount = 0
    let totalMessages = 0
    try {
      db.exec('BEGIN IMMEDIATE')
      const existing = db.prepare(
        `SELECT message_index, message_id, message_type, message_role, user_message_context, created_at
           FROM chat_message WHERE session_id = ? AND (deleted_at IS NULL OR deleted_at = 0)
           ORDER BY CAST(message_index AS INTEGER) ASC, id ASC`,
      ).all(sessionId)
      previousCount = existing.length
      let nextIndex = existing.reduce((max, row) => Math.max(max, Number(row.message_index) || 0), 0)
      const lastUser = [...existing].reverse().find(row => row.message_type === 'general')
      const lastAssistant = [...existing].reverse().find(row => row.message_type === 'task')
      const lastTaskRow = db.prepare(
        `SELECT task_id FROM chat_message_task t JOIN chat_message m ON m.message_id = t.message_id
          WHERE m.session_id = ? ORDER BY m.id DESC LIMIT 1`,
      ).get(sessionId)
      const lastTurn = db.prepare(
        'SELECT * FROM chat_turn WHERE session_id = ? ORDER BY id DESC LIMIT 1',
      ).get(sessionId)
      const userTemplate = lastUser?.user_message_context ? parseJson(lastUser.user_message_context) : null
      const finishTemplate = findFinishTemplate(db, sessionId)
      // TRAE's model history lives in history_v2 in addition to the UI task
      // tables. The IDE renders assistant replies from that history; without
      // these rows our exported question appeared but its answer was blank.
      const agentRunRow = db.prepare(
        'SELECT agent_run_id FROM agent_run WHERE session_id = ? ORDER BY id DESC LIMIT 1',
      ).get(sessionId)
      const agentRunId = agentRunRow?.agent_run_id || randomUUID()
      if (!agentRunRow && tableExists(db, 'agent_run')) {
        db.prepare(
          `INSERT INTO agent_run (agent_run_id, parent_run_id, agent_id, created_at, updated_at, deleted_at, session_id, agent_call_id)
           VALUES (?, NULL, 'solo_agent', ?, ?, 0, ?, NULL)`,
        ).run(agentRunId, Math.floor(now / 1000), Math.floor(now / 1000), sessionId)
      }
      const insertHistory = db.prepare(
        `INSERT INTO history_v2
           (history_v2_id, session_id, message_id, messages, token_usage, summary, summarized_above,
            created_at, updated_at, deleted_at, agent_type, content_source, accumulated_summary,
            agent_run_id, compress_token_usage, micro_compacted, truncated_above, micro_compact_strategy)
         VALUES (?, ?, ?, ?, 0, '', 0, ?, ?, 0, 'solo_agent', ?, ?, ?, 0, 0, NULL, '')`,
      )

      const insertMessage = db.prepare(
        `INSERT INTO chat_message
           (session_id, message_id, message_type, message_role, message_index, is_archived,
            reply_to_message_id, user_message_context, created_at, updated_at, deleted_at,
            revertible, body_format, body_offset)
         VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 0, 1, NULL, NULL)`,
      )
      const insertGeneral = db.prepare(
        'INSERT INTO chat_message_general (message_id, content, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, 0)',
      )
      const insertTaskMessage = db.prepare(
        'INSERT INTO chat_message_task (message_id, task_id, content, summary, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, 0)',
      )
      const insertTask = db.prepare(
        'INSERT INTO task (task_id, session_id, message_id, status, summary, created_at, updated_at, deleted, messages) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)',
      )
      const insertTurn = db.prepare(
        `INSERT INTO chat_turn
           (session_id, turn_id, reply_to_message_id, response_message_id, requirement_id,
            rewritten_user_message, turn_status, error_message, context, created_at, updated_at,
            deleted_at, agent_type, agent_id, agent_name, additional_context, is_worktree, products)
         VALUES (?, ?, ?, ?, '', '', 'completed', '', ?, ?, ?, 0, ?, ?, ?, ?, 0, ?)`,
      )

      for (const turn of turns) {
        const ids = newTraeIds(now)
        const turnMs = Number(turn.time) || now
        const sec = Math.floor(turnMs / 1000) || Math.floor(now / 1000)
        const userIndex = ++nextIndex
        const assistantIndex = ++nextIndex
        const taskId = `task_${ids.task}`
        const context = { ...(userTemplate && typeof userTemplate === 'object' ? userTemplate : {}) }
        context.is_agent_inbox_message = false
        context.initial_user_message_id = ids.user
        context.parsed_query = [turn.userText]
        context.query = JSON.stringify([{ type: 'text', data: { content: turn.userText } }])
        delete context.persisted_message_details
        const assistantText = String(turn.assistantText ?? '')
        const reasoning = String(turn.assistantReasoning ?? '')
        // Mirror what TRAE itself writes for a completed turn. The IDE does not
        // render a bare `finish` item: the answer only appears when the plan
        // item carries the agent fields + a completed tool result.
        const template = finishTemplate ?? {}
        const templateTool = template.tool_call_info ?? {}
        const planItem = {
          id: `${taskId}-0`,
          type: 'plan_item',
          plan_item: {
            id: `pi_${ids.pi}`,
            task_id: taskId,
            thought: '',
            reasoning_content: reasoning,
            timing: { generated_at_ms: turnMs, tool_call_started_at_ms: turnMs, tool_call_finished_at_ms: turnMs },
            tool_call_info: {
              id: `pi_${ids.pi}`,
              name: 'finish',
              params: { summary: assistantText },
              result: templateTool.result ?? {
                status: 'success', error_message: '',
                data: { products: {}, artifact_paths: [] },
                images: null, render: null, is_truncated: null, interrupt: null,
              },
              already_emitted_generating_event: false,
              already_emitted_run_event: true,
            },
            agent_id: template.agent_id ?? 'solo_agent',
            agent_display_name: template.agent_display_name ?? 'SOLO',
            agent_run_id: agentRunId,
            sub_agent_call_description: template.sub_agent_call_description ?? null,
            plan_type: template.plan_type ?? null,
            hide: template.hide ?? null,
            reply_to_message_id: ids.user,
            agent_status: template.agent_status ?? { status: 'completed', run_mode: 'foreground' },
          },
        }
        const taskContent = { task_id: taskId, messages: [planItem] }
        insertMessage.run(sessionId, ids.user, 'general', 'user', userIndex, '', JSON.stringify(context), sec, sec)
        insertMessage.run(sessionId, ids.assistant, 'task', 'assistant', assistantIndex, ids.user, '', sec, sec)
        insertGeneral.run(ids.user, JSON.stringify([{ type: 'text', text_content: turn.userText }]), sec, sec)
        // TRAE's own task rows keep the summary column empty and put the reply
        // in tool_call_info.params.summary. Writing it into `summary` made the
        // row look unlike anything the IDE renders.
        insertTaskMessage.run(ids.assistant, taskId, JSON.stringify(taskContent), '', sec, sec)
        insertTask.run(taskId, sessionId, ids.assistant, 'completed', assistantText, sec, sec, '[]')
        // history_v2: the raw model history the IDE reads back for the
        // conversation. One user-input row + one assistant reply row per turn.
        const historyBase = { mode: null, important_user_message_prompt_section: null }
        insertHistory.run(
          newHexId(turnMs), sessionId, ids.user,
          JSON.stringify({
            ...historyBase,
            raw_messages: [{ role: 'user', content: [{ type: 'text', text: turn.userText }], name: null, tool_call_id: null, tool_calls: null, extra_info: null }],
          }),
          sec, sec, 'user_input',
          JSON.stringify({ summary: '', accumulated_summary_used: false }), agentRunId,
        )
        insertHistory.run(
          newHexId(turnMs), sessionId, ids.assistant,
          JSON.stringify({
            ...historyBase,
            raw_messages: [{
              role: 'assistant', content: [{ type: 'text', text: assistantText }],
              name: null, tool_call_id: null, tool_calls: [],
              extra_info: reasoning ? { content: JSON.stringify({ reasoning_content: reasoning }) } : null,
            }],
          }),
          sec, sec, 'llm_default',
          JSON.stringify({ summary: '', accumulated_summary_used: false }), agentRunId,
        )
        let contextText = lastTurn?.context ?? '{}'
        if (lastTurn?.context) {
          const swaps = [
            [lastTurn.turn_id, ids.turn],
            [lastUser?.message_id, ids.user],
            [lastAssistant?.message_id, ids.assistant],
            [lastTaskRow?.task_id, taskId],
          ]
          for (const [from, to] of swaps) if (from) contextText = contextText.split(String(from)).join(String(to))
          const parsedContext = parseJson(contextText)
          if (parsedContext && typeof parsedContext === 'object') {
            if (parsedContext.turn_record && typeof parsedContext.turn_record === 'object') {
              parsedContext.turn_record.task_id = taskId
              parsedContext.turn_record.root_turn_id = ids.turn
              parsedContext.turn_record.message_index = userIndex
              parsedContext.turn_record.chat_start_time = turnMs
              parsedContext.turn_record.chat_end_time = turnMs
              parsedContext.turn_record.agent_run_id = agentRunId
            }
            parsedContext.chat_start_time = turnMs
            parsedContext.chat_end_time = turnMs
            if (parsedContext.persist_user_message_context && typeof parsedContext.persist_user_message_context === 'object') {
              parsedContext.persist_user_message_context = context
            }
            contextText = JSON.stringify(parsedContext)
          }
        }
        insertTurn.run(sessionId, ids.turn, ids.user, ids.assistant, contextText, sec, sec,
          lastTurn?.agent_type ?? 'solo_agent', lastTurn?.agent_id ?? 'solo_agent', lastTurn?.agent_name ?? 'Agent',
          lastTurn?.additional_context ?? '{}', lastTurn?.products ?? '{}')
        addedMessageIds.push(ids.user, ids.assistant)
      }
      db.prepare('UPDATE chat_session SET updated_at = ? WHERE session_id = ?').run(Math.floor(now / 1000), sessionId)
      totalMessages = previousCount + addedMessageIds.length
      db.exec('COMMIT')
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    } finally {
      try { db.close() } catch { /* already closed */ }
    }

    const modified = await fs.readFile(file)
    if (!isPlainSqlite(snapshot.dbBuffer)) {
      // Put the WAL-mode journal version bytes (SQLite header 18/19) back:
      // the reader snapshot forces rollback mode, but the live TRAE store is WAL.
      modified[18] = 2
      modified[19] = 2
    }
    // The store must not have moved between the snapshot and the write.
    const currentStat = await transport.stat(dbPath)
    const currentWal = await transport.stat(`${dbPath}-wal`).catch(() => null)
    if (!currentStat || fingerprintOf(currentStat, currentWal) !== snapshot.fingerprint) {
      throw new Error('TRAE database changed while the export was being prepared; retry when TRAE is idle')
    }
    const encrypted = isPlainSqlite(snapshot.dbBuffer)
      ? modified
      : encryptTraeDatabase(modified, snapshot.dbBuffer.subarray(0, 16))
    await transport.write(tmpPath, encrypted)
    if (typeof transport.rename !== 'function') throw new Error('this transport cannot atomically replace the TRAE database')
    renameAttempted = true
    await transport.rename(tmpPath, dbPath)
    if (typeof transport.remove === 'function') {
      await transport.remove(`${dbPath}-wal`)
      await transport.remove(`${dbPath}-shm`)
    }
    // Read the written store back through the same decrypting reader.
    const fresh = await transport.read(dbPath)
    const check = await readTraeMessagesFromSnapshot({ dbBuffer: fresh, sessionId, fromSeq: previousCount })
    if (check.cursor < totalMessages) {
      throw new Error('TRAE export verification failed: the appended messages were not readable')
    }
    const userTexts = check.records.filter(record => record.role === 'user').map(record => record.text.trim())
    if (!userTexts.includes(String(turns[0].userText).trim())) {
      throw new Error('TRAE export verification failed: the appended user message was not found')
    }
    invalidateTraeCache(cacheKey)
    return {
      appendedTurns: turns.length, addedMessageIds, totalMessages, previousCount,
      encryptedBytes: encrypted.length, backupDir: backup.dir,
    }
  } catch (error) {
    try { await restoreTraeFiles(transport, dbPath, backup) } catch (restoreError) {
      error.message = `${error.message}; restoring the TRAE backup also failed: ${restoreError?.message ?? restoreError} (backup kept at ${backup.dir})`
    }
    invalidateTraeCache(cacheKey)
    if (renameAttempted) throw error
    throw error
  } finally {
    await fs.rm(workDir, { recursive: true, force: true }).catch(() => {})
    if (typeof transport.remove === 'function') {
      try { await transport.remove(tmpPath) } catch { /* already renamed or never written */ }
    }
  }
}
