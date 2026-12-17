import test from 'node:test'
import assert from 'node:assert/strict'
import { textOf, adapterFor, readJsonlDelta, renderExternalLine, titleFromLine } from '../lib/adapters.js'
import { memoryTransport } from './helpers.js'
import { buildEvents } from '../lib/events.js'

const meta = { byteOffset: 0 }

test('textOf: string, array, object and nested content', () => {
  assert.equal(textOf('hello'), 'hello')
  assert.equal(textOf(['a', { text: 'b' }]), 'a\nb')
  assert.equal(textOf({ text: 'x' }), 'x')
  assert.equal(textOf({ content: [{ type: 'text', text: 'y' }] }), 'y')
  assert.equal(textOf(42), '')
})

test('adapterFor: known kinds and unknown kind rejection', () => {
  for (const kind of ['claude', 'codex', 'jsonl']) {
    const a = adapterFor(kind)
    assert.equal(typeof a.parse, 'function')
    assert.equal(typeof a.render, 'function')
  }
  assert.throws(() => adapterFor('nope'), /unknown JSONL source kind/)
})

test('Claude: user, assistant with tool_use, tool_result, blob dedupe', () => {
  const parse = adapterFor('claude').parse
  const user = parse(JSON.stringify({
    type: 'user', uuid: 'u1', sessionId: 's1', timestamp: '2026-01-01T00:00:00Z',
    message: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
  }), meta)
  assert.equal(user.role, 'user')
  assert.equal(user.text, 'hi')

  const assistant = parse(JSON.stringify({
    type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01Z',
    message: { role: 'assistant', model: 'claude', content: [
      { type: 'text', text: 'sure' },
      { type: 'tool_use', id: 'tc1', name: 'Read', input: { file: 'x' } },
    ] },
  }), meta)
  assert.equal(assistant.role, 'assistant')
  assert.match(assistant.text, /sure/)
  assert.equal(assistant.meta.calls[0].id, 'tc1')

  const result = parse(JSON.stringify({
    type: 'user', uuid: 'r1', timestamp: '2026-01-01T00:00:02Z',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'done' }] },
  }), meta)
  assert.equal(result.role, 'tool')
  assert.equal(result.meta.callId, 'tc1')

  const blob = parse(JSON.stringify({ type: 'api-request-blob', uuid: 'b1', message: { role: 'user', content: [] } }), meta)
  assert.equal(blob, undefined)
})

test('Claude: parallel tool_result blocks expand to multiple records', () => {
  const parse = adapterFor('claude').parse
  const out = parse(JSON.stringify({
    type: 'user', uuid: 'r2',
    message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'tc1', content: 'a' },
      { type: 'tool_result', tool_use_id: 'tc2', content: 'b' },
    ] },
  }), meta)
  assert.ok(Array.isArray(out))
  assert.equal(out.length, 2)
  assert.deepEqual(out.map(r => r.meta.callId), ['tc1', 'tc2'])
})

test('Codex: message, reasoning, function_call + output pairing', () => {
  const parse = adapterFor('codex').parse
  const user = parse(JSON.stringify({
    type: 'response_item', ordinal: 0, timestamp: '2026-01-01T00:00:00Z',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
  }), meta)
  assert.equal(user.role, 'user')
  assert.equal(user.text, 'hello')

  const reasoning = parse(JSON.stringify({
    type: 'response_item', ordinal: 1,
    payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] },
  }), meta)
  // reasoning is its own record kind: events.js attaches it to the assistant
  // step that follows as a reasoning block instead of an invented assistant message
  assert.equal(reasoning.role, 'reasoning')
  assert.equal(reasoning.text, 'thinking')

  const call = parse(JSON.stringify({
    type: 'response_item', ordinal: 2,
    payload: { type: 'function_call', call_id: 'c1', name: 'bash', arguments: '{"cmd":"ls"}' },
  }), meta)
  assert.equal(call.meta.call.id, 'c1')
  assert.equal(call.meta.kind, 'function_call')

  const output = parse(JSON.stringify({
    type: 'response_item', ordinal: 3,
    payload: { type: 'function_call_output', call_id: 'c1', output: 'file.txt' },
  }), meta)
  assert.equal(output.meta.callId, 'c1')
  assert.equal(output.text, 'file.txt')
})

