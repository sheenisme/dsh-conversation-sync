/**
 * Native writers: render a DSH conversation back into the exact JSONL shape its
 * own tool writes.
 *
 * The renderers in adapters.js answer "what is the smallest line that tool can
 * still read?". That is enough for a round trip through our own parser, but it
 * is NOT enough for the tool itself: Claude Code reopens a session expecting
 * `parentUuid` chains, `cwd`, a model-bearing assistant message and
 * `tool_use`/`tool_result` blocks; Codex expects a `session_meta` header,
 * monotonically increasing `ordinal` values and `function_call` /
 * `function_call_output` response items. A flattened text-only line makes the
 * tool show a broken or empty transcript.
 *
 * Input is a list of EXCHANGES as produced by `readDshSessionExchanges()`:
 *
 *   { seq, time, role: 'user' | 'assistant', text, calls: [{id,name,arguments}] }
 *   { seq, time, role: 'tool', callId, text, content, isError }
 *
 * An assistant exchange carries the calls it made in `calls`; the matching
 * `role: 'tool'` exchange carries their output. Keeping them as separate
 * exchanges lets each writer place them the way its own tool does.
 *
 * Every emitted line still carries `dshSyncId` (and `dshTitle`), which is what
 * keeps our own reader from importing our own output as a duplicate.
 */

import { randomUUID } from 'node:crypto'
import { adapterFor } from './adapters.js'

function isoTime(value, fallback) {
  const ms = Number(value)
  return new Date(Number.isFinite(ms) && ms > 0 ? ms : fallback).toISOString()
}

/**
 * A canonical 36-character UUID for a new line.
 *
 * Claude Code's session list filters filenames with a strict UUID regex and
 * reads the id back OUT of the filename, so a made-up id like
 * `${sessionId}-dsh-1` is not enough: the file would never be offered in
 * `--resume`, which is exactly the "the tool cannot see what we wrote" problem.
 */
export function canonicalUuid() {
  return randomUUID()
}

/** True when `value` is already a canonical UUID and can be used as-is. */
export function isCanonicalUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)
}

function textOfBlocks(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(block => (typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : ''))
    .filter(Boolean)
    .join('\n')
}

function outputText(exchange) {
  if (typeof exchange.text === 'string' && exchange.text) return exchange.text
  return textOfBlocks(exchange.content)
}

function parseArguments(value) {
  if (typeof value !== 'string') return value ?? {}
  try { return JSON.parse(value) } catch { return { raw: value } }
}

/** Arguments back to the STRING the tool stores (Kimi keeps JSON text). */
function stringifyArguments(value) {
  return typeof value === 'string' ? value : JSON.stringify(value ?? {})
}

// ------------------------------------------------------------------ Claude Code

/**
 * Claude Code lines. `parentUuid` chains each line to the previous one; the
 * first line of a session has `parentUuid: null`. Tool calls live inside the
 * assistant message as `tool_use` blocks, and their results come back as a
 * `type:'user'` line whose content holds `tool_result` blocks - exactly how the
 * CLI itself records them.
 */
