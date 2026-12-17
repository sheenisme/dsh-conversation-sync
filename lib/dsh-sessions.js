/**
 * Enumerate DSH sessions for the conversation-sync source picker. Uses only
 * injected DSH services (persistence + live session store), no DSH imports.
 * Persisted snapshots carry the keys needed for sorting/limiting, so we sort
 * and cap BEFORE opening read handles: reading thousands of logs to render a
 * couple hundred rows would be needlessly slow.
 */

const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])

/** Resolve `event.data` (the Message itself, or `{ message: Message }`). */
function messageOf(data) {
  return data?.message ?? data
}

/**
 * Plain text from a DSH message. Returns null for roles that must be ignored
 * (system/developer/tool), otherwise the joined block text. Content may be a
 * string, or blocks of `{type:'text'|'reasoning', text}` / plain strings.
 */
function messageText(data) {
  const message = messageOf(data)
  if (!message) return null
  const role = message.role
  if (role && role !== 'user' && role !== 'assistant') return null
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  // `text` and `reasoning` are different things to every tool this exports to:
  // the text is the answer, the reasoning is the model thinking out loud. Joining
  // them made an exported Codex transcript open with "The user asked what code
  // name we just set..." followed by the actual reply, and Claude showed the same
  // pollution. So the answer wins whenever there is one, and reasoning is only
  // used as a fallback for a turn that produced nothing else (a step that was
  // interrupted before it spoke).
  const texts = []
  const reasoning = []
  for (const block of content) {
    if (typeof block === 'string') {
      if (block.trim()) texts.push(block)
      continue
    }
    if (typeof block?.text !== 'string' || !block.text) continue
    if (block.type === 'text') texts.push(block.text)
    else if (block.type === 'reasoning') reasoning.push(block.text)
  }
  return (texts.length ? texts : reasoning).join('\n')
}

/** Whether a message carries any block that is actually shown as text. */
function hasVisibleText(message) {
  const content = message?.content
  if (typeof content === 'string') return content.trim().length > 0
  if (!Array.isArray(content)) return false
  return content.some(block => (typeof block === 'string' && block.trim()) || (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()))
}

function firstLine(text) {
  return text.split('\n').find(line => line.trim())?.trim() || undefined
}

/**
 * Events for one session: live log when resident, otherwise a read handle.
 * When `end` is given we request at most `end - start` events (200 for preview).
 */
async function readEvents(id, { persistence, sessions }, start, end, preferLive = false) {
  const live = preferLive ? sessions?.get?.(id) : undefined
  if (live && Array.isArray(live.log)) {
    return end === undefined ? live.log.slice(start) : live.log.slice(start, end)
  }
  if (typeof persistence?.open !== 'function') return []
  const handle = await persistence.open(id, 'read')
  try {
    const result = end === undefined
      ? await handle.read(start)
      : await handle.read(start, end)
    return Array.isArray(result) ? result : (result?.events ?? [])
  } finally {
    await handle?.close?.()
  }
}

/**
 * Exact event count of a stored session, derived from its LOG.
 *
 * `persistence.stat().eventCount` is explicitly optional ("when the backend can
 * provide it cheaply"), and the JSONL backend reports 0 for a session created in
 * the same process before it has been re-scanned. Trusting it made an append
 * target seq 0 on a log that already held 13 events, which the backend rejected
 * with "append seq mismatch ... expected 13 at index 0, got 0".
 */
export async function inspectDshLog({ persistence, sessions, sessionId } = {}) {
  const live = sessions?.get?.(sessionId)
  if (live && Array.isArray(live.log)) {
    return { eventCount: live.log.length, nextTurn: nextTurnOf(live.log), lastTime: lastTimeOf(live.log) }
  }
  if (typeof persistence?.open !== 'function') return { eventCount: 0, nextTurn: 1, lastTime: undefined }
  const handle = await persistence.open(sessionId, 'read')
  try {
    let total = 0
    let nextTurn = 1
    let lastTime
    const page = 1000
    for (;;) {
      const result = await handle.read(total, page)
      const events = Array.isArray(result) ? result : (result?.events ?? [])
      nextTurn = nextTurnOf(events, nextTurn)
      lastTime = lastTimeOf(events, lastTime)
      total += events.length
      if (events.length < page) return { eventCount: total, nextTurn, lastTime }
    }
  } finally {
    await handle?.close?.()
  }
}

