/**
 * One write must repair a thread's whole lineage, not one file.
 *
 * Measured on the reporting machine: the bound thread had five rollout files,
 * and the single row that made the official backend answer 400 lived in the
 * OLDEST one. A repair scoped to `threads.rollout_path` therefore reported
 * success while the error stayed.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { repairThreadLineage, lineageFindScript } from '../lib/codex-lineage-repair.js'

const THREAD = '02a68af0-f096-4b7a-b8cb-8ecffa6a6708'
const HOME = '/home/sheensong/.codex'

/** A rollout file that makes the official backend reject a replay. */
const badLine = (ordinal) =>
  JSON.stringify({
    timestamp: '2026-12-06T11:49:40.287Z',
    ordinal,
    type: 'response_item',
    payload: {
      type: 'reasoning',
      id: 'rs_1',
      summary: [],
      content: [{ type: 'reasoning_text', text: 'thinking in plain text' }],
      encrypted_content: 'be2ece0d-a817-4ac4-9646-867ba5a5830e-0',
    },
  })

/** A rollout file the backend replays fine. */
const goodLine = (ordinal) =>
  JSON.stringify({
    timestamp: '2026-12-06T11:49:40.287Z',
    ordinal,
    type: 'response_item',
    payload: { type: 'reasoning', id: 'rs_2', summary: [], content: [], encrypted_content: 'gAAAAABrE489abcdef' },
  })

const memoryTransport = (files) => {
  const writes = []
  return {
    writes,
    async read(file) {
      if (!(file in files)) throw new Error(`ENOENT ${file}`)
      return files[file]
    },
    async write(file, content) {
      writes.push(file)
      files[file] = content
    },
  }
}

test('repairThreadLineage(): repairs an old segment, leaves a clean one untouched', async () => {
  const oldest = `/x/sessions/2026/12/06/rollout-2026-12-06T23-55-00-${THREAD}.jsonl`
  const current = `/x/sessions/2026/12/10/rollout-2026-12-10T20-27-47-${THREAD}_01a25fec-8be0.jsonl`
  const files = {
    [oldest]: `${goodLine(1)}\n${badLine(2)}\n`,
    [current]: `${goodLine(3)}\n${goodLine(4)}\n`,
  }
  const transport = memoryTransport(files)
  const exec = async () => `${oldest}\n${current}\n`
  const result = await repairThreadLineage({ exec, home: HOME, threadId: THREAD, transport })

  assert.equal(result.files, 2)
  assert.equal(result.dropped, 1)
  // Only the file that needed it was rewritten: the clean segment must stay
  // byte-identical so the tool's byte offsets do not move for no reason.
  assert.deepEqual(transport.writes, [oldest])
  assert.equal(files[oldest].includes('reasoning_text'), false)
  assert.equal(files[oldest].split('\n').filter(Boolean).length, 1)
  assert.equal(files[current], `${goodLine(3)}\n${goodLine(4)}\n`)
})

test('repairThreadLineage(): a lineage with nothing wrong writes nothing', async () => {
  const a = `/x/sessions/2026/12/06/rollout-2026-12-06T23-55-00-${THREAD}.jsonl`
  const files = { [a]: `${goodLine(1)}\n` }
  const transport = memoryTransport(files)
  const result = await repairThreadLineage({ exec: async () => `${a}\n`, home: HOME, threadId: THREAD, transport })
  assert.equal(result.files, 1)
  assert.equal(result.dropped, 0)
  assert.deepEqual(transport.writes, [])
})

test('repairThreadLineage(): an unreadable segment is skipped, never fatal', async () => {
  const missing = `/x/sessions/2026/12/06/rollout-2026-12-06T23-55-00-${THREAD}.jsonl`
  const ok = `/x/sessions/2026/12/10/rollout-${THREAD}_x.jsonl`
  const files = { [ok]: `${badLine(1)}\n` }
  const transport = memoryTransport(files)
  const result = await repairThreadLineage({
    exec: async () => `${missing}\n${ok}\n`,
    home: HOME,
    threadId: THREAD,
    transport,
  })
  // The readable one is still repaired; the caller is mid-sync and must not die
  // because one historical segment is gone.
  assert.equal(result.dropped, 1)
  assert.deepEqual(result.repaired, [ok])
})

test('repairThreadLineage(): no shell or a bad id is a no-op, not an error', async () => {
  assert.deepEqual(await repairThreadLineage({ home: HOME, threadId: THREAD }), { files: 0, dropped: 0, repaired: [] })
  const transport = memoryTransport({})
  // A thread id reaching a shell unvalidated would be a command injection hole.
  const evil = '02a68af0; rm -rf /'
  const result = await repairThreadLineage({ exec: async () => { throw new Error('must not run') }, home: HOME, threadId: evil, transport })
  assert.deepEqual(result, { files: 0, dropped: 0, repaired: [] })
})

test('lineageFindScript(): quotes a home directory containing spaces', () => {
  const script = lineageFindScript('/home/o brien/.codex', THREAD)
  assert.equal(script.startsWith("find '/home/o brien/.codex/sessions'"), true)
  assert.equal(script.includes('rollout-*02a68af0-f096-4b7a-b8cb-8ecffa6a6708*.jsonl'), true)
  // Backups must not be part of the set: rewriting one destroys the record of
  // what the file looked like before the repair.
  assert.equal(script.includes('*.bak'), false)
})