function renderClaudeSession(exchanges, options) {
  const { sessionId, title, cwd, version } = options
  const lines = []
  let parentUuid = null
  let counter = 0
  // Claude Code resolves a session id from the FILENAME and filters stems that
  // are not canonical UUIDs, so every uuid written here must be a real UUID.
  const nextUuid = () => {
    counter += 1
    return canonicalUuid()
  }
  // Real Claude Code transcripts open with the mode headers, and a renamed
  // conversation is stored as a `custom-title` record right after the first
  // user line. Without these the file still opens, but the CLI shows no title
  // (dshTitle on every line is our own field and Claude Code ignores it).
  const withHeader = options.withHeader !== false
  if (withHeader) {
    lines.push(JSON.stringify({ type: 'mode', mode: 'normal', sessionId, dshSyncId: `${sessionId}:mode` }))
    lines.push(JSON.stringify({ type: 'permission-mode', permissionMode: 'default', sessionId, dshSyncId: `${sessionId}:permission-mode` }))
  }
  let titleEmitted = false
  const base = {
    isSidechain: false,
    userType: 'external',
    entrypoint: 'dsh-conversation-sync',
    ...(cwd ? { cwd } : {}),
    sessionId,
    ...(version ? { version } : {}),
  }
  for (const exchange of exchanges) {
    const timestamp = isoTime(exchange.time, options.now)
    if (exchange.role !== 'tool') {
      const uuid = nextUuid()
      const content = []
      if (exchange.role === 'assistant' && exchange.reasoning) content.push({ type: 'thinking', thinking: exchange.reasoning, signature: '' })
      if (exchange.text) content.push({ type: 'text', text: exchange.text })
      for (const call of exchange.calls ?? []) {
        content.push({ type: 'tool_use', id: call.id, name: call.name, input: parseArguments(call.arguments) })
      }
      if (!content.length) continue
      const calls = exchange.calls ?? []
      lines.push(JSON.stringify({
        parentUuid,
        ...base,
        type: exchange.role,
        message: {
          id: uuid,
          role: exchange.role,
          content,
          ...(exchange.role === 'assistant'
            ? { type: 'message', model: 'dsh', stop_reason: calls.length ? 'tool_use' : 'end_turn', stop_sequence: null }
            : {}),
        },
        uuid,
        timestamp,
        // `promptId` groups the lines of one user turn; the CLI writes it on
        // user lines and the resume UI groups by it.
        ...(exchange.role === 'user' ? { promptId: uuid } : {}),
        dshSyncId: `${sessionId}:${exchange.seq ?? counter}`,
        ...(title ? { dshTitle: title } : {}),
      }))
      parentUuid = uuid
      if (exchange.role === 'user' && !titleEmitted && title && withHeader) {
        titleEmitted = true
        lines.push(JSON.stringify({ type: 'custom-title', customTitle: title, sessionId, dshSyncId: `${sessionId}:custom-title` }))
      }
      continue
    }
    if (!exchange.callId) continue
    const uuid = nextUuid()
    lines.push(JSON.stringify({
      parentUuid,
      ...base,
      type: 'user',
      message: {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: exchange.callId,
          content: outputText(exchange),
          ...(exchange.isError ? { is_error: true } : {}),
        }],
      },
      uuid,
      timestamp,
      dshSyncId: `${sessionId}:${exchange.seq ?? counter}`,
      ...(title ? { dshTitle: title } : {}),
    }))
    parentUuid = uuid
  }
  return lines
}

// -------------------------------------------------------------------- Codex CLI

// The version recorded in every rollout header. It is not decoration: the
// VSCode extension gates its own reading of a thread on this string. Measured
// against the shipped bundles (`openai.chatgpt-26.1123.101703` and
// `openai.chatgpt-26.1201.41126`), `Pi(thread)` requires
// `historyMode === "paginated" && cliVersion !== "0.0.0" &&
// semver(cliVersion) >= "0.150.0-alpha.9"`; failing it sets
// `canonicalVoiceHistory = false` and every turn/item path returns early, so a
// perfectly good rollout opens with no history at all. Our previous value,
// `0.0.0-dsh-conversation-sync`, parsed as 0.0.0 and failed that gate.
//
// The floor is chosen deliberately rather than copying the newest binary: this
// is the oldest version whose history format we actually write. Claiming more
// (say 0.174.0-alpha.17) would switch on later features whose records we do not
// emit - turn lineage, tool-output retention, attachments - and the extension
// would then expect data that is not in the file. Provenance stays in
// `originator`.
const CODEX_VERSION = '0.150.0-alpha.9'