test('generic JSONL: role/content and dshSyncId dedupe', () => {
  const parse = adapterFor('jsonl').parse
  const row = parse(JSON.stringify({ role: 'assistant', content: 'answer', created_at: '2026-01-01T00:00:00Z' }), meta)
  assert.equal(row.role, 'assistant')
  assert.equal(row.text, 'answer')
  assert.ok(row.ts > 0)
  assert.equal(parse(JSON.stringify({ role: 'user', content: 'echo', dshSyncId: 'x' }), meta), undefined)
})

test('renderExternalLine emits a tagged, parseable line', () => {
  const line = renderExternalLine('jsonl', { role: 'user', text: 'from dsh', ts: 1000 }, 'sync-1')
  const obj = JSON.parse(line)
  assert.equal(obj.dshSyncId, 'sync-1')
  assert.equal(obj.content, 'from dsh')
  // our own line is skipped on re-import
  assert.equal(adapterFor('jsonl').parse(line, meta), undefined)
})

test('readJsonlDelta: incremental cursor, partial line buffering, rotation', async () => {
  const t = memoryTransport({ '/s.jsonl': '{"role":"user","content":"one"}\n{"role":"assistant"' })
  let cursor = {}
  let out = await readJsonlDelta(t, '/s.jsonl', 'jsonl', cursor)
  assert.equal(out.records.length, 1)
  assert.equal(out.records[0].text, 'one')
  assert.ok(out.cursor.pending.length > 0, 'partial line buffered')

  await t.append('/s.jsonl', ',"content":"two"}\n')
  out = await readJsonlDelta(t, '/s.jsonl', 'jsonl', out.cursor)
  assert.equal(out.records.length, 1)
  assert.equal(out.records[0].text, 'two')

  // rotation: file shrinks below cursor
  await t.write('/s.jsonl', '{"role":"user","content":"fresh"}\n')
  out = await readJsonlDelta(t, '/s.jsonl', 'jsonl', out.cursor)
  assert.equal(out.records.length, 1)
  assert.equal(out.records[0].text, 'fresh')
})

test('readJsonlDelta: absent file', async () => {
  const out = await readJsonlDelta(memoryTransport({}), '/missing.jsonl', 'jsonl', {})
  assert.equal(out.absent, true)
  assert.equal(out.records.length, 0)
})

// ---------------------------------------------------- WorkBuddy / CodeBuddy

test('workbuddy: messages, reasoning and function calls joined by callId', () => {
  const parse = adapterFor('workbuddy').parse
  const user = parse(JSON.stringify({
    type: 'message', id: 'm1', role: 'user', timestamp: 1700000000000,
    content: [{ type: 'input_text', text: 'list files' }],
  }), meta)
  assert.equal(user.role, 'user')
  assert.equal(user.text, 'list files')

  const call = parse(JSON.stringify({
    type: 'function_call', id: 'm2', callId: 'call-1', name: 'Bash',
    arguments: '{"command":"ls"}', timestamp: 1700000001000,
  }), meta)
  assert.equal(call.role, 'tool')
  assert.equal(call.meta.callId, 'call-1')
  assert.equal(call.meta.call.name, 'Bash')

  const result = parse(JSON.stringify({
    type: 'function_call_result', id: 'm2', callId: 'call-1', status: 'completed',
    output: [{ type: 'text', text: 'a.txt' }],
  }), meta)
  assert.equal(result.meta.callId, 'call-1')
  assert.equal(result.text, 'a.txt')

  // internal rows are skipped
  assert.equal(parse(JSON.stringify({ type: 'message', role: 'user', isMeta: true, content: 'x' }), meta), undefined)
  assert.equal(parse(JSON.stringify({ type: 'message', role: 'user', content: 'x', dshSyncId: 'y' }), meta), undefined)
})

test('workbuddy: render is re-importable-tagged', () => {
  const line = renderExternalLine('workbuddy', { role: 'assistant', text: 'hi', ts: 1 }, 'sync-w')
  const obj = JSON.parse(line)
  assert.equal(obj.dshSyncId, 'sync-w')
  assert.equal(obj.role, 'assistant')
  assert.equal(adapterFor('workbuddy').parse(line, meta), undefined)
})

