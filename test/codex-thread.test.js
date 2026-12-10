import test from 'node:test'
import assert from 'node:assert/strict'
import { describeVisibility, threadIdOfPath, queryCodexThread } from '../lib/codex-thread.js'

// The visibility report is what turns "the sync said it worked" into "the tool
// said it took it". These cases pin down the three answers it must never
// confuse: grew, did not grow, and could not be asked.

const before = { ok: true, turns: 10, items: 22 }

test('describeVisibility(): more turns is visible', () => {
  const result = describeVisibility({ before, after: { ok: true, turns: 12, items: 26 } })
  assert.equal(result.visible, true)
  assert.equal(result.reason, 'ok')
})

test('describeVisibility(): more items in the same turn is visible', () => {
  // Codex writes an export into an EXISTING turn when the tool has not closed
  // one, so counting turns alone would report a working write as invisible.
  const result = describeVisibility({ before, after: { ok: true, turns: 10, items: 25 } })
  assert.equal(result.visible, true)
})

test('describeVisibility(): the same conversation is reported as not visible', () => {
  const result = describeVisibility({ before, after: { ok: true, turns: 10, items: 22 } })
  assert.equal(result.visible, false)
  assert.match(result.reason, /same conversation/)
})

test('describeVisibility(): a failed probe is not visible, and says why', () => {
  const result = describeVisibility({ before, after: { ok: false, reason: 'thread not known to the tool' } })
  assert.equal(result.visible, false)
  assert.match(result.reason, /not known/)
})

test('describeVisibility(): no answer at all is not visible', () => {
  const result = describeVisibility({})
  assert.equal(result.visible, false)
  assert.equal(result.reason, 'not probed')
})

test('describeVisibility(): a first-ever probe with no before is judged on its own', () => {
  // Nothing was measured before the write, so "grew" cannot be claimed. The
  // honest answer is "there is something and we cannot say whether it grew".
  const result = describeVisibility({ before: undefined, after: { ok: true, turns: 3, items: 5 } })
  assert.equal(result.visible, false)
  assert.equal(result.turns, 3)
})

test('describeVisibility(): a shrinking thread is not a success to claim', () => {
  const result = describeVisibility({ before, after: { ok: true, turns: 4, items: 9 } })
  assert.equal(result.visible, false)
})

test('threadIdOfPath(): reads the UUID out of a Codex rollout name', () => {
  const value = '/home/u/.codex/sessions/2026/12/10/rollout-2026-12-10T20-27-47-02a68af0-f096-4b7a-b8cb-8ecffa6a6708_01a25fec-8be0-7303-9e29-db2f3d311acb.jsonl'
  assert.equal(threadIdOfPath(value), '02a68af0-f096-4b7a-b8cb-8ecffa6a6708')
})

test('threadIdOfPath(): a path with no UUID yields undefined, not a guess', () => {
  assert.equal(threadIdOfPath('/tmp/notes.jsonl'), undefined)
  assert.equal(threadIdOfPath(''), undefined)
})

test('threadIdOfPath(): works with a Windows separator', () => {
  const value = 'C:\\Users\\u\\.codex\\sessions\\2026\\12\\10\\rollout-2026-12-10T20-27-47-02a68af0-f096-4b7a-b8cb-8ecffa6a6708.jsonl'
  assert.equal(threadIdOfPath(value), '02a68af0-f096-4b7a-b8cb-8ecffa6a6708')
})

test('queryCodexThread(): no shell is reported, not thrown', async () => {
  const result = await queryCodexThread({ home: '/h', threadId: 'x' })
  assert.equal(result.ok, false)
  assert.match(result.reason, /no shell/)
})

test('queryCodexThread(): a shell that throws is reported with its message', async () => {
  const result = await queryCodexThread({
    exec: async () => { throw new Error('connection reset') },
    home: '/h',
    threadId: '02a68af0-f096-4b7a-b8cb-8ecffa6a6708',
  })
  assert.equal(result.ok, false)
  assert.match(result.reason, /connection reset/)
})

test('queryCodexThread(): a thread the tool has never opened is marked missing', async () => {
  // `thread/read` answers with a JSON-RPC error object, not an empty thread.
  const exec = async () => [
    JSON.stringify({ jsonrpc: '2.0', id: 0, result: { userAgent: 'codex/1' } }),
    JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32600, message: 'thread not found: 02a68af0' } }),
  ].join('\n')
  const result = await queryCodexThread({ exec, home: '/h', threadId: '02a68af0-f096-4b7a-b8cb-8ecffa6a6708' })
  assert.equal(result.ok, true)
  assert.equal(result.path, undefined)
  assert.equal(result.turns, undefined)
})

test('queryCodexThread(): a real answer reports the path the tool will read', async () => {
  const path = '/h/.codex/sessions/2026/12/10/rollout-2026-12-10T20-27-47-02a68af0-f096-4b7a-b8cb-8ecffa6a6708_x.jsonl'
  const exec = async () => [
    JSON.stringify({ jsonrpc: '2.0', id: 0, result: {} }),
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { thread: { id: 't', path, historyMode: 'paginated', source: 'cli', cliVersion: '0.176.0' } } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, result: { data: [{ id: 'a', items: [{}, {}] }, { id: 'b', items: [{}] }] } }),
  ].join('\n')
  const result = await queryCodexThread({ exec, home: '/h', threadId: '02a68af0-f096-4b7a-b8cb-8ecffa6a6708' })
  assert.equal(result.ok, true)
  assert.equal(result.path, path)
  assert.equal(result.historyMode, 'paginated')
  assert.equal(result.turns, 2)
  assert.equal(result.items, 3)
})

test('queryCodexThread(): a notification carrying the thread id is not mistaken for the answer', async () => {
  // `thread/turns/list` also emits notifications with the same thread id. A
  // substring match would read a turn count that was never sent.
  const exec = async () => [
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { thread: { id: '02a68af0', path: '/p' } } }),
    JSON.stringify({ jsonrpc: '2.0', method: 'thread/turns/list', params: { threadId: '02a68af0', turnCount: 99 } }),
    JSON.stringify({ jsonrpc: '2.0', id: 2, result: { data: [{ id: 'a', items: [] }] } }),
  ].join('\n')
  const result = await queryCodexThread({ exec, home: '/h', threadId: '02a68af0' })
  assert.equal(result.turns, 1)
})

test('queryCodexThread(): truncated trailing JSON is skipped, not fatal', async () => {
  const exec = async () => [
    JSON.stringify({ jsonrpc: '2.0', id: 1, result: { thread: { path: '/p' } } }),
    '{"jsonrpc": "2.0", "id": 2, "result": {"data": [',
  ].join('\n')
  const result = await queryCodexThread({ exec, home: '/h', threadId: 'x' })
  assert.equal(result.ok, true)
  assert.equal(result.path, '/p')
  assert.equal(result.turns, undefined)
})