/**
 * Whether a rollout header names a model provider.
 *
 * It does NOT, and that is deliberate. Measured on codex-cli 0.174.0-alpha.17
 * (`codex exec resume`), a header that pins a provider the machine does not use
 * makes the session unusable:
 *
 *   config.toml `model_provider = "custom"`, header `"openai"` ->
 *     `failed to load configuration: Cannot change this thread's model provider
 *      from `openai` to `custom` on resume.` (code -32600)
 *
 * The picker is not the problem here - it lists any provider (`modelProviders`
 * arrives empty, which means "no filter"). The RESUME is: Codex compares the
 * header against the machine's own config and refuses on a mismatch. Since the
 * file travels between machines whose configs differ, the only value that is
 * correct everywhere is "no value": Codex then uses whatever the target machine
 * is configured for. Provenance lives in `originator`, which nothing compares.
 *
 * Writing `openai` "because every install lists it" was the earlier reasoning
 * and it was wrong - it produced a rollout that resumes into -32600 on any
 * machine running a custom provider, which is most of them.
 */
export function codexWritesModelProvider() {
  return false
}

/**
 * Codex rollout lines.
 *
 * A rollout is not a flat transcript: Codex PROJECTS it into turns and items,
 * and that projection is what the VSCode picker and the transcript pane read.
 * Measured on codex-cli 0.173.0-alpha.4.1 (the binary the VSCode extension
 * ships), a rollout carrying only `response_item` messages opens with the
 * user's questions and none of the answers, because:
 *
 *   - a turn exists only if an `event_msg`/`task_started` names it,
 *   - an ITEM exists only if an `event_msg`/`item_completed` reports it -
 *     `response_item` messages alone project to nothing,
 *   - the assistant item's content block is capital-T `Text` (a user item uses
 *     lowercase `text`) and needs a real `phase`,
 *   - `session_meta.history_mode` must be `paginated`: `legacy`, absent and
 *     anything unrecognised all drop every assistant item.
 *
 * So each turn is written as: `task_started` -> `turn_context` -> the user
 * message (response item + item) -> per assistant block (response item + item)
 * -> its tool calls as `function_call`/`function_call_output` -> `task_complete`.
 * Tool results deliberately stay response items and get no `item_completed`:
 * Codex derives `commandExecution`/`mcpToolCall` items itself from its own
 * records, and a synthesised one is silently dropped (measured). The
 * conversation text is what the tool displays, and that is what this shape
 * guarantees.
 */
