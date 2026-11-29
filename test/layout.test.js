import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  isUuid,
  claudeProjectSlug,
  kimiWorkspaceDir,
  geminiProjectDir,
  codexDateParts,
  codexRolloutName,
  baseName,
  sessionIdFromPath,
  suggestPath,
} from '../lib/layout.js'

test('isUuid(): only a canonical 8-4-4-4-12 hex id passes', () => {
  assert.equal(isUuid('3f2b1a44-9c8d-4e21-a7b3-5d6e8f901234'), true)
  assert.equal(isUuid('3F2B1A44-9C8D-4E21-A7B3-5D6E8F901234'), true)
  assert.equal(isUuid('dsh-3f2b1a44'), false)
  assert.equal(isUuid('3f2b1a44-9c8d-4e21-a7b3'), false)
  assert.equal(isUuid(undefined), false)
})

test('claudeProjectSlug(): every non-alphanumeric becomes a dash', () => {
  assert.equal(
    claudeProjectSlug('/Users/sheensong/Workspace/DSH_ALL/claude'),
    '-Users-sheensong-Workspace-DSH-ALL-claude',
  )
  assert.equal(claudeProjectSlug('/a/b_c.d'), '-a-b-c-d')
  assert.equal(claudeProjectSlug(undefined), '')
})

test('codexRolloutName(): the time stamp is local and dashes replace colons', () => {
  const ms = Date.UTC(2026, 10, 29, 12, 30, 45)
  const parts = codexDateParts(ms)
  assert.equal(parts.length, 3)
  assert.equal(parts[1].length, 2)
  const name = codexRolloutName(ms, '3f2b1a44-9c8d-4e21-a7b3-5d6e8f901234')
  assert.match(name, /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-3f2b1a44-9c8d-4e21-a7b3-5d6e8f901234\.jsonl$/)
})

test('sessionIdFromPath(): claude takes the stem, codex the trailing uuid', () => {
  assert.equal(
    sessionIdFromPath('claude', '/h/.claude/projects/-p/3f2b1a44-9c8d-4e21-a7b3-5d6e8f901234.jsonl'),
    '3f2b1a44-9c8d-4e21-a7b3-5d6e8f901234',
  )
  assert.equal(sessionIdFromPath('claude', '/h/.claude/projects/-p/not-a-uuid.jsonl'), '')
  assert.equal(
    sessionIdFromPath('codex', '/h/.codex/sessions/2026/11/29/rollout-2026-11-29T10-00-00-3f2b1a44-9c8d-4e21-a7b3-5d6e8f901234.jsonl'),
    '3f2b1a44-9c8d-4e21-a7b3-5d6e8f901234',
  )
  assert.equal(baseName('/a/b/c.jsonl'), 'c.jsonl')
  assert.equal(baseName('C:\\x\\y.jsonl'), 'y.jsonl')
})


test('kimiWorkspaceDir(): reproduces the directory the CLI itself wrote', () => {
  // Real value on this machine: wd_cosra_804a9c23b502 for the CoSRA checkout,
  // where 804a9c23b502 is sha256(path)[:12]. Get this wrong and the CLI never
  // lists the session.
  assert.equal(
    kimiWorkspaceDir('/Users/sheensong/Workspace/my_private_repo/myPapers/CoSRA'),
    'wd_cosra_804a9c23b502',
  )
  assert.match(kimiWorkspaceDir('/tmp/x'), /^wd_x_[0-9a-f]{12}$/)
  assert.match(kimiWorkspaceDir(''), /^wd_project_[0-9a-f]{12}$/)
})

test('geminiProjectDir(): the registered slug wins, the SHA-256 is the fallback', () => {
  assert.deepEqual(
    geminiProjectDir('/Users/sheensong/Workspace/my_private_repo/myPapers/helios', 'helios'),
    { name: 'helios', projectRoot: '/Users/sheensong/Workspace/my_private_repo/myPapers/helios' },
  )
  // No slug: sha256 of the root, which is exactly what real chat headers carry.
  assert.equal(
    geminiProjectDir('/Users/sheensong/Workspace/my_private_repo/myPapers/helios').name,
    'b79d1ba4014d12ac63b090634e702a21f6f6b593c6381db97e66d255ba250a21',
  )
})

test('suggestPath(): gemini and kimi land where their CLI looks', () => {
  const gemini = suggestPath({
    kind: 'gemini', home: '/home/u', cwd: '/work/proj', uuid: 'abc', join: path.posix.join, slug: 'proj',
  })
  assert.equal(gemini.dir, '/home/u/.gemini/tmp/proj/chats')
  assert.equal(gemini.name, 'session-<STAMP>-abc.jsonl'.replace('<STAMP>', gemini.name.slice(8, 24)))
  assert.ok(gemini.name.endsWith('-abc.jsonl'))
  const kimi = suggestPath({
    kind: 'kimi', home: '/home/u', cwd: '/work/proj', uuid: 'ses-uuid', join: path.posix.join,
  })
  assert.equal(kimi.path, `/home/u/.kimi-code/sessions/${kimiWorkspaceDir('/work/proj')}/ses_ses-uuid/agents/main/wire.jsonl`)
  assert.equal(kimi.stateDir, `/home/u/.kimi-code/sessions/${kimiWorkspaceDir('/work/proj')}/ses_ses-uuid`)
})
