import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs/promises'
import { mkdirp } from './lib/mkdir.js'
import { randomUUID, createHash } from 'node:crypto'
import { z } from 'zod'
import Schema from '@deepseek-ai/schemastery'
import { LocalTransport, transportForMachine, previewKeyPath, keyRefFor, isValidKeyRef, resolveExportCwd } from './lib/transports.js'
import { mapLimit } from './lib/pool.js'
import { readJsonlDelta, parseDeepSeekExport } from './lib/adapters.js'
import { renderSessionLines, maxOrdinal, canonicalUuid } from './lib/native.js'
import { appendAntigravitySteps } from './lib/antigravity-db.js'

/**
 * The UUID Codex (and TRAE) read back out of a rollout file name.
 *
 * Both tools locate a session by `rollout-<time>-<uuid>.jsonl`; the id inside
 * the file is only what the SQLite row is keyed by. An export whose header
 * names a different id is readable but unindexable, so the writer takes the id
 * from the path the user chose.
 */
function canonicalUuidFromPath(file) {
  const match = String(file ?? '').match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i)
  return match ? match[1] : undefined
}
import { buildEvents, toLiveInput } from './lib/events.js'
import { discoverMachines } from './lib/sshconfig.js'
import { createHostKeyGuard } from './lib/hostkey.js'
import { scanMachine } from './lib/discovery.js'
import { triggerCodexBackfill, shellExecFor, codexHomeOf } from './lib/codex-backfill.js'
import { queryCodexThread, describeVisibility, shellExecForProbe, threadIdOfPath } from './lib/codex-thread.js'
import { stripUnverifiableReasoning } from './lib/codex-reasoning-repair.js'
import { repairThreadLineage } from './lib/codex-lineage-repair.js'
import { shortenTitle } from './lib/discovery.js'
import { readScanCache, writeScanCache, describeCacheAge, SCAN_CACHE_STALE_MS } from './lib/scan-cache.js'
import { listDshSessions, listDshSessionBasics, readDshSessionMessages, readDshSessionExchanges, readDshSessionTitle, readDshSessionCwd, dshSessionExists, countDshEvents, inspectDshLog } from './lib/dsh-sessions.js'
import { readDshListCache, writeDshListCache, emptyDshListCache } from './lib/dsh-list-cache.js'
import { compareSides, resolveDirection } from './lib/newer.js'
import { SyncRollback, diagnoseFailure, preflight } from './lib/rollback.js'
import { pruneBackups } from './lib/dsh-store.js'
import { migrateIntoSyncWorkspace } from './lib/dsh-migrate.js'
import { suggestPath } from './lib/layout.js'

export const name = 'dsh-conversation-sync'
export const inject = ['connection', 'credentials', 'sessionPersistence', 'sessionProjectionCache', 'workspaceRegistry', 'sessions', 'storageDomain']

const NS = 'conversation-sync'
// Honour DSH_HOME so an isolated home (CI, a sandbox, a second profile) keeps
// plugin data inside itself instead of writing to the real ~/.dsh.
const DSH_HOME = process.env.DSH_HOME && process.env.DSH_HOME.trim() ? process.env.DSH_HOME.trim() : path.join(os.homedir(), '.dsh')
const ROOT = path.join(DSH_HOME, 'conversation-sync')
const WORKSPACE_ROOT = path.join(ROOT, 'workspaces')
const BACKUP_ROOT = path.join(ROOT, 'backups')
const KINDS = ['claude', 'codex', 'workbuddy', 'trae', 'traeIde', 'antigravity', 'gemini', 'kimi', 'opencode', 'jsonl', 'deepseekExport']
// OpenCode lives in SQLite; writing into a live database from a plugin is not
// safe, so it is import-only for now.
const IMPORT_ONLY_KINDS = new Set(['deepseekExport', 'opencode'])
// Kinds that cannot start a brand-new external session from DSH: import-only
// stores (OpenCode, DeepSeek export) and TRAE IDE, whose database is created
// by the IDE itself — DSH can only append turns to an existing TRAE session.
const NO_NEW_SESSION_KINDS = new Set(['deepseekExport', 'opencode', 'traeIde'])
// Configured directions. 'auto' is the two-way incremental default: when either
// side moved, both legs run as incremental appends. 'newer' ("newer overwrites
// older") compares the two sides and only propagates from the newer side.
// 'in'/'out' pin one leg. 'both' is a legacy stored value from before 1.2.2:
// it meant "each side catches up", which is exactly what 'auto' does now, so
// it is normalised to 'auto' wherever a stored binding is read.
const DIRECTIONS = ['in', 'out', 'auto', 'newer']
const LEGACY_DIRECTIONS = ['both']
const normalizeDirection = value => value === 'both' ? 'auto' : value
const MESSAGE_TYPES = new Set(['user/message', 'assistant/message'])
const SCAN_TTL_MS = 15_000
const SCAN_INTERVAL_MS = 30_000
/**
 * How often a full background session rescan runs, on top of the 30-second
 * timer.
 *
 * The 30-second timer keeps the cache warm; this is the floor below which a
 * machine's result is treated as too old to show without saying so. It exists
 * as a separate setting because the two questions are different: "is the panel
 * up to date right now" (seconds) and "how much drift am I willing to accept
 * before a rescan is mandatory" (twelve hours by default, as the user asked).
 *
 * Deliberately independent of BINDING_REFRESH_DEFAULT_HOURS below: the session
 * list and the per-binding status are two different refreshes with two
 * different buttons in the panel. Changing one cadence must never move the
 * other.
 */
const AUTO_REFRESH_DEFAULT_HOURS = 12
/**
 * How often bound conversations are re-compared to refresh "which side is
 * newer". Independent of the session scan above: a binding is about one
 * conversation staying in step, a scan is about discovering which
 * conversations exist. The panel offers five intervals — 10 minutes, 30
 * minutes, 1 hour, 3 hours and 6 hours — and one hour is the default.
 */
const BINDING_REFRESH_DEFAULT_HOURS = 1
/** The five intervals the binding-refresh control offers, in hours. */
const BINDING_REFRESH_OPTIONS_HOURS = [10 / 60, 30 / 60, 1, 3, 6]
/**
 * Height of the two session trees (the scrollable DSH / machine panes), in
 * pixels. The default is deliberately modest so a long binding list fits on a
 * sidebar-sized window; the user can drag the handle under the trees to resize
 * them and the value is saved as a preference.
 */
const TREE_HEIGHT_DEFAULT = 240
const TREE_HEIGHT_MIN = 120
const TREE_HEIGHT_MAX = 640
/**
 * How long one machine's finished scan stays usable.
 *
 * Two minutes, not the 15 seconds the whole-cache TTL used, because the point
 * of a per-machine cache is that a host which needs over a minute to answer is
 * not asked again the moment it answers. A cheap local host still refreshes on
 * the 30-second timer: the TTL only skips a machine whose own result is fresh.
 */
const MACHINE_TTL_MS = 120_000
const POLL_INTERVAL_MS = 2_000
/**
 * How many machines are scanned at once.
 *
 * Four was chosen when a scan was a handful of round trips per host. It is now
 * the cap on a scan that publishes results as they arrive, so it also bounds
 * how long the SLOWEST host can hold up the ones behind it: a machine that
 * takes 100 seconds (a jump host with 700 ms per command) would otherwise keep
 * five untouched hosts off screen for the whole time. Eight machines in flight
 * costs a plugin host nothing — each one is a single multiplexed ssh process.
 */
const SCAN_MACHINE_CONCURRENCY = 8

const bindingSchema = z.object({
  id: z.string(),
  name: z.string(),
  machineId: z.string(),
  externalPath: z.string(),
  externalSessionId: z.string().optional(),
  dbPath: z.string().optional(),
  kind: z.enum(KINDS),
  dshSessionIds: z.array(z.string()).default([]),
  // A new binding follows whichever side is newer. Pinning a direction is a
  // deliberate choice the user makes afterwards, not the safe default: a fixed
  // direction can push the older copy over the newer one.
  direction: z.enum([...DIRECTIONS, ...LEGACY_DIRECTIONS]).default('auto'),
  keyRef: z.string().optional(),
  // Kept for compatibility with stored bindings; the cadence is governed by
  // the `bindingRefreshHours` preference (1 hour by default).
  pollMs: z.number().min(500).default(BINDING_REFRESH_DEFAULT_HOURS * 3600000),
  // Deprecated and ignored: background refresh only updates status. Syncing is
  // exclusively a manual action (the Sync now button / sync RPC). Kept in the
  // schema so stored bindings from older versions still parse.
  autoSync: z.boolean().default(false),
  checked: z.boolean().default(true),
  enabled: z.boolean().default(true),
})

const failureSchema = z.object({
  reason: z.string(),
  conditions: z.array(z.string()),
  at: z.number(),
  error: z.string().optional(),
  snapshotId: z.string().optional(),
  backupPaths: z.array(z.string()).default([]),
  restored: z.object({ external: z.boolean(), dsh: z.boolean() }).optional(),
  cleanup: z.array(z.string()).default([]),
})

const stateSchema = z.object({
  bindingId: z.string(),
  cursor: z.object({ offset: z.number(), pending: z.string() }).optional(),
  // Where DSH appends next (import cursor). Separate from outSeqs on purpose:
  // sharing one map meant an import advanced the export cursor, so the first
  // export after an import found "nothing new" and wrote an empty file.
  dshSeqs: z.record(z.number()).default({}),
  // Where the external file was last written to (export cursor).
  outSeqs: z.record(z.number()).default({}),
  // TRAE IDE message ids this plugin wrote itself, so an immediate import leg
  // (auto/both) does not echo them back as new external turns. Cleared once a
  // read has passed them.
  traeExportedIds: z.array(z.string()).optional(),
  externalSize: z.number().optional(),
  externalMtimeMs: z.number().optional(),
  // The newest DSH event time as of the last completed sync. Recorded so the
  // next comparison can ask "did DSH change?" exactly, instead of comparing a
  // conversation's own timestamp against the wall clock.
  dshTimeAtSync: z.number().optional(),
  // The DSH log's event count at the last completed sync. Event time alone is
  // not enough: an imported follow-up carries the transcript's own historical
  // timestamp, which can be OLDER than the wall-clock metadata events DSH
  // wrote when it seeded the session. The count changes whenever anything is
  // appended, so it is the exact "did DSH grow?" witness.
  dshEventCountAtSync: z.number().optional(),
  lastSyncAt: z.number().optional(),
  lastError: z.string().optional(),
  lastFailure: failureSchema.optional(),
  workspaceId: z.string().optional(),
  importedIds: z.array(z.string()).default([]),
})

const domain = {
  name: 'conversation_sync',
  version: 1,
  tables: {
    bindings: { valueSchema: bindingSchema },
    states: { valueSchema: stateSchema },
  },
}

function safeId(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || 'unknown'
}

// UI placement preferences. Deliberately a plain JSON file rather than another
// storage table: the domain schema is versioned, and adding a table would make
// every existing install run a migration for two booleans.
const PREFERENCES_FILE = path.join(ROOT, 'preferences.json')
/**
 * Where the last finished scan lives between runs.
 *
 * See `lib/scan-cache.js` for why this exists at all: an in-memory cache made
 * the scan a property of the panel being open, so closing the panel discarded
 * a minute of SSH work and reopening it started over.
 */
const SCAN_CACHE_FILE = path.join(ROOT, 'scan-cache.json')
const DSH_LIST_CACHE_FILE = path.join(ROOT, 'dsh-list-cache.json')
// `scanMachines` holds the per-machine switch. An SSH host is NOT scanned
// until the user ticks it: a real ~/.ssh/config here lists fourteen hosts,
// three of which are unreachable and one of which needs over a minute, so
// scanning all of them by default cost 110 seconds and filled the panel with
// other people's machines. The local machine is always scanned — it is where
// the DSH side lives and its scan costs milliseconds.
const DEFAULT_PREFERENCES = {
  sidebarEntry: true,
  settingsEntry: true,
  scanMachines: {},
  /**
   * How often to rescan on its own, in hours. 0 switches it off.
   *
   * The user asked for "a scan that keeps itself current, every twelve hours
   * by default" rather than a scan that only exists while the panel is open.
   * The 30-second timer already refreshes the cache while the plugin is
   * loaded; this is the bound on how stale a result may be before a refresh is
   * treated as due even if nothing else changed. Conversations, not files, are
   * what a scan lists: they change when someone talks to an agent, and the
   * binding-status half of the plugin already catches that for bound sessions.
   */
  scanRefreshHours: AUTO_REFRESH_DEFAULT_HOURS,
  /**
   * How often bound conversations are re-compared to refresh "which side is
   * newer", in hours. One of BINDING_REFRESH_OPTIONS_HOURS (10 minutes, 30
   * minutes, 1 hour, 3 hours, 6 hours); one hour by default. Separate from the
   * session scan cadence above. Status only: it never syncs.
   */
  bindingRefreshHours: BINDING_REFRESH_DEFAULT_HOURS,
  /**
   * Height of the two session trees, in pixels (120..640, default 240). Saved
   * when the user finishes dragging the handle under the trees.
   */
  treeHeight: TREE_HEIGHT_DEFAULT,
  /**
   * One-time flag: older builds stored `autoSync: false` on every binding they
   * created, so those bindings would never run in the background after this
   * upgrade unless switched on once. New bindings default to true.
   */
  autoSyncDefaultApplied: false,
}

async function readPreferences() {
  try {
    const text = await fs.readFile(PREFERENCES_FILE, 'utf8')
    const parsed = JSON.parse(text)
    return {
      sidebarEntry: parsed?.sidebarEntry !== false,
      settingsEntry: parsed?.settingsEntry !== false,
      scanMachines: parsed?.scanMachines && typeof parsed.scanMachines === 'object' && !Array.isArray(parsed.scanMachines)
        ? Object.fromEntries(Object.entries(parsed.scanMachines).filter(([, value]) => typeof value === 'boolean'))
        : {},
      scanRefreshHours: normalizeRefreshHours(parsed?.scanRefreshHours),
      bindingRefreshHours: normalizeBindingRefreshHours(parsed?.bindingRefreshHours),
      treeHeight: normalizeTreeHeight(parsed?.treeHeight),
      autoSyncDefaultApplied: parsed?.autoSyncDefaultApplied === true,
    }
  } catch {
    // A missing or corrupt preferences file must not break the panel.
    return { ...DEFAULT_PREFERENCES, scanMachines: {} }
  }
}