/**
 * Wall-clock time of the newest stored event.
 *
 * This is what "which side is newer" is decided on. Event time is a monotonic
 * stamp DSH assigns, and for a session that has never been touched it equals
 * the header's createdAt closely enough for a comparison; an empty session
 * reports undefined and the caller falls back to the header.
 */
function lastTimeOf(events, floor) {
  let newest = floor
  for (const event of events) {
    const time = Number(event?.time)
    if (Number.isFinite(time) && (newest === undefined || time > newest)) newest = time
  }
  return newest
}

/**
 * The turn number an appended batch must start at.
 *
 * Every event carries a `turn`; reusing one that already exists makes the
 * backend reject the append with `SessionFormatError: turn/start does not open
 * the expected turn`. Counting from 1 again on each append is exactly that bug,
 * so the next append starts after the highest turn already stored.
 */
function nextTurnOf(events, floor = 1) {
  let highest = floor - 1
  for (const event of events) {
    // The turn number lives in `data`, not on the event envelope: turn/start
    // carries `data.turn`, step/* carries `data.turn` and `data.step`.
    const turn = Number(event?.data?.turn ?? event?.turn)
    if (Number.isFinite(turn) && turn > highest) highest = turn
  }
  return highest + 1
}

/** Exact event count of a stored session, derived from its log. */
export async function countDshEvents(options = {}) {
  const { eventCount } = await inspectDshLog(options)
  return eventCount
}

/**
 * Fingerprint of a persisted snapshot: cheap to compute from `persistence.list()`
 * without opening the log. Returns null when the backend exposes nothing that
 * changes with the content, in which case the session is always read fresh.
 */
function snapshotFingerprint(snapshot) {
  if (snapshot?.revision !== undefined && snapshot.revision !== null) return `r:${snapshot.revision}`
  const parts = []
  if (snapshot?.sizeBytes !== undefined && snapshot.sizeBytes !== null) parts.push(`s:${snapshot.sizeBytes}`)
  if (snapshot?.mtimeMs !== undefined && snapshot.mtimeMs !== null) parts.push(`m:${snapshot.mtimeMs}`)
  return parts.length ? parts.join('|') : null
}

function snapshotList(snapshots) {
  const basics = []
  for (const snapshot of snapshots) {
    const header = snapshot?.header ?? {}
    const id = String(snapshot?.id ?? header.id ?? '')
    if (!id) continue
    basics.push({
      id,
      createdAt: Number(header.createdAt) || 0,
      workspacePath: header.cwd || undefined,
      headerTitle: header.title || header.name || undefined,
      eventCount: snapshot?.eventCount,
      fingerprint: snapshotFingerprint(snapshot),
    })
  }
  return basics
}

function cachedRow(cache, item) {
  if (!cache?.entries || !item.fingerprint) return undefined
  const entry = cache.entries[item.id]
  if (!entry || entry.fingerprint !== item.fingerprint || !entry.row) return undefined
  return entry.row
}

function selectBasics(basics, limit) {
  basics.sort((a, b) => b.createdAt - a.createdAt)
  const max = Number(limit)
  return max > 0 ? basics.slice(0, max) : []
}

function placeholderRow(item) {
  return {
    id: item.id,
    title: item.headerTitle || 'Untitled session',
    createdAt: item.createdAt,
    ...(item.workspacePath ? { workspacePath: item.workspacePath } : {}),
    count: item.eventCount ?? 0,
    preview: '',
    pending: true,
    source: 'dsh',
  }
}

/**
 * Fast first paint for the DSH picker: only `persistence.list()` (snapshots),
 * never opens a log. Rows already in `cache` with a matching fingerprint are
 * returned complete; the rest are placeholders marked `pending` until
 * `listDshSessions` fills them in. This keeps the panel responsive on a profile
 * with hundreds of sessions while the full listing is being built in the
 * background.
 */
