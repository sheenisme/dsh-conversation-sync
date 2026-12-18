import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// The browser half is a plain ES module wrapped in DSH's module loader, so it
// can be executed here with a stub loader, a stub slots registry and a stub
// locale service. That is enough to catch the class of bug that is invisible to
// every host-side test: a slot that is never registered, a service missing from
// the inject list, or a locale key that does not exist.

const here = path.dirname(fileURLToPath(import.meta.url))
const source = fs.readFileSync(path.join(here, '..', 'client.js'), 'utf8')

// apply() reads the stored placement preferences before registering anything
// (so an entry the user turned off never flashes on). That makes registration
// asynchronous, so this helper awaits the fetch it performs.
async function loadClient(preferences = { sidebarEntry: true, settingsEntry: true }) {
  const previousFetch = globalThis.fetch
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ preferences }) })
  try {
    return await loadClientSync()
  } finally {
    globalThis.fetch = previousFetch
  }
}

async function loadClientSync() {
  let definition
  globalThis.window = { __ModuleLoader__: { load: value => { definition = value } } }
  // eslint-disable-next-line no-new-func
  new Function(source)()
  assert.ok(definition, 'client.js did not call __ModuleLoader__.load()')

  const dictionaries = {}
  const registrations = []
  const ctx = {
    slots: {
      inject: (name, fn) => { const dispose = fn(); return typeof dispose === 'function' ? dispose : () => {} },
      register: options => { registrations.push(options); return () => {} },
    },
    locale: {
      register: (ns, dicts) => { dictionaries[ns] = dicts; return () => {} },
      bind: ns => key => dictionaries[ns]?.en?.[key] ?? key,
    },
    effect: fn => { fn(); return () => {} },
    sessions: { refresh: async () => {} },
  }
  const module = definition.factory(name => ({
    'react/jsx-runtime': { jsx: () => null, jsxs: () => null, Fragment: null },
    react: {
      useCallback: () => {},
      useEffect: () => {},
      memo: () => {},
      useMemo: () => {},
      // useRef is used by the left->right auto-select effect; the stub returns
      // a fresh object because no component body runs in these tests.
      useRef: () => ({ current: undefined }),
      useState: () => [],
    },
  })[name])
  module.apply(ctx)
  // Let the preferences fetch resolve and its .then register the entries.
  for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve))
  return { module, dictionaries, registrations, definition, source }
}

test('client: declares the services it actually uses', async () => {
  const { module } = await loadClient()
  // `sessions` is not decoration: without it the sidebar never learns about a
  // session the plugin just wrote, which was a reported bug.
  assert.ok(module.inject.includes('sessions'), 'the sessions service must be injected')
  assert.ok(module.inject.includes('slots'))
  assert.ok(module.inject.includes('locale'))
})

test('client: registers the panel and a settings sidebar entry', async () => {
  const { registrations } = await loadClient()
  const names = registrations.map(entry => entry.name)
  assert.ok(names.includes('plugins.bundle.config'), 'the plugin panel must stay registered')
  assert.ok(names.includes('settings.section'), 'the feature must be reachable from Settings')
  assert.ok(names.includes('settings.section.icon'), 'the Settings entry needs an icon slot')
  const section = registrations.find(entry => entry.name === 'settings.section')
  assert.equal(section.id, 'dsh-conversation-sync')
  assert.equal(typeof section.label, 'function')
  assert.ok(Number.isFinite(section.order))
})

test('client: the sidebar entry is a real sidebar panel, on by default', async () => {
  const { registrations } = await loadClient()
  const names = registrations.map(entry => entry.name)
  assert.ok(names.includes('sidebar.panellist'), 'the feature must also live in the left sidebar')
  assert.ok(names.includes('main'), 'a sidebar panel needs a page to show')
  const panel = registrations.find(entry => entry.name === 'sidebar.panellist')
  assert.equal(panel.id, 'dsh-conversation-sync')
  assert.equal(typeof panel.label, 'function')

  // The sidebar keys its entries by `id`, but a main panel is keyed by `key`.
  // Clicking an entry calls layout.selectPanel(id), which throws
  //   layout.selectPanel: main panel "<id>" is not registered
  // unless a main panel carries that exact key. Registering `main` with `id`
  // made the entry look installed and open nothing - the reported bug.
  const main = registrations.find(entry => entry.name === 'main')
  assert.equal(main.key, 'dsh-conversation-sync', 'the main panel must be keyed, not id-ed')
  assert.equal(main.key, panel.id, 'the sidebar id and the main key must be the same value')
})