// ------------------------------------------------------------------- TRAE

test('trae: user text comes from event_msg, history replay is skipped', () => {
  const parse = adapterFor('trae').parse
  const user = parse(JSON.stringify({
    timestamp: '2026-01-01T00:00:00Z', type: 'event_msg',
    payload: { type: 'user_message', message: 'real prompt' },
  }), meta)
  assert.equal(user.role, 'user')
  assert.equal(user.text, 'real prompt')

  // replaying old history must not duplicate messages
  const replay = parse(JSON.stringify({
    type: 'history_mutation', payload: { operation: 'replace', role: 'user', content: 'old' },
  }), meta)
  assert.equal(replay, undefined)

  // Codex-shaped rows pass through the Codex adapter
  const assistant = parse(JSON.stringify({
    timestamp: '2026-01-01T00:00:01Z', type: 'response_item',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
  }), meta)
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.text, 'done')
})

// -------------------------------------------------------------- Antigravity

test('antigravity: USER_REQUEST unwrapped, model + checkpoint handling', () => {
  const parse = adapterFor('antigravity').parse
  const user = parse(JSON.stringify({
    step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z',
    content: '<USER_REQUEST>\nfix the bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>{"x":1}</ADDITIONAL_METADATA>',
  }), meta)
  assert.equal(user.role, 'user')
  assert.equal(user.text, 'fix the bug')

  const model = parse(JSON.stringify({
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:01Z',
    content: 'on it', tool_calls: [{ name: 'read_file', arguments: { path: 'a.js' } }],
  }), meta)
  assert.equal(model.role, 'assistant')
  assert.equal(model.meta.calls[0].name, 'read_file')

  assert.equal(parse(JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', content: 'x' }), meta), undefined)
})

test('antigravity: render writes the USER_REQUEST wrapper and is echo-safe', () => {
  const line = renderExternalLine('antigravity', { role: 'user', text: 'hello', ts: 1 }, 's1')
  const obj = JSON.parse(line)
  assert.equal(obj.source, 'USER_EXPLICIT')
  assert.match(obj.content, /<USER_REQUEST>[\s\S]*hello[\s\S]*<\/USER_REQUEST>/)
  // our own written line is never re-imported
  assert.equal(adapterFor('antigravity').parse(line, meta), undefined)
  // ...but the same shape without the tag parses back to the original text
  const foreign = { ...obj }
  delete foreign.dshSyncId
  const row = adapterFor('antigravity').parse(JSON.stringify(foreign), meta)
  assert.equal(row.text, 'hello')
  assert.equal(row.role, 'user')
})

test('renderExternalLine(): the DSH title travels with the conversation', () => {
  // A title is part of a conversation, not decoration: a rename in DSH has to
  // reach the other tool, and an import has to restore it.
  for (const kind of ['claude', 'codex', 'workbuddy', 'trae', 'antigravity', 'jsonl']) {
    const line = renderExternalLine(kind, { role: 'user', text: 'hello', ts: 1_700_000_000_000 }, 'dsh:x:1', 'Renamed in DSH')
    assert.equal(titleFromLine(line), 'Renamed in DSH', `${kind} lost the title`)
    // Our own line is deliberately NOT parsed back into a record: that echo
    // guard is what stops an export from being re-imported as new content.
    assert.equal(adapterFor(kind).parse(line, { byteOffset: 0 }), undefined, `${kind} lost its echo guard`)
  }
})

test('titleFromLine(): a line without a title is not parsed at all', () => {
  // A scan reads thousands of lines from tools that know nothing about DSH
  // titles, so the marker is checked before any JSON work.
  assert.equal(titleFromLine('{"type":"user","message":{}}'), undefined)
  assert.equal(titleFromLine('not json at all'), undefined)
  assert.equal(titleFromLine('{"dshTitle":""}'), undefined)
  assert.equal(titleFromLine('{"dshTitle":"  "}'), undefined)
  assert.equal(titleFromLine('{"dshTitle":42}'), undefined)
  assert.equal(titleFromLine(undefined), undefined)
})

test('readJsonlDelta(): a title written by an export reaches the next import', async () => {
  // The realistic shape: an export created the file (its own lines are skipped
  // as echoes), the user then kept working in that tool, so genuine records
  // follow. The title must ride along on those records.
  const { memoryTransport } = await import('./helpers.js')
  const ours = renderExternalLine('claude', { role: 'user', text: 'hello', ts: 1_700_000_000_000 }, 'dsh:x:1', 'Carried title')
  const theirs = '{"type":"user","sessionId":"s1","message":{"role":"user","content":[{"type":"text","text":"continued here"}]}}\n'
  const transport = memoryTransport({ '/home/tester/a.jsonl': ours + theirs })
  const delta = await readJsonlDelta(transport, '/home/tester/a.jsonl', 'claude', undefined)
  assert.equal(delta.records.length, 1)
  assert.equal(delta.records[0].text, 'continued here')
  assert.equal(delta.records[0].meta.title, 'Carried title')
})

test('readJsonlDelta(): a file that is only our own export yields no records', async () => {
  const { memoryTransport } = await import('./helpers.js')
  const ours = renderExternalLine('claude', { role: 'user', text: 'hello', ts: 1_700_000_000_000 }, 'dsh:x:1', 'Carried title')
  const transport = memoryTransport({ '/home/tester/a.jsonl': ours })
  const delta = await readJsonlDelta(transport, '/home/tester/a.jsonl', 'claude', undefined)
  assert.deepEqual(delta.records, [])
})

test('readJsonlDelta(): a rollout that came BACK is read whole, not skipped as an echo', async () => {
  // The four-step round trip: we exported two rounds into a rollout, the real
  // codex binary continued it with three more, and the file returns to DSH as a
  // NEW session. Its opening rows are ours - `session_meta`, the two questions,
  // the two answers - and dropping them as echoes lost the whole beginning.
  const { memoryTransport } = await import('./helpers.js')
  const ours = [
    { type: 'session_meta', payload: { id: 'b1c2d3e4-0000-4000-8000-000000000003' }, dshSyncId: 's:meta', dshTitle: 'Keep a codename' },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '请记住一个代号：海豚-77' }] }, dshSyncId: 's:1' },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '已记住' }] }, dshSyncId: 's:2' },
  ].map(o => JSON.stringify(o)).join('\n') + '\n'
  const theirs = [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '我们之前约定的代号是什么' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '海豚-77' }] } },
  ].map(o => JSON.stringify(o)).join('\n') + '\n'
  const transport = memoryTransport({ '/home/tester/r.jsonl': ours + theirs })

  const fresh = await readJsonlDelta(transport, '/home/tester/r.jsonl', 'codex', undefined, { freshSession: true })
  assert.deepEqual(fresh.records.map(r => r.text), ['请记住一个代号：海豚-77', '已记住', '我们之前约定的代号是什么', '海豚-77'])

  // Once the session EXISTS the same rows are echoes: importing them again
  // would duplicate a conversation DSH already has.
  const echo = await readJsonlDelta(transport, '/home/tester/r.jsonl', 'codex', undefined, { freshSession: false })
  assert.deepEqual(echo.records.map(r => r.text), ['我们之前约定的代号是什么', '海豚-77'])
})