export async function listDshSessionBasics({ persistence, limit = 5000, cache } = {}) {
  if (typeof persistence?.list !== 'function') return []
  const listed = await persistence.list()
  const snapshots = Array.isArray(listed)
    ? listed
    : (listed && typeof listed[Symbol.iterator] === 'function' ? [...listed] : [])
  const basics = snapshotList(snapshots)
  const candidates = selectBasics(basics, limit)
  return candidates.map(item => cachedRow(cache, item) ?? placeholderRow(item))
}

/**
 * List readable DSH sessions with a short preview and message count.
 * Sorts/limits snapshots first; only the chosen rows get a log read.
 *
 * `cache` (optional, mutated in place) maps session id -> { fingerprint, row }.
 * A snapshot whose fingerprint still matches reuses its cached row, so the
 * background refresh only reads sessions that actually changed since the last
 * listing. Pass `onProgress({ done, total })` to report how many candidate rows
 * have been resolved so far. `concurrency` bounds parallel log reads.
 */
export async function listDshSessions({ persistence, sessions, limit = 5000, previewLines = 3, logger, cache, onProgress, concurrency = 8 } = {}) {
  if (typeof persistence?.list !== 'function') return []
  const listed = await persistence.list()
  const snapshots = Array.isArray(listed)
    ? listed
    : (listed && typeof listed[Symbol.iterator] === 'function' ? [...listed] : [])

  const basics = snapshotList(snapshots)
  const max = Number(limit)
  const candidates = selectBasics(basics, max)
  const rows = new Array(candidates.length)
  const seen = new Set(basics.map(item => item.id))
  if (cache?.entries) {
    for (const id of Object.keys(cache.entries)) if (!seen.has(id)) delete cache.entries[id]
  }

  let done = 0
  const total = candidates.length
  const report = () => { try { onProgress?.({ done, total }) } catch {} }
  const pending = []

  candidates.forEach((item, index) => {
    const live = sessions?.get?.(item.id)
    const reusable = live && Array.isArray(live.log) ? undefined : cachedRow(cache, item)
    if (reusable) {
      rows[index] = reusable
      done++
      return
    }
    pending.push(index)
  })
  report()

  const readOne = async (index) => {
    const item = candidates[index]
    let title = item.headerTitle
    let count
    let preview = ''
    let readError
    let loggedTitle

    try {
      const events = await readEvents(item.id, { persistence, sessions }, 0, 200)
      let messageCount = 0
      const texts = []
      for (const event of events) {
        // The title lives in the log, not in the header: DSH folds the LATEST
        // session/title event and that is what the session is called. Reading
        // header.title only meant imported sessions showed up as a bare id.
        if (event?.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.trim()) {
          loggedTitle = event.data.title.trim()
          continue
        }
        if (!MESSAGE_TYPES.has(event?.type)) continue
        const text = messageText(event.data)
        if (text === null) continue
        messageCount++
        if (text) texts.push(text)
      }
      preview = texts.slice(0, Math.max(0, Number(previewLines) || 0))
        .map(text => text.slice(0, 80))
        .join('\n')
        .slice(0, 240)
      if (loggedTitle) title = loggedTitle
      if (!title) title = firstLine(preview)
      // Lower bound only: at most 200 events were read; a longer log may hold more.
      count = messageCount
    } catch (error) {
      // Keep the row with snapshot-only data when its log cannot be read.
      // Surface the reason on the row: a silent empty preview looks exactly
      // like an empty session, which sent me chasing a non-existent bug.
      readError = String(error?.message ?? error)
      if (count === undefined) count = item.eventCount
      logger?.warn?.(`[conversation-sync] cannot read DSH session ${item.id}: ${error?.message ?? error}`)
    }

    const row = {
      id: item.id,
      title: title || 'Untitled session',
      createdAt: item.createdAt,
      ...(item.workspacePath ? { workspacePath: item.workspacePath } : {}),
      count,
      preview,
      ...(readError ? { readError } : {}),
      source: 'dsh',
    }
    rows[index] = row
    if (cache && item.fingerprint && !readError) {
      cache.entries ??= {}
      cache.entries[item.id] = { fingerprint: item.fingerprint, row }
    }
    done++
    report()
  }

  const parallel = Math.max(1, Math.min(Number(concurrency) || 1, 32))
  let cursor = 0
  await Promise.all(Array.from({ length: Math.min(parallel, pending.length) }, async () => {
    while (cursor < pending.length) {
      const index = pending[cursor++]
      await readOne(index)
    }
  }))
  return rows
}

