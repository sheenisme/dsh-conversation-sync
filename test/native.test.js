import test from 'node:test'
import assert from 'node:assert/strict'
import { renderSessionLines, maxOrdinal } from '../lib/native.js'
import { readJsonlDelta } from '../lib/adapters.js'
import { buildEvents, messagesFromEvents } from '../lib/events.js'

const memory = files => {
  const store = new Map(Object.entries(files))
  return {
    kind: 'memory',
    async stat(file) {
      const value = store.get(file)
      return value === undefined ? undefined : { size: Buffer.byteLength(value), mtimeMs: 1 }
    },
    async read(file) {
      const value = store.get(file)
      if (value === undefined) throw Object.assign(new Error('no such file'), { code: 'ENOENT' })
      return Buffer.from(value)
    },
    async write(file, data) { store.set(file, data) },
    async home() { return '/home/tester' },
    file: name => store.get(name),
  }
}

const exchanges = [
  { seq: 1, time: 1_700_000_000_000, role: 'user', text: 'List the files.' },
  { seq: 2, time: 1_700_000_001_000, role: 'assistant', text: 'I will run ls.', calls: [{ id: 'call_1', name: 'Bash', arguments: '{"command":"ls"}' }] },
  { seq: 3, time: 1_700_000_002_000, role: 'tool', callId: 'call_1', text: 'README.md\nindex.js' },
  { seq: 4, time: 1_700_000_003_000, role: 'assistant', text: 'Two files.' },
]

const parseAll = async (kind, text, options = {}) => {
  const transport = memory({ '/tmp/x.jsonl': text })
  const delta = await readJsonlDelta(transport, '/tmp/x.jsonl', kind, { offset: 0, pending: '' }, options)
  return delta.records
}

test('claude: native lines carry the envelope the CLI itself writes', () => {
  const text = renderSessionLines('claude', exchanges, { sessionId: 'sess-1', title: 'Demo', cwd: '/work' })
  const lines = text.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 7)
  assert.equal(lines[0].type, 'mode')
  assert.equal(lines[1].type, 'permission-mode')
  const [user, title, assistant, result, answer] = lines.slice(2)
  assert.equal(title.type, 'custom-title')
  assert.equal(title.customTitle, 'Demo')
  assert.equal(title.sessionId, 'sess-1')
  // parentUuid chains every line to the previous one, first is null
  assert.equal(user.parentUuid, null)
  assert.equal(assistant.parentUuid, user.uuid)
  assert.equal(result.parentUuid, assistant.uuid)
  assert.equal(answer.parentUuid, result.uuid)
  assert.equal(user.cwd, '/work')
  assert.equal(user.sessionId, 'sess-1')
  assert.equal(user.type, 'user')
  // the assistant carries a real message object with a model and tool_use block
  assert.equal(assistant.message.role, 'assistant')
  assert.equal(assistant.message.model, 'dsh')
  assert.equal(assistant.message.stop_reason, 'tool_use')
  const use = assistant.message.content.find(block => block.type === 'tool_use')
  assert.equal(use.id, 'call_1')
  assert.equal(use.name, 'Bash')
  assert.deepEqual(use.input, { command: 'ls' })
  // the tool result is a user-role line with a tool_result block, as Claude does
  assert.equal(result.type, 'user')
  assert.equal(result.message.content[0].type, 'tool_result')
  assert.equal(result.message.content[0].tool_use_id, 'call_1')
  assert.equal(result.message.content[0].content, 'README.md\nindex.js')
})

test('claude: our own lines round-trip through the parser', async () => {
  // Drop our marker so this exercises the SHAPE, not the self-import guard.
  const text = renderSessionLines('claude', exchanges, { sessionId: 'sess-1', title: 'Demo' })
    .trim().split('\n')
    .map(line => { const obj = JSON.parse(line); delete obj.dshSyncId; delete obj.dshTitle; return JSON.stringify(obj) })
    .join('\n') + '\n'
  const records = await parseAll('claude', text)
  const messages = messagesFromEvents(buildEvents(records, { createId: (() => { let n = 0; return () => `id-${++n}` })() }))
    .filter(message => message.role === 'user' || message.role === 'assistant')
  assert.deepEqual(messages.map(message => message.text), [
    'List the files.',
    'I will run ls.',
    'Two files.',
  ])
})

