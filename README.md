[中文](README.zh-CN.md) · **English**

# dsh-conversation-sync

[![npm version](https://img.shields.io/npm/v/dsh-conversation-sync)](https://www.npmjs.com/package/dsh-conversation-sync)
[![downloads](https://img.shields.io/npm/dw/dsh-conversation-sync)](https://www.npmjs.com/package/dsh-conversation-sync)
[![downloads](https://img.shields.io/npm/dm/dsh-conversation-sync)](https://www.npmjs.com/package/dsh-conversation-sync)
[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-7a3ef3)](https://github.com/topics/dsh-plugin)

Maintained by [@sheenisme](https://github.com/sheenisme) · [Homepage](https://github.com/sheenisme/dsh-conversation-sync) · [npm](https://www.npmjs.com/package/dsh-conversation-sync) · [Issue](https://github.com/sheenisme/dsh-conversation-sync/issues) · [中文](README.zh-CN.md)

![dsh-conversation-sync — conversations come and go, always in sync](docs/cover.png)

Import conversations into [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
from the tools you already use — and keep them in sync **both ways**, locally or
over SSH.

**Two headline features:**

1. **Real bidirectional sync.** New messages on either side propagate to the
   other. You choose the direction per pair of sessions: import, export,
   two-way incremental, or newer-overwrites-older. Codex CLI, Claude Code,
   Antigravity, WorkBuddy, TRAE and Kimi Code are covered end-to-end with
   repeated follow-ups in both directions, and reasoning blocks and tool calls
   survive the round trip. The TRAE **IDE** (international and China builds)
   is covered too: its encrypted SQLCipher history is read directly, and DSH
   follow-ups can be exported back while TRAE is closed (guarded offline).
2. **Remote-SSH machines are first-class.** Sessions do not have to live on this
   machine. The plugin reads `~/.ssh/config` and treats the local machine, every
   SSH host, and every **jump host** as a source you can sync with.

Release notes for 1.2.0 and earlier versions: [docs/RELEASES.md](docs/RELEASES.md) · [中文](docs/RELEASES.zh-CN.md).

## Install

```bash
dsh plugin --profile <name> add dsh-conversation-sync
```

Or from the UI: **Plugins → Install bundle**. The bundle ships its own
`cordis.patch.yml`, so nothing in your profile manifest has to be edited by hand.

## Quick start

1. Open the panel: **Settings → Conversation sync**, the **sidebar icon**, or
   **Plugins → Conversation sync** — both entries can be switched off
   independently on the page itself.
2. The right side lists the local machine plus every host from `~/.ssh/config`,
   jump hosts included. **An SSH host is not scanned until you tick its
   `Scan` switch** — a config lists every host ever set up, and scanning them
   all is slow and shows conversations from machines you never asked about. The
   local machine is always scanned. For an SSH machine, also set the
   **private-key path** once; it is stored as a DSH credential, never as plugin
   config. Point it at the matching `.pub` file to authenticate through
   `ssh-agent`.
3. Select a session on **each** side — the left one is what gets written, the
   right one is the source or destination — then choose how they behave.
4. Every import lands in one `会话同步` workspace. A remote session's title is
   prefixed with its machine (`Lab-GPU · …`), because DSH requires a
   session's working directory to equal its workspace path; a per-machine folder
   would have to be its own workspace. Sessions imported by an older build that
   *did* create one workspace per machine are moved in on the next start.

## Supported sources

| Kind | Typical location |
| --- | --- |
| Claude Code | `~/.claude/projects/<slug>/<sessionId>.jsonl` |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` |
| WorkBuddy / CodeBuddy | `~/.workbuddy/projects/**`, `~/.workbuddy-ai/projects/**`, `~/.codebuddy/projects/**` |
| TRAE CLI | `~/.trae/cli/**`, `~/.trae-cn/cli/**` |
| TRAE IDE (international + China) | `<appData>/Trae{ CN}/ModularData/ai-agent/database.db` (older: `ai-chat`), also `TRAE SOLO{ CN}` |
| Antigravity | `~/.gemini/antigravity{,-cli,-ide}/brain/<uuid>/.system_generated/logs/transcript.jsonl` |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.jsonl` |
| Kimi Code | `~/.kimi-code/sessions/<workspace>/ses_<uuid>/agents/main/wire.jsonl` |
| OpenCode | `~/.local/share/opencode/opencode.db` (SQLite) |
| Generic JSONL | any JSONL file with `role` and `content`/`text` per line |
| DeepSeek export | web export ZIP (`export_format_version: 3`) |

OpenCode and the DeepSeek export are **import-only**: OpenCode keeps sessions in
a live SQLite database, and an export ZIP is a snapshot rather than a conversation
the tool can resume. TRAE IDE's database is SQLCipher-encrypted: the plugin
decrypts a private snapshot to read it, and can append DSH turns **offline** —
it refuses while TRAE is running, backs up the database first, re-encrypts and
atomically replaces it, then verifies the result by reading it back.

Each tool has its own on-disk format — line shapes, tool-call pairing, compressed
rollouts, title records, and how Codex and Antigravity make an exported
conversation visible in their own UI. Those per-tool rules live in
[docs/FORMATS.md](docs/FORMATS.md) and are not repeated here.

## Refresh cadence

Two schedules are independent, and so are their controls — each has its own
interval and its own manual button in the panel:

- **Session refresh** (top of the panel, above the two session trees;
  `scanRefreshHours`, default **12h**): re-discovers machines and their
  sessions and re-reads the DSH session list. **Refresh sessions** rescans now.
  A scan also starts in the background as soon as the plugin loads, whether or
  not the panel was ever opened.
- **Binding refresh** (at the top of the bindings area, above the bindings
  table; `bindingRefreshHours`, default **1h**): re-compares both sides of
  every binding and updates the “newer side” column. The interval select offers
  five choices — 10 minutes, 30 minutes, 1 hour, 3 hours and 6 hours.
  **Refresh bindings** compares now. It is status only — it never syncs, and
  every sync automatically refreshes its binding once after it completes.
  Syncing itself is always a manual action.

## Safety

Both directions go through the same three steps, so a sync either lands
completely or not at all:

1. **Pre-flight (read-only).** Data directory writable, source readable, target
   session present, direction known. A failed check refuses the sync *before*
   anything is touched, and names the check.
2. **Backup.** The external file and the DSH session's whole on-disk directory
   are copied aside, then read back — a backup that cannot be read aborts the
   sync.
3. **Verify, then roll back.** After writing, both sides are read again. A
   mismatch restores the previous state from the backups.

Backups are bounded. A successful sync prunes its own history down to the newest
`keepBackups` copies per session or file (default 10) and anything older than
`backupMaxAgeDays` (default 7). Without that ceiling a fast poll loop writes one
copy per sync forever — a real incident produced 11,596 copies and 393 MB in
under six hours. A failed sync keeps its backup for the rollback that follows,
and an entry the plugin cannot recognise is never deleted.

> **Warning — exporting modifies live files.** Export appends messages to the
> original tool's session files. Backups are taken before every write and
> restored on failure, but data loss is still possible. Leave the export
> direction off for sources you cannot afford to lose.

## Development

```bash
npm test        # unit tests, node:test, no network and no DSH needed
```

402 unit tests cover the pure modules; CI additionally installs the packed plugin
into six real DSH releases — the three newest stable releases and the three
newest dev releases — and drives the actual RPC surface through nineteen
scenarios, including three-round bidirectional continuation on Codex CLI,
Claude Code, Antigravity, WorkBuddy, TRAE and Kimi Code, a three-round TRAE IDE
(encrypted database) continuation, and scanning, importing and offline-exporting
the TRAE IDE database.
See [docs/TECHNICAL.md](docs/TECHNICAL.md#testing)
for what each CI job proves and how to run the harness locally.

## License

[MIT + NO CLAUDE License (MITNC-1.0)](LICENSE) © 2026 sheenisme

Permissive MIT-style terms for everyone except Anthropic, PBC and its affiliates (see [LICENSE](LICENSE) for the full exclusion).

## Acknowledgements

- **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)** (MIT) —
  the host. Its official `dsh-deepseek-chat-import` plugin and the session format
  packages were the reference for event shapes, the `tool/call` → `tool/result`
  lifecycle, and how a plugin registers a web route.
- **[dsh-remote](https://github.com/sheenisme/dsh-remote)** (MIT) — the model for
  the SSH layer: connection pooling, host-key fingerprinting, the key ordering
  that avoids tripping `MaxAuthTries`, and failure classification with actionable
  hints.
- **[dsh-chat-import](https://github.com/Nwflower/dsh-chat-import)** (MIT) — the
  reference for materializing sessions through `sessionPersistence`.
- **[DeepSeek Balance Whale Widget](https://github.com/meteornox/deepseek-balance-whale-widget)** —
  the little whale in the cover. Its `assets/` art is provided as-is (see
  [docs/ASSETS.md](docs/ASSETS.md)); this free, non-commercial project uses it
  unmodified, with credit, and will remove it on request.
- **[dsh-plugin-cc](https://github.com/cpj-dev/dsh-plugin-cc)** (MIT) — a clean
  example of a bundle's shape and of how to test a DSH plugin.