test('client: a placement switched off is never registered', async () => {
  const { registrations } = await loadClient({ sidebarEntry: false, settingsEntry: true })
  const names = registrations.map(entry => entry.name)
  assert.ok(names.includes('settings.section'), 'Settings stays when only the sidebar is off')
  assert.ok(!names.includes('sidebar.panellist'), 'the sidebar entry must not appear when its switch is off')
  assert.ok(!names.includes('main'), 'the sidebar page must not be registered either')
})

test('client: turning off Settings removes only that entry', async () => {
  const { registrations } = await loadClient({ sidebarEntry: true, settingsEntry: false })
  const names = registrations.map(entry => entry.name)
  assert.ok(!names.includes('settings.section'), 'the Settings entry must not appear when its switch is off')
  assert.ok(!names.includes('settings.section.icon'))
  assert.ok(names.includes('sidebar.panellist'), 'the sidebar entry is independent')
})

test('client: the bindings table offers select-all and a batch sync', async () => {
  const { source } = await loadClient()
  // Both act on the whole table, so both must exist and go through one request:
  // toggling row by row leaves the table half-updated on a fast double click.
  assert.match(source, /setBindingAll/, 'select-all must use the single-request RPC')
  assert.match(source, /syncChecked/, 'the table needs a batch sync button')
  assert.match(source, /checkedCount/, 'the header must show how many are checked')
})

test('client: a session bound more than once is still visible and marked', async () => {
  const { source } = await loadClient()
  // Binding one session twice is how two conversations get merged, so the row
  // must not disappear once it is bound - it changes state instead.
  assert.match(source, /boundDsh = id => bindings\.filter/, 'bound sessions are a list, not a single match')
  assert.match(source, /cs-item\.bound/, 'a bound session needs its own visual state')
  assert.match(source, /cs-badge/, 'more than one binding needs a count badge')
})

test('client: four actions, four buttons, no intermediate apply step', async () => {
  // Each button performs its own pairing: there is no "choose a mode, then
  // press Bind" indirection, because a click should do what its label says.
  assert.match(source, /onClick: \(\) => void pair\('in'\)/)
  assert.match(source, /onClick: \(\) => void pair\('out'\)/)
  assert.match(source, /onClick: \(\) => void pair\('newer'\)/)
  assert.match(source, /onClick: \(\) => void pair\('auto'\)/)
  assert.doesNotMatch(source, /bothMode/)
  assert.doesNotMatch(source, /cs-segBtn/)
})

test('client: the info bar shows the running host version and recent activity', async () => {
  // A stale host is otherwise invisible: the client bundle reloads on refresh
  // while the host keeps its old code until the app restarts.
  assert.match(source, /rpc\('status'\)/)
  assert.match(source, /status\.version/)
  assert.match(source, /status\.activity/)
  assert.match(source, /cs-logLine/)
  assert.match(source, /cs-dot/)
})

test('client: both dictionaries carry the same keys, including the settings label', async () => {
  const { dictionaries } = await loadClient()
  const dict = dictionaries['conversation-sync']
  assert.ok(dict, 'the conversation-sync dictionaries must be registered')
  const en = Object.keys(dict.en).sort()
  const zh = Object.keys(dict.zh).sort()
  assert.deepEqual(zh, en, 'en and zh must not drift apart')
  assert.ok(en.includes('settings.nav'), 'the Settings entry needs a label key')
})

test('client: slot labels are translated, not hardcoded Chinese', async () => {
  // A settings/sidebar entry whose label is a literal shows Chinese to an
  // English user; the host re-reads the label on every locale revision, so a
  // function through `t` is all it takes.
  const { registrations } = await loadClient()
  const labelled = registrations.filter(entry => typeof entry.label === 'function')
  assert.ok(labelled.length > 0, 'the entries must carry a label function')
  for (const entry of labelled) {
    const text = entry.label()
    assert.equal(typeof text, 'string')
    assert.doesNotMatch(text, /[\u4e00-\u9fff]/, `label for ${entry.name} must come from the dictionary, got ${text}`)
  }
  // ...and it really is the dictionary: English by default in this stub.
  const nav = labelled.find(entry => entry.name === 'settings.section')
  assert.equal(nav.label(), 'Conversation sync')
})