test('codex: a rollout opens with session_meta and numbers every item', () => {
  const text = renderSessionLines('codex', exchanges, { sessionId: 'sess-2', title: 'Demo', cwd: '/work' })
  const lines = text.trim().split('\n').map(line => JSON.parse(line))
  const header = lines[0]
  assert.equal(header.type, 'session_meta')
  // Codex numbers the header 0 and the first item 1; an append continues above
  // the highest ordinal already in the file (see the "appends" test).
  assert.equal(header.ordinal, 0)
  assert.equal(header.payload.session_id, 'sess-2')
  assert.equal(header.payload.cwd, '/work')
  const items = lines.slice(1)
  assert.deepEqual(items.map(item => item.ordinal), items.map((_, index) => index + 1))
  // A Codex turn is not a run of messages: it is a `task_started` that names the
  // turn, a `turn_context`, then one `item_completed` per message. Measured on
  // codex-cli 0.173.0-alpha.4.1, a rollout carrying only `response_item`
  // messages projects to ZERO items - the tool opens with the user's questions
  // and none of the answers - so this sequence is the whole point of the shape.
  assert.deepEqual(items.map(item => (item.type === 'event_msg' ? `event:${item.payload.type}` : item.type === 'turn_context' ? 'turn_context' : item.payload.type)), [
    'event:task_started',
    'turn_context',
    'message',
    'event:item_completed',
    'message',
    'event:item_completed',
    'function_call',
    'function_call_output',
    'message',
    'event:item_completed',
    'event:task_complete',
  ])
  // The assistant item's block is capital-T `Text` and carries a real phase;
  // a user item uses lowercase `text`. Getting either wrong drops the item.
  const completed = items.filter(item => item.payload.type === 'item_completed').map(item => item.payload.item)
  assert.deepEqual(completed.map(item => item.type), ['UserMessage', 'AgentMessage', 'AgentMessage'])
  assert.equal(completed[0].content[0].type, 'text')
  assert.equal(completed[1].content[0].type, 'Text')
  assert.deepEqual(completed.map(item => item.phase), [undefined, 'commentary', 'final_answer'])
  // Every record of one turn agrees on one turn id, which is what joins them.
  const started = items[0].payload
  assert.equal(items[1].payload.turn_id, started.turn_id)
  assert.equal(items[1].payload.root_turn_id, started.turn_id)
  for (const item of items.filter(entry => entry.payload.turn_id)) {
    assert.equal(item.payload.turn_id, started.turn_id)
  }
  // the call and its output are joined by one call_id
  const call = items.find(item => item.payload.type === 'function_call')
  const output = items.find(item => item.payload.type === 'function_call_output')
  assert.equal(call.payload.call_id, 'call_1')
  assert.equal(output.payload.call_id, call.payload.call_id)
  assert.equal(call.payload.name, 'Bash')
})


test('codex: appending does not write a second session_meta', () => {
  const high = text => Math.max(...text.trim().split('\n').map(line => JSON.parse(line).ordinal))
  const first = renderSessionLines('codex', exchanges.slice(0, 2), { sessionId: 'sess-3', withHeader: true })
  const second = renderSessionLines('codex', exchanges.slice(2), { sessionId: 'sess-3', withHeader: false, ordinalOffset: high(first) })
  const lines = `${first}${second}`.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.filter(line => line.type === 'session_meta').length, 1)
  // ordinals keep ascending across the append
  const ordinals = lines.map(line => line.ordinal)
  assert.equal(new Set(ordinals).size, ordinals.length)
  assert.deepEqual(ordinals, [...ordinals].sort((a, b) => a - b))
})

test('codex: our own lines round-trip, including the tool pair', async () => {
  // Strip our marker first: a line we wrote is deliberately ignored on import,
  // and this test is about whether the SHAPE survives a reader that does not
  // know our marker (which is what Codex itself is).
  const text = renderSessionLines('codex', exchanges, { sessionId: 'sess-4' })
    .trim().split('\n')
    .map(line => { const obj = JSON.parse(line); delete obj.dshSyncId; delete obj.dshTitle; return JSON.stringify(obj) })
    .join('\n') + '\n'
  const records = await parseAll('codex', text)
  const roles = records.map(record => record.role)
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'tool', 'assistant'])
  const call = records.find(record => record.meta?.kind === 'function_call')
  const output = records.find(record => record.meta?.kind === 'function_call_output')
  assert.equal(call.meta.callId, 'call_1')
  assert.equal(output.meta.callId, call.meta.callId)
  const events = buildEvents(records, { createId: (() => { let n = 0; return () => `id-${++n}` })() })
  const result = events.find(event => event.type === 'tool/result')
  assert.equal(result.data.message.role, 'tool')
  assert.equal(result.data.message.toolCallId, 'call_1')
  assert.deepEqual(result.sourceEventSeqs, [events.find(event => event.type === 'tool/call').seq])
})

