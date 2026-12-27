# Release history

Version-by-version notes for `dsh-conversation-sync`. Installation, the panel
tour, the sync rules and the safety notes live in the [README](../README.md).
中文版：[RELEASES.zh-CN.md](RELEASES.zh-CN.md).

## 1.3.0 — 2026-12-27

- **DSH 0.4 support (including 0.4.0-rc.1 and the 0.4.0 alpha line).** The
  supported engine range is now `>=0.2.2-rc.1 <0.5.0-0`. The plugin was
  exercised end to end (all 19 scenarios) on DSH 0.4.0-rc.1.
- **Timer service migration.** DSH 0.4 moved the Timer service from `timer` to
  `std:timer`, and a plugin still injecting `timer` no longer activates. The
  plugin no longer injects a timer service and uses its own unref'd
  `setInterval` timers (cleared on dispose) for the status-refresh and scan
  ticks, so the same build runs on old and new hosts.
- **Workspace environments.** DSH 0.4 moved a workspace's directory from
  `Workspace.path` into its default environment. The panel's workspace directory
  now comes from `workspaceRegistry.environments.mainDirectory(workspace.defaultEnvironmentId)`
  with a fallback to `workspace.path` on older hosts; the import scenario now
  asserts that the imported session is grouped under a workspace with a
  readable directory.
- CI keeps skipping upstream-broken DSH `0.3.0-rc.5` (missing npm tarball) and
  now also skips `0.4.0-alpha.1`, whose built-in `dsh-hmr` still injects `timer`
  while `cordis-plugin-timer` already provides `std:timer` (the stock web profile
  reports `hmr: pending`; fixed in 0.4.0-alpha.2). The dynamic matrix selects the
  newest usable stable releases — including `0.4.0-rc.1` — plus the newest dev line.

Verified with 402 unit tests and 19 scenarios on DSH 0.4.0-rc.1; CI covers the
six-version matrix.

## 1.2.7 — 2026-12-23

Test-and-CI release; no runtime code changed since 1.2.6.

- **License changed to MIT + NO CLAUDE License (MITNC-1.0).** The project moves
  from MIT to MITNC-1.0 — MIT-style terms for everyone except Anthropic, PBC
  and its affiliates (the complete exclusion is in [LICENSE](../LICENSE));
  `package.json` now uses `SEE LICENSE IN LICENSE`, README badges and asset docs
  were updated. The artwork licence notes are unchanged.
- **Repository hygiene.** Personal paths, project names and a real host name in
  docs, comments and tests were replaced with generic examples; test
  expectations were updated to match. No runtime code changed.
- **Three-round continuation coverage.** The `continuation` scenario now runs
  three rounds (was two) for Codex CLI, Claude Code, Antigravity, WorkBuddy,
  TRAE CLI and Kimi Code. Every round asserts exactly two imported records and
  two exported records (one user + assistant pair), and that both question and
  answer appear once in the tool's canonical rows.
- **New `traeideRounds` scenario.** TRAE IDE (SQLCipher database) now gets its
  own three-round bidirectional continuation: native-shaped TRAE-side turns are
  written into the encrypted fixture database, imported into DSH, then DSH's
  follow-up exports back with the same history_v2 + agent_run + finish shape.
  It checks text uniqueness, no DSH echo loop, exact row-count growth (+2 per
  written pair), rescan counts and repeat-sync no-ops.
- **CI matrix.** DSH `0.3.0-rc.5` is skipped as an upstream broken release: its
  `@deepseek-ai/dsh-client-ui-workspace@0.3.0-rc.5` npm tarball returns 404, so
  `npm install` cannot succeed. The matrix falls back to `0.3.0-rc.4 / rc.3 /
  rc.2` and the next three dev releases.
- README / TECHNICAL updated (19 scenarios, three rounds, TRAE IDE rounds).

Verified with 402 unit tests and 19 scenarios on six DSH releases (CI green).

## 1.2.6 — 2026-12-23

- **TRAE IDE: exported assistant replies now render.** The offline export also
  writes the `history_v2` user-input and assistant (`llm_default`) rows plus the
  `agent_run` linkage the IDE reads replies from, mirrors TRAE's complete
  `finish` plan item (`agent_id`, `agent_status`, a completed
  `tool_call_info.result`) and keeps the task `summary` column like native rows.
  Previously the exported user questions appeared in TRAE but the DSH answers
  were blank.
- **Each TRAE IDE session is its own row again.** Discovery now uses the TRAE
  session id as the row identity (`externalSessionId`/`path`), with `dbPath`
  naming the database file. Before, every session in one database shared the
  same path, so the panel duplicated rows, marked all of them as bound and made
  selection ambiguous. Existing bindings are migrated to the session id at
  startup; preflight, backup and verify use `dbPath` for the store.
- Verified on a copy of the current 62 MB TRAE CN database (3 sessions): import
  68 records, export into the `Artifact仓库优化建议` session (12 → 14 messages),
  rescan 14 and re-import 14. Unit tests and the `traeide` scenario cover the
  new finish shape and unique row paths.