function renderCodexSession(exchanges, options, withHeader) {
  const { sessionId, title } = options
  // A header MUST carry a cwd (see below). Callers resolve one for the target
  // machine; `/` is the last resort so a header is never written without it.
  const cwd = options.cwd || '/'
  // Codex finds a rollout by the UUID in its FILE NAME and uses that same UUID
  // as the thread id; `session_meta.id` is then what the SQLite row and the
  // picker are keyed by. Writing the DSH session id (`session-<uuid>`) into the
  // header instead made every export a rollout Codex could read but never
  // index: `thread/resume` answered "no rollout found for thread id
  // session-...", and the picker row was never backfilled. So the header takes
  // the id the caller derived from the file name whenever it has one.
  const threadId = isCanonicalUuid(options.externalId) ? options.externalId : sessionId
  const lines = []
  // Ordinals must keep ascending when a later export appends to a rollout that
  // already has items, so the caller passes the highest one already on disk.
  let ordinal = Number(options.ordinalOffset) || 0
  // Pre-increment: the header takes the ordinal it is given, and every item
  // takes the NEXT one. An append is handed the highest ordinal already on disk
  // and must not reuse it.
  const push = (type, payload, time, extra) => {
    ordinal += 1
    lines.push(JSON.stringify({
      timestamp: isoTime(time, options.now),
      ordinal,
      type,
      payload,
      dshSyncId: `${sessionId}:${extra ?? ordinal}`,
      ...(title ? { dshTitle: title } : {}),
    }))
  }
  if (withHeader) {
    // The very first ordinal of a rollout is 0, on the session_meta line, and
    // it does not advance the counter: the first item is 1.
    const stamp = isoTime(exchanges[0]?.time, options.now)
    lines.push(JSON.stringify({
      timestamp: stamp,
      ordinal,
      type: 'session_meta',
      payload: {
        session_id: threadId,
        id: threadId,
        timestamp: stamp,
        // NOT optional. Codex resolves the thread's working directory from
        // here; a header without it is rejected outright on resume with
        // `thread-store internal error: ... does not start with session
        // metadata` (code -32603), which names the wrong field and sends you
        // looking at the first line's shape instead of this key.
        cwd,
        // Codex writes this next to `cwd` in its own rollouts and the desktop
        // app reads it to decide which workspace roots a thread may touch.
        runtime_workspace_roots: [cwd],
        // Provenance lives here: `originator` and `cli_version` are free text
        // the picker does not filter on, so they can name us.
        originator: 'dsh-conversation-sync',
        cli_version: CODEX_VERSION,
        // Provenance only, and measured to be exactly that: rewriting `source`,
        // `originator` or `thread_source` on a real row moved nothing in the
        // picker, while rewriting `model_provider` moved it every time. So
        // these three can name us without hiding the rollout. ('cli' is still
        // the honest value - the file was written by a CLI-shaped exporter.)
        source: 'cli',
        // No `model_provider`: see codexWritesModelProvider. A value here that
        // disagrees with the target machine's config makes `resume` fail with
        // -32600, so the field is left to the machine that opens the file.
        thread_source: 'user',
        // `history_mode` decides how Codex projects the rollout into turns and
        // items, and it is NOT cosmetic. Measured on codex-cli
        // 0.173.0-alpha.4.1 with one real turn replayed byte-for-byte:
        //   'paginated' -> items [userMessage, agentMessage, ...]
        //   'legacy'    -> items [userMessage]  (every assistant message gone)
        //   absent      -> items [userMessage]  (same loss)
        //   'bogus'     -> turns 0              (the turn disappears entirely)
        // The default when the key is missing is the 'legacy' behaviour, which
        // is why an export used to open with the user's questions and none of
        // the answers. Codex's own VSCode sessions write 'paginated'.
        history_mode: 'paginated',
      },
      dshSyncId: `${sessionId}:meta`,
      ...(title ? { dshTitle: title } : {}),
    }))
  }
  // Group the flat exchange list into turns: a user exchange opens one, every
  // assistant/tool exchange after it belongs to it.
  const turns = []
  let current
  for (const exchange of exchanges) {
    if (exchange.role === 'user' && current && current.user) current = undefined
    if (!current) {
      current = { user: undefined, steps: [], time: exchange.time }
      turns.push(current)
    }
    if (exchange.role === 'user') current.user = exchange
    else current.steps.push(exchange)
  }
  for (const turn of turns) {
    const turnId = canonicalUuid()
    const startedAt = Math.floor((Number(turn.time ?? turn.user?.time) || options.now) / 1000)
    // `task_started` is what CREATES the turn: without it the whole turn is
    // invisible, even when its items are present.
    push('event_msg', {
      type: 'task_started',
      turn_attribution: {
        turn_id: turnId,
        turn_trigger: 'composer',
        parent_turn_id: null,
        initiating_agent_path: null,
        root_turn_id: turnId,
      },
      turn_id: turnId,
      root_turn_id: turnId,
      started_at: startedAt,
      model_context_window: 258400,
      collaboration_mode_kind: 'default',
    }, turn.time, `${turnId}:started`)
    // The shape of `turn_context` is NOT free-form: Codex deserializes it
    // strictly. Measured on 0.177.4 with a rollout of four turns: a context
    // missing `model`/`permission_profile` logs `skipping unknown rollout line
    // during projection … missing field` and the turn loses its scaffold; the
    // pre-0.177 shape (`collaboration_mode`) additionally logs `missing field
    // settings`. The fields below are the minimal set that deserialized with
    // no warnings in an isolated CODEX_HOME (turns 4 / items 8, zero skips);
    // the full official context also carries sandbox/active-profile copies we
    // do not need. `permission_profile` is the managed read-only-root profile,
    // so the target machine's own settings decide what a resumed turn may do.
    push('turn_context', {
      turn_id: turnId,
      root_turn_id: turnId,
      disabled_plugin_ids: [],
      ...(cwd ? { cwd } : {}),
      approval_policy: 'on-request',
      approvals_reviewer: 'auto_review',
      permission_profile: {
        type: 'managed',
        file_system: {
          type: 'restricted',
          entries: [{ path: { type: 'special', value: { kind: 'root' } }, access: 'read' }],
        },
        network: 'restricted',
      },
      model: options.model || 'gpt-5.1-codex',
      effort: 'medium',
      summary: 'none',
      multi_agent_version: 'v2',
      realtime_active: false,
    }, turn.time, `${turnId}:context`)
    if (turn.user?.text) {
      push('response_item', {
        type: 'message',
        id: `msg-dsh-${turn.user.seq ?? ordinal}`,
        role: 'user',
        content: [{ type: 'input_text', text: turn.user.text }],
      }, turn.user.time, `${turnId}:user`)
      push('event_msg', {
        type: 'item_completed',
        thread_id: threadId,
        turn_id: turnId,
        item: {
          type: 'UserMessage',
          id: `item-dsh-${turn.user.seq ?? ordinal}`,
          client_id: canonicalUuid(),
          content: [{ type: 'text', text: turn.user.text, text_elements: [] }],
        },
        completed_at_ms: Number(turn.user.time) || options.now,
      }, turn.user.time, `${turnId}:user-item`)
    }
    // The turn's last assistant text is the one Codex reports as the answer.
    const texts = turn.steps.filter(step => step.role === 'assistant' && step.text)
    for (const step of turn.steps) {
      if (step.role === 'tool') {
        // Kept as a plain response item: Codex's projection derives tool items
        // from its own call records, so this is read back by our own importer
        // without ever being mis-projected as an item.
        if (!step.callId) continue
        push('response_item', {
          type: 'function_call_output',
          id: `fco-dsh-${step.seq ?? ordinal}`,
          call_id: step.callId,
          output: outputText(step),
        }, step.time, `${turnId}:tool:${step.seq ?? ordinal}`)
        continue
      }
      // A step that only calls tools has no text. It used to hit `if
      // (!step.text) continue` and its calls were dropped entirely, so a DSH
      // tool round trip exported to Codex lost every tool invocation and the
      // next function_call_output referenced a call Codex had never seen.
      const stepCalls = step.calls ?? []
      if (!step.text && !stepCalls.length) continue
      if (step.text) {
        const last = step === texts.at(-1)
        push('response_item', {
          type: 'message',
          id: `msg-dsh-${step.seq ?? ordinal}`,
          role: 'assistant',
          content: [{ type: 'output_text', text: step.text }],
        }, step.time, `${turnId}:assistant:${step.seq ?? ordinal}`)
        // `item_completed` is what makes the message an ITEM. The block type is
        // capital-T `Text` for assistant content, lowercase `text` for user.
        push('event_msg', {
          type: 'item_completed',
          thread_id: threadId,
          turn_id: turnId,
          item: {
            type: 'AgentMessage',
            id: `item-dsh-${step.seq ?? ordinal}`,
            content: [{ type: 'Text', text: step.text }],
            phase: last ? 'final_answer' : 'commentary',
          },
          completed_at_ms: Number(step.time) || options.now,
        }, step.time, `${turnId}:assistant-item:${step.seq ?? ordinal}`)
      }
      for (const call of stepCalls) {
        push('response_item', {
          type: 'function_call',
          id: `fc-dsh-${call.id}`,
          call_id: call.id,
          name: call.name,
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
        }, step.time, `${turnId}:call:${call.id}`)
      }
    }
    push('event_msg', {
      type: 'task_complete',
      root_turn_id: turnId,
      turn_id: turnId,
      ...(texts.length ? { last_agent_message: texts.at(-1).text } : {}),
    }, turn.steps.at(-1)?.time ?? turn.time, `${turnId}:complete`)
  }
  return lines
}