test('every rendered line is tagged so an import never eats our own output', async () => {
  for (const kind of ['claude', 'codex', 'jsonl', 'workbuddy', 'antigravity']) {
    const text = renderSessionLines(kind, exchanges, { sessionId: 'sess-5' })
    const first = JSON.parse(text.trim().split('\n')[0])
    assert.equal(typeof first.dshSyncId, 'string', `${kind} line must carry dshSyncId`)
  }
  // and the JSONL reader drops them instead of re-importing
  const text = renderSessionLines('claude', exchanges, { sessionId: 'sess-6' })
  assert.deepEqual(await parseAll('claude', text), [])
})

test('workbuddy: message + function_call/result rows joined by callId', async () => {
  const text = renderSessionLines('workbuddy', exchanges, { sessionId: 'sess-7' })
  const lines = text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(line => line.type), ['message', 'message', 'function_call', 'function_call_result', 'message'])
  const call = lines.find(line => line.type === 'function_call')
  const result = lines.find(line => line.type === 'function_call_result')
  assert.equal(call.callId, 'call_1')
  assert.equal(result.callId, call.callId)
  assert.equal(typeof lines[0].timestamp, 'number')
  // and our own reader gets the same conversation back
  const stripped = text.trim().split('\n')
    .map(line => { const obj = JSON.parse(line); delete obj.dshSyncId; return JSON.stringify(obj) }).join('\n') + '\n'
  const records = await parseAll('workbuddy', stripped)
  const built = buildEvents(records, { createId: (() => { let n = 0; return () => `id-${++n}` })() })
  const texts = messagesFromEvents(built).map(message => message.text)
  assert.deepEqual(texts, ['List the files.', 'I will run ls.', 'Two files.'])
})

test('antigravity: steps are numbered and user text keeps the wrapper', () => {
  const text = renderSessionLines('antigravity', exchanges, { sessionId: 'sess-8' })
  const lines = text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(line => line.step_index), lines.map((_, index) => index + 1))
  const user = lines[0]
  assert.equal(user.source, 'USER_EXPLICIT')
  assert.equal(user.type, 'USER_INPUT')
  assert.match(user.content, /<USER_REQUEST>\nList the files\.\n<\/USER_REQUEST>/)
  const model = lines[1]
  assert.equal(model.source, 'MODEL')
  assert.equal(model.type, 'PLANNER_RESPONSE')
  assert.equal(model.tool_calls[0].name, 'Bash')
  assert.deepEqual(model.tool_calls[0].args, { command: 'ls' })
})

test('antigravity: an append continues above the highest step_index already on disk', () => {
  const existing = JSON.stringify({ step_index: 7, type: 'USER_INPUT' }) + '\n' + JSON.stringify({ step_index: 8, type: 'PLANNER_RESPONSE' }) + '\n'
  const offset = maxOrdinal(existing)
  assert.equal(offset, 8)
  const text = renderSessionLines('antigravity', exchanges.slice(0, 2), { sessionId: 'sess-8b', ordinalOffset: offset })
  const lines = text.trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(lines.map(line => line.step_index), [9, 10])
})