## 1.2.5 — 2026-12-23

- **Fixed: "New session on this machine" was offered for tools that cannot create
  sessions.** Under the TRAE IDE group (and OpenCode / DeepSeek export) the row
  created a pair whose external path was a `.jsonl` export path, so syncing
  failed with `TRAE IDE database not found: …/exports/…jsonl` and a rollback
  message about the missing file. The row is now hidden for those tools, and
  the host refuses `suggestPath` for them and rejects a TRAE IDE pair that has
  no existing session selector + database path before any write or backup.
  Pick an **existing** TRAE IDE session on the right to export DSH turns into
  it (TRAE IDE cannot create a new IDE conversation from DSH).
- The `traeide` end-to-end scenario now also asserts both refusals.

Verified with 402 unit tests and 18 end-to-end scenarios on DSH 0.3.0-rc.4.

## 1.2.4 — 2026-12-18

- **TRAE IDE (international + China) is now a source.** TRAE's IDE stores each
  conversation in an encrypted SQLCipher database at
  `<appData>/Trae{ CN}/ModularData/ai-agent/database.db` (also `TRAE SOLO{ CN}`
  and the older `ai-chat` path), not in the `~/.trae/cli` rollouts that the
  existing TRAE CLI kind reads. A new `TRAE IDE` kind discovers those databases
  on local and SSH machines, decrypts a private snapshot (merging committed WAL
  frames) and imports `chat_session`, `chat_message` and
  `chat_message_general` / `chat_message_task` rows. User text, the assistant's
  `finish` summary and its reasoning are kept; older databases fall back to
  `history_v2`.
- **Guarded offline export back into the TRAE IDE database.** DSH follow-ups can
  be appended to an existing TRAE IDE session: the plugin refuses while TRAE is
  running, backs up `database.db` + `-wal` + `-shm`, writes native rows with
  SQLite into a decrypted snapshot, re-encrypts it with TRAE's shared key
  (AES-256-CBC + HMAC-SHA512, a new IV per page), atomically replaces the store
  and re-decrypts/re-reads it to verify. Any failure restores the backup. Export
  is offline only and only appends to existing sessions.
- **Docs and tests.** README, FORMATS and TECHNICAL (both languages) describe
  the new kind and the export guard. New unit tests cover page decryption,
  tampering, message mapping, re-encryption, process/sidecar guarding, backup
  retention and byte-for-byte restore; a new `traeide` end-to-end scenario
  scans, imports, exports to a second session and re-imports the result.

Verified with 402 unit tests and 18 end-to-end scenarios on DSH 0.3.0-rc.4.

## 1.2.3 — 2026-12-18

- **Session trees are shorter by default.** The two session/machine trees now
  start at 240px (down from the fixed 320px), and the panel's spacing is a
  little tighter, so more of the bindings area fits in a sidebar-sized window.
- **Drag to resize them, and the height is remembered.** A grip under the trees
  resizes both trees between 120px and 640px; releasing the mouse saves the
  height as the `treeHeight` preference and it is restored the next time the
  panel opens.

## 1.2.2 — 2026-12-18

- **Bigger, visible scrollbars; the panel scrolls in the sidebar.** The whole
  plugin page now scrolls vertically when opened from the sidebar icon (long
  binding lists are fully reachable), and the page, session/machine trees and
  bindings table use 12px, higher-contrast scrollbars instead of the host's
  barely visible 5px default.
- **Binding refresh moved to the top of the bindings area** and now offers five
  intervals: 10 minutes, 30 minutes, 1 hour, 3 hours and 6 hours (default 1h).
  Stored values snap to the nearest offered interval.
- **Newer overwrites older.** The duplicate "each side catches up" option is
  replaced by `newer`: compare the two sides and only propagate from the newer
  one (`in` when the source is newer, `out` when DSH is newer, nothing when in
  step). `auto` remains the default two-way incremental mode; stored legacy
  `both` bindings are treated as `auto`.
- **Continuation coverage for six tools.** The bidirectional, two-round
  continuation scenario now covers WorkBuddy, TRAE and Kimi Code in addition to
  Codex CLI, Claude Code and Antigravity.

Verified with 390 unit tests and 17 end-to-end scenarios on DSH 0.3.0-rc.4.

## 1.2.1 — 2026-12-18

A small follow-up to 1.2.0.

- **The plugin's detail page now shows the project README.** `meta.detail` in
  the locale files pointed at `docs/TECHNICAL.md` / `docs/TECHNICAL.zh-CN.md`,
  so Plugins → Conversation sync opened the technical document. Both locales
  now name `README.md` / `README.zh-CN.md`, matching the repository introduction
  in the UI's language.
- Removed the `.mailmap` added with 1.2.0; older commits keep their original
  author email.

## 1.2.0 — 2026-12-18

