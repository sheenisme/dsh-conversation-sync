[中文](README.zh-CN.md) · **English**

# dsh-conversation-sync

[![npm version](https://img.shields.io/npm/v/dsh-conversation-sync)](https://www.npmjs.com/package/dsh-conversation-sync)
[![downloads](https://img.shields.io/npm/dw/dsh-conversation-sync)](https://www.npmjs.com/package/dsh-conversation-sync)
[![downloads](https://img.shields.io/npm/dm/dsh-conversation-sync)](https://www.npmjs.com/package/dsh-conversation-sync)
[![license](https://img.shields.io/github/license/sheenisme/dsh-conversation-sync)](https://github.com/sheenisme/dsh-conversation-sync/blob/main/LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-7a3ef3)](https://github.com/topics/dsh-plugin)

Maintained by [@sheenisme](https://github.com/sheenisme) · [Homepage](https://github.com/sheenisme/dsh-conversation-sync) · [npm](https://www.npmjs.com/package/dsh-conversation-sync) · [Issue](https://github.com/sheenisme/dsh-conversation-sync/issues) · [中文](README.zh-CN.md)

![dsh-conversation-sync — conversations come and go, always in sync](docs/cover.png)

Import conversations into [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
from the tools you already use — and keep them in sync **both ways**, locally or
over SSH.

**Two headline features:**

1. **Real bidirectional sync.** New messages on either side propagate to the
   other. You choose the direction per pair of sessions: import, export, or
   either of the two-sided modes. Codex CLI, Claude Code and Antigravity are
   covered end-to-end with repeated follow-ups in both directions, and
   reasoning blocks and tool calls survive the round trip.
2. **Remote-SSH machines are first-class.** Sessions do not have to live on this
   machine. The plugin reads `~/.ssh/config` and treats the local machine, every
   SSH host, and every **jump host** as a source you can sync with.

## What's new in 1.2.0

- **Two refresh controls.** Session refresh sits above the two trees (12h
  default) and binding refresh sits under the bindings table (1h default); each
  has its own interval and its own manual button. After a sync completes, that
  binding's status is refreshed once automatically.
- **Richer format fidelity.** Reasoning blocks, tool calls and tool results are
  preserved across Codex CLI, Claude Code, Antigravity and OpenCode; Claude Code
  exports carry the CLI's mode headers and a real title record.
- **Multi-round two-way continuation.** `auto` is a two-way incremental sync:
  follow-ups made on both sides between two syncs all survive, verified
  end-to-end for Codex CLI, Claude Code and Antigravity.
- **CI covers six DSH releases** — the three newest stable and three newest dev
  releases.
- **Refreshed panel** with theme-token-based colours and complete English and
  Chinese copy.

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
   prefixed with its machine (`BAAI-Ascend · …`), because DSH requires a
   session's working directory to equal its workspace path; a per-machine folder
   would have to be its own workspace. Sessions imported by an older build that
   *did* create one workspace per machine are moved in on the next start.

## Supported sources

| Kind | Typical location |
| --- | --- |
| Claude Code | `~/.claude/projects/<slug>/<sessionId>.jsonl` |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` |
| WorkBuddy / CodeBuddy | `~/.workbuddy/projects/**`, `~/.workbuddy-ai/projects/**`, `~/.codebuddy/projects/**` |
| TRAE | `~/.trae/cli/**`, `~/.trae-cn/cli/**` |
| Antigravity | `~/.gemini/antigravity{,-cli,-ide}/brain/<uuid>/.system_generated/logs/transcript.jsonl` |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.jsonl` |
| Kimi Code | `~/.kimi-code/sessions/<workspace>/ses_<uuid>/agents/main/wire.jsonl` |
| OpenCode | `~/.local/share/opencode/opencode.db` (SQLite) |
| Generic JSONL | any JSONL file with `role` and `content`/`text` per line |
| DeepSeek export | web export ZIP (`export_format_version: 3`) |

OpenCode and the DeepSeek export are **import-only**: OpenCode keeps sessions in
a live SQLite database, and an export ZIP is a snapshot rather than a
conversation the tool can resume.

Each tool gets a different line shape, and syncing has to respect it: a Claude
Code file needs `parentUuid` chains and `tool_use`/`tool_result` blocks, a Codex
rollout needs `session_meta` plus ascending `ordinal` values, and a Gemini file
is a patch log whose `$set` lines replace the whole message list. Compressed
rollouts (`.jsonl.zst`) are read as-is — Codex packs older sessions in place.

Codex needs one extra step after an export: its editor picker lists sessions
from `state_5.sqlite` and never scans the rollout directory, and the "rescan"
listing does not fill that table — it is a one-shot migration that runs once per
install. So the plugin has Codex resume the thread (`thread/resume`), which
writes both the row the picker queries and the turn projection the transcript
pane reads, and confirms with the same listing the editor sends. The resume
names the target machine's own `model_provider`, because a row whose provider
is not the one that machine has active is listed as absent. Without this step
the conversation is on disk but not in the picker. The exact rules, per tool and
per field, are in [docs/FORMATS.md](docs/FORMATS.md).

### Antigravity: the transcript is only a mirror

Antigravity's IDE lists and opens a conversation from its SQLite step store
(`conversations/<id>.db`, plus `conversation_summaries.db` and
`agyhub_summaries_proto.pb`), not from `transcript.jsonl`. An export therefore
writes both: the transcript mirror keeps its monotonic `step_index`, and the
new user/model turns are appended to the database as protobuf `Step` rows using
the last real rows of the same kind as templates. Malformed user rows left by
older builds are repaired on the next sync.

### Refresh cadence

Two schedules are independent, and so are their controls — each has its own
interval and its own manual button in the panel:

- **Session refresh** (top of the panel, above the two session trees;
  `scanRefreshHours`, default **12h**): re-discovers machines and their
  sessions and re-reads the DSH session list. **Refresh sessions** rescans now.
  A scan also starts in the background as soon as the plugin loads, whether or
  not the panel was ever opened.
- **Binding refresh** (under the bindings table; `bindingRefreshHours`,
  default **1h**): re-compares both sides of every binding and updates the
  “newer side” column. **Refresh bindings** compares now. It is status only —
  it never syncs, and every sync automatically refreshes its binding once
  after it completes. Syncing itself is always a manual action.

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

388 unit tests cover the pure modules; CI additionally installs the packed plugin
into six real DSH releases — the three newest stable releases and the three
newest dev releases — and drives the actual RPC surface through seventeen
scenarios, including multi-round bidirectional continuation on Codex CLI,
Claude Code and Antigravity. See [docs/TECHNICAL.md](docs/TECHNICAL.md#testing)
for what each CI job proves and how to run the harness locally.

## License

[MIT](LICENSE) © 2026 sheenisme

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