// ------------------------------------------------------- WorkBuddy / CodeBuddy

/**
 * WorkBuddy rows are one flat object per line: `message` carries the text,
 * `function_call`/`function_call_result` carry the tools joined by `callId`,
 * and `reasoning` carries the model's thinking. `timestamp` is milliseconds.
 */
function renderWorkbuddySession(exchanges, options) {
  const { sessionId, title } = options
  const lines = []
  let counter = 0
  let seq = 0
  const push = obj => {
    counter += 1
    lines.push(JSON.stringify({
      ...obj,
      dshSyncId: `${sessionId}:${seq || counter}`,
      ...(title ? { dshTitle: title } : {}),
    }))
  }
  for (const exchange of exchanges) {
    const timestamp = Number(exchange.time) || options.now
    seq = exchange.seq ?? 0
    if (exchange.role !== 'tool') {
      if (exchange.text) {
        push({
          type: 'message',
          id: `msg-dsh-${counter + 1}`,
          role: exchange.role,
          content: [{ type: exchange.role === 'user' ? 'input_text' : 'output_text', text: exchange.text }],
          timestamp,
        })
      }
      for (const call of exchange.calls ?? []) {
        push({
          type: 'function_call',
          callId: call.id,
          name: call.name,
          arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}),
          timestamp,
        })
      }
      continue
    }
    if (!exchange.callId) continue
    push({
      type: 'function_call_result',
      callId: exchange.callId,
      status: exchange.isError ? 'error' : 'success',
      output: outputText(exchange),
      timestamp,
    })
  }
  return lines
}