// ------------------------------------------------------------------ Gemini CLI

test('Gemini: a $set patch line replaces the list and expands every message', () => {
  const parse = adapterFor('gemini').parse
  const line = JSON.stringify({
    $set: {
      messages: [
        { id: 'm1', timestamp: '2026-01-01T00:00:00.000Z', type: 'user', content: [{ text: 'Fix the parser' }] },
        {
          id: 'm2', timestamp: '2026-01-01T00:00:10.000Z', type: 'gemini',
          content: [{ text: 'Reading the file.' }],
          toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.js' }, status: 'success', result: [{ text: 'export {}' }] }],
        },
      ],
    },
  })
  const records = parse(line, meta)
  assert.equal(records.length, 3, 'one assistant text record plus one record per tool call')
  assert.deepEqual(records.map(r => r.role), ['user', 'assistant', 'tool'])
  assert.equal(records[0].text, 'Fix the parser')
  assert.equal(records[1].meta.calls[0].name, 'read_file')
  assert.equal(records[2].meta.callId, 'c1')
  assert.equal(records[2].text, 'export {}')
  assert.equal(records[2].meta.isError, false)
})

test('Gemini: a failed tool call is marked as an error', () => {
  const parse = adapterFor('gemini').parse
  const records = parse(JSON.stringify({
    $set: {
      messages: [{
        id: 'm1', type: 'gemini', content: [{ text: '' }],
        toolCalls: [{ id: 'c9', name: 'run', status: 'error', result: [{ text: 'boom' }] }],
      }],
    },
  }), meta)
  assert.equal(records[1].role, 'tool')
  assert.equal(records[1].meta.isError, true)
  assert.equal(records[1].text, 'boom')
})