test('native writers never invent a turn from a tool result', () => {
  // A tool row must not become a plain-text user message in any format: that
  // would fabricate a question the user never asked. Claude Code does store a
  // tool result on a `type:'user'` line, but ONLY as a `tool_result` block -
  // that is the shape we must keep, so check the block, not the line type.
  for (const kind of ['claude', 'codex', 'workbuddy', 'antigravity']) {
    const only = renderSessionLines(kind, [exchanges[2]], { sessionId: 'sess-9', withHeader: false })
    const parsed = only.trim().split('\n').map(line => JSON.parse(line))
    if (kind === 'claude') {
      const blocks = parsed[0].message.content
      assert.equal(parsed[0].type, 'user')
      assert.deepEqual(blocks.map(block => block.type), ['tool_result'])
      assert.equal(blocks[0].tool_use_id, 'call_1')
      continue
    }
    if (kind === 'antigravity') {
      // antigravity has no user-role field; the tool row is a SYSTEM step
      assert.equal(parsed[0].source, 'SYSTEM', 'antigravity tool row must be SYSTEM')
      continue
    }
    if (kind === 'codex') {
      // A tool row on its own opens a turn (task_started + turn_context) but
      // must still never turn into a user message: the only message-shaped
      // record here is the function_call_output.
      const types = parsed.map(line => (line.type === 'event_msg' ? `event:${line.payload.type}` : line.type === 'turn_context' ? 'turn_context' : line.payload.type))
      assert.deepEqual(types.filter(type => type === 'message'), [], 'a tool result must not become a message')
      assert.ok(types.includes('function_call_output'), 'the tool result is still written')
      assert.equal(parsed.filter(line => line.payload?.item?.type === 'UserMessage').length, 0)
      continue
    }
    assert.equal(parsed[0].type, 'function_call_result')
  }
})

test('gemini: one $set snapshot that the loader can apply', () => {
  const text = renderSessionLines('gemini', exchanges, { sessionId: 'g-1', title: 'Demo' })
  const lines = text.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines.length, 2, 'metadata header plus a single snapshot')
  assert.equal(lines[0].sessionId, 'g-1')
  assert.equal(lines[0].kind, 'main')
  const messages = lines[1].$set.messages
  assert.deepEqual(messages.map(m => m.type), ['user', 'gemini', 'gemini'])
  assert.deepEqual(messages.map(m => m.content.map(part => part.text)), [['List the files.'], ['I will run ls.'], ['Two files.']])
  // the call is attached to the message that made it, with its result filled in
  const call = messages[1].toolCalls[0]
  assert.equal(call.name, 'Bash')
  assert.deepEqual(call.args, { command: 'ls' })
  assert.equal(call.status, 'success')
  assert.equal(call.result[0].text, 'README.md\nindex.js')
})

test('gemini: appending rebuilds the list from the file already on disk', () => {
  const first = renderSessionLines('gemini', exchanges.slice(0, 1), { sessionId: 'g-2' })
  const second = renderSessionLines('gemini', exchanges.slice(1), { sessionId: 'g-2', withHeader: false, previous: first })
  const messages = JSON.parse(second.trim()).$set.messages
  assert.deepEqual(messages.map(m => m.content.map(p => p.text)), [['List the files.'], ['I will run ls.'], ['Two files.']])
})

test('gemini: a tool result with no matching call is dropped, not faked', () => {
  const orphan = [{ seq: 0, role: 'tool', callId: 'missing', text: 'nothing knows this call' }]
  const lines = renderSessionLines('gemini', orphan, { sessionId: 'g-3' })
  const messages = JSON.parse(lines.trim().split('\n').pop()).$set.messages
  assert.deepEqual(messages, [])
})

test('kimi: wire log with one message per turn and results as their own message', () => {
  const text = renderSessionLines('kimi', exchanges, { sessionId: 'k-1', title: 'Demo' })
  const lines = text.trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines[0].type, 'metadata')
  const rows = lines.slice(1)
  assert.deepEqual(rows.map(row => row.message.role), ['user', 'assistant', 'tool', 'assistant'])
  const call = rows[1].message.toolCalls[0]
  assert.equal(call.type, 'function')
  assert.equal(call.function.name, 'Bash')
  assert.equal(call.function.arguments, '{"command":"ls"}', 'arguments stay the JSON string Kimi stores')
  assert.equal(rows[2].message.toolCallId, 'call_1')
})

test('kimi: our own lines round-trip through the parser', async () => {
  const text = renderSessionLines('kimi', exchanges, { sessionId: 'k-2' })
    .trim().split('\n')
    .map(line => { const obj = JSON.parse(line); delete obj.dshSyncId; delete obj.dshTitle; return JSON.stringify(obj) })
    .join('\n') + '\n'
  const records = (await parseAll('kimi', text)).map(record => ({ role: record.role, text: record.text }))
  assert.deepEqual(records, [
    { role: 'user', text: 'List the files.' },
    { role: 'assistant', text: 'I will run ls.' },
    { role: 'tool', text: 'README.md\nindex.js' },
    { role: 'assistant', text: 'Two files.' },
  ])
})

