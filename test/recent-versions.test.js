import test from 'node:test'
import assert from 'node:assert/strict'
import { channelOf, nodeVersionForEngines, parseArgs, selectVersions } from '../scripts/ci/recent-versions.mjs'

test('channelOf(): rc and final releases are stable, alpha/beta are dev', () => {
  assert.equal(channelOf('0.3.0'), 'stable')
  assert.equal(channelOf('0.3.0-rc.4'), 'stable')
  assert.equal(channelOf('0.3.0-alpha.1'), 'dev')
  assert.equal(channelOf('0.2.3-beta.2'), 'dev')
})

test('selectVersions(): picks the newest 3 stable and 3 dev by publish time', () => {
  const versions = [
    '0.2.2-rc.5', '0.2.3-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.4',
    '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4',
  ]
  const times = Object.fromEntries(versions.map((v, i) => [v, `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`]))
  const result = selectVersions({ versions, times, stable: 3, dev: 3 })
  assert.deepEqual(result.stable.map(item => item.dsh), ['0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4'])
  assert.deepEqual(result.dev.map(item => item.dsh), ['0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1'])
  assert.deepEqual(result.include.map(item => item.dsh), [
    '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4', '0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1',
  ])
  assert.ok(result.include.every(item => item.channel === 'stable' || item.channel === 'dev'))
})

test('selectVersions(): a broken version is skipped without consuming its channel slot', () => {
  const versions = ['0.2.2-rc.5', '0.2.3-alpha.2', '0.2.3-alpha.3', '0.2.3-alpha.4', '0.3.0-alpha.1', '0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.3.0-rc.4']
  const times = Object.fromEntries(versions.map((v, i) => [v, `2026-12-${String(i + 1).padStart(2, '0')}T00:00:00.000Z`]))
  const result = selectVersions({
    versions,
    times,
    stable: 3,
    dev: 3,
    broken: { '0.3.0-rc.4': 'upstream packaging bug' },
  })
  assert.deepEqual(result.stable.map(item => item.dsh), ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3'])
  assert.deepEqual(result.skipped.map(item => item.dsh), ['0.3.0-rc.4'])
  assert.equal(result.skipped[0].channel, 'stable')
})

test('selectVersions(): falls back to registry order when publish times are absent', () => {
  const versions = ['0.2.3-alpha.3', '0.3.0-rc.2', '0.2.3-alpha.4', '0.3.0-rc.3', '0.3.0-alpha.1', '0.3.0-rc.4']
  const result = selectVersions({ versions, stable: 2, dev: 2 })
  assert.deepEqual(result.stable.map(item => item.dsh), ['0.3.0-rc.3', '0.3.0-rc.4'])
  assert.deepEqual(result.dev.map(item => item.dsh), ['0.2.3-alpha.4', '0.3.0-alpha.1'])
})

test('parseArgs(): defaults to 3 + 3 and rejects nonsense counts', () => {
  assert.deepEqual(parseArgs([]), { stable: 3, dev: 3 })
  assert.deepEqual(parseArgs(['--stable', '2', '--dev', '4']), { stable: 2, dev: 4 })
  assert.deepEqual(parseArgs(['--count', '5']), { stable: 5, dev: 5 })
  assert.throws(() => parseArgs(['--stable', 'nope']))
  assert.throws(() => parseArgs(['--stable', '0', '--dev', '0']))
  assert.throws(() => parseArgs(['--bogus']))
})

test('nodeVersionForEngines(): reads the lower bound and falls back to lts/*', () => {
  assert.equal(nodeVersionForEngines('">=24.22.3"'), '24.22.3')
  assert.equal(nodeVersionForEngines('"^24.22.3 || >=26.13.1"'), '24.22.3')
  assert.equal(nodeVersionForEngines('"*"'), 'lts/*')
  assert.equal(nodeVersionForEngines(''), 'lts/*')
})
