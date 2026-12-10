import test from 'node:test'
import assert from 'node:assert/strict'
import { gzipSync } from 'node:zlib'
import {
  isUnverifiableReasoning,
  stripUnverifiableReasoning,
  repairPlan,
} from '../lib/codex-reasoning-repair.js'

// These rows are the difference between a conversation that can be continued on
// an official model and one that answers 400 forever. So the tests are mostly
// about NOT deleting things: a false positive here removes the user's thinking
// from their own history.

const realCipher = gzipSync(Buffer.from('{"real":"ciphertext","pad":"'.concat('x'.repeat(80)).concat('"}'))).toString('base64')
const placeholder = 'be2ece0d-a817-4ac4-9646-867ba5a5830e-0'

const officialRow = (over = {}) => ({
  type: 'response_item',
  payload: { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: realCipher, ...over },
})
const thirdPartyRow = (over = {}) => ({
  type: 'response_item',
  payload: {
    type: 'reasoning',
    id: '3a65a18f-2720-42a3-91f8-94fa73f0e371',
    summary: [],
    content: [{ type: 'reasoning_text', text: 'The action reads local files' }],
    encrypted_content: placeholder,
    ...over,
  },
})
const line = obj => JSON.stringify(obj)

test('isUnverifiableReasoning(): a third-party row is flagged', () => {
  assert.equal(isUnverifiableReasoning(thirdPartyRow().payload), true)
})

test('isUnverifiableReasoning(): a row with real ciphertext is never flagged, even with content', () => {
  // Some official rows carry both. The ciphertext is what the backend verifies,
  // so this row is replayable and must be kept.
  const payload = thirdPartyRow().payload
  payload.encrypted_content = realCipher
  assert.equal(isUnverifiableReasoning(payload), false)
})

test('isUnverifiableReasoning(): a plaintext row with NO encrypted content is flagged', () => {
  const payload = thirdPartyRow().payload
  delete payload.encrypted_content
  assert.equal(isUnverifiableReasoning(payload), true)
})

test('isUnverifiableReasoning(): official rows without content are untouched', () => {
  assert.equal(isUnverifiableReasoning(officialRow().payload), false)
})

test('isUnverifiableReasoning(): an empty content array is not the signature', () => {
  const payload = thirdPartyRow().payload
  payload.content = []
  assert.equal(isUnverifiableReasoning(payload), false)
})

test('isUnverifiableReasoning(): another payload type is never flagged', () => {
  const payload = thirdPartyRow().payload
  payload.type = 'message'
  assert.equal(isUnverifiableReasoning(payload), false)
})

test('isUnverifiableReasoning(): junk in, false out', () => {
  for (const value of [null, undefined, 'reasoning', 42, [], {}]) {
    assert.equal(isUnverifiableReasoning(value), false)
  }
})

test('isUnverifiableReasoning(): an unknown encrypted value is left alone, not guessed at', () => {
  // Deliberate asymmetry: only the measured placeholder SHAPE is actionable.
  // Real ciphertext uses a base64 envelope this module cannot validate, and a
  // wrong guess deletes the user's own thinking — so an unrecognised value is
  // treated as possibly-real and kept. Verified against the live backend, a bad
  // row that survives still only costs the 400 the user already has; a good row
  // deleted is unrecoverable.
  assert.equal(isUnverifiableReasoning(thirdPartyRow({ encrypted_content: 'gAAAAABr' }).payload), false)
  assert.equal(isUnverifiableReasoning(thirdPartyRow({ encrypted_content: realCipher }).payload), false)
})

test('isUnverifiableReasoning(): the measured placeholder forms are the ones acted on', () => {
  for (const value of [
    'be2ece0d-a817-4ac4-9646-867ba5a5830e-0',
    '7bcca833-6a16-4ebc-b5e7-e2d6487a5f22-0',
    'BE2ECE0D-A817-4AC4-9646-867BA5A5830E-0',
  ]) {
    assert.equal(isUnverifiableReasoning(thirdPartyRow({ encrypted_content: value }).payload), true)
  }
})