test('codex: the header names NO model provider, so resume works on any machine', () => {
  // Measured on codex-cli 0.174.0-alpha.17 with `codex exec resume`: a header
  // pinning a provider the machine does not use is refused outright -
  //   config `model_provider = "custom"`, header `"openai"` ->
  //   `Cannot change this thread's model provider from `openai` to `custom`
  //    on resume.` (code -32600)
  // The file travels between machines whose configs differ, so the only value
  // that is correct everywhere is no value at all: Codex then uses the config
  // of whoever opens the rollout. Provenance is in `originator`, not here.
  for (const options of [{}, { modelProvider: 'custom' }, { modelProvider: 'openai' }]) {
    const [header] = renderSessionLines('codex', [{ seq: 1, time: 1795000000000, role: 'user', text: 'hi' }], {
      sessionId: '019f0000-8888-7aaa-8bbb-000000000001',
      withHeader: true,
      ...options,
    }).split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert.equal('model_provider' in header.payload, false, `a header must not pin a provider (${JSON.stringify(options)})`)
    assert.equal(header.payload.originator, 'dsh-conversation-sync')
  }
})

test('codex: the header names a provider Codex accepts and marks provenance separately', () => {
  const [header] = renderSessionLines('codex', [{ seq: 1, time: 1795000000000, role: 'user', text: 'hi' }], {
    sessionId: '019f0000-8888-7aaa-8bbb-000000000001',
    withHeader: true,
    modelProvider: 'custom',
  }).split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(header.payload.source, 'cli')
  // A caller cannot force a provider into the header at all.
  assert.equal('model_provider' in header.payload, false)
  // Provenance lives in fields the picker ignores.
  assert.equal(header.payload.originator, 'dsh-conversation-sync')
  // `cli_version` is NOT provenance: the VSCode extension gates its own reading
  // of the thread on it. `Pi()` requires `historyMode === "paginated"` and
  // `semver(cliVersion) >= "0.150.0-alpha.9"`; below that it sets
  // `canonicalVoiceHistory = false` and every turn/item path returns early, so
  // the conversation opens empty. A `0.0.0-...` value reads as 0.0.0 and fails.
  assert.equal(header.payload.cli_version, '0.150.0-alpha.9')
  assert.equal(header.payload.history_mode, 'paginated')
})

test('codex: cli_version clears the extension gate, and does not overclaim', () => {
  // Guard both directions. Too low and the extension refuses to read the
  // paginated history we just wrote; too high and it expects records we do not
  // emit (turn lineage, tool-output retention, attachments), which is worse
  // because the failure is silent. The floor is the oldest version whose format
  // this writer actually produces.
  const [header] = renderSessionLines('codex', [{ seq: 1, time: 1795000000000, role: 'user', text: 'hi' }], {
    sessionId: '019f0000-8888-7aaa-8bbb-000000000002',
    withHeader: true,
  }).split('\n').filter(Boolean).map(line => JSON.parse(line))
  const version = header.payload.cli_version
  assert.match(version, /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/)
  const [major, minor, patch] = version.split('-')[0].split('.').map(Number)
  const floor = '0.150.0-alpha.9'.split('-')[0].split('.').map(Number)
  assert.ok(
    major > floor[0] || (major === floor[0] && (minor > floor[1] || (minor === floor[1] && patch >= floor[2]))),
    `cli_version ${version} must not be below 0.150.0`,
  )
  assert.ok(major <= 0, `cli_version ${version} must not claim a Codex release newer than the format we write`)
})

test('codex: the rollout header carries the UUID from the file name, not the DSH id', () => {
  // Codex resolves a thread id from `rollout-<time>-<uuid>.jsonl` and looks the
  // rollout up by it; a header naming the DSH session id ("session-...") makes
  // the export readable but unindexable - `thread/resume` answers "no rollout
  // found for thread id session-..." and the picker row is never backfilled.
  const externalId = '01a44444-2222-7ccc-8ddd-eeeeffff0010'
  const lines = renderSessionLines('codex', [{ seq: 1, time: 1795000000000, role: 'user', text: 'hi' }], {
    sessionId: 'session-c6529565-69a0-4799-b5f5-4ecf47b6435f',
    externalId,
    withHeader: true,
  }).split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(lines[0].payload.id, externalId)
  assert.equal(lines[0].payload.session_id, externalId)
  // The DSH provenance is still recorded, so an import can tell the file apart.
  assert.equal(lines[0].dshSyncId, 'session-c6529565-69a0-4799-b5f5-4ecf47b6435f:meta')
  // Without an external id (a file the user named themselves) the header keeps
  // the session id rather than inventing a UUID nothing points at.
  const [fallback] = renderSessionLines('codex', [{ seq: 1, time: 1795000000000, role: 'user', text: 'hi' }], {
    sessionId: 'session-c6529565-69a0-4799-b5f5-4ecf47b6435f',
    withHeader: true,
  }).split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.equal(fallback.payload.id, 'session-c6529565-69a0-4799-b5f5-4ecf47b6435f')
})