// ------------------------------------------------------------- Antigravity

/**
 * Antigravity transcripts are step logs: `source`/`type` decide the role, user
 * text is wrapped in `<USER_REQUEST>`, and tool calls hang off the model step as
 * `tool_calls`. `step_index` must increase monotonically.
 */
function renderAntigravitySession(exchanges, options) {
  const { sessionId, title } = options
  const lines = []
  // step_index must keep ascending across appends: start above the highest
  // step_index already in the transcript, or every later export reuses 1, 2…
  let step = Number(options.ordinalOffset) || 0
  for (const exchange of exchanges) {
    step += 1
    const created = isoTime(exchange.time, options.now)
    const common = {
      step_index: step,
      status: 'DONE',
      created_at: created,
      tokens: null,
      dshSyncId: `${sessionId}:${exchange.seq ?? step}`,
      ...(title ? { dshTitle: title } : {}),
    }
    if (exchange.role !== 'tool') {
      const thinking = exchange.role === 'assistant' && typeof exchange.reasoning === 'string' && exchange.reasoning.trim() ? exchange.reasoning : undefined
      if (!exchange.text && !thinking && !(exchange.calls?.length)) continue
      lines.push(JSON.stringify({
        ...common,
        source: exchange.role === 'assistant' ? 'MODEL' : 'USER_EXPLICIT',
        type: exchange.role === 'assistant' ? 'PLANNER_RESPONSE' : 'USER_INPUT',
        content: exchange.role === 'assistant' ? exchange.text : `<USER_REQUEST>\n${exchange.text}\n</USER_REQUEST>`,
        ...(thinking ? { thinking } : {}),
        ...(exchange.calls?.length
          ? { tool_calls: exchange.calls.map(call => ({ name: call.name, args: parseArguments(call.arguments) })) }
          : {}),
      }))
      continue
    }
    if (!exchange.callId) continue
    lines.push(JSON.stringify({
      ...common,
      source: 'SYSTEM',
      type: 'TOOL_RESULT',
      content: outputText(exchange),
      call_id: exchange.callId,
      ...(exchange.isError ? { is_error: true } : {}),
    }))
  }
  return lines
}