test('stripUnverifiableReasoning(): removes the bad row and keeps everything else byte-identical', () => {
  const kept1 = line({ type: 'session_meta', payload: { id: 't' } })
  const kept2 = line({ type: 'response_item', payload: { type: 'message', role: 'user', content: [] } })
  const bad = line(thirdPartyRow())
  const good = line(officialRow())
  const input = `${kept1}\n${kept2}\n${bad}\n${good}\n`
  const result = stripUnverifiableReasoning(input)
  assert.equal(result.dropped, 1)
  assert.equal(result.content, `${kept1}\n${kept2}\n${good}\n`)
})

test('stripUnverifiableReasoning(): a file with nothing to remove comes back identical', () => {
  // Byte offsets into these files matter, so a no-op must be a real no-op.
  const input = `${line(officialRow())}\n${line({ type: 'task_started', payload: {} })}\n`
  const result = stripUnverifiableReasoning(input)
  assert.equal(result.dropped, 0)
  assert.equal(result.content, input)
})

test('stripUnverifiableReasoning(): an unparseable line is kept, not deleted', () => {
  const input = `${line(thirdPartyRow())}\n{this is not json reasoning_text\n`
  const result = stripUnverifiableReasoning(input)
  assert.equal(result.dropped, 1)
  assert.match(result.content, /not json/)
})

test('stripUnverifiableReasoning(): event_msg mentions do not cause deletions', () => {
  const event = line({ type: 'event_msg', payload: { type: 'agent_reasoning', text: 'reasoning_text here' } })
  const result = stripUnverifiableReasoning(event)
  assert.equal(result.dropped, 0)
  assert.equal(result.content, event)
})

test('stripUnverifiableReasoning(): after removal no line still matches the signature', () => {
  const input = [line(thirdPartyRow()), line(thirdPartyRow()), line(officialRow())].join('\n')
  const result = stripUnverifiableReasoning(input)
  assert.equal(result.dropped, 2)
  for (const kept of result.content.split('\n')) {
    if (!kept.trim()) continue
    assert.equal(isUnverifiableReasoning(JSON.parse(kept).payload), false)
  }
})

test('stripUnverifiableReasoning(): an empty or missing file is not an error', () => {
  assert.deepEqual(stripUnverifiableReasoning(''), { content: '', dropped: 0 })
  assert.deepEqual(stripUnverifiableReasoning(undefined), { content: '', dropped: 0 })
})

test('stripUnverifiableReasoning(): a trailing newline is preserved', () => {
  const input = `${line(thirdPartyRow())}\n${line({ type: 'task_started', payload: {} })}\n`
  const result = stripUnverifiableReasoning(input)
  assert.equal(result.content.endsWith('\n'), true)
})

test('repairPlan(): reports only the files that change, with counts', () => {
  const { plan, total } = repairPlan({
    a: `${line(thirdPartyRow())}\n${line(thirdPartyRow())}\n`,
    b: `${line(officialRow())}\n`,
    c: '',
  })
  assert.equal(total, 2)
  assert.deepEqual(plan.map(entry => entry.key), ['a'])
  assert.equal(plan[0].dropped, 2)
})

test('stripUnverifiableReasoning(): a row we exported is never removed', () => {
  // Hard guard against the repair growing teeth. Every line we write carries
  // `dshSyncId`; the offending rows are the tool's own and never carry it. On
  // the reporting machine all 85 of our rows in one file survived a repair that
  // dropped a row Codex had written into the same file — this pins that.
  const oursUser = line({
    type: 'response_item',
    dshSyncId: 'conversation-1:12',
    payload: { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'our text' }] },
  })
  const oursAgent = line({ type: 'response_item', dshSyncId: 'conversation-1:13', payload: { type: 'message', role: 'assistant' } })
  const bad = line(thirdPartyRow())
  const input = `${oursUser}\n${oursAgent}\n${bad}\n`
  const result = stripUnverifiableReasoning(input)
  assert.equal(result.dropped, 1)
  assert.equal((result.content.match(/dshSyncId/g) ?? []).length, 2)
  // Even though its payload looks identical to the bad one, the marker kept it.
  assert.equal(result.content.includes('conversation-1:12'), true)
})