test('client: the RPC path is root-absolute', async () => {
  // 'api/...' works at '/' and 404s under a path prefix; every reference plugin
  // registers an absolute route.
  assert.match(source, /fetch\('\/api\/conversation-sync\/rpc'/)
  assert.doesNotMatch(source, /fetch\('api\/conversation-sync\/rpc'/)
})

test('client: the stylesheet is registered through an effect so it can be removed', async () => {
  assert.match(source, /ctx\.effect\(applyStyle, 'conversation-sync\/style'\)/)
  assert.match(source, /return \(\) => tag\.remove\(\)/)
})

test('client: a poll never overwrites a newer one, and never runs while hidden', async () => {
  assert.match(source, /const loadGen = useRef\(0\)/)
  assert.match(source, /if \(mine !== loadGen\.current\) return/)
  assert.match(source, /document\.hidden/)
})

test('client: browser-wide confirmation is not used for destructive actions', async () => {
  // window.confirm blocks the whole app and cannot be styled; the panel asks
  // with its own inline confirmation instead.
  assert.doesNotMatch(source, /window\.confirm[(]/)
  // The comment above the state says why it exists; that mention is prose, not
  // a call, so the assertion above uses the call shape explicitly.
})

test('client: every t() key used by the UI exists in the dictionary', async () => {
  const { dictionaries } = await loadClient()
  const dict = dictionaries['conversation-sync'].en
  // `t(` must be the translation function itself: `createElement('style')` also
  // ends in `t(` and used to show up here as a phantom missing key.
  const used = new Set([...source.matchAll(/(?<![A-Za-z0-9_$.])t\('([a-zA-Z0-9_.]+)'\)/g)].map(match => match[1]))
  const missing = [...used].filter(key => !(key in dict))
  assert.deepEqual(missing, [], `missing locale keys: ${missing.join(', ')}`)
})

test('client: a row shows a human title and opens a preview on hover', async () => {
  // A rollout is named after a UUID or a timestamp. Without a title and a
  // preview the list is unreadable, and two similar sessions cannot be told
  // apart before binding one.
  assert.match(source, /titleOf = item => item\?\.title \|\| item\?\.name/)
  assert.match(source, /hoverProps/)
  assert.match(source, /onMouseEnter/)
  assert.match(source, /cs-hover/)
  assert.match(source, /session\.preview/)
  assert.match(source, /panel\.noPreview/)
})

test('client: the four buttons each perform their own pairing', async () => {
  // No "pick a mode, then press Bind" indirection: the label says what the
  // click does.
  for (const direction of ['in', 'out', 'newer', 'auto']) {
    assert.match(source, new RegExp(`onClick: \\(\\) => void pair\\('${direction}'\\)`))
  }
})

test('client: automated threads are hidden by default, with a way to see them', async () => {
  // On a real machine 18 of 40 readable Codex rollouts were guardian reviews and
  // subagent workers. Listing them beside the user's own conversations is why
  // the list looked like it contained other people's work.
  const { source } = await loadClient()
  assert.match(source, /showAutomated/)
  assert.match(source, /guardian_review/)
  assert.match(source, /panel\.hiddenAutomated/)
  // Default off.
  assert.match(source, /useState\(false\)/)
})

test('client: a stub row cannot be selected, and the count says why', async () => {
  const { source } = await loadClient()
  assert.match(source, /session\.importable === false/)
  assert.match(source, /stub \? undefined : \(\) => setRight/)
  assert.match(source, /panel\.stubs/)
})

test('client: compacted rows hide by default, archived rows show by default', async () => {
  const { source } = await loadClient()
  assert.match(source, /useState\(false\)[\s\S]*showCompacted/, 'showCompacted starts false')
  assert.match(source, /useState\(true\)[\s\S]*showArchived/, 'showArchived starts true')
  assert.match(source, /showCompacted \|\| !session\.compacted/)
  assert.match(source, /showArchived \|\| !session\.archived/)
})

test('client: a bound row shows the binding id, and its counterpart is highlighted', async () => {
  const { source } = await loadClient()
  // The short id chip appears on both sides, and selecting one side marks the
  // counterpart on the other via the linked class / forceOpen groups.
  assert.match(source, /className: 'cs-rowId'/)
  assert.match(source, /linkedDshIds/)
  assert.match(source, /linkedExternalKeys/)
  assert.match(source, /forceOpen/)
  assert.match(source, /'linked'/)
})

test('client: the panel warms the host caches at app start, not on first open', async () => {
  // Opening the page used to be the only thing that ever asked the host for a
  // session list, so the first paint after a click was always a spinner — and a
  // user who never opened the page never triggered a scan at all.
  const { source } = await loadClient()
  assert.match(source, /'conversation-sync\/warm'/, 'apply() must warm the caches')
  const warm = source.slice(source.indexOf("'conversation-sync/warm'") - 900)
  assert.match(warm, /rpc\('sessions', \{ wait: false \}\)/, 'warming must not block on a scan')
  assert.match(warm, /rpc\('status'\)/)
  assert.match(warm, /rpc\('machines'\)/)
})

test('client: each SSH machine has its own scan switch, off by default', async () => {
  // ~/.ssh/config lists every host ever configured. Scanning them all by default
  // cost 110 seconds on a real machine and filled the panel with conversations
  // from hosts nobody asked about.
  const { source } = await loadClient()
  assert.match(source, /panel\.scanMachine/, 'the switch needs a label')
  assert.match(source, /scanMachines\?\.\[machine\.id\] === true/, 'the switch reads the per-machine map')
  assert.match(source, /setMachineScan/, 'flicking it must go through its own call')
  assert.match(source, /scanMachines: \{ \[machineId\]: on \}/, 'one key per request, so a merge cannot clobber others')
  // An off machine says so, instead of looking like an empty one.
  assert.match(source, /scanOff/)
  assert.match(source, /panel\.machineOff/)
})

test('client: binding refresh is its own control, independent of the machine scan', async () => {
  const { dictionaries, source: clientSource } = await loadClient()
  const dict = dictionaries['conversation-sync']
  for (const locale of ['en', 'zh']) {
    assert.ok(dict[locale]['panel.bindingRefresh'], `${locale} needs a binding refresh label`)
    assert.ok(dict[locale]['panel.bindingRefreshHint'], `${locale} needs a binding refresh hint`)
  }
  assert.match(clientSource, /setPreference\(\{ bindingRefreshHours:/, 'the binding cadence must be persisted separately')
  assert.match(clientSource, /prefs\.scanRefreshHours \?\? 12/, 'the session scan keeps its own control and defaults to 12h')
  assert.match(clientSource, /prefs\.bindingRefreshHours \?\? 1/, 'the binding refresh keeps its own control and defaults to 1h')
  // A new pairing takes the host defaults (1h status-refresh cadence, no auto
  // sync) instead of the old hard-coded 2s poll.
  assert.doesNotMatch(clientSource, /pollMs: 2000/)
  assert.doesNotMatch(clientSource, /autoSync: false/)
})

test('client: session refresh sits above the trees, binding refresh at the top of the bindings area, each with its own button', async () => {
  const { dictionaries, source: clientSource } = await loadClient()
  const dict = dictionaries['conversation-sync']
  for (const locale of ['en', 'zh']) {
    for (const key of [
      'panel.sessionRefresh', 'panel.sessionRefreshHint', 'panel.refreshSessions',
      'panel.bindingRefreshTitle', 'panel.bindingRefreshHint', 'panel.refreshBindings',
    ]) {
      assert.ok(dict[locale][key], `${locale} needs ${key}`)
    }
  }
  // Two manual refresh handlers: sessions re-scan machines + list DSH; bindings
  // call the host's status-only refresh RPC. Neither button calls the other.
  assert.match(clientSource, /const refreshSessions = async \(\) => \{[\s\S]*?rpc\('machines', \{ refresh: true \}\)[\s\S]*?rpc\('sessions', \{ force: true, wait: false \}\)/)
  assert.match(clientSource, /const refreshBindings = async \(\) => \{[\s\S]*?rpc\('refreshBindings'\)/)
  // Layout order: session refresh bar is above the two trees; the binding
  // refresh strip is the first thing in the bindings area, above the table.
  const sessionBar = clientSource.indexOf("className: 'cs-refreshBar'")
  const trees = clientSource.indexOf("className: 'cs-trees'")
  const bindingTop = clientSource.indexOf("className: 'cs-bindingRefresh'")
  const bindingsTable = clientSource.indexOf('renderBindings(),')
  assert.ok(sessionBar > 0 && sessionBar < trees, 'the session refresh bar must sit above the trees')
  assert.ok(bindingTop > 0 && bindingTop < bindingsTable, 'the binding refresh strip must sit at the top of the bindings area')
  assert.doesNotMatch(clientSource, /cs-paneFoot/, 'the old bottom refresh strip must be gone')
  // Exactly the five intervals the user asked for: 10m, 30m, 1h, 3h, 6h.
  assert.match(clientSource, /BINDING_REFRESH_OPTIONS_MINUTES = \[10, 30, 60, 180, 360\]/)
  // Each button has its own in-flight flag, so one refresh never disables the other.
  assert.match(clientSource, /refreshingSessions/)
  assert.match(clientSource, /refreshingBindings/)
})

test('client: activity log sits in its own block and collapses repeats', async () => {
  const { source: clientSource } = await loadClient()
  assert.match(clientSource, /cs-infoRow/)
  assert.match(clientSource, /cs-infoLog/)
  assert.match(clientSource, /previous\.repeat/)
})

test('client: running operations are shown in the header, finished ones in at most five log lines', async () => {
  const { source: clientSource } = await loadClient()
  assert.match(clientSource, /status\.operations/)
  assert.match(clientSource, /panel\.progress\.scanCurrent/)
  assert.match(clientSource, /panel\.progress\.dsh/)
  assert.match(clientSource, /panel\.progress\.status/)
  assert.match(clientSource, /entry\.progress/)
  assert.match(clientSource, /logEntries\.length >= 5/)
})


test('client: the direction options are auto, newer-wins, in and out; newer-wins has its own button and copy', async () => {
  const { source: clientSource, dictionaries } = await loadClient()
  const dict = dictionaries['conversation-sync']
  for (const locale of ['en', 'zh']) {
    for (const key of ['panel.dirNewer', 'panel.newerPair', 'panel.newerHint']) {
      assert.ok(dict[locale][key], `${locale} needs ${key}`)
    }
  }
  assert.ok(!('panel.dirBoth' in dict.en), 'the duplicate "each side catches up" option is gone from the UI')
  assert.ok(!('panel.bidirectional' in dict.en), 'the duplicate pairing button label is gone')
  assert.match(clientSource, /jsx\('option', \{ value: 'auto', children: t\('panel\.dirAuto'\) \}\)/)
  assert.match(clientSource, /jsx\('option', \{ value: 'newer', children: t\('panel\.dirNewer'\) \}\)/)
  assert.match(clientSource, /onClick: \(\) => void pair\('newer'\)/)
  // A legacy stored binding ('both') is shown as auto, the mode that now
  // performs the same two-way incremental sync.
  assert.match(clientSource, /binding\.direction === 'both' \? 'auto' : binding\.direction/)
})


test('client: the session trees are resizable with a drag handle whose height is saved as a preference', async () => {
  const { source: clientSource, dictionaries } = await loadClient()
  const dict = dictionaries['conversation-sync']
  for (const locale of ['en', 'zh']) {
    for (const key of ['panel.resizeTrees', 'panel.resizeTreesHint']) {
      assert.ok(dict[locale][key], `${locale} needs ${key}`)
    }
  }
  // Default 240px (smaller than the old fixed 320px) and the 120..640 clamp.
  assert.match(clientSource, /TREE_HEIGHT_DEFAULT = 240/)
  assert.match(clientSource, /TREE_HEIGHT_MIN = 120/)
  assert.match(clientSource, /TREE_HEIGHT_MAX = 640/)
  // Both pane bodies take the state-driven height; a drag handle sits under them.
  assert.match(clientSource, /className: 'cs-paneBody', style: \{ height: `\$\{treeHeight\}px` \}, children: renderLeft\(\)/)
  assert.match(clientSource, /className: 'cs-paneBody', style: \{ height: `\$\{treeHeight\}px` \}, ref: rightPane/)
  assert.match(clientSource, /className: 'cs-treeResize'/)
  assert.match(clientSource, /onPointerDown: beginTreeResize/)
  assert.match(clientSource, /window\.addEventListener\('pointermove', move\)/)
  // The height is persisted through the preferences RPC when the drag ends.
  assert.match(clientSource, /setPreference\(\{ treeHeight: latest \}\)/)
  assert.match(clientSource, /prefs\.treeHeight/)
  assert.match(clientSource, /\.cs-treeResize\{/)
})