/**
 * Clamp the refresh interval to something a timer can accept.
 *
 * 0 is a real value ("never refresh on its own") and is kept. Everything else
 * is bounded to a day at most: a value of a thousand hours would mean "never"
 * spelled wrong, and a negative one would make every tick think it was overdue.
 */
function normalizeRefreshHours(value, fallback = AUTO_REFRESH_DEFAULT_HOURS) {
  if (value === 0) return 0
  const hours = Number(value)
  if (!Number.isFinite(hours) || hours <= 0) return fallback
  return Math.min(24, Math.max(1, hours))
}

/**
 * Snap a binding-refresh interval to one of the five intervals the control
 * offers (10 minutes, 30 minutes, 1 hour, 3 hours, 6 hours). Older builds
 * allowed 0 ("never") and 12/24 hours; those map to the nearest offered value
 * (0 falls back to the 1-hour default) so the select always has a real value.
 */
function normalizeBindingRefreshHours(value, fallback = BINDING_REFRESH_DEFAULT_HOURS) {
  const hours = Number(value)
  if (!Number.isFinite(hours) || hours <= 0) return fallback
  let best = BINDING_REFRESH_OPTIONS_HOURS[0]
  for (const option of BINDING_REFRESH_OPTIONS_HOURS) {
    if (Math.abs(option - hours) < Math.abs(best - hours)) best = option
  }
  return best
}

/** Clamp the session-tree height preference to a usable pixel range. */
function normalizeTreeHeight(value, fallback = TREE_HEIGHT_DEFAULT) {
  const height = Number(value)
  if (!Number.isFinite(height) || height <= 0) return fallback
  return Math.round(Math.min(TREE_HEIGHT_MAX, Math.max(TREE_HEIGHT_MIN, height)))
}