// -------------------------------------------------------------- Gemini CLI

/**
 * Gemini CLI records a session as a PATCH LOG: a metadata line, then
 * `{"$set": {"messages": [...]}}` lines that REPLACE the whole message list.
 * It rewrites the growing list on every turn, which is why a 24-line file can
 * hold one conversation twelve times over.
 *
 * We therefore write ONE patch carrying the complete list — the loader applies
 * it exactly as it applies the incremental ones, and the file stays linear
 * instead of quadratic. `previous` is the text already in the file: its last
 * `$set` is the base, so an append never loses earlier turns.
 */
function renderGeminiSession(exchanges, options) {
  const { sessionId, title, previous } = options
  const messages = []
  if (typeof previous === 'string' && previous) {
    for (const line of previous.split('\n')) {
      if (!line.includes('"$set"')) continue
      try {
        const parsed = JSON.parse(line)
        const list = parsed?.$set?.messages
        if (Array.isArray(list)) messages.splice(0, messages.length, ...list)
      } catch { /* a half-written last line is not a base */ }
    }
  }
  const stamp = ms => new Date(Number(ms) || options.now).toISOString()
  const byCall = new Map()
  for (const exchange of exchanges) {
    if (exchange.role === 'tool') {
      // Gemini hangs the result off the call it belongs to; a result without a
      // known call is dropped rather than turned into a fake user message.
      const call = byCall.get(exchange.callId)
      if (!call) continue
      call.result = [{ text: outputText(exchange) }]
      call.status = exchange.isError ? 'error' : 'success'
      continue
    }
    if (exchange.role === 'assistant') {
      const toolCalls = (exchange.calls ?? []).map(call => {
        const entry = { id: call.id, name: call.name, args: parseArguments(call.arguments), status: 'pending' }
        byCall.set(call.id, entry)
        return entry
      })
      if (!exchange.text && !toolCalls.length) continue
      messages.push({
        id: `dsh-${exchange.seq ?? messages.length}`,
        timestamp: stamp(exchange.time),
        type: 'gemini',
        content: exchange.text ? [{ text: exchange.text }] : [],
        thoughts: [],
        ...(toolCalls.length ? { toolCalls } : {}),
        model: 'dsh',
      })
      continue
    }
    if (!exchange.text) continue
    messages.push({
      id: `dsh-${exchange.seq ?? messages.length}`,
      timestamp: stamp(exchange.time),
      type: 'user',
      content: [{ text: exchange.text }],
    })
  }
  const lines = []
  if (options.withHeader !== false) {
    lines.push(JSON.stringify({
      sessionId,
      // Gemini keys a chat by the SHA-256 of its project root (verified against
      // real files: helios -> b79d1ba4014d12ac...). A made-up value makes the
      // CLI treat the file as belonging to another project.
      projectHash: options.projectHash || 'dsh-conversation-sync',
      startTime: stamp(exchanges[0]?.time),
      lastUpdated: stamp(options.now),
      kind: 'main',
      dshSyncId: `${sessionId}:meta`,
      ...(title ? { dshTitle: title } : {}),
    }))
  }
  lines.push(JSON.stringify({
    $set: { messages, lastUpdated: stamp(options.now) },
    dshSyncId: `${sessionId}:set-${messages.length}`,
    ...(title ? { dshTitle: title } : {}),
  }))
  return lines
}

// -------------------------------------------------------------- Kimi Code

/**
 * Kimi's `wire.jsonl` is a protocol log: one `metadata` header, then one
 * `context.append_message` per turn with `message.role` of user/assistant/tool.
 * Tool calls ride on the assistant message as `toolCalls[].function.{name,
 * arguments}` and the result is its own message carrying `toolCallId`.
 */