/**
 * Whether a DSH session exists. Used before an export so that a stale or typo'd
 * session id fails with a reason instead of silently writing nothing.
 */
export async function dshSessionExists({ persistence, sessions, sessionId } = {}) {
  const id = String(sessionId ?? '')
  if (!id) return false
  if (sessions?.get?.(id)) return true
  if (typeof persistence?.stat !== 'function') return false
  try {
    return !!(await persistence.stat(id))
  } catch {
    return false
  }
}

/**
 * Read user/assistant messages from a session, preferring the live store.
 * A failed read resolves to an empty array (a listing must not blow up because
 * one log is unreadable); pass `strict: true` to surface the error instead,
 * which is what an export needs - otherwise a missing session looks like a
 * successful sync that wrote nothing.
 */
/**
 * The title DSH shows for a session.
 *
 * DSH folds the LATEST `session/title` event; the header has no title field, so
 * a session that was renamed carries the new name only in its log. Returns
 * undefined when the session has no title event.
 */
export async function readDshSessionTitle({ persistence, sessions, sessionId } = {}) {
  try {
    const id = String(sessionId ?? '')
    if (!id) return undefined
    const live = sessions?.get?.(id)
    if (live && Array.isArray(live.log)) {
      const event = live.log.findLast?.(item => item?.type === 'session/title')
      const title = event?.data?.title
      return typeof title === 'string' && title.trim() ? title.trim() : undefined
    }
    const events = await readEvents(id, { persistence, sessions }, 0, undefined, true)
    let title
    for (const event of events ?? []) {
      if (event?.type !== 'session/title') continue
      const value = event.data?.title
      if (typeof value === 'string' && value.trim()) title = value.trim()
    }
    return title
  } catch {
    // A title is nice to have; never fail an export because of it.
    return undefined
  }
}

export async function readDshSessionMessages({ persistence, sessions, sessionId, fromSeq = 0, strict = false } = {}) {
  try {
    const id = String(sessionId ?? '')
    if (!id) return []
    const start = Math.max(0, Number(fromSeq) || 0)
    const events = await readEvents(id, { persistence, sessions }, start, undefined, true)
    const messages = []
    for (const event of events ?? []) {
      if (!MESSAGE_TYPES.has(event?.type)) continue
      const seq = Number(event.seq) || 0
      if (seq < start) continue
      // Some logs omit `role`; the event type still determines it.
      let role = messageOf(event.data)?.role
      if (!role) role = event.type === 'assistant/message' ? 'assistant' : 'user'
      if (role !== 'user' && role !== 'assistant') continue
      const text = messageText(event.data)
      if (text === null) continue
      messages.push({ seq, time: event.time ?? 0, role, text })
    }
    messages.sort((a, b) => a.seq - b.seq)
    return messages
  } catch (error) {
    if (strict) throw error
    return []
  }
}

/**
 * Read a DSH session as EXCHANGES for a native export.
 *
 * `readDshSessionMessages` deliberately returns only user/assistant text: it
 * feeds previews and the flattened renderers. A native write-back needs the tool
 * lifecycle too, because Claude Code and Codex both store tool calls as their
 * own rows. So an assistant message keeps the calls it made in `calls`, and each
 * `tool/result` becomes its own `role:'tool'` exchange carrying `callId`.
 */