test('codex: a tool-only assistant step still exports its function_call', () => {
  // Regression: `if (!step.text) continue` skipped the whole step, so a DSH
  // tool round trip exported to Codex lost every call while the following
  // function_call_output stayed behind, pointing at a call Codex never saw.
  const text = renderSessionLines('codex', [
    exchanges[0],
    { seq: 2, time: 1_700_000_001_000, role: 'assistant', text: '', calls: [{ id: 'call_1', name: 'Bash', arguments: '{"command":"ls"}' }] },
    exchanges[2],
    exchanges[3],
  ], { sessionId: 'sess-1', title: 'Demo', cwd: '/work' })
  const rows = text.trim().split('\n').map(line => JSON.parse(line))
  const items = rows.filter(row => row.type === 'response_item').map(row => row.payload)
  const call = items.find(item => item.type === 'function_call')
  const output = items.find(item => item.type === 'function_call_output')
  assert.ok(call, 'function_call must be present')
  assert.equal(call.call_id, 'call_1')
  assert.equal(call.name, 'Bash')
  assert.equal(call.arguments, '{"command":"ls"}')
  assert.ok(output)
  assert.equal(output.call_id, 'call_1')
  // no fabricated assistant message for the empty-text step
  assert.equal(items.filter(item => item.type === 'message' && item.role === 'assistant').length, 1)
})

test('claude: reasoning exports as a thinking block ahead of the answer', async () => {
  const withReasoning = [
    exchanges[0],
    { ...exchanges[1], reasoning: 'Let me check the directory.' },
    exchanges[2],
    { ...exchanges[3], reasoning: 'That answers it.' },
  ]
  const text = renderSessionLines('claude', withReasoning, { sessionId: 'sess-1', title: 'Demo', cwd: '/work' })
  const rows = text.trim().split('\n').map(line => JSON.parse(line))
  const assistant = rows.find(row => row.type === 'assistant' && row.message.content.some(b => b.type === 'text'))
  assert.deepEqual(assistant.message.content[0], { type: 'thinking', thinking: 'Let me check the directory.', signature: '' })
  assert.equal(assistant.message.content[1].type, 'text')
  // our parser round-trips it as reasoning, not as visible text
  const parsed = await parseAll('claude', text, { freshSession: true })
  const back = parsed.find(record => record.role === 'assistant' && record.text.includes('I will run ls.'))
  assert.equal(back.text, 'I will run ls.')
  assert.equal(back.meta.reasoning, 'Let me check the directory.')
})

test('antigravity: thinking exports as `thinking` and round-trips without becoming content', async () => {
  const withReasoning = [
    exchanges[0],
    { ...exchanges[1], reasoning: 'I should list first.' },
    exchanges[2],
    { ...exchanges[3], reasoning: 'Two files are there.' },
  ]
  const text = renderSessionLines('antigravity', withReasoning, { sessionId: 'sess-1', title: 'Demo', cwd: '/work' })
  const rows = text.trim().split('\n').map(line => JSON.parse(line))
  const model = rows.find(row => row.type === 'PLANNER_RESPONSE')
  assert.equal(model.content, 'I will run ls.')
  assert.equal(model.thinking, 'I should list first.')
  const parsed = await parseAll('antigravity', text, { freshSession: true })
  const back = parsed.find(record => record.role === 'assistant' && record.text === 'I will run ls.')
  assert.equal(back.meta.reasoning, 'I should list first.')
  // tool_calls written with `args` are read back as real arguments, not the whole object
  assert.deepEqual(JSON.parse(back.meta.calls[0].arguments), { command: 'ls' })
  const result = parsed.find(record => record.role === 'tool' && record.meta?.callId === 'call_1')
  assert.ok(result, 'tool result must stay structured')
  assert.match(result.text, /README\.md/)
})