async function writePreferences(next) {
  await mkdirp(ROOT)
  const temporary = `${PREFERENCES_FILE}.${process.pid}.tmp`
  await fs.writeFile(temporary, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await fs.rename(temporary, PREFERENCES_FILE)
  return next
}

/**
 * Whether a machine should be scanned at all.
 *
 * The local machine always is: its conversations are the DSH side of every
 * binding and its scan costs milliseconds. An SSH host is opt-in, because
 * `~/.ssh/config` is a list of every host the user has ever configured — jump
 * boxes, build machines, someone else's server — and scanning all of them by
 * default meant fourteen machines, three unreachable ones costing 8 seconds
 * each, and a panel full of conversations the user never asked to see.
 *
 * The default is "off", so a config with no entry for a host reads as off. That
 * is deliberate: the alternative (on until switched off) is what the complaint
 * was about.
 */
function machineWanted(machine, preferences) {
  if (!machine || machine.kind !== 'ssh') return true
  return preferences?.scanMachines?.[machine.id] === true
}

/** The ids a scan will actually visit, in config order. */
function wantedMachineIds(machines, preferences) {
  return machines.filter(machine => machineWanted(machine, preferences)).map(machine => machine.id)
}

/** Plugin config: DSH merges these from the profile patch / config editor. */
export const Config = Schema.object({
  hostKeyMode: Schema.union(['accept-new', 'verify', 'off'])
    .default('accept-new')
    .description('SSH host-key policy: accept-new records a fingerprint on first connect, verify rejects unknown hosts, off disables checking.'),
  pollIntervalMs: Schema.natural().min(1000).max(600000).default(2000)
    .description('How often the plugin wakes up to check whether a binding status refresh is due. Status refreshes only compare the two sides and never sync.'),
  autoSync: Schema.boolean().default(true)
    .description('Deprecated and ignored: background refresh is status-only. Syncing is always a manual action.'),
  keepBackups: Schema.natural().min(1).max(200).default(10)
    .description('How many pre-sync backups to keep per session or file. Each sync writes one undo record; without a ceiling a fast poll loop fills the disk.'),
  backupMaxAgeDays: Schema.natural().min(1).max(365).default(7)
    .description('Delete pre-sync backups older than this many days, even when fewer than keepBackups exist.'),
})

/**
 * What this build is, for the info bar. Read once: the value cannot change
 * while the process runs, and a failed read must not stop the plugin.
 */
async function readOwnVersion() {
  try {
    const raw = await fs.readFile(new URL('./package.json', import.meta.url), 'utf8')
    return JSON.parse(raw)?.version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function dirOf(machine, filePath) {
  return machine?.kind === 'ssh' ? path.posix.dirname(filePath) : path.dirname(filePath)
}

export async function apply(ctx, config = {}) {
  const settings = { hostKeyMode: 'accept-new', pollIntervalMs: 2000, autoSync: true, keepBackups: 10, backupMaxAgeDays: 7, ...config }
  const logger = ctx.logger ?? console
  const sessionStore = ctx.sessions
  const persistence = ctx.sessionPersistence
  const workspaces = ctx.workspaceRegistry
  const projectionCache = ctx.get('sessionProjectionCache')
  /**
   * The 0.2.3+ way to store a Session: create its data through `ctx.sessionData`
   * and let the Agent factory own it.
   *
   * Both are resolved lazily because a plugin may be applied before the
   * providers that offer them, and because the older hosts this plugin still
   * supports (0.2.2) have neither. `undefined` therefore means "use the legacy
   * path", not "the host is broken".
   */
  const sessionDataService = () => ctx.get('sessionData')
  const agentRegistry = () => ctx.get('agents')

  let storage
  let bindingsTable
  let statesTable
  let machinesCache = { machines: [{ id: 'local', label: 'Local machine', kind: 'local' }], warnings: [] }
  let externalCache = { at: 0, byMachine: {}, errors: {}, dsh: [] }
  /**
   * Reuse the last scan from disk, if there is one.
   *
   * This is what makes the panel open on real data instead of "the plugin host
   * is still starting" and then a minute of scanning. The result is treated as
   * a NORMAL cache — the same `externalCache` a finished scan would leave — so
   * every consumer (the listing route, the sidebar, the timer) needs no
   * knowledge of where it came from. A rescan still starts immediately and
   * overwrites it; this only decides what is on screen until it answers.
   *
   * Deliberately loaded BEFORE `refreshMachines()`, and only the external half:
   * the DSH half is local and re-read on every listing (see `listDshNow`), so a
   * copy of it from yesterday would be strictly worse than the live one.
   */
  try {
    const restored = await readScanCache(SCAN_CACHE_FILE, { logger })
    if (restored) {
      externalCache = {
        at: restored.at,
        byMachine: restored.byMachine,
        errors: restored.errors,
        dsh: externalCache.dsh,
        // Not a field of the plain cache: it lets the route tell the panel
        // "this is what the last run found, a rescan is in flight" without
        // having to guess from timestamps.
        restored: true,
      }
      const age = describeCacheAge(restored.at)
      logger.info?.(
        `[conversation-sync] reused the scan cache from ${Math.round((age.ageMs ?? 0) / 60000)} minute(s) ago ` +
        `(${Object.keys(restored.byMachine).length} machine(s))`,
      )
    }
  } catch (error) {
    logger.debug?.(`[conversation-sync] scan cache not restored: ${error?.message ?? error}`)
  }
  /**
   * The last finished scan of each machine, and when it finished.
   *
   * Kept per machine, not per scan, because the machines are wildly unequal: on
   * this desk thirteen hosts answer in under 20 seconds in total while one jump
   * host takes 70–106 seconds for 81 sessions. A single TTL meant the timer
   * re-scanned everything every 30 seconds, so the slow host never finished
   * before the next scan started — it was permanently re-scanning, and the
   * `sessions` route waited behind it forever. A per-machine TTL lets the cheap
   * hosts refresh on schedule and the slow one refresh only when its own result
   * is actually old.
   */
  const machineScans = {}
  /**
   * The DSH half of a scan is CHEAP and it is the half that changes without us
   * doing anything: every agent turn adds messages, the title plugin renames the
   * session, and an import we just performed creates one. The external half is
   * the expensive half (SSH round trips), so it keeps its 15s cache; this one is
   * re-read on every listing. Reading 352 logs takes milliseconds locally.
   */
  // DSH listing state. Rows are published as soon as the cheap snapshot pass
  // finishes (placeholders for uncached sessions, complete rows for cached
  // ones) and upgraded in the background; the `sessions` route never opens a
  // session log itself.
  let dshListCache = emptyDshListCache()
  let dshRows = []
  let dshListAt = 0
  let dshListing = null
  let dshListProgress = null
  try {
    dshListCache = await readDshListCache(DSH_LIST_CACHE_FILE, { logger })
    dshRows = Object.values(dshListCache.entries).map(entry => entry.row).sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  } catch (error) {
    logger.debug?.(`[conversation-sync] DSH listing cache not restored: ${error?.message ?? error}`)
  }
  const refreshDshListing = () => {
    if (dshListing) return dshListing
    dshListing = (async () => {
      beginOperation('dsh-list', { kind: 'dsh-list', done: 0, total: null })
      try {
        // Fast first paint from snapshots only (no log reads).
        try {
          const basics = await listDshSessionBasics({ persistence, cache: dshListCache })
          if (basics.length || !dshRows.length) dshRows = basics
        } catch (error) {
          logger.debug?.(`[conversation-sync] DSH snapshot pass failed: ${error?.message ?? error}`)
        }
        const rows = await listDshSessions({
          persistence,
          sessions: sessionStore,
          logger,
          cache: dshListCache,
          concurrency: 8,
          onProgress: progress => { dshListProgress = progress; updateOperation('dsh-list', { done: progress.done, total: progress.total }) },
        })
        dshRows = rows
        dshListAt = Date.now()
        void writeDshListCache(DSH_LIST_CACHE_FILE, dshListCache, { logger })
        return rows
      } catch (error) {
        logger.warn?.(`[conversation-sync] DSH listing failed: ${error?.message ?? error}`)
        return dshRows
      } finally {
        dshListing = null
        dshListProgress = null
        endOperation('dsh-list')
      }
    })()
    return dshListing
  }

  // In-flight operations shown in the panel's top status line. Keyed so a
  // scan and the DSH listing can run side by side; values carry enough detail
  // for the client to say what is actually happening.
  const operations = new Map()
  const beginOperation = (id, operation) => operations.set(id, { startedAt: Date.now(), ...operation })
  const updateOperation = (id, patch) => {
    const current = operations.get(id)
    if (current) Object.assign(current, patch)
  }
  const endOperation = id => operations.delete(id)
  const primaryOperation = () => {
    for (const kind of ['sync', 'scan', 'status-refresh', 'dsh-list']) {
      for (const operation of operations.values()) if (operation.kind === kind) return operation
    }
    return null
  }

  let scanning = false
  let activeScan = null
  let refreshingStatuses = false

  const dirty = new Set()
  const lastStatusRefresh = new Map()
  // Recent activity, newest last. The info bar shows it so a click has a visible
  // outcome even after a reload, and so a failure is not only in the console.
  const ACTIVITY_LIMIT = 60
  const activity = []
  const note = (level, text) => {
    const message = String(text ?? '')
    const previous = activity[activity.length - 1]
    // Repeating the same outcome (a poll loop, a double click) must not fill
    // the log with identical lines: collapse it into the previous entry and
    // keep a count so the user can still see it happened more than once.
    if (previous && previous.level === level && previous.text === message) {
      previous.at = Date.now()
      previous.count = (previous.count ?? 1) + 1
      return previous
    }
    // Notes emitted while a sync is still in flight are progress detail, not
    // finished outcomes: keep them out of the log until the operation's final
    // result is recorded after syncBinding returns.
    const activeSync = [...operations.values()].find(operation => operation.kind === 'sync')
    const progress = !!(activeSync && activeSync.bindingName && message.startsWith(`${activeSync.bindingName}: `))
    const entry = { at: Date.now(), level, text: message, ...(progress ? { progress: true } : {}) }
    activity.push(entry)
    if (activity.length > ACTIVITY_LIMIT) activity.splice(0, activity.length - ACTIVITY_LIMIT)
    if (level === 'error') logger.warn?.(`[conversation-sync] ${entry.text}`)
    return entry
  }
  const ownVersion = await readOwnVersion()
  const startedAt = Date.now()
  const localTransport = new LocalTransport()
  const hostKeyGuard = createHostKeyGuard({
    file: path.join(ROOT, 'known_hosts.json'),
    mode: settings.hostKeyMode,
    logger,
  })

  const getState = id => statesTable.get(id) ?? { bindingId: id, dshSeqs: {}, outSeqs: {}, importedIds: [] }
  const saveState = state => statesTable.put(state.bindingId, state)
  const getBinding = id => bindingsTable.get(id)
  const allBindings = () => [...bindingsTable.entries()].map(([, value]) => value)
  // A binding id is printed on every bound row and is meant to be quotable out
  // loud ("the b3f7 one"), so it stays four characters: "b" plus three base-36
  // digits. 46,656 values is far more than a person will ever bind, and a draw
  // that happens to land on a taken id simply draws again instead of growing
  // the id. Older bindings keep their longer ids - the field is free-form.
  const shortBindingId = () => {
    const taken = new Set(allBindings().map(binding => binding.id))
    for (let attempt = 0; attempt < 256; attempt += 1) {
      const value = Number.parseInt(randomUUID().replace(/-/g, '').slice(0, 8), 16) % 46656
      const id = `b${value.toString(36).padStart(3, '0')}`
      if (!taken.has(id)) return id
    }
    return `b${Date.now().toString(36).slice(-3)}`
  }
  const machineById = id => machinesCache.machines.find(machine => machine.id === id)
  // keyRefFor() lives in lib/transports.js: a credential reference must be a
  // POSIX identifier, and a machine id is not one. Building the name inline is
  // what put an invalid entry in the user's credential store and stopped DSH
  // from starting at all.
  const refFor = machine => keyRefFor(machine.id)

  const refreshMachines = async () => {
    try {
      machinesCache = await discoverMachines()
    } catch (error) {
      machinesCache = {
        machines: [{ id: 'local', label: 'Local machine', kind: 'local' }],
        warnings: [`machine discovery failed: ${error?.message ?? error}`],
      }
    }
    return machinesCache
  }

  // -------------------------------------------------------- transport helpers

  const transportFor = async (machine, keyRef) => {
    if (!machine) throw new Error('unknown machine; refresh the machine list and retry')
    return transportForMachine(machine, machinesCache.machines, ctx.credentials, logger, keyRef, {
      hostKeyGuard,
    })
  }

  // Each operation owns its SSH master. Reuse it inside the operation only:
  // finishing a scan must never disconnect a concurrent sync or rollback.
  const activeTransports = new Set()
  let disposed = false
  const acquireTransport = async (machine, keyRef) => {
    const transport = await transportFor(machine, keyRef)
    if (disposed) {
      await transport.close?.()
      throw new Error('conversation-sync stopped')
    }
    activeTransports.add(transport)
    return transport
  }
  const releaseTransport = async transport => {
    if (transport && activeTransports.delete(transport)) await transport.close?.()
  }
  const withTransport = async (machine, keyRef, fn) => {
    const transport = await acquireTransport(machine, keyRef)
    try { return await fn(transport) } finally { await releaseTransport(transport) }
  }

  // ---------------------------------------------------------- session helpers

  // ONE workspace for every machine. DSH requires a session's cwd to equal its
  // workspace path exactly (dsh-workspace/lib/index.js:122 throws otherwise, and
  // candidateMatches filters by the same equality), so "one workspace with a
  // folder per machine" is not expressible — a per-machine directory would have
  // to be its own workspace, which is exactly the clutter being fixed here.
  // Machines are distinguished by the session title prefix instead.
  const SYNC_WORKSPACE_DIR = path.join(WORKSPACE_ROOT, 'sync')
  const SYNC_WORKSPACE_TITLE = '会话同步'
  // DSH 0.4 moved a workspace's directory into its default environment:
  // `Workspace.path` is gone and `workspaceRegistry.environments.mainDirectory`
  // reads it. Older hosts still expose `path`; support both.
  const workspaceDirectory = (workspace) => {
    if (!workspace) return undefined
    try {
      if (workspace.defaultEnvironmentId && workspaces.environments?.mainDirectory) {
        return workspaces.environments.mainDirectory(workspace.defaultEnvironmentId)
      }
    } catch { /* fall through to the pre-0.4 field */ }
    return workspace.path
  }
  const ensureWorkspace = async (state) => {
    if (state.workspaceId && workspaces.get(state.workspaceId)) {
      const existing = workspaces.get(state.workspaceId)
      // Adopt an older single-machine workspace instead of leaving it behind:
      // its directory is where previously imported sessions already live.
      if (workspaceDirectory(existing) === SYNC_WORKSPACE_DIR) return state.workspaceId
    }
    await localTransport.mkdir(SYNC_WORKSPACE_DIR)
    const ws = await workspaces.create(SYNC_WORKSPACE_DIR, SYNC_WORKSPACE_TITLE)
    if (state.workspaceId !== ws.id) {
      state.workspaceId = ws.id
      await saveState(state)
    }
    return ws.id
  }

  /** `Lab-GPU · <title>` — the only per-machine grouping DSH permits. */
  const machineLabel = machineId => machineById(machineId)?.label ?? machineId
  /**
   * A readable name for an imported conversation.
   *
   * The caller's title wins (an export carried it, or the panel passed the
   * session's own title). Otherwise the first thing the user said is used,
   * because a rollout's filename - a UUID, or a timestamp - is what a person
   * is trying to get away from when they open this page.
   */
  const titleFromRecords = records => {
    const said = records.find(record => record.role === 'user' && String(record.text ?? '').trim())
    // Same rule as the browser side: never cut a word in half, and mark it.
    return said ? shortenTitle(said.text, 60) : ''
  }

  const titledFor = (binding, title, records) => {
    const label = machineLabel(binding.machineId)
    const base = String(title ?? '').trim()
      || titleFromRecords(records ?? [])
      || path.posix.basename(binding.externalPath)
      || binding.name
    if (binding.machineId === 'local') return base
    return base.startsWith(`${label} · `) ? base : `${label} · ${base}`
  }

  /** Materialize a brand-new DSH session from normalized records. */
  const createSession = async (binding, state, records, title) => {
    if (!records.length) throw new Error(`no importable messages in ${binding.externalPath}`)
    const id = `conversation-${randomUUID()}`
    const header = {
      version: 4,
      id,
      createdAt: records.find(record => record.ts)?.ts ?? Date.now(),
      cwd: SYNC_WORKSPACE_DIR,
      isSeeded: false,
    }
    const events = buildEvents(records, { createId: randomUUID })
    const named = titledFor(binding, title, records)
    if (named) {
      events.push({
        type: 'session/title',
        data: { title: named, messageSeqs: [], source: { kind: 'user' } },
        seq: events.length,
        time: events.at(-1)?.time ?? header.createdAt,
      })
    }
    await storeNewSession(header, events)
    await ensureWorkspace(state)
    await workspaces.get(state.workspaceId)?.attachSession(id)
    return { id, lastSeq: events.length }
  }

  /**
   * Store a brand-new Session's complete log.
   *
   * Two paths, because the host changed underneath this plugin:
   *
   * - 0.2.3 and later: `ctx.sessionData.create` stores the seed and
   *   `ctx.agents.createFromData` publishes it. Publication is what emits
   *   `session/created`, and the projection cache subscribes to that event to
   *   write the Session's creation rows. Writing the log directly (the old
   *   way) skips the announcement, so those rows are never written and the
   *   panel's own listing falls back to reading every log on each open.
   * - 0.2.2: neither service exists. There is no announcement to make and
   *   `ctx.sessionProjectionCache.coldSnapshot` is how that host is told about
   *   a Session it did not create itself.
   */
  const storeNewSession = async (header, events) => {
    const data = sessionDataService()
    const agents = agentRegistry()
    if (data?.create && agents?.createFromData) {
      const controller = new AbortController()
      const created = await data.create(header, { seed: events, signal: controller.signal })
      // The factory owns the data from here: it stores the seed, announces the
      // Session, and closes the data. `dispose` then releases the agent.
      const handle = await agents.createFromData(created, { mode: 'create', signal: controller.signal })
      await handle.dispose()
      return
    }
    const handle = await persistence.create(header)
    try {
      await handle.append(events)
      await handle.flush()
    } finally {
      await handle.close()
    }
    projectionCache?.coldSnapshot?.(header, 0, events)
  }

  /** Append events to an existing imported session (live first, persistence second). */
  /**
   * Keep the resident ReactLoopAgent's cached turn counter in step with a log
   * that a plugin appended to. DSH reads `agent.phase.lastTurn` when it starts
   * the next turn; the projection (`turnBoundaryOf`) always reflects the log.
   * Only an idle agent is touched — a running turn updates the cache itself
   * when it finishes, and `whenIdle` lets us catch up right after.
   */
  const lastTurnOf = events => {
    let max = 0
    for (const event of events ?? []) {
      if (event?.type !== 'turn/start') continue
      const turn = Number(event?.data?.turn)
      if (Number.isFinite(turn) && turn > max) max = turn
    }
    return max
  }
  const realignResidentAgentTurn = (sessionId, live, writtenLastTurn = 0) => {
    try {
      const registry = agentRegistry()
      const agent = registry?.get?.(sessionId)
      if (!agent) return
      const apply = () => {
        const phase = agent.phase
        if (!phase || phase.kind !== 'idle') return false
        const projected = Number(registry.turnBoundaryOf?.(live)?.lastTurn)
        const lastTurn = Math.max(Number.isFinite(projected) ? projected : 0, Number(writtenLastTurn) || 0)
        if (lastTurn <= (Number(phase.lastTurn) || 0)) return true
        const next = { ...phase, lastTurn }
        if (typeof agent.setPhase === 'function') agent.setPhase(next)
        else agent.phase = next
        logger.debug?.(`[conversation-sync] realigned resident agent turn for ${sessionId} to ${lastTurn}`)
        return true
      }
      if (apply()) return
      if (typeof agent.whenIdle === 'function') {
        void Promise.resolve(agent.whenIdle()).then(() => { apply() }).catch(() => {})
      }
    } catch (error) {
      logger.debug?.(`[conversation-sync] could not realign the resident agent turn: ${error?.message ?? error}`)
    }
  }

  const appendSession = async (sessionId, records, startSeq) => {
    if (!records.length) return startSeq
    const live = sessionStore.get(sessionId)
    if (live) {
      // A resident session already knows its log, so the next turn comes from it.
      // The CURRENT log length is authoritative for the seq too: `state.dshSeqs`
      // only records the last import, while the user's own turns kept growing
      // the log (and the export leg does not touch that counter). Reusing the
      // stale value produced duplicate seqs and rejected the second follow-up
      // import with "append seq mismatch".
      const { eventCount: liveSeq, nextTurn } = await inspectDshLog({ persistence, sessions: sessionStore, sessionId })
      const liveEvents = buildEvents(records, { startSeq: liveSeq, startTurn: nextTurn, createId: randomUUID })
      if (!liveEvents.length) return liveSeq
      live.append(liveEvents.map(toLiveInput))
      await sessionStore.flush(live)
      // DSH's resident agent caches the last turn number at construction and
      // only advances it for turns it runs itself. Events appended by this
      // plugin are in the log but not in that cache, so the next user message
      // would reuse the turn numbers we just wrote and the UI would swallow
      // the imported replies. Advance the cache to the log's last turn now.
      realignResidentAgentTurn(sessionId, live, lastTurnOf(liveEvents))
      return liveSeq + liveEvents.length
    }
    // Derive the current length AND the next turn from the LOG, not from
    // stat().eventCount: the backend may report 0 for a session created in this
    // same run, and both a wrong seq ("append seq mismatch ... expected N") and a
    // reused turn ("turn/start does not open the expected turn") are rejected.
    const { eventCount: seq, nextTurn } = await inspectDshLog({ persistence, sessions: sessionStore, sessionId })
    const events = buildEvents(records, { startSeq: seq, startTurn: nextTurn, createId: randomUUID })
    if (!events.length) return seq
    const handle = await persistence.open(sessionId, 'write')
    try {
      await handle.append(events)
      await handle.flush()
    } finally {
      await handle.close()
    }
    return seq + events.length
  }

  const dshFacade = {
    getSeq: async sessionId => countDshEvents({ persistence, sessions: sessionStore, sessionId }),
    // DSH has no public truncate API for third-party plugins. Restore of the
    // DSH side is therefore reported for manual cleanup instead of editing
    // persistence files directly (which would risk corrupting the log).
  }

  // ------------------------------------------------------------- sync engine

  const syncIn = async (binding, state, transport) => {
    if (binding.kind === 'deepseekExport') {
      const stat = await transport.stat(binding.externalPath)
      if (!stat) throw new Error(`export file not found: ${binding.externalPath}`)
      if (state.externalSize === stat.size && state.externalMtimeMs === stat.mtimeMs && state.importedIds.length) return 0
      const bytes = await transport.read(binding.externalPath)
      const sessions = await parseDeepSeekExport(bytes, randomUUID)
      let imported = 0
      for (const session of sessions) {
        if (state.importedIds.includes(session.id)) continue
        if (!session.records.length) continue
        const created = await createSession(binding, state, session.records, session.title ?? binding.name)
        binding.dshSessionIds.push(created.id)
        state.dshSeqs[created.id] = created.lastSeq
        state.outSeqs ??= {}
        // A ZIP import can be re-exported like any other; without this the
        // first export would write back everything the import just read.
        state.outSeqs[created.id] = created.lastSeq
        state.importedIds.push(session.id)
        imported++
      }
      state.externalSize = stat.size
      state.externalMtimeMs = stat.mtimeMs
      if (imported) await bindingsTable.put(binding.id, binding)
      return imported
    }

    if (binding.kind === 'opencode') {
      const { readOpenCodeMessages } = await import('./lib/opencode.js')
      const sessionId = binding.externalSessionId ?? binding.externalPath
      const delta = await readOpenCodeMessages({ file: binding.dbPath ?? binding.externalPath, sessionId, fromSeq: state.cursor?.offset ?? 0 })
      if (!delta.records.length) {
        if (!binding.dshSessionIds.length) throw new Error(`OpenCode session ${sessionId} has no importable messages`)
        return 0
      }
      if (!binding.dshSessionIds.length) {
        const created = await createSession(binding, state, delta.records, undefined)
        binding.dshSessionIds.push(created.id)
        state.dshSeqs[created.id] = created.lastSeq
        state.outSeqs ??= {}
        state.outSeqs[created.id] = created.lastSeq
        await bindingsTable.put(binding.id, binding)
      } else {
        const id = binding.dshSessionIds[0]
        state.dshSeqs[id] = await appendSession(id, delta.records, state.dshSeqs[id] ?? 0)
        state.outSeqs ??= {}
        state.outSeqs[id] = Math.max(state.outSeqs[id] ?? 0, state.dshSeqs[id])
      }
      state.cursor = { offset: delta.cursor, pending: '' }
      try {
        const stat = await transport.stat(binding.dbPath ?? binding.externalPath)
        state.externalSize = stat?.size
        state.externalMtimeMs = stat?.mtimeMs
      } catch { /* comparison falls back to time/unknown */ }
      return delta.records.length
    }

    if (binding.kind === 'traeIde') {
      const { readTraeIdeMessages } = await import('./lib/trae-ide.js')
      const sessionId = binding.externalSessionId ?? binding.externalPath
      const dbPath = binding.dbPath ?? binding.externalPath
      const delta = await readTraeIdeMessages({
        transport, dbPath, cacheKey: `${binding.machineId}:${dbPath}`, sessionId,
        fromSeq: state.cursor?.offset ?? 0,
      })
      // Rows this plugin exported in the OUT leg of the same sync are echoes,
      // not new TRAE turns: skip them but still move the read cursor past them.
      const exported = new Set(state.traeExportedIds ?? [])
      const records = exported.size
        ? delta.records.filter(record => !exported.has(record.meta?.messageId))
        : delta.records
      state.traeExportedIds = []
      if (!records.length) {
        if (!binding.dshSessionIds.length) throw new Error(`TRAE IDE session ${sessionId} has no importable messages`)
        if (delta.cursor !== (state.cursor?.offset ?? 0)) state.cursor = { offset: delta.cursor, pending: '' }
        try {
          const stat = await transport.stat(dbPath)
          state.externalSize = stat?.size
          state.externalMtimeMs = stat?.mtimeMs
        } catch { /* comparison falls back to time/unknown */ }
        return 0
      }
      if (!binding.dshSessionIds.length) {
        const created = await createSession(binding, state, records, delta.title ?? binding.name)
        binding.dshSessionIds.push(created.id)
        state.dshSeqs[created.id] = created.lastSeq
        state.outSeqs ??= {}
        state.outSeqs[created.id] = created.lastSeq
        await bindingsTable.put(binding.id, binding)
      } else {
        const id = binding.dshSessionIds[0]
        state.dshSeqs[id] = await appendSession(id, records, state.dshSeqs[id] ?? 0)
        state.outSeqs ??= {}
        state.outSeqs[id] = Math.max(state.outSeqs[id] ?? 0, state.dshSeqs[id])
      }
      state.cursor = { offset: delta.cursor, pending: '' }
      try {
        const stat = await transport.stat(dbPath)
        state.externalSize = stat?.size
        state.externalMtimeMs = stat?.mtimeMs
      } catch { /* comparison falls back to time/unknown */ }
      return records.length
    }

    // A binding with no DSH session yet is importing a file FRESH, so the rows
    // our own export wrote into it must be read rather than skipped: they are
    // the opening rounds of a conversation that went out and came back. Once
    // the session exists the same rows are echoes and are dropped.
    const freshSession = !binding.dshSessionIds?.length
    const delta = await readJsonlDelta(transport, binding.externalPath, binding.kind, state.cursor, { freshSession })
    if (delta.absent) throw new Error(`source file not found: ${binding.externalPath}`)
    // A title written by an earlier export travels back with the conversation.
    const carried = delta.records.find(record => record.meta?.title)?.meta?.title
    if (!binding.dshSessionIds.length) {
      // An empty source used to materialize an empty DSH session: a session
      // title with no conversation in it, which looks like a successful import
      // and shows nothing. Refuse, and say why in terms the user can act on.
      if (!delta.records.length) {
        throw new Error(
          `${binding.externalPath} has no importable messages. ` +
          'Compacted or metadata-only rollouts carry no conversation text; pick a session that has messages.',
        )
      }
      const created = await createSession(binding, state, delta.records, carried)
      binding.dshSessionIds.push(created.id)
      state.dshSeqs[created.id] = created.lastSeq
      // These events CAME from the external file, so the export cursor must
      // start after them. On a "both" binding the export runs in this same
      // sync: without this it re-appended every freshly imported record and a
      // 6-record import produced 14 duplicate ordinals in the rollout.
      state.outSeqs ??= {}
      state.outSeqs[created.id] = created.lastSeq
      await bindingsTable.put(binding.id, binding)
    } else if (delta.records.length) {
      const sessionId = binding.dshSessionIds[0]
      state.dshSeqs[sessionId] = await appendSession(sessionId, delta.records, state.dshSeqs[sessionId] ?? 0)
      state.outSeqs ??= {}
      state.outSeqs[sessionId] = Math.max(state.outSeqs[sessionId] ?? 0, state.dshSeqs[sessionId])
    }
    state.cursor = delta.cursor
    const stat = await transport.stat(binding.externalPath)
    state.externalSize = stat?.size
    state.externalMtimeMs = stat?.mtimeMs
    return delta.records.length
  }

  // TRAE IDE export: DSH turns are appended to an EXISTING TRAE IDE session by
  // decrypting a snapshot, writing native rows with SQLite, re-encrypting with
  // the shared key and atomically replacing the store (lib/trae-ide.js). The
  // export refuses while TRAE is running, backs up database.db + WAL + SHM and
  // verifies the appended turns by re-reading.
  const syncOutTraeIde = async (binding, state, transport, _machine) => {
    const { appendTraeIdeTurns, turnsFromExchanges } = await import('./lib/trae-ide.js')
    const sessionId = binding.dshSessionIds?.[0]
    // An auto sync of a brand-new binding has nothing on the DSH side yet: the
    // OUT leg is a no-op and the IN leg creates the session from TRAE.
    if (!sessionId) return { written: 0, content: '' }
    const fromSeq = state.outSeqs?.[sessionId] ?? 0
    const exchanges = await readDshSessionExchanges({ persistence, sessions: sessionStore, sessionId, fromSeq, strict: true })
    const { turns, lastSeq } = turnsFromExchanges(exchanges)
    if (!turns.length) return { written: 0, content: '' }
    const dbPath = binding.dbPath ?? binding.externalPath
    const result = await appendTraeIdeTurns({
      transport, dbPath, cacheKey: `${binding.machineId}:${dbPath}`,
      sessionId: binding.externalSessionId ?? binding.externalPath,
      turns, backupDir: path.join(BACKUP_ROOT, 'trae-ide'),
    })
    state.outSeqs ??= {}
    state.outSeqs[sessionId] = Math.max(fromSeq, lastSeq + 1)
    state.traeExportedIds = [...new Set([...(state.traeExportedIds ?? []), ...result.addedMessageIds])]
    try {
      const stat = await transport.stat(dbPath)
      state.externalSize = stat?.size
      state.externalMtimeMs = stat?.mtimeMs
    } catch { /* comparison falls back to time/unknown */ }
    logger.info?.(`[conversation-sync] ${binding.name}: exported ${turns.length} turn(s) to TRAE IDE (backup ${result.backupDir})`)
    const written = exchanges.filter(exchange => (exchange.seq ?? 0) <= lastSeq).length
    return { written, content: '', expectedSize: result.encryptedBytes }
  }

  const syncOut = async (binding, state, transport, machine) => {
    if (binding.kind === 'deepseekExport') {
      throw new Error('DeepSeek export ZIP is read-only: choose direction "in" (import) for this source')
    }
    if (binding.kind === 'opencode') {
      throw new Error('OpenCode stores sessions in SQLite; importing only. Choose direction "in" for this source')
    }
    if (binding.kind === 'traeIde') {
      return await syncOutTraeIde(binding, state, transport, machine)
    }
    let written = 0
    let content = ''
    let title
    // Where the tool will actually read this conversation, asked of the tool.
    //
    // A Codex thread is not a file: `state_5.sqlite.threads.rollout_path` names
    // the rollout Codex reads, and Codex moves that pointer every time it
    // resumes — one measured thread id had five rollout files, four of them
    // abandoned. A binding that keeps its original path therefore appends to a
    // file nobody reads: the sync succeeds, the bytes are on disk, and the
    // conversation in the editor never changes. So the path is re-read here and
    // the binding follows it.
    //
    // Read-only and lock-free on purpose (`thread/read` takes no writer lock),
    // and skipped whenever the probe cannot answer: an offline machine must not
    // turn a working export into a failure.
    //
    // The probe spawns `codex app-server`, so it costs a second and a process.
    // It runs only for a codex binding, and only when the binding is actually
    // about to write (an unchanged binding returns before this in `syncBinding`).
    let codexProbe
    let codexExec
    let codexHome
    let codexThreadId
    /** Whether the tool confirmed it took the write; see the block after it. */
    let codexVisibility
    if (binding.kind === 'codex') {
      try {
        codexExec = shellExecForProbe(transport, { posix: machine?.kind === 'ssh' })
        codexHome = codexHomeOf(binding.externalPath, { posix: machine?.kind === 'ssh' })
        codexThreadId = threadIdOfPath(binding.externalPath)
        if (codexExec && codexHome && codexThreadId) {
          codexProbe = await queryCodexThread({ exec: codexExec, home: codexHome, threadId: codexThreadId })
          if (codexProbe.ok && codexProbe.path && codexProbe.path !== binding.externalPath) {
            note('info', `${binding.name}: Codex moved this conversation to ${path.posix.basename(codexProbe.path)}; following it`)
            binding.externalPath = codexProbe.path
            await bindingsTable.put(binding.id, binding)
          }
        }
      } catch (error) {
        logger.debug?.(`[conversation-sync] codex thread probe skipped: ${error?.message ?? error}`)
      }
    }
    // Whether the target file already exists decides whether a rollout header
    // (Codex `session_meta`) has to be written: appending a second one to a file
    // that already has one corrupts the session for the tool.
    const statBefore = await transport.stat(binding.externalPath)
    const hadContent = !!statBefore && Number(statBefore.size) > 0
    // Existing bytes are needed twice: to continue numbering a rollout and to
    // append without rewriting the whole file.
    const previous = statBefore ? (await transport.read(binding.externalPath)).toString('utf8') : ''
    /** Highest ordinal already on disk, so an append never reuses a number. */
    let ordinalOffset = maxOrdinal(previous)
    // Codex rows that the OFFICIAL backend rejects on replay, removed in place.
    //
    // A turn run on a third-party provider leaves a `reasoning` row whose
    // `encrypted_content` is a UUID-shaped placeholder and whose thinking is in
    // plaintext. Chatting on that provider works; continuing the same thread on
    // an official model answers 400 `array_above_max_length` forever, because
    // the whole history is replayed. Dropping those rows is the repair (measured
    // against the real binary and the real backend — the turn then completes),
    // and it is applied here rather than at import because the offending rows are
    // already in the file the tool reads.
    //
    // This never touches a row we wrote: our export emits no reasoning rows at
    // all, and every one of the 1324 rows found on the reporting machine lacked
    // our `dshSyncId` marker. The signature is also narrow by design — plaintext
    // content AND a placeholder/absent ciphertext — so a row carrying real
    // ciphertext is kept even when it also has content.
    let repaired = 0
    let sanitized = previous
    if (binding.kind === 'codex' && previous) {
      const result = stripUnverifiableReasoning(previous)
      if (result.dropped > 0) {
        sanitized = result.content
        repaired = result.dropped
        note('info', `${binding.name}: removed ${repaired} reasoning row(s) the official model cannot replay`)
        logger.info?.(`[conversation-sync] ${binding.name}: sanitized ${repaired} unreplayable reasoning row(s) in ${path.posix.basename(binding.externalPath)}`)
      }
    }
    // The same repair for the EARLIER segments of this thread.
    //
    // A Codex thread spans several rollout files and Codex replays all of them,
    // so a bad row in an old segment breaks official-model turns exactly as a
    // bad row in the current file would. Measured: the bound thread's five
    // segments had the single offending row in the OLDEST one, so fixing only
    // the current file looked successful and left the 400 in place.
    //
    // Runs after the current file's own repair so the count reported to the user
    // is one number, and only for codex bindings that are actually writing.
    if (binding.kind === 'codex' && previous) {
      try {
        const lineageExec = shellExecForProbe(transport, { posix: machine?.kind === 'ssh' })
        if (lineageExec && codexHome && codexThreadId) {
          const lineage = await repairThreadLineage({
            exec: lineageExec,
            home: codexHome,
            threadId: codexThreadId,
            transport,
            logger,
          })
          if (lineage.dropped > 0) {
            repaired += lineage.dropped
            note('info', `${binding.name}: removed ${lineage.dropped} reasoning row(s) from ${lineage.repaired.length} earlier segment(s) of this conversation`)
            logger.info?.(`[conversation-sync] ${binding.name}: lineage repaired ${lineage.dropped} row(s) across ${lineage.repaired.length}/${lineage.files} segment(s)`)
          }
        }
      } catch (error) {
        logger.debug?.(`[conversation-sync] lineage repair skipped: ${error?.message ?? error}`)
      }
    }
    // Gemini records the SHA-256 of the project root in every chat header.
    let projectHash
    if (binding.kind === 'gemini') {
      try {
        const hashInput = await readDshSessionCwd({ persistence, sessions: sessionStore, sessionId: binding.dshSessionIds[0] }) ?? SYNC_WORKSPACE_DIR
        projectHash = createHash('sha256').update(hashInput).digest('hex')
      } catch {
        projectHash = undefined
      }
    }
    // Antigravity's IDE reads its SQLite step store, not transcript.jsonl;
    // collect the new conversational turns so they can be appended there too.
    const antigravityEntries = []
    for (const sessionId of binding.dshSessionIds) {
      // A stale or mistyped session id used to read back as zero messages and
      // report a successful sync that wrote nothing. Fail with the reason.
      if (!(await dshSessionExists({ persistence, sessions: sessionStore, sessionId }))) {
        throw new Error(`DSH session ${sessionId} does not exist; re-select it on the left`)
      }
      // The title is part of the conversation, so it travels with the messages:
      // renamed in DSH, the next export carries the new name out.
      title ??= await readDshSessionTitle({ persistence, sessions: sessionStore, sessionId })
      // Claude Code lines carry `cwd` and Codex writes it into the rollout
      // header; without it the tool cannot reopen what we wrote.
      // The recorded cwd may not exist on the target machine (a DSH session
      // exported from this Mac to a Linux server carries a `/private/tmp` path),
      // so it is resolved against the destination before it is written.
      const cwd = await resolveExportCwd(
        transport,
        await readDshSessionCwd({ persistence, sessions: sessionStore, sessionId }) ?? SYNC_WORKSPACE_DIR,
      )
      // The export cursor is only meaningful while the file it counts into is
      // still there. A deleted or emptied rollout (the user removed it, a tool
      // rewrote it, a previous sync failed after truncating) used to leave the
      // cursor at the end, so every later sync reported success while writing
      // nothing and the conversation silently never came back.
      if (!hadContent) {
        state.outSeqs ??= {}
        state.outSeqs[sessionId] = 0
      }
      const fromSeq = state.outSeqs?.[sessionId] ?? 0
      // Native export: each tool must receive ITS OWN line shape. A Claude Code
      // file needs parentUuid chains and tool_use/tool_result blocks, a Codex
      // rollout needs session_meta + ordinals + function_call items. Rendering
      // one flat text line per message (what renderExternalLine does) makes the
      // tool open a broken transcript, so ask for exchanges and use the native
      // writer. Other stores keep their adapter renderer.
      const exchanges = await readDshSessionExchanges({ persistence, sessions: sessionStore, sessionId, fromSeq, strict: true })
      const usable = exchanges.filter(exchange => (exchange.role === 'tool' ? !!exchange.callId : !!String(exchange.text ?? '').trim() || (exchange.calls?.length ?? 0) > 0))
      if (binding.kind === 'antigravity') {
        for (const exchange of usable) {
          if (exchange.role !== 'user' && exchange.role !== 'assistant') continue
          if (!String(exchange.text ?? '').trim()) continue
          antigravityEntries.push({ role: exchange.role, text: exchange.text, time: exchange.time })
        }
      }
      content += renderSessionLines(binding.kind, usable, {
        sessionId,
        title,
        cwd,
        // Codex keys a thread by the UUID in the rollout FILE NAME, so the
        // header must carry that same id or the row is never backfilled and
        // `thread/resume` answers "no rollout found". Derived here rather than
        // stored so an existing binding picks the fix up on its next sync.
        externalId: canonicalUuidFromPath(binding.externalPath),
        // Codex/TRAE rollouts open with one session_meta row; a second export
        // into the same file must not add another one.
        withHeader: !hadContent && !content,
        ordinalOffset,
        projectHash,
        // Gemini stores the conversation as a full `$set` snapshot, so it needs
        // the bytes already on disk to rebuild the list it is about to replace.
        previous: `${previous}${content}`,
      })
      // Keep the running numbering across several bound sessions in one file.
      ordinalOffset = maxOrdinal(content) || ordinalOffset
      if (exchanges.length) {
        state.outSeqs ??= {}
        // Stored EXCLUSIVE (last seq + 1). readDshSessionMessages treats fromSeq
        // as an inclusive start, so recording the last seq itself re-exported
        // that one message on every subsequent sync - a "both" binding grew the
        // file by one duplicate line each time it ran.
        state.outSeqs[sessionId] = Math.max(fromSeq, ...exchanges.map(exchange => exchange.seq + 1))
      }
      written += usable.length
    }
    if (!content && repaired === 0) {
      if (binding.kind === 'antigravity') {
        const dbResult = await appendAntigravitySteps({ transport, externalPath: binding.externalPath, entries: [] })
        if (dbResult?.repaired) {
          note('info', `${binding.name}: repaired ${dbResult.repaired} Antigravity step(s)`)
          return { written: 0, repaired: dbResult.repaired }
        }
      }
      return { written: 0 }
    }
    if (!statBefore) await transport.mkdir(dirOf(machine, binding.externalPath))
    // `sanitized` is `previous` unless unreplayable rows were removed, so an
    // ordinary sync still appends to the bytes on disk without rewriting them.
    const next = sanitized + content
    await transport.write(binding.externalPath, next)
    // The transcript is only Antigravity's display mirror: the IDE lists and
    // opens conversations from its SQLite step store. Append the new turns
    // there as well, otherwise the sync reports success while the IDE shows
    // nothing new (or, with an invalid row, refuses to load the conversation).
    if (binding.kind === 'antigravity' && antigravityEntries.length) {
      const dbResult = await appendAntigravitySteps({ transport, externalPath: binding.externalPath, entries: antigravityEntries })
      if (dbResult?.missing) {
        note('warn', `${binding.name}: Antigravity conversation database was not found; new turns were written to transcript.jsonl only`)
      } else if (dbResult?.written) {
        logger.info?.(`[conversation-sync] ${binding.name}: appended ${dbResult.written} step(s) to the Antigravity conversation database`)
      }
    }
    // Codex does not list rollout files: its picker queries `state_5.sqlite`
    // and needs both a `threads` row and a turn projection before a conversation
    // is visible AND openable. A rollout dropped into `sessions/` therefore
    // stays invisible until something resumes it, and only `thread/resume`
    // writes the projection. Without this, an export "succeeds" and the user
    // sees nothing in the tool — the exact complaint this fixes.
    if (binding.kind === 'codex') {
      const posix = machine?.kind === 'ssh'
      const backfill = await triggerCodexBackfill({
        exec: shellExecFor(transport, { posix }),
        rolloutPath: binding.externalPath,
        posix,
        logger,
      })
      if (backfill.locked) {
        note('warn', `${binding.name}: Codex 已在另一个应用/窗口打开这个会话；为避免 "This is open in another app" 冲突，已跳过刷新（文件本身已更新，关掉那边后重新同步即可）`)
      }
      // Ask the tool whether the conversation it will show actually grew.
      //
      // This is the second half of the reported bug: the sync reported success
      // (the bytes were on disk) while the editor showed the same conversation
      // as before, so the user had no way to tell a working export from a
      // silently ignored one. A probe before the write and after it answers the
      // only question that matters — "did the tool take it?" — and a "no" is
      // returned as a WARNING on this result, not swallowed.
      //
      // It is deliberately not an error. The bytes are correctly written, the
      // file is valid, and Codex may well ingest them the next time the user
      // opens that conversation; failing the sync would roll back a write that
      // is not wrong. But it must be SAID, which is what was missing.
      //
      // Cost control: only when this run actually appended something. A probe
      // on a no-op sync would spawn the binary for nothing.
      // A thread held by another app-server was left untouched on purpose;
      // probing it again would only repeat the same "not visible yet" noise.
      if (codexExec && codexHome && codexThreadId && written > 0 && !backfill.locked) {
        try {
          const after = await queryCodexThread({ exec: codexExec, home: codexHome, threadId: codexThreadId })
          const visibility = describeVisibility({ before: codexProbe, after })
          if (!visibility.visible) {
            // The distinction matters to the reader: a thread the tool does not
            // know at all needs a different action from one it knows but has
            // not re-read.
            codexVisibility = {
              visible: false,
              turns: visibility.turns,
              items: visibility.items,
              reason: visibility.reason,
              note: after?.ok
                ? 'Codex has not picked up these messages yet. It re-reads a conversation when the conversation is opened or a new turn is run in it; the file itself is correct.'
                : `Codex could not confirm the write (${after?.reason ?? 'no answer'}). The file is correct on disk.`,
            }
            note('info', `${binding.name}: ${codexVisibility.note}`)
          } else {
            codexVisibility = { visible: true, turns: visibility.turns, items: visibility.items }
          }
        } catch (error) {
          logger.debug?.(`[conversation-sync] codex visibility check skipped: ${error?.message ?? error}`)
        }
      }
    }
    // Kimi lists a session from `state.json`, not from the wire log: without it
    // the directory exists but the CLI shows nothing. Written only when absent
    // so a re-sync never overwrites the title the user set in the tool.
    if (binding.kind === 'kimi') {
      const join = machine?.kind === 'ssh' ? path.posix.join : path.join
      // wire.jsonl lives at `<session>/agents/main/wire.jsonl`, so the session
      // directory (where state.json belongs) is two levels up from its dir.
      const statePath = join(dirOf(machine, binding.externalPath), '..', '..', 'state.json')
      try {
        const existing = await transport.stat(statePath)
        if (!existing) {
          const now = new Date().toISOString()
          await transport.write(statePath, JSON.stringify({
            createdAt: now,
            updatedAt: now,
            title: title || binding.name,
            isCustomTitle: false,
            lastPrompt: '',
            agents: { main: { homedir: dirOf(machine, binding.externalPath), type: 'main', parentAgentId: null } },
            custom: { archived: false, imported_from: 'dsh-conversation-sync' },
          }, null, 2))
        }
      } catch {
        // A missing state file is a listing problem, not a data problem.
      }
    }
    const stat = await transport.stat(binding.externalPath)
    state.externalSize = stat?.size
    state.externalMtimeMs = stat?.mtimeMs
    // Handed to verify(): the exact bytes the file must now end with, and its
    // size. A write that silently truncated or landed in the wrong file shows
    // up here instead of in the user's source file later.
    return {
      written,
      content,
      expectedSize: Buffer.byteLength(next, 'utf8'),
      // Absent unless this was a Codex write and the tool answered. Present but
      // `visible:false` means the bytes are right and the tool has not re-read
      // them — a warning the panel shows, not a failure that undoes the write.
      visibility: codexVisibility,
      // Rows removed because the official backend cannot replay them. Reported
      // so a repair is never silent: the user's file did change, and by exactly
      // this many lines.
      ...(repaired > 0 ? { repaired } : {}),
    }
  }

  const syncBinding = async (binding, forced = false, directionOverride) => {
    const state = getState(binding.id)
    const machine = machineById(binding.machineId)
    const configured = normalizeDirection(directionOverride ?? binding.direction)
    const context = {
      phase: 'sync',
      path: binding.externalPath,
      machine: machine ?? { id: binding.machineId, label: binding.machineId, kind: 'local' },
      transportKind: machine?.kind === 'ssh' ? 'ssh' : 'local',
      // Lets the diagnostics tell "our own data dir is not writable" apart from
      // "the conversation file's parent cannot be created" - same mkdir error,
      // completely different fix.
      dataRoot: ROOT,
    }
    let transport
    let rollback
    let snapshot
    let direction = configured
    let comparison
    beginOperation('sync', { kind: 'sync', bindingId: binding.id, bindingName: binding.name, phase: 'compare' })
    try {
      transport = await acquireTransport(machine, binding.keyRef)

      // NEWER: decide from the timestamps before writing anything. A binding
      // set to 'both' used to push DSH text over a source file the user had
      // edited a minute earlier; comparing first means the newer copy wins and
      // the older one is only ever appended to.
      comparison = await compareBindingSides(binding, state, transport)
      lastComparisons.set(binding.id, comparison)
      direction = resolveDirection(configured, comparison)

      // Import-only stores (OpenCode, DeepSeek export ZIP, TRAE IDE) have no
      // export leg. A pinned export is refused with a clear reason; auto /
      // newer / both only import when the source is the newer side.
      if (IMPORT_ONLY_KINDS.has(binding.kind)) {
        if (configured === 'out') {
          const error = `${binding.kind} is import-only; exporting is not supported`
          note('error', `${binding.name}: ${error}`)
          return { id: binding.id, error, direction: 'out', configured, comparison }
        }
        direction = configured === 'in' ? 'in' : (comparison.newer === 'external' ? 'in' : 'none')
      }

      // Nothing moved on either side, so there is nothing to write. Reporting a
      // sync here would rewrite a file that is already correct and make the
      // "did it change?" question unanswerable.
      if (direction === 'none') {
        // Even when neither side moved, an Antigravity conversation left with
        // malformed step rows by an older build would still refuse to load in
        // the IDE. Repair it in place now that the transport is open.
        if (binding.kind === 'antigravity') {
          try {
            const dbResult = await appendAntigravitySteps({ transport, externalPath: binding.externalPath, entries: [] })
            if (dbResult?.repaired) {
              note('info', `${binding.name}: repaired ${dbResult.repaired} Antigravity step(s) so the IDE can load the conversation`)
              logger.info?.(`[conversation-sync] ${binding.name}: repaired ${dbResult.repaired} Antigravity step(s)`)
              return { id: binding.id, imported: 0, written: 0, direction, configured, comparison, skipped: true, repaired: dbResult.repaired }
            }
          } catch (error) {
            logger.warn?.(`[conversation-sync] ${binding.name}: Antigravity repair skipped: ${error?.message ?? error}`)
          }
        }
        return { id: binding.id, imported: 0, written: 0, direction, configured, comparison, skipped: true }
      }

      // PRE-FLIGHT: read-only. A sync whose preconditions are already broken
      // must mutate nothing, so this runs before any backup or write.
      updateOperation('sync', { phase: 'preflight', direction })
      const ready = await preflight({
        direction,
        binding,
        transport,
        machine: machine ?? { id: binding.machineId, kind: 'local' },
        persistence,
        sessions: sessionStore,
        dshSessionId: binding.dshSessionIds[0],
        dataRoot: ROOT,
      })
      if (!ready.ok) {
        const failure = { ...ready.failure, conditions: ready.failure.conditions, checks: ready.checks }
        state.lastError = failure.reason
        state.lastFailure = failure
        await saveState(state)
        logger.warn?.(`[conversation-sync] ${binding.name}: ${failure.reason}`)
        return { id: binding.id, error: failure.reason, failure, direction, configured, comparison }
      }

      rollback = new SyncRollback({ logger, dshHome: DSH_HOME, sessions: sessionStore })
      // DB-backed sources (TRAE IDE, OpenCode) keep the real store in `dbPath`;
      // externalPath is the session selector there, not a file.
      const externalStorePath = (binding.kind === 'traeIde' || binding.kind === 'opencode')
        ? (binding.dbPath ?? binding.externalPath)
        : binding.externalPath
      // BACKUP: the external file and the DSH session directory, both verified
      // readable before the first byte is written.
      snapshot = await rollback.begin({
        bindingId: binding.id,
        direction,
        externalPath: externalStorePath,
        backupRoot: BACKUP_ROOT,
        externalTransport: transport,
        dshSessionId: binding.dshSessionIds[0],
        dshFacade,
      })

      updateOperation('sync', { phase: 'write', direction })
      let imported = 0
      let written = 0
      let outResult
      const sessionIdBefore = binding.dshSessionIds[0]
      const seqBefore = sessionIdBefore ? await dshFacade.getSeq(sessionIdBefore) : 0
      // OUT runs before IN on a two-sided sync. Exporting first advances the
      // export cursor past every DSH message that was waiting; importing first
      // would append the external tool's new messages to the DSH log and then
      // move the export cursor past them, silently skipping DSH follow-ups that
      // predated this sync. With OUT first each leg sees exactly its own new
      // records and repeated continuation on both sides converges.
      if (direction === 'out' || direction === 'both') {
        outResult = await syncOut(binding, state, transport, machine ?? { kind: 'local' })
        written = outResult.written
      }
      if (direction === 'in' || direction === 'both') imported = await syncIn(binding, state, transport)

      // VERIFY: read both sides back. A write that did not land as reported is
      // a failure - the user would otherwise see "synced" and no new messages.
      updateOperation('sync', { phase: 'verify', imported, written })
      const expected = {}
      if (outResult?.expectedSize !== undefined) expected.externalBytes = outResult.expectedSize
      if ((direction === 'in' || direction === 'both') && imported > 0) {
        // Read the messages back the way the export path does. `getSeq` is not
        // usable here: right after persistence.create() the backend's stat()
        // still reports zero events for the new session, so a seq comparison
        // fails a sync that actually worked (it did, in testing). What the user
        // cares about is whether the conversation is readable, so assert that.
        const targetId = binding.dshSessionIds[0]
        const messages = targetId
          ? await readDshSessionMessages({ persistence, sessions: sessionStore, sessionId: targetId, fromSeq: 0, strict: true })
          : []
        if (!messages.length) {
          const error = new Error(`the DSH session has no readable messages after importing ${imported} record(s)`)
          error.phase = 'verify'
          throw error
        }
        if (sessionIdBefore && seqBefore > 0) {
          const seqAfter = await dshFacade.getSeq(targetId)
          if (Number(seqAfter) <= seqBefore) {
            const error = new Error(`the DSH session did not grow (${seqBefore} -> ${seqAfter} events) after importing ${imported} record(s)`)
            error.phase = 'verify'
            throw error
          }
        }
      }
      await rollback.verify(snapshot, {
        direction,
        transport,
        externalPath: externalStorePath,
        expected,
        dshFacade,
        dshSessionId: binding.dshSessionIds[0],
      })

      await rollback.succeed(snapshot)
      // The undo record is only useful until the next successful sync replaces
      // it. Pruning here - after succeed(), never before verify() - means a
      // failed sync keeps its backup for the rollback that follows, and a
      // healthy loop cannot accumulate one copy per poll. Failures are silent
      // on purpose: a backup that cannot be deleted must not fail a sync that
      // already landed.
      void pruneBackups({
        backupRoot: BACKUP_ROOT,
        keep: settings.keepBackups,
        maxAgeMs: settings.backupMaxAgeDays * 24 * 60 * 60 * 1000,
      }).then(report => {
        if (report.removed.length) {
          logger.debug?.(`[conversation-sync] pruned ${report.removed.length} old backup(s), ${(report.bytes / 1048576).toFixed(1)} MB`)
        }
      }).catch(() => {})
      state.lastSyncAt = Date.now()
      // Record what each side looked like at this moment, so the next
      // comparison is an exact "did it change?" rather than a timestamp
      // guess. Without this a real edit made just after a sync is invisible.
      const targetForMark = binding.dshSessionIds[0]
      if (targetForMark) {
        try {
          const marked = await inspectDshLog({ persistence, sessions: sessionStore, sessionId: targetForMark })
          if (marked?.lastTime) state.dshTimeAtSync = marked.lastTime
          if (Number.isFinite(marked?.eventCount)) state.dshEventCountAtSync = marked.eventCount
        } catch { /* the mark is an optimisation, not a requirement */ }
      }
      state.lastError = undefined
      state.lastFailure = undefined
      // The Codex "synced but not yet visible" warning has to outlive the
      // request that produced it. It used to ride only on the sync response, so
      // a poll-driven sync (which the user never clicked) showed nothing at all
      // and the panel looked healthy while the editor showed an untouched
      // conversation. Recorded here, cleared by the next sync that the tool
      // confirms.
      state.lastVisibility = outResult?.visibility ?? undefined
      // Rows removed from the file; kept so the dialog can say the file changed
      // by exactly this many lines even after a reload.
      if (outResult?.repaired) state.lastRepaired = outResult.repaired
      else state.lastRepaired = undefined
      await saveState(state)
      dirty.delete(binding.id)
      // Both sides just moved, so the cached newer-side answer is stale by
      // construction — the next poll must re-read instead of reusing it.
      comparisonCache.delete(binding.id)
      // `visibility` rides along as a warning, not a failure: the write landed
      // and rolling it back would lose correct data. The panel renders it next
      // to the binding so "synced, but the tool has not re-read it yet" is
      // visible instead of the sync looking like it did nothing.
      return {
        id: binding.id,
        imported,
        written,
        direction,
        configured,
        comparison,
        ...(outResult?.visibility ? { visibility: outResult.visibility } : {}),
        // The file was changed for a reason beyond appending; say how much.
        ...(outResult?.repaired ? { repaired: outResult.repaired } : {}),
      }
    } catch (error) {
      const outcome = rollback
        ? await rollback.fail(snapshot, error, context, { externalTransport: transport })
        : { failure: diagnoseFailure(error, context), report: undefined }
      const backupPaths = [snapshot?.external?.backupPath, snapshot?.dsh?.backupPath].filter(Boolean)
      const failure = {
        ...outcome.failure,
        backupPaths,
        restored: outcome.report?.restored,
        cleanup: outcome.report?.errors ?? [],
      }
      state.lastError = failure.reason
      state.lastFailure = failure
      await saveState(state)
      comparisonCache.delete(binding.id)
      logger.warn?.(`[conversation-sync] ${binding.name}: ${failure.reason}`)
      return { id: binding.id, error: failure.reason, failure, direction, configured, comparison }
    } finally {
      endOperation('sync')
      await releaseTransport(transport)
    }
  }

  /**
   * Read both sides' modification times.
   *
   * Deliberately cheap and read-only: one stat over the existing transport plus
   * the newest event time from the DSH log. Any failure degrades to 'unknown',
   * which makes the caller keep its configured direction instead of guessing.
   */
  const compareBindingSides = async (binding, state, transport) => {
    let externalMtimeMs
    let externalSize
    try {
      // SQLite-backed sources (OpenCode, TRAE IDE) keep their store in
      // `dbPath`; `externalPath` may just be the session id.
      const stat = await transport.stat(binding.dbPath ?? binding.externalPath)
      externalMtimeMs = stat?.mtimeMs
      externalSize = stat?.size
    } catch {
      externalMtimeMs = undefined
      externalSize = undefined
    }
    let dshLastTime
    let dshEventCount
    const sessionId = binding.dshSessionIds?.[0]
    if (sessionId) {
      try {
        const inspected = await inspectDshLog({ persistence, sessions: sessionStore, sessionId })
        dshLastTime = inspected?.lastTime
        dshEventCount = inspected?.eventCount
      } catch {
        dshLastTime = undefined
        dshEventCount = undefined
      }
    }
    return compareSides({
      externalMtimeMs,
      externalSize,
      externalPrevMtimeMs: state.externalMtimeMs,
      externalPrevSize: state.externalSize,
      dshLastTime,
      dshTimeAtSync: state.dshTimeAtSync,
      dshEventCount,
      dshEventCountAtSync: state.dshEventCountAtSync,
      lastSyncAt: state.lastSyncAt,
      direction: binding.direction,
    })
  }

  // How long a per-binding newer-side answer is reused. The panel refreshes
  // bindings every few seconds; without this each refresh is a `stat` per
  // binding over SSH, i.e. an idle open panel would hammer every remote host
  // forever. Two seconds keeps the label live enough to feel immediate after a
  // sync while making a poll cost nothing.
  const COMPARISON_TTL_MS = 2000
  const comparisonCache = new Map()
  // Last known comparison per binding. Unlike comparisonCache (which only
  // serves requests within its 2s TTL and is deleted after every write), this
  // survives until the next status refresh so the panel can always render
  // which side is newer. Without it, any poll arriving after the TTL saw no
  // comparison and the "newer" column silently went blank.
  const lastComparisons = new Map()

  /**
   * The newer-side comparison for one binding, cached and de-duplicated.
   *
   * `force` is used right after a write, where a stale answer would point the
   * next sync in the wrong direction.
   */
  const comparisonFor = async (binding, force = false) => {
    const key = binding.id
    const cached = comparisonCache.get(key)
    if (!force && cached) {
      if (cached.pending) return cached.pending
      if (Date.now() - cached.at < COMPARISON_TTL_MS) return cached.value
    }
    const machine = machineById(binding.machineId)
    if (!machine) {
      const value = { newer: 'unknown', direction: 'both', reason: 'the machine is no longer known' }
      comparisonCache.set(key, { at: Date.now(), value })
      return value
    }
    const pending = withTransport(machine, binding.keyRef, transport =>
      compareBindingSides(binding, getState(binding.id), transport))
    // Store the promise itself: callers arriving while the stat is in flight
    // await the same round trip instead of starting another one.
    comparisonCache.set(key, { at: Date.now(), pending })
    try {
      const value = await pending
      comparisonCache.set(key, { at: Date.now(), value })
      lastComparisons.set(key, value)
      return value
    } catch (error) {
      comparisonCache.delete(key)
      throw error
    }
  }

  /**
   * Re-compare a set of bindings against their live sources and publish the
   * answer for the panel's "newer side" column.
   *
   * Three callers share this one implementation on purpose:
   *   - the periodic status timer (checked bindings, every bindingRefreshHours),
   *   - the panel's own "Refresh bindings" button (explicit, every binding),
   *   - the end of every sync (that binding once), so the column can never keep
   *     showing the state from before the write that just finished.
   *
   * Read-only by construction: it only stats both sides and compares. It never
   * writes, imports, exports or rolls anything back.
   */
  const refreshBindingsStatus = async bindings => {
    const comparisons = {}
    for (const binding of bindings) {
      if (disposed) break
      const operationId = `status-refresh:${binding.id}`
      beginOperation(operationId, {
        kind: 'status-refresh', bindingId: binding.id, bindingName: binding.name, phase: 'compare',
      })
      try {
        const value = await comparisonFor(binding, true)
        lastComparisons.set(binding.id, value)
        comparisons[binding.id] = value
      } catch (error) {
        const value = { newer: 'unknown', direction: 'both', reason: 'the machine could not be reached' }
        lastComparisons.set(binding.id, value)
        comparisons[binding.id] = value
        logger.warn?.(`[conversation-sync] status refresh ${binding.name}: ${error?.message ?? error}`)
      } finally {
        // A manual refresh or a post-sync refresh counts as "just checked", so
        // the periodic timer does not immediately repeat the same round trip.
        lastStatusRefresh.set(binding.id, Date.now())
        endOperation(operationId)
      }
      // Yield so a large manual refresh cannot starve the UI / agent loop.
      await new Promise(resolve => setImmediate(resolve))
    }
    return comparisons
  }

  const syncAll = async (forced = false, direction) => {
    const results = []
    for (const binding of allBindings()) {
      // `checked` is the per-row gate the panel shows: an unchecked binding is
      // parked, not deleted, and never syncs — not on a poll, and not on a bulk
      // "sync everything" either. Only pressing that row's own button syncs it
      // (that path calls syncBinding directly, not this function).
      if (binding.checked === false) continue
      if (!binding.enabled) continue
      // `forced` is always true here: the only caller is the manual sync RPC.
      // Background refresh never calls this function.
      if (forced) {
        // The direction has to be passed through: without it every binding falls
        // back to its own stored direction, so "sync out" from the UI silently
        // ran an import instead.
        results.push(await syncBinding(binding, forced, direction))
        // Yield between bindings so SSH polling cannot starve the UI/agent loop.
        await new Promise(resolve => setImmediate(resolve))
      }
    }
    return results
  }

  // -------------------------------------------------------------- discovery

  const scanMachineInto = async machine => {
    try {
      const result = await withTransport(machine, undefined, transport => scanMachine(machine, { transport }))
      return { machineId: machine.id, sessions: result.sessions, errors: result.errors }
    } catch (error) {
      const message = String(error?.message ?? error)
      const errors = [message]
      if (/no SSH private key|cannot read the SSH private key|credential/i.test(message)) {
        errors.push(
          `save the private-key PATH for this machine (credential ${refFor(machine)}), ` +
          `or add 'IdentityFile' for it in ~/.ssh/config`,
        )
      }
      return { machineId: machine.id, sessions: [], errors }
    }
  }

  /**
   * Scan every machine, a few at a time.
   *
   * One-at-a-time was a real problem: with twelve hosts, three of which are
   * unreachable, a scan spent over a minute in connect timeouts before the
   * panel learned anything about the reachable ones. Running four at once
   * bounds that, and an unreachable host now costs 8 seconds rather than 15.
   */
  const scanExternal = async force => {
    // A scan already in flight is awaited rather than reported as "no sessions":
    // returning the empty initial cache made the panel show every machine as
    // empty until the scan happened to finish.
    if (scanning) return activeScan ?? externalCache
    if (!force && Date.now() - externalCache.at < SCAN_TTL_MS) return externalCache
    // An explicit refresh really refreshes: the per-machine cache exists to keep
    // the timer from re-asking a slow host, not to ignore the button.
    if (force) for (const id of Object.keys(machineScans)) delete machineScans[id]
    scanning = true
    activeScan = (async () => {
      const preferences = await readPreferences()
      const wanted = machinesCache.machines.filter(machine => machineWanted(machine, preferences))
      const wantedIds = new Set(wanted.map(machine => machine.id))
      const byMachine = Object.fromEntries(Object.entries(externalCache.byMachine).filter(([id]) => wantedIds.has(id)))
      const errors = Object.fromEntries(Object.entries(externalCache.errors).filter(([id]) => wantedIds.has(id)))
      const started = Date.now()
      const machineLabel = machine => String(machine.label || machine.id || machine.kind || 'machine')
      beginOperation('scan', {
        kind: 'scan',
        machinesTotal: wanted.length,
        machinesDone: 0,
        current: [],
        machines: wanted.map(machineLabel),
        startedAt: started,
      })
      try {
        await mapLimit(wanted, SCAN_MACHINE_CONCURRENCY, async machine => {
          const label = machineLabel(machine)
          updateOperation('scan', { current: [...(operations.get('scan')?.current ?? []), label] })
          try {
            // A machine that answered recently is not asked again. Without this the
            // 30-second timer re-scanned a jump host that needs 70–106 seconds for
            // 81 sessions, so the scan never actually finished: every tick started
            // a fresh one and the host was under permanent load. The cache is per
            // machine, so a slow host no longer slows down the ones that are cheap.
            const known = machineScans[machine.id]
            if (known && started - known.at < MACHINE_TTL_MS) {
              byMachine[machine.id] = known.sessions
              if (known.errors.length) errors[machine.id] = known.errors
              else delete errors[machine.id]
              return
            }
            const result = await scanMachineInto(machine)
            if (!result) return
            machineScans[machine.id] = { at: Date.now(), sessions: result.sessions, errors: result.errors }
            byMachine[result.machineId] = result.sessions
            if (result.errors.length) errors[result.machineId] = result.errors
            else delete errors[result.machineId]
            // Publish partial results without touching `at`: `at` stays the
            // time the last scan FINISHED, so the hourly timer cannot mistake a
            // half-finished scan for a fresh one.
            externalCache = { ...externalCache, byMachine: { ...byMachine }, errors: { ...errors } }
          } finally {
            const operation = operations.get('scan')
            updateOperation('scan', {
              machinesDone: (operation?.machinesDone ?? 0) + 1,
              current: (operation?.current ?? []).filter(name => name !== label),
            })
          }
        })
        const finishedAt = Date.now()
        // External machines are done: this is the moment the scan finished for
        // the hourly timer and for the cache timestamp. The DSH listing is
        // local and independent; it must never hold this timestamp hostage.
        externalCache = { at: finishedAt, byMachine, errors, dsh: dshRows }
        void writeScanCache(SCAN_CACHE_FILE, externalCache, { logger })
          .then(written => { if (written) logger.debug?.('[conversation-sync] scan cache written') })
        const machineCount = wanted.length
        const sessionCount = Object.values(byMachine).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0)
        const errorCount = Object.values(errors).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0)
        note('info', `scanned ${machineCount} machine(s), ${sessionCount} external session(s)${errorCount ? `, ${errorCount} warning(s)` : ''}`)
        // Refresh the DSH listing too, in the background, but do not wait for it.
        void refreshDshListing()
        return externalCache
      } finally {
        endOperation('scan')
      }
    })()
    try {
      return await activeScan
    } finally {
      scanning = false
      activeScan = null
    }
  }

  /**
   * The same scan, started but not waited for.
   *
   * The `sessions` route used to `await` a cold scan, so the panel's very first
   * request blocked for 110 seconds and every later field (version, uptime,
   * bindings) waited behind it in the client's Promise.all. A caller that only
   * wants "whatever you have, and please refresh in the background" uses this
   * instead: the cache comes back immediately, and the panel fills in as
   * machines report through its 5-second poll.
   */
  const kickScan = force => {
    if (scanning) return
    if (!force && Date.now() - externalCache.at < SCAN_TTL_MS) return
    void scanExternal(force).catch(error => {
      logger.warn?.(`[conversation-sync] background scan failed: ${error?.message ?? error}`)
    })
  }

  // What key each machine will actually use, so the panel can show the path
  // instead of a bare "not configured". Falls back to IdentityFile and then to
  // the conventional ~/.ssh defaults, matching what the transport does.
  const keyPaths = async () => {
    const result = {}
    for (const machine of machinesCache.machines) {
      if (machine.kind !== 'ssh') continue
      try {
        result[machine.id] = (await previewKeyPath(machine, ctx.credentials)) ?? ''
      } catch {
        result[machine.id] = ''
      }
    }
    return result
  }

  // ---------------------------------------------------------------- startup

  await ctx.effect(async () => {
    storage = await ctx.storageDomain.open(domain)
    bindingsTable = storage.table('bindings')
    statesTable = storage.table('states')
    // Earlier TRAE IDE bindings used the database file as externalPath, so every
    // session in one database shared a path (selection keys and "已绑定" chips
    // collided in the panel). The external identity is now the TRAE session id,
    // like OpenCode; migrate old pairs so existing bindings keep matching.
    try {
      for (const [, binding] of [...bindingsTable.entries()]) {
        if (binding?.kind === 'traeIde' && binding.externalSessionId && binding.externalPath !== binding.externalSessionId) {
          await bindingsTable.put(binding.id, { ...binding, externalPath: binding.externalSessionId })
        }
      }
    } catch (error) {
      logger.warn?.(`[conversation-sync] TRAE IDE binding migration failed: ${String(error?.message ?? error)}`)
    }
    await refreshMachines()
    // Sessions imported by versions that made one workspace per machine live
    // under those old directories. Move them into the single sync workspace so
    // the user's storage is one folder, as asked - and so the old workspaces can
    // be emptied. Runs before the first scan, is idempotent, and never throws.
    try {
      const migration = await migrateIntoSyncWorkspace({
        dshHome: DSH_HOME,
        ownedRoot: WORKSPACE_ROOT,
        syncDir: SYNC_WORKSPACE_DIR,
        logger,
      })
      if (migration.moved.length) {
        logger.info?.(`[conversation-sync] moved ${migration.moved.length} imported session(s) into ${SYNC_WORKSPACE_DIR}`)
        // Moving the files is not enough: a session only appears in a workspace
        // whose record lists it, so an un-attached migration would leave the
        // session on disk and invisible in the UI. Attach each one now.
        try {
          await localTransport.mkdir(SYNC_WORKSPACE_DIR)
          const ws = await workspaces.create(SYNC_WORKSPACE_DIR, SYNC_WORKSPACE_TITLE)
          for (const item of migration.moved) {
            try {
              await ws.attachSession(item.sessionId)
            } catch (error) {
              logger.warn?.(`[conversation-sync] could not attach migrated session ${item.sessionId}: ${String(error?.message ?? error)}`)
            }
          }
        } catch (error) {
          logger.warn?.(`[conversation-sync] could not register the sync workspace: ${String(error?.message ?? error)}`)
        }
      }
      for (const failure of migration.errors) {
        logger.warn?.(`[conversation-sync] could not move session ${failure.sessionId}: ${failure.error}`)
      }
    } catch (error) {
      logger.warn?.(`[conversation-sync] session migration failed: ${String(error?.message ?? error)}`)
    }
    // Installed means running: kick background refreshes on startup whether or
    // not a previous cache exists and whether or not the panel was ever opened.
    // The machine scan and the DSH listing are independent and run in parallel.
    kickScan(true)
    void refreshDshListing()
    // Versions before this one had no ceiling at all, so an existing install can
    // already hold thousands of copies from a fast poll loop. Clean once at
    // startup so the first thing the user sees is the reclaimed disk, not the
    // result of waiting for the next sync.
    void pruneBackups({
      backupRoot: BACKUP_ROOT,
      keep: settings.keepBackups,
      maxAgeMs: settings.backupMaxAgeDays * 24 * 60 * 60 * 1000,
    }).then(report => {
      if (report.removed.length) {
        logger.info?.(`[conversation-sync] pruned ${report.removed.length} old backup(s), ${(report.bytes / 1048576).toFixed(1)} MB`)
      }
    }).catch(() => {})
    return async () => {
      disposed = true
      await Promise.allSettled([...activeTransports].map(releaseTransport))
      storage?.close?.()
    }
  }, 'conversation-sync/storage')

  await ctx.effect(() => {
    // Status refresh only. It compares the two sides and updates "which side is
    // newer" — it NEVER writes or imports. Syncing is exclusively a user
    // action (the Sync now button / sync RPC). The cadence is the independent
    // bindingRefreshHours preference (10 minutes .. 6 hours, default 1 hour).
    let stopped = false
    const tick = async () => {
      if (stopped || refreshingStatuses || !bindingsTable) return
      refreshingStatuses = true
      try {
        const { bindingRefreshHours } = await readPreferences()
        const intervalMs = bindingRefreshHours > 0 ? bindingRefreshHours * 3600000 : Infinity
        if (!Number.isFinite(intervalMs)) return
        const now = Date.now()
        const due = allBindings().filter(binding => {
          if (binding.checked === false || !binding.enabled) return false
          const last = lastStatusRefresh.get(binding.id)
          return last === undefined || now - last >= intervalMs
        })
        if (due.length) await refreshBindingsStatus(due)
      } catch (error) {
        logger.warn?.(`[conversation-sync] status refresh: ${error?.message ?? error}`)
      } finally {
        refreshingStatuses = false
      }
    }
    // Plain Node timers: DSH 0.4 moved its Timer service to `std:timer` and
    // stopped activating plugins that inject the old `timer` key. No timer
    // service is needed for a self-contained periodic callback.
    const timer = setInterval(() => { void tick() }, settings.pollIntervalMs)
    timer.unref?.()
    void tick()
    return () => { stopped = true; clearInterval(timer) }
  }, 'conversation-sync/status-refresh')

  await ctx.effect(() => {
    // Check the persisted timestamp, not the lifetime of this host. A zero
    // interval disables all periodic network access, including after restart.
    let stopped = false
    const checkDue = async () => {
      const { scanRefreshHours } = await readPreferences()
      if (!stopped && scanRefreshHours > 0 && Date.now() - externalCache.at >= scanRefreshHours * 3600000) kickScan(true)
    }
    const check = () => { void checkDue().catch(error => logger.warn?.(String(error))) }
    const timer = setInterval(check, SCAN_INTERVAL_MS)
    timer.unref?.()
    check()
    return () => { stopped = true; clearInterval(timer) }
  }, 'conversation-sync/scan-timer')

  // ------------------------------------------------------------- HTTP routes

  const rpc = async request => {
    const body = await request.json().catch(() => ({}))
    const action = body?.action
    if (!bindingsTable && action !== 'status') return Response.json({ error: 'not ready' }, { status: 503 })

    switch (action) {
      case 'status':
        return Response.json({
          ready: !!bindingsTable,
          syncing: [...operations.values()].some(operation => operation.kind === 'sync'),
          scanning,
          bindings: bindingsTable ? allBindings().length : 0,
          // The info bar: which build is running, when it started, and what has
          // happened since. Without the version a stale host is invisible — the
          // client bundle reloads while the host keeps its old code.
          version: ownVersion,
          startedAt,
          activity: activity.slice(-20),
          // What is running right now, with enough detail for the top status
          // line (machine progress, DSH listing progress, binding being
          // compared or synced). Completed operations move to `activity`.
          progress: primaryOperation(),
          operations: [...operations.values()],
          dshListing: !!dshListing,
        })

      case 'machines':
        // Re-read ~/.ssh/config on demand: a host added to it should show up
        // without restarting DSH, and the panel refreshes this list every few
        // seconds anyway.
        if (body.refresh) await refreshMachines()
        return Response.json({ machines: machinesCache.machines, warnings: machinesCache.warnings, keys: await keyPaths() })

      case 'sessions': {
        // Two callers, two contracts. The panel polls with `wait:false` and must
        // never block: it paints whatever the cache holds and lets the 5-second
        // poll fill in each machine as the background scan reports it. The CLI
        // scenarios pass `force:true` and DO want the finished scan, because
        // they assert on its result immediately afterwards.
        //
        // Before this split the route always awaited a cold scan, so the panel's
        // first request took 110 seconds and its "loading" state outlived the
        // user's patience — the exact "still starting" symptom, on a host that
        // had been ready for over a minute.
        //
        // `force:true` keeps meaning "wait for a finished scan" so the existing
        // scenario calls are unchanged; the panel opts out explicitly with
        // `wait:false`, because a refresh button should start a scan and return,
        // not freeze the window until the slowest jump host answers.
        const wantsFinishedScan = body.wait === true || (body.force === true && body.wait !== false)
        const cache = wantsFinishedScan ? await scanExternal(!!body.force) : externalCache
        if (!wantsFinishedScan && body.force) {
          // The panel's own "Refresh sessions" button: start a real rescan of
          // every enabled machine AND re-read the DSH session list, but return
          // the cached snapshot immediately. Progress is reported through
          // `status.operations` and the 5-second poll fills the trees in.
          kickScan(true)
          void refreshDshListing()
        } else if (wantsFinishedScan) await refreshDshListing()
        else if (!dshListing && Date.now() - dshListAt > 30000) void refreshDshListing()
        const preferences = await readPreferences()
        // How old is what we just handed over? The panel needs this to say "last
        // scanned 3 hours ago" instead of pretending a cache restored from disk
        // is a live result. `restored` is cleared the moment a scan finishes, so
        // it can never be true alongside a fresh `at`.
        const cacheAge = describeCacheAge(cache.at)
        // Never read logs inside the request path: the background listing
        // publishes snapshot placeholders immediately and upgrades them as
        // changed logs are read, so the panel paints at once.
        const dsh = dshRows
        // The panel groups the DSH side by workspace, and a session cannot name
        // its profile (the header has no such field), so the workspace list is
        // the only honest first level. `sessionIds` comes back already filtered
        // by cwd equality inside the registry.
        let workspaceList = []
        try {
          workspaceList = (workspaces.list?.() ?? []).map(workspace => ({
            id: String(workspace.id ?? workspace.workspaceId ?? ''),
            path: workspaceDirectory(workspace),
            title: workspace.title,
            sessionIds: [...(workspace.sessionIds ?? [])],
          }))
        } catch (error) {
          logger.warn?.(`[conversation-sync] cannot list workspaces: ${error?.message ?? error}`)
        }
        return Response.json({
          dsh,
          external: cache.byMachine,
          errors: cache.errors,
          warnings: machinesCache.warnings,
          workspaces: workspaceList,
          at: cache.at,
          // What the panel needs to say "still looking" honestly instead of
          // "nothing here": a scan is running and this snapshot is partial.
          scanning,
          // Whether the numbers above came from disk (a previous run) or are
          // fresh, plus how old they are. Without this the panel cannot tell a
          // live answer from a restored one, and "the scan only happens while I
          // am looking" was exactly the complaint.
          restored: !!cache.restored,
          ageMs: cacheAge.ageMs,
          stale: cacheAge.stale,
          // Machines the cache has not reported on yet, so the right-hand tree
          // can show them as pending rather than as empty.
          pending: scanning ? wantedMachineIds(machinesCache.machines, preferences).filter(id => !(id in cache.byMachine)) : [],
          // Which machines are switched on, so the panel can render the switch
          // without a second round trip and stay honest about what it will scan.
          scanMachines: preferences.scanMachines,
          // The automatic refresh interval, in hours, so its control renders the
          // value that is actually in effect rather than a default it assumes.
          scanRefreshHours: preferences.scanRefreshHours,
        })
      }

      case 'bindings': {
        const list = allBindings()
        // Which side is newer, per binding, so the panel can say so before the
        // user presses anything. A failure here must not fail the listing: an
        // unreachable machine just reports no comparison.
        //
        // The panel polls this route, and each comparison costs one `stat` over
        // the binding's transport — on SSH that is a network round trip per
        // binding per poll. Results are therefore cached for COMPARISON_TTL_MS
        // and concurrent callers share one in-flight computation, so a poll
        // that arrives while an earlier one is still waiting on a slow host
        // does not stack a second round trip on top of it.
        const comparisons = {}
        await Promise.all(list.map(async binding => {
          const machine = machineById(binding.machineId)
          if (!machine) return
          try {
            if (body.cachedOnly) {
              const cached = comparisonCache.get(binding.id)?.value ?? lastComparisons.get(binding.id)
              if (cached) comparisons[binding.id] = cached
              else comparisons[binding.id] = await comparisonFor(binding)
            } else comparisons[binding.id] = await comparisonFor(binding)
          } catch {
            comparisons[binding.id] = { newer: 'unknown', direction: 'both', reason: 'the machine could not be reached' }
          }
        }))
        return Response.json({
          // A binding stored by an older build may still say 'both'; that was
          // the old "each side catches up" mode, which 'auto' now performs.
          bindings: list.map(binding => binding.direction === 'both' ? { ...binding, direction: 'auto' } : binding),
          states: [...statesTable.entries()].map(([, value]) => value),
          comparisons,
        })
      }

      case 'refreshBindings': {
        // The panel's own "Refresh bindings" button. Explicit and unconditional:
        // every binding (or the `ids` given) is re-compared now, bypassing the
        // 2-second cache. Status only — it never syncs, imports or exports.
        const ids = Array.isArray(body.ids) ? new Set(body.ids.map(String)) : null
        const targets = allBindings().filter(binding => !ids || ids.has(binding.id))
        const comparisons = await refreshBindingsStatus(targets)
        note('info', `refreshed status for ${targets.length} binding${targets.length === 1 ? '' : 's'}`)
        return Response.json({ comparisons, refreshed: targets.length })
      }

      case 'preferences':
        return Response.json({ preferences: await readPreferences() })

      case 'setPreferences': {
        const current = await readPreferences()
        // `scanMachines` is a map of machine id → boolean. A patch MERGES into
        // it rather than replacing it, because the panel sends one switch at a
        // time and a replace would silently switch every other host off.
        let scanMachines = current.scanMachines
        if (body.scanMachines && typeof body.scanMachines === 'object' && !Array.isArray(body.scanMachines)) {
          scanMachines = { ...current.scanMachines }
          for (const [id, value] of Object.entries(body.scanMachines)) {
            if (typeof value !== 'boolean') continue
            if (value) scanMachines[id] = true
            else delete scanMachines[id]
          }
        }
        const next = {
          sidebarEntry: body.sidebarEntry === undefined ? current.sidebarEntry : body.sidebarEntry !== false,
          settingsEntry: body.settingsEntry === undefined ? current.settingsEntry : body.settingsEntry !== false,
          scanMachines,
          // The automatic refresh interval. `0` is an explicit "never", so it is
          // accepted rather than treated as "unset and use the default"; any
          // other non-number is ignored so a stray value cannot silently turn
          // the rescan into a 30-second storm.
          scanRefreshHours: body.scanRefreshHours === undefined
            ? current.scanRefreshHours
            : normalizeRefreshHours(body.scanRefreshHours),
          bindingRefreshHours: body.bindingRefreshHours === undefined
            ? current.bindingRefreshHours
            : normalizeBindingRefreshHours(body.bindingRefreshHours),
          treeHeight: body.treeHeight === undefined
            ? current.treeHeight
            : normalizeTreeHeight(body.treeHeight),
          autoSyncDefaultApplied: current.autoSyncDefaultApplied,
        }
        await writePreferences(next)
        if (JSON.stringify(scanMachines) === JSON.stringify(current.scanMachines)) return Response.json({ preferences: next })
        // A switch the user just flicked must take effect now, not on the next
        // 30-second tick: drop the whole cache so the next poll rescans with the
        // new set instead of serving results for a host that was just turned off.
        externalCache = { at: 0, byMachine: {}, errors: {}, dsh: externalCache.dsh }
        for (const id of Object.keys(machineScans)) delete machineScans[id]
        // The empty cache must reach the disk too, or a restart would restore
        // the very results this switch was meant to discard.
        void writeScanCache(SCAN_CACHE_FILE, externalCache, { logger })
        void scanExternal(true)
        return Response.json({ preferences: next })
      }

      case 'setKey': {
        const machineId = String(body.machineId ?? '')
        const machine = machineById(machineId)
        if (!machine || machine.kind !== 'ssh') return Response.json({ error: 'unknown SSH machine' }, { status: 404 })
        const value = String(body.path ?? '')
        if (!value) return Response.json({ error: 'private-key path is required' }, { status: 400 })
        const ref = refFor(machine)
        // The credentials store brand-checks names and validates its whole file
        // on load, so writing an out-of-grammar name here does not fail the
        // call — it fails the NEXT launch of DSH. Refuse instead.
        if (!isValidKeyRef(ref)) {
          return Response.json({ error: `refusing to save under the invalid credential name "${ref}"` }, { status: 500 })
        }
        await ctx.credentials.set(ref, value)
        kickScan(true)
        return Response.json({ ok: true, ref: refFor(machine) })
      }

      case 'suggestPath': {
        // A brand-new external session needs a destination that does not exist
        // yet. Each tool keeps its rollouts somewhere specific, so the default
        // has to be derived from that tool's own layout - a generic "somewhere
        // in your home directory" default would not be discovered afterwards.
        const machineId = String(body.machineId ?? 'local')
        const kind = String(body.kind ?? 'jsonl')
        const machine = machineById(machineId)
        if (!machine) return Response.json({ error: 'unknown machine' }, { status: 404 })
        if (NO_NEW_SESSION_KINDS.has(kind)) {
          const detail = kind === 'traeIde'
            ? 'TRAE IDE sessions cannot be created from DSH; pick an existing TRAE IDE session from the list'
            : `${kind} sessions cannot be created from DSH; import only`
          return Response.json({ error: detail }, { status: 400 })
        }
        let home
        try {
          home = await withTransport(machine, undefined, transport => transport.home())
        } catch (error) {
          return Response.json({ error: `cannot resolve the home directory: ${error?.message ?? error}` }, { status: 502 })
        }
        // Each tool discovers rollouts by file NAME and by directory, not by
        // content alone: Claude Code lists `~/.claude/projects/<slug>/<uuid>.jsonl`
        // and parses the session id out of the file name, Codex lists
        // `~/.codex/sessions/<y>/<m>/<d>/rollout-<time>-<uuid>.jsonl`. Writing a
        // pretty name into a shared folder produced files no tool would open, so
        // ask lib/layout.js for the same rule the tool itself uses.
        const join = machine.kind === 'ssh' ? path.posix.join : path.join
        // A new session also needs a workspace to be "in": the DSH session's own
        // cwd is what Claude slugs into a project directory, so prefer it, and
        // fall back to the sync workspace when the caller has no session yet.
        let cwd = SYNC_WORKSPACE_DIR
        if (body.dshSessionId) {
          cwd = (await readDshSessionCwd({ persistence, sessions: sessionStore, sessionId: String(body.dshSessionId) })) ?? cwd
        }
        // Gemini names its per-project folder in `~/.gemini/projects.json`
        // (`{"projects": {"<abs root>": "<name>"}}`); when the project is already
        // registered, the session has to go under that same name or the CLI
        // never sees it. An unregistered project falls back to the SHA-256 name,
        // which is the other scheme the CLI itself writes.
        let slug
        if (kind === 'gemini') {
          try {
            const registryPath = join(home, '.gemini', 'projects.json')
            const registryStat = await transport.stat(registryPath)
            if (registryStat && Number(registryStat.size) > 0) {
              const registry = JSON.parse((await transport.read(registryPath)).toString('utf8'))
              slug = registry?.projects?.[cwd]
            }
          } catch {
            // No registry, or unreadable: the hash name is still valid.
          }
        }
        const target = suggestPath({ kind, home, cwd, now: Date.now(), uuid: canonicalUuid(), join, slug })
        return Response.json({ path: target.path, dir: target.dir, kind, sessionId: target.sessionId, ...(target.stateDir ? { stateDir: target.stateDir } : {}) })
      }

      case 'pair': {
        const raw = body.binding ?? {}
        const binding = bindingSchema.parse({
          ...raw,
          // A short, stable, human-quotable handle. The binding list shows it so
          // two bindings on the same session can be told apart without reading
          // paths; a UUID is 36 characters of noise in a table cell.
          id: raw.id || shortBindingId(),
          name: raw.name || raw.externalPath || 'Untitled binding',
        })
        if (binding.direction === 'both') binding.direction = 'auto'
        if (!binding.externalPath) return Response.json({ error: 'an external path is required' }, { status: 400 })
        // A TRAE IDE row is one session inside a SQLCipher database: the pair
        // must carry the database path and the TRAE session selector. Reject a
        // "new external session" row (or a bare .jsonl path) up front instead of
        // letting the sync discover there is no database there.
        if (binding.kind === 'traeIde' && (!binding.externalSessionId || !binding.dbPath)) {
          return Response.json({
            error: 'TRAE IDE sessions cannot be created from DSH; pick an existing TRAE IDE session from the list',
          }, { status: 400 })
        }
        if (!binding.dshSessionIds.length && binding.direction === 'out') {
          return Response.json({ error: 'select a DSH session on the left to export' }, { status: 400 })
        }
        await bindingsTable.put(binding.id, binding)
        const state = getState(binding.id)
        await saveState(state)
        const result = await syncBinding(binding, true)
        if (result?.error) note('error', `${binding.name}: ${result.error}`)
        else if (result?.skipped) note('info', `${binding.name}: nothing changed, skipped`)
        else note('ok', `${binding.name}: imported ${result?.imported ?? 0}, wrote ${result?.written ?? 0} (${result?.direction ?? 'in'})`)
        // A pairing that produced nothing is not a binding the user wants to
        // keep: leave it out of the list so a failed first sync does not add a
        // dead row that has to be removed by hand.
        if (result?.error && !getBinding(binding.id)?.dshSessionIds?.length) {
          await bindingsTable.delete(binding.id)
          await statesTable.delete(binding.id)
          dirty.delete(binding.id)
          return Response.json({ result })
        }
        // Pairing performs a first sync; refresh that binding's status once
        // afterwards so the "newer side" column reflects the post-sync world
        // instead of the comparison taken before the write.
        let comparisons = {}
        const kept = getBinding(binding.id)
        if (kept) {
          try { comparisons = await refreshBindingsStatus([kept]) } catch { /* a failed compare must not fail the pairing */ }
        }
        return Response.json({ binding: getBinding(binding.id), result, comparisons })
      }

      case 'setBinding': {
        const id = String(body.id ?? '')
        const binding = getBinding(id)
        if (!binding) return Response.json({ error: 'binding not found' }, { status: 404 })
        const next = { ...binding }
        if (body.checked !== undefined) next.checked = body.checked !== false
        if (body.autoSync !== undefined) next.autoSync = body.autoSync === true
        if (body.direction !== undefined) {
          const direction = normalizeDirection(body.direction)
          if (!DIRECTIONS.includes(direction)) {
            return Response.json({ error: `unknown direction: ${body.direction}` }, { status: 400 })
          }
          next.direction = direction
        }
        if (body.enabled !== undefined) next.enabled = body.enabled !== false
        await bindingsTable.put(id, next)
        if (next.checked === false) dirty.delete(id)
        return Response.json({ binding: getBinding(id) })
      }

      case 'setBindingAll': {
        // One round trip for the select-all switch. Doing it row by row would
        // leave the table half-updated if the user clicked twice quickly.
        const wanted = body.checked !== false
        const updated = []
        for (const binding of allBindings()) {
          if ((binding.checked !== false) === wanted) continue
          const next = { ...binding, checked: wanted }
          await bindingsTable.put(next.id, next)
          if (!wanted) dirty.delete(next.id)
          updated.push(next.id)
        }
        return Response.json({ updated, checked: wanted, bindings: allBindings() })
      }

      case 'unbind': {
        const id = String(body.id ?? '')
        const removed = getBinding(id)
        await bindingsTable.delete(id)
        await statesTable.delete(id)
        dirty.delete(id)
        note('info', `removed the binding for ${removed?.name ?? id}`)
        return Response.json({ ok: true })
      }

      case 'sync': {
        let results
        if (body.id) {
          const binding = getBinding(String(body.id))
          if (!binding) return Response.json({ error: 'binding not found' }, { status: 404 })
          const result = await syncBinding(binding, true, body.direction)
          if (result?.error) note('error', `${binding.name}: ${result.error}`)
          else if (result?.skipped) note('info', `${binding.name}: nothing changed, skipped`)
          else note('ok', `${binding.name}: imported ${result?.imported ?? 0}, wrote ${result?.written ?? 0} (${result?.direction ?? 'in'})`)
          results = [result]
        } else {
          results = await syncAll(true, body.direction)
          // One line for the batch rather than one per binding: a batch is a
          // single action from the user's point of view.
          const failed = results.filter(entry => entry?.error).length
          const imported = results.reduce((sum, entry) => sum + (entry?.imported ?? 0), 0)
          const written = results.reduce((sum, entry) => sum + (entry?.written ?? 0), 0)
          note(failed ? 'error' : 'ok',
            `synced ${results.length} binding(s): imported ${imported}, wrote ${written}${failed ? `, ${failed} failed` : ''}`)
        }
        // Every sync is followed by exactly one status refresh of the binding(s)
        // it touched — succeeded, skipped or failed — so the "newer side" column
        // shows what the two sides look like now, not before the attempt.
        // Status-only: this never writes and never starts another sync.
        let comparisons = {}
        try {
          const targets = results.map(entry => entry?.id).filter(Boolean).map(getBinding).filter(Boolean)
          if (targets.length) comparisons = await refreshBindingsStatus(targets)
        } catch (error) {
          logger.warn?.(`[conversation-sync] post-sync status refresh: ${error?.message ?? error}`)
        }
        return Response.json({ results, comparisons })
      }

      default:
        return Response.json({ error: `unknown action: ${action}` }, { status: 400 })
    }
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: '/api/conversation-sync/rpc',
    methods: ['POST'],
    requestBody: 'buffered',
    fetch: rpc,
  }), 'conversation-sync/http')
}