- **Two independent refresh controls.** Session refresh sits above the two
  session trees (12h default) and binding refresh sits under the bindings table
  (1h default); each has its own interval selector, manual button and in-flight
  state. *Refresh sessions* re-reads `~/.ssh/config`, rescans enabled machines
  and re-reads the DSH session list. *Refresh bindings* calls the status-only
  `refreshBindings` RPC and only updates the "newer side" column. After every
  sync (including a pairing's first sync) the touched binding is refreshed once
  automatically, so the column shows the post-sync state.
- **Richer format fidelity.** Reasoning blocks, tool calls and tool results are
  preserved across Codex CLI, Claude Code, Antigravity and OpenCode. Codex
  reasoning is attached to the assistant step it belongs to; Claude Code
  `isMeta` rows no longer open a new turn; OpenCode imports structured parts;
  Claude Code exports carry the CLI's `mode` / `permission-mode` headers and a
  `custom-title` record.
- **Two-way incremental `auto`.** When either side moved, both legs run as
  incremental appends — export first, then import — so follow-ups made on both
  sides between two syncs all survive. DSH growth is also detected by the log's
  event count, because an imported follow-up carries the transcript's older
  timestamp while DSH's seed metadata carries wall-clock time.
- **Multi-round continuation, verified.** The `continuation` CI scenario drives
  two rounds per tool (Codex CLI, Claude Code, Antigravity) in both directions:
  an external follow-up is imported, a repeat sync is a no-op, DSH grows, and
  that turn is exported in the tool's own native shape exactly once.
- **CI on six DSH releases.** The matrix resolves the 3 newest stable releases
  (final / rc) and the 3 newest dev releases (alpha / beta) from npm and runs
  the boot check and the full scenario suite on all six.
- **Panel polish.** Theme-token colours (light and dark), a header badge,
  status pills, focus rings, reduced-motion support, and complete English and
  Chinese copy.

Verified with 388 unit tests, 17 end-to-end scenarios on DSH 0.3.0-rc.4 and
boot checks on 0.3.0-rc.2, 0.3.0-rc.3, 0.3.0-rc.4, 0.2.3-alpha.3,
0.2.3-alpha.4 and 0.3.0-alpha.1.

## Earlier releases

| Version | Date | Highlights |
| --- | --- | --- |
| 1.0.32 | 2026-12-17 | Live turn alignment, Antigravity DB export, independent refresh cadences. |
| 1.0.31 | 2026-12-16 | Codex projection and archived bindings. |
| 1.0.30 | 2026-12-15 | 0.3.0-rc.2 is tested; a scan releases what it opens. |
| 1.0.29 | 2026-12-14 | A wedged mkdir froze CI for six hours; the walk is now shared. |
| 1.0.28 | 2026-12-14 | The 0.3 line is supported, and an import is announced. |
| 1.0.27 | 2026-12-11 | The official model works again, and a scan outlives the panel. |
| 1.0.26 | 2026-12-09 | A dropped link heals, and a projection opens the conversation. |
| 1.0.25 | 2026-12-08 | Backups are bounded. |
| 1.0.24 | 2026-12-08 | Rollback no longer forfeits DSH's write lease. |
| 1.0.23 | 2026-12-08 | The rollout header no longer pins a provider; a returning rollout keeps its opening rounds. |
| 1.0.22 | 2026-12-07 | Hosts are scanned because you asked; the Codex gate. |
| 1.0.21 | 2026-12-07 | The panel no longer waits for the slowest machine. |
| 1.0.20 | 2026-12-06 | Codex sessions the picker actually lists and opens. |
| 1.0.19 | 2026-11-29 | Exports the tools actually list; Gemini and Kimi; zstd. |
| 1.0.18 | 2026-11-28 | Native per-tool formats, size-independent scanning, plugin audit fixes. |
| 1.0.17 | 2026-11-28 | Clearer panel, format-aware titles, bilingual detail docs. |
| 1.0.16 | 2026-11-28 | Import into one workspace, refuse empty sources, fix the settings layout. |
| 1.0.15 | 2026-11-28 | Conversations, not the tool's bookkeeping. |
| 1.0.14 | 2026-11-28 | Recognisable conversations, four clear directions. |
| 1.0.11 | 2026-11-27 | The sidebar entry opens; conversations can be merged. |
| 1.0.7 | 2026-11-27 | Published to npm via Trusted Publishing. |
| 1.0.6 | 2026-11-27 | A saved SSH key can no longer stop DSH from starting. |
| 1.0.5 | 2026-11-26 | A remote scan that finishes, and lists what it finds. |
| 1.0.4 | 2026-11-26 | Remote machines work on a clean install. |
| 1.0.3 | 2026-11-26 | SSH keys work out of the box; imported sessions show up. |
| 1.0.2 | 2026-11-26 | MIT license, sharper README, acknowledgements. |
| 1.0.1 | 2026-11-26 | Eight tools, bidirectional sync, Remote-SSH. |

`v1.1.0` is an unpublished tag and was never on npm; its changes shipped in the
1.0.32 and 1.2.0 line.