test('Gemini: the whole conversation is only kept once across patch lines', async () => {
  // Every turn rewrites the message list, so a 3-turn session repeats message 1
  // three times. Import must see each message exactly once.
  const user = { id: 'u1', type: 'user', content: [{ text: 'hello' }] }
  const assistant = { id: 'a1', type: 'gemini', content: [{ text: 'hi' }] }
  const lines = [
    JSON.stringify({ sessionId: 's1', kind: 'main' }),
    JSON.stringify({ $set: { messages: [user] } }),
    JSON.stringify({ $set: { messages: [user, assistant] } }),
    JSON.stringify({ $set: { messages: [user, assistant, { id: 'u2', type: 'user', content: [{ text: 'second' }] }] } }),
  ].join('\n') + '\n'
  const transport = memoryTransport({ '/home/tester/g.jsonl': lines })
  const first = await readJsonlDelta(transport, '/home/tester/g.jsonl', 'gemini', { offset: 0, pending: '' })
  assert.deepEqual(first.records.map(r => r.text), ['hello', 'hi', 'second'])
  assert.deepEqual(first.cursor.geminiIds, ['user:u1', 'assistant:a1', 'user:u2'])
  // A later read of the same grown file adds nothing already seen.
  const second = await readJsonlDelta(transport, '/home/tester/g.jsonl', 'gemini', first.cursor)
  assert.deepEqual(second.records, [])
})

test('Gemini: metadata-only files have no records at all', () => {
  const parse = adapterFor('gemini').parse
  assert.equal(parse(JSON.stringify({ sessionId: 's', projectHash: 'h', kind: 'main' }), meta), undefined)
})

// -------------------------------------------------------------------- Kimi Code

test('Kimi: user, assistant with tool call, and its result', () => {
  const parse = adapterFor('kimi').parse
  const user = parse(JSON.stringify({ type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } }), meta)
  assert.equal(user.role, 'user')
  assert.equal(user.text, 'hi')
  const assistant = parse(JSON.stringify({
    type: 'context.append_message',
    message: {
      role: 'assistant',
      content: [{ type: 'think', text: 'thinking' }, { type: 'text', text: 'running' }],
      toolCalls: [{ type: 'function', id: 'c1', function: { name: 'search', arguments: '{"q":"x"}' } }],
    },
  }), meta)
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.meta.calls[0].name, 'search')
  assert.equal(assistant.meta.calls[0].arguments, '{"q":"x"}')
  const tool = parse(JSON.stringify({
    type: 'context.append_message',
    message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'found it' }] },
  }), meta)
  assert.equal(tool.role, 'tool')
  assert.equal(tool.meta.callId, 'c1')
  assert.equal(tool.text, 'found it')
})

test('Kimi: a metadata line produces no record', () => {
  const parse = adapterFor('kimi').parse
  assert.equal(parse(JSON.stringify({ type: 'metadata', protocol_version: 1 }), meta), undefined)
})

test('Claude: isMeta user rows never open a turn; thinking stays out of the text', () => {
  const parse = adapterFor('claude').parse
  const metaRow = parse(JSON.stringify({
    type: 'user', isMeta: true, uuid: 'u0', parentUuid: null, sessionId: 's1',
    message: { role: 'user', content: 'Caveat: local command output' },
  }), meta)
  assert.equal(metaRow, undefined)
  const assistant = parse(JSON.stringify({
    type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: 's1',
    message: { role: 'assistant', id: 'm1', content: [
      { type: 'thinking', thinking: 'checking files' },
      { type: 'text', text: 'here is the answer' },
    ] },
  }), meta)
  assert.equal(assistant.role, 'assistant')
  assert.equal(assistant.text, 'here is the answer')
  assert.equal(assistant.meta.reasoning, 'checking files')
  assert.doesNotMatch(assistant.text, /\[thinking\]|checking files/)
})