function renderKimiSession(exchanges, options) {
  const { sessionId, title } = options
  const lines = []
  if (options.withHeader !== false) {
    lines.push(JSON.stringify({
      type: 'metadata',
      protocol_version: 1,
      created_at: isoTime(exchanges[0]?.time, options.now),
      session_id: sessionId,
      dshSyncId: `${sessionId}:meta`,
      ...(title ? { dshTitle: title } : {}),
    }))
  }
  for (const exchange of exchanges) {
    const common = {
      type: 'context.append_message',
      timestamp: isoTime(exchange.time, options.now),
      dshSyncId: `${sessionId}:${exchange.seq ?? lines.length}`,
      ...(title ? { dshTitle: title } : {}),
    }
    if (exchange.role === 'tool') {
      if (!exchange.callId) continue
      lines.push(JSON.stringify({
        ...common,
        message: {
          role: 'tool',
          toolCallId: exchange.callId,
          content: [{ type: 'text', text: outputText(exchange) }],
        },
      }))
      continue
    }
    const content = []
    if (exchange.text) content.push({ type: 'text', text: exchange.text })
    const toolCalls = (exchange.calls ?? []).map(call => ({
      type: 'function',
      id: call.id,
      function: { name: call.name, arguments: stringifyArguments(call.arguments) },
    }))
    if (!content.length && !toolCalls.length) continue
    lines.push(JSON.stringify({
      ...common,
      message: {
        role: exchange.role === 'assistant' ? 'assistant' : 'user',
        content,
        ...(toolCalls.length ? { toolCalls } : {}),
      },
    }))
  }
  return lines
}

// ---------------------------------------------------------------- dispatcher

export function renderSessionLines(kind, exchanges, options = {}) {
  const opts = { now: Date.now(), sessionId: options.sessionId ?? 'dsh-session', ...options }
  if (!exchanges?.length) return ''
  const join = lines => lines.map(line => `${line}\n`).join('')
  if (kind === 'claude') return join(renderClaudeSession(exchanges, opts))
  if (kind === 'codex' || kind === 'trae') return join(renderCodexSession(exchanges, opts, options.withHeader !== false))
  if (kind === 'workbuddy') return join(renderWorkbuddySession(exchanges, opts))
  if (kind === 'antigravity') return join(renderAntigravitySession(exchanges, opts))
  if (kind === 'gemini') return join(renderGeminiSession(exchanges, opts))
  if (kind === 'kimi') return join(renderKimiSession(exchanges, opts))
  // Other stores keep using their adapter's renderer.
  const adapter = adapterFor(kind)
  return exchanges
    .map(exchange => adapter.render(
      { role: exchange.role, text: exchange.text, ts: exchange.time, meta: { calls: exchange.calls, callId: exchange.callId } },
      `${opts.sessionId}:${exchange.seq ?? 0}`,
      opts.title,
    ))
    .join('')
}

/**
 * Highest `ordinal` already present in a rollout file.
 *
 * Codex numbers every item and a later append must continue above the existing
 * maximum, otherwise the tool sees two items with the same ordinal and drops or
 * reorders history. Returns 0 for a file that has no ordinals.
 */
export function maxOrdinal(text) {
  if (typeof text !== 'string' || (!text.includes('"ordinal"') && !text.includes('"step_index"'))) return 0
  let max = 0
  for (const line of text.split('\n')) {
    if (!line.includes('"ordinal"') && !line.includes('"step_index"')) continue
    try {
      const parsed = JSON.parse(line)
      // Codex/TRAE rollouts number items with `ordinal`; Antigravity
      // transcripts number steps with `step_index`.
      const value = Number(parsed?.ordinal ?? parsed?.step_index)
      if (Number.isFinite(value) && value > max) max = value
    } catch {
      // A partially written trailing line is not a reason to fail an export.
    }
  }
  return max
}