export async function readDshSessionExchanges({ persistence, sessions, sessionId, fromSeq = 0, strict = false } = {}) {
  try {
    const id = String(sessionId ?? '')
    if (!id) return []
    const start = Math.max(0, Number(fromSeq) || 0)
    const events = await readEvents(id, { persistence, sessions }, start, undefined, true)
    const exchanges = []
    const callSeqs = new Map()
    for (const event of events ?? []) {
      const seq = Number(event.seq) || 0
      if (seq < start) continue
      if (event?.type === 'tool/call') {
        const callId = event.data?.callId
        if (!callId) continue
        let target = exchanges.findLast?.(entry => entry.role === 'assistant')
        if (!target) {
          target = { seq, time: event.time ?? 0, role: 'assistant', text: '', calls: [] }
          exchanges.push(target)
        }
        target.calls ??= []
        target.calls.push({ id: callId, name: event.data?.name ?? 'tool', arguments: event.data?.arguments ?? '' })
        callSeqs.set(callId, seq)
        continue
      }
      if (event?.type === 'tool/result') {
        const message = messageOf(event.data) ?? {}
        const callId = message.toolCallId ?? event.data?.callId
        if (!callId) continue
        const content = Array.isArray(message.content) ? message.content : []
        exchanges.push({
          seq,
          time: event.time ?? 0,
          role: 'tool',
          callId,
          text: textBlocksToText(content),
          content,
          ...(message.isError === true ? { isError: true } : {}),
        })
        continue
      }
      if (!MESSAGE_TYPES.has(event?.type)) continue
      let role = messageOf(event.data)?.role
      if (!role) role = event.type === 'assistant/message' ? 'assistant' : 'user'
      if (role !== 'user' && role !== 'assistant') continue
      // DSH stores harness context in the USER SEAT: `source.kind` says
      // 'runtime-context' for the cwd/sandbox/approval preamble and
      // 'skill-catalog' for the skills list. They are not things the person
      // typed, and exporting them made a Codex transcript open with two
      // `<system-reminder>` turns before the first real question. Only
      // `source.kind === 'user'` (and records with no source at all, which is
      // what an older log looks like) is a real message.
      if (role === 'user') {
        const source = messageOf(event.data)?.source
        if (source && source.kind && source.kind !== 'user') continue
      }
      const text = messageText(event.data)
      if (text === null) continue
      let reasoning
      if (role === 'assistant') {
        // Keep the model's thinking separate from the visible answer. Before
        // this, a reasoning block leaked into the exported answer whenever the
        // step had no text, and was silently dropped when it had one, so
        // Claude/Codex/Antigravity round trips either showed [thinking] as the
        // assistant's reply or lost it entirely.
        const content = messageOf(event.data)?.content
        if (Array.isArray(content)) {
          const parts = content.filter(block => block?.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()).map(block => block.text)
          if (parts.length) reasoning = parts.join('\n')
        }
      }
      // A reasoning-only step has no answer text of its own; messageText's
      // fallback would otherwise duplicate it as visible text.
      const answer = reasoning && !hasVisibleText(messageOf(event.data)) ? '' : text
      exchanges.push({
        seq, time: event.time ?? 0, role, text: answer,
        ...(reasoning ? { reasoning } : {}),
        ...(role === 'assistant' ? { calls: [] } : {}),
      })
    }
    exchanges.sort((a, b) => a.seq - b.seq)
    return exchanges
  } catch (error) {
    if (strict) throw error
    return []
  }
}

function textBlocksToText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

/**
 * The working directory DSH recorded for a session.
 *
 * Native exporters need it: Claude Code lines carry `cwd` and refuse to reopen
 * a transcript without one, and Codex writes it into `session_meta`. The value
 * lives in the session HEADER, so no log read is needed.
 */
export async function readDshSessionCwd({ persistence, sessions, sessionId } = {}) {
  try {
    const id = String(sessionId ?? '')
    if (!id) return undefined
    if (typeof persistence?.stat !== 'function') return undefined
    const snapshot = await persistence.stat(id)
    const cwd = snapshot?.header?.cwd
    return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : undefined
  } catch {
    // A missing cwd only costs a field in the exported line; never fail.
    return undefined
  }
}