test('Antigravity: GENERIC DONE pairs FIFO with calls, RUNNING noise and harness rows are skipped', () => {
  const parse = adapterFor('antigravity').parse
  const localMeta = { byteOffset: 0 }
  const row = value => parse(JSON.stringify(value), localMeta)
  const model = row({
    step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:00Z',
    content: 'Let me run two commands.', thinking: 'plan first',
    tool_calls: [
      { name: 'run_command', args: { CommandLine: '"ls -la"', Cwd: '"/work"', WaitMs: '"0"' } },
      { name: 'read_file', args: { Path: '"/work/README.md"' } },
    ],
  })
  assert.equal(model.text, 'Let me run two commands.')
  assert.equal(model.meta.reasoning, 'plan first')
  assert.equal(model.meta.calls.length, 2)
  assert.deepEqual(JSON.parse(model.meta.calls[0].arguments), { CommandLine: 'ls -la', Cwd: '/work', WaitMs: '0' })
  assert.deepEqual(JSON.parse(model.meta.calls[1].arguments), { Path: '/work/README.md' })

  const progress = row({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'working...' })
  assert.equal(progress, undefined)
  const harness = row({ step_index: 3, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', content: 'harness bookkeeping' })
  assert.equal(harness, undefined)
  const checkpoint = row({ step_index: 4, source: 'MODEL', type: 'CHECKPOINT', content: 'compaction marker' })
  assert.equal(checkpoint, undefined)

  const first = row({ step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'total 12\nREADME.md' })
  assert.equal(first.role, 'tool')
  assert.equal(first.meta.callId, model.meta.calls[0].id)
  assert.match(first.text, /README\.md/)
  const second = row({ step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: '# readme' })
  assert.equal(second.meta.callId, model.meta.calls[1].id)

  const error = row({ step_index: 7, source: 'SYSTEM', type: 'ERROR_MESSAGE', content: 'command failed' })
  assert.equal(error.role, 'assistant')
  assert.equal(error.text, '[error] command failed')

  // a new user turn clears calls that never got a result
  const nextUser = row({ step_index: 8, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nnext\n</USER_REQUEST>' })
  assert.equal(nextUser.text, 'next')
  assert.equal(row({ step_index: 9, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'orphan output' }), undefined)
})



test('Antigravity: thinking, FIFO tool results and calls build one valid DSH step', () => {
  const parse = adapterFor('antigravity').parse
  const localMeta = { byteOffset: 0 }
  const lines = [
    { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-01-01T00:00:00Z', content: '<USER_REQUEST>\nlist files\n</USER_REQUEST>' },
    { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-01-01T00:00:01Z', content: 'Running ls.', thinking: 'I will inspect the directory.', tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"', Cwd: '"/work"' } }] },
    { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-01-01T00:00:02Z', content: 'README.md' },
    { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-01-01T00:00:03Z', content: 'Only README.md.' },
  ]
  const records = lines.map(line => parse(JSON.stringify(line), localMeta))
  let n = 0
  const events = buildEvents(records, { createId: () => `id-${++n}` })
  const assistant = events.find(event => event.type === 'assistant/message')
  assert.deepEqual(assistant.data.message.content.map(block => block.type), ['reasoning', 'text', 'tool-call'])
  assert.equal(assistant.data.message.content[0].text, 'I will inspect the directory.')
  assert.deepEqual(JSON.parse(assistant.data.message.content[2].arguments), { CommandLine: 'ls', Cwd: '/work' })
  const call = events.find(event => event.type === 'tool/call')
  const result = events.find(event => event.type === 'tool/result')
  assert.equal(result.data.message.toolCallId, call.data.callId)
  assert.equal(result.data.message.content[0].text, 'README.md')
  assert.deepEqual(result.sourceEventSeqs, [call.seq])
  const assistants = events.filter(event => event.type === 'assistant/message')
  assert.equal(assistants.length, 2)
  assert.deepEqual(assistants[1].data.message.content, [{ type: 'text', text: 'Only README.md.' }])
})
