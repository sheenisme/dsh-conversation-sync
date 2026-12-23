# Conversation formats, tool by tool

Every tool that records a conversation invents its own line shape. This plugin
reads six of them, and — where it is safe to write — writes each one back in the
same shape it came from.

The short version: a line we produce has to be a line the **tool** accepts, not
merely a line **we** can parse. That is what
[`lib/native.js`](../lib/native.js) is for, and the `native` CI scenario
exports a session and imports it back to prove the count survives.

- [Where the files live](#where-the-files-live)
- [The four questions each format answers](#the-four-questions-each-format-answers)
- [Claude Code](#claude-code)
- [Codex CLI](#codex-cli)
- [WorkBuddy / CodeBuddy](#workbuddy--codebuddy)
- [TRAE](#trae)
- [Antigravity](#antigravity)
- [Gemini CLI](#gemini-cli)
- [Kimi Code](#kimi-code)
- [OpenCode](#opencode)
- [Compressed rollouts](#compressed-rollouts)
- [Generic JSONL and DeepSeek export](#generic-jsonl-and-deepseek-export)
- [What a round trip guarantees](#what-a-round-trip-guarantees)
- [Adding a format](#adding-a-format)

## Where the files live

| Tool | Location | Shape |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/<slug>/<session>.jsonl` | one JSON object per line |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | one JSON object per line |
| Codex CLI (archived) | `~/.codex/archived_sessions` | same as above |
| WorkBuddy / CodeBuddy | `~/.workbuddy/projects`, `~/.workbuddy-ai/projects`, `~/.codebuddy/projects` | one JSON object per line |
| TRAE | `~/.trae/cli`, `~/.trae-cn/cli` | Codex-shaped rollout |
| Antigravity | `~/.gemini/antigravity{,-cli,-ide}/brain/<uuid>/.system_generated/logs/transcript.jsonl` | one JSON object per line |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.jsonl` | metadata line + `$set` patch lines |
| Kimi Code | `~/.kimi-code/sessions/<workspace>/ses_<uuid>/agents/main/wire.jsonl` | protocol log, one message per line |
| OpenCode | `~/.local/share/opencode/opencode.db` (SQLite) | tables, not lines |
| DeepSeek export | anywhere you saved the ZIP | ZIP of JSON |

Paths are resolved on the machine the file lives on, so an SSH host is scanned
with the same rules against *its* home directory, not this one.

## The four questions each format answers

For every format the reader has to work out four things, and the writer has to
reproduce them:

1. **Who spoke** — a `role` field, or a `source`/`type` pair, or the line type
   itself.
2. **Where the text is** — `content` blocks, a plain string, or a nested
   `message.content`.
3. **What a tool call is** — inline blocks on the assistant message, or separate
   rows joined by an id.
4. **What is noise** — injected preambles, replayed history, compaction markers,
   harness step logs. A silence here is a wrong title or a duplicated question,
   not a crash, which is why each format needs its own filter.

## Claude Code

**Read.** `type` is `user` or `assistant`; `message.role` repeats it. Content is
an array of blocks: `text`, `thinking`, `tool_use`, `tool_result`, `image`.

- An assistant line holds `tool_use` blocks **inside** `message.content`. Each
  has `id`, `name` and `input`.
- A tool result comes back as a line whose `type` is `user` and whose content is
  a `tool_result` block carrying `tool_use_id`. One line may hold **several**
  blocks when tools ran in parallel, so the parser returns an array.
- `parentUuid` chains the lines; the first line of a session has `null`. Side
  chains (`isSidechain`) are sub-agent chatter and are kept but not treated as
  the main turn.
- A line matching `dshSyncId` is our own write-back and is skipped, so a file we
  exported is never re-imported as new content.
- A user row with `isMeta: true` is host-injected material (context receipts,
  background command output, skill bodies), not a question. It never opens a
  turn and is skipped; the old behaviour opened a fresh DSH turn in the middle
  of a tool loop.
- `thinking` blocks become a separate `reasoning` value instead of being glued
  into the text as `[thinking] …`; a thinking-only step is no longer exported
  as if the monologue were the reply.

**Write.** On the first write two header lines (`mode`, `permission-mode`) are
emitted, matching real transcripts and not repeated on appends. Each exchange is
one chained line; when a title is known a `custom-title` record follows the
first user line (the carrier Claude Code reads on rename — `dshTitle` is our own
field and the CLI ignores it):

```
{"parentUuid":null,"isSidechain":false,"type":"user",
 "message":{"role":"user","content":[{"type":"text","text":"…"}]},
 "uuid":"…","timestamp":"…Z","cwd":"/work","sessionId":"…",
 "dshSyncId":"…","dshTitle":"…"}
```

An assistant line adds `message.model` and `stop_reason` (`tool_use` when it
called something, `end_turn` otherwise) plus the `tool_use` blocks, and a
`{type:'thinking', thinking, signature:''}` block ahead of the answer when
reasoning exists. Its results go out as a `type:"user"` line holding a
`tool_result` block — exactly how the CLI records them. `cwd` is required:
without it the CLI cannot reopen the file.

## Codex CLI

**Read.** Every line is `{timestamp, ordinal, type, payload}`. The first line is
`session_meta`. Conversation payloads are `response_item` rows:

- `message` — `{role, content:[{type:'input_text'|'output_text', text}]}`.
  `role:"developer"` carries the system prompt and is not a user turn.
- `reasoning` — `summary` is the readable part; `encrypted_content` is opaque
  and is ignored rather than stored as text. Codex writes a reasoning item
  BEFORE the assistant step it belongs to, so it is buffered and attached as a
  `{type:'reasoning'}` block to the next assistant-bearing step (including a
  tool-call-only step); it is no longer turned into an extra `[reasoning] …`
  assistant message.
- `function_call` / `custom_tool_call` — `call_id`, `name`, `arguments` (or
  `input`).
- `function_call_output` / `custom_tool_call_output` — same `call_id`, `output`.

Calls and outputs are separate rows joined by `call_id`; `id` is the message id
and must not be used as the join key. `event_msg` rows (`task_started`,
`thread_settings_applied`, `item_completed`) are UI events, not conversation.
A rollout that was compacted keeps only `session_meta`, an encrypted
`compaction` row and `thread_settings_applied` — three lines, no conversation.

**Getting listed.** A rollout file is not a session in the picker, and the
reason is not the file at all. The VSCode extension lists conversations from
`~/.codex/state_5.sqlite` and never scans `sessions/`. Dropping a perfect rollout
into `sessions/` therefore stays invisible until something creates a `threads`
row keyed by that rollout's id **and** a projection of its turns. Measured on
0.174.0-alpha.17 against one rollout with one user and one assistant message,
counting `thread_history_1.sqlite` after each call:

| Call | `threads` row | `thread_turns` / `thread_items` |
| --- | --- | --- |
| app-server start-up | no | 0 / 0 |
| `thread/list` (database-only, what the editor sends) | no | 0 / 0 |
| `thread/list` (scanning, no `useStateDbOnly`) | first run only | 0 / 0 |
| `thread/read {threadId}` | **yes** | 0 / 0 |
| `thread/resume {threadId, modelProvider}` | **yes** | **1 / 2** |

Two of those rows are traps. `thread/read` looks like the answer — it writes the
row, so the picker lists the thread — but it never writes the projection, and a
thread with a row and no projection **opens as an empty conversation**. The
scanning listing looks like the other answer and is worse: it derives a row on
its very first run, flips `backfill_state` to `complete`, and derives nothing
ever again, so an exporter that "triggers a rescan" rescues rollouts that
predate the upgrade and none that it writes itself.

Only `thread/resume` writes both. It is safe on a rollout this plugin just
wrote, because the writer lock it takes conflicts only with a thread the editor
already has open — and such a thread is already visible, so the refusal costs
nothing. The projection it writes is persistent: measured across two processes,
it is still there after the resuming one exits.

`resume` has one requirement `read` did not have: the call must name a
`modelProvider`, or it fails with `-32600 modelProviderNotConfigured`, and the
value has to be the **target machine's own** active provider — see the provider
row below. So the export reads `model_provider` out of the `config.toml` beside
the rollout it is writing into, passes it on the call, and falls back to
`openai` (Codex's own default) when the config is silent.

So the export resumes the thread. After writing the rollout the plugin finds the
Codex binary the UI actually runs (the extension's own copy, before `PATH`,
because a PATH install is often an older build with a different schema), pipes
`initialize` + `thread/resume` + the editor's own database-only `thread/list`
into `codex app-server` with `CODEX_HOME` set to the rollout's home, and takes
the listing as the receipt: the thread is in it or it is not. Codex derives
`title`, `preview`, `history_mode` and `cli_version` from the rollout on its
own. No SQLite write is needed, and none is attempted — the remote host may not
even have a `sqlite3` client.

**The header decides whether the conversation exists.** `session_meta` is not
decoration; three of its fields change behaviour, measured against codex-cli
0.173/0.174:

| Field | Value | What happens otherwise |
| --- | --- | --- |
| `payload.id`, `payload.session_id` | the UUID from the **file name** | `thread/resume` answers `no rollout found for thread id …`: Codex locates a rollout by its filename, not by the header |
| `payload.history_mode` | `"paginated"` | `"legacy"` (also the column default) or an absent key drops **every assistant message**; a bogus value drops the whole turn |
| `payload.model_provider` | **absent** | naming a provider the machine does not use makes `thread/resume` fail with `Cannot change this thread's model provider from \`openai\` to \`custom\` on resume` (code `-32600`). The file travels between machines with different configs, so the only correct value is none: Codex then uses the config of whoever opens it. **This is also the picker's one real filter** — see below |
| `payload.cwd`, `payload.runtime_workspace_roots` | the target machine's directory | a header without `cwd` is rejected with `thread-store internal error: … does not start with session metadata` (code `-32603`), which names the wrong field and sends you looking at the line shape |
| `payload.cli_version` | `"0.150.0-alpha.9"` | a version below the extension's `threadTimeline` gate (or the `0.0.0` sentinel) makes `canonicalVoiceHistory` false, and the thread opens with **no history at all** |

`source: "cli"` and `originator` are provenance only. `cli_version` is **not**:
the extension compares it against a per-feature version table
(`threadTimeline: "0.150.0-alpha.9"` in the 26.1201 build) before it will read a
paginated rollout, so an exporter that writes its own version string — the
obvious `0.0.0-dsh-conversation-sync` — produces a conversation that lists but
opens empty. The writer therefore claims the lowest version whose features it
actually emits, not the newest one it can name: claiming a higher version turns
on later features (turn lineage, tool-output retention, attachments) whose
records are not written, and that failure is silent. The title the picker shows
comes from the first user message, not from `dshTitle`.

**The picker's only filter is the provider.** The extension compares
`threads.model_provider` against the provider its own `config.toml` has active
and drops every row that does not match. Measured on one real rollout, changing
only that column: `custom` (the machine's active provider) → listed, 30 rows;
`openai` → absent, 29 rows; `codex-deepseek` (defined in `config.toml` but not
active) → absent; `nonexistent-xyz` → absent. Switching `config.toml` instead
moved the answer with it. Nothing else was ever the filter: `source`,
`originator`, `threadSource`, `name`, `gitInfo` and `project_id` were each
cleared or faked in turn without changing the result, and `creator_user_id`
does not appear anywhere in the extension bundle.

Two consequences for a writer:

- a rollout that pins `model_provider` in its header is hidden on every machine
  whose config differs, which is why the header must not carry one; and
- `thread/resume` writes the row's `model_provider` from its **call parameter**,
  not from the header, so the parameter is what decides visibility. Passing a
  provider the machine does not have active produces a row that exists and is
  still invisible.

The failure mode when the two disagree is worth knowing, because the row looks
correct: `header openai` + `resume openai` → `ok`, row `openai`, **absent** on a
`custom` machine; `header openai` + `resume custom` → `-32600`, row `custom`,
listed but unopenable; `header none` + `resume custom` → `ok`, row `custom`,
listed. Only the third case is right, and it is why the exporter clears a
legacy header pin before resuming: with the pin gone, the first case collapses
into the third.

**The list is fetched once.** The picker asks for conversations when the window
loads and on a few explicit actions; there is no timer, and `chatgpt.openSidebar`
only focuses the view. A conversation exported while VSCode is running therefore
does not appear until the window reloads. That is the extension's behaviour, not
something an exporter can push around — the plugin triggers Codex's backfill so
the row is ready, and the reload is the user's step.

**Each turn and each message needs its event.** A `response_item` message alone
produces no item — the transcript renders from `event_msg` events. The writer
emits, per turn:

- `event_msg`/`task_started` — this record is what *creates* the turn; without it
  the turn does not exist. It carries `turn_id`, `root_turn_id` and
  `turn_attribution`.
- `turn_context` — the cwd, approval policy and model Codex resumes with. Its
  shape is strictly deserialized: on 0.177.4 a context missing `model` /
  `permission_profile` logs `skipping unknown rollout line during projection …
  missing field`, and the older `collaboration_mode` form logs `missing field
  settings`. The writer emits the minimal accepted set (`model`, `effort`,
  `summary`, `multi_agent_version`, `realtime_active` and a managed
  `permission_profile` with a read-only root), verified in an isolated
  CODEX_HOME with four turns projected and zero skips.
- the user `response_item` message, then `event_msg`/`item_completed` with
  `item.type: "UserMessage"` and lowercase `text` blocks.
- per assistant block a `response_item` message, then `item_completed` with
  `item.type: "AgentMessage"`, capital-T `Text` blocks and a `phase`
  (`commentary` before a tool call, `final_answer` on the last one).
- `event_msg`/`task_complete` with `last_agent_message`.

`ordinal` must be unique and ascending across appends; a duplicate makes Codex
replay the same message twice, and a paginated rollout whose last record has no
`ordinal` cannot be resumed at all. `maxOrdinal` reads the highest one on disk
first, and a second export never adds a second `session_meta`.

**What does not render, and why.** Tool activity stays as `response_item`
`function_call`/`function_call_output` pairs. Codex derives its
`commandExecution`/`mcpToolCall` items from records it wrote itself, and a
synthesised `item_completed` of those types is silently dropped — verified by
writing `CommandExecution`, `FunctionCall`, `ToolCall`, `McpToolCall` and
`CustomToolCall` items and observing that every one vanished. `FileChange` and
`WebSearch` items *do* project, but the conversation text is what matters, so the
writer does not guess at tool-item shapes.

**The projection does not follow the rollout by itself.** Codex caches its
turn/item projection in `thread_history_1.sqlite` and only `thread/resume`
advances it. Measured on 0.177.4: after appending three turns to a rollout that
had one, `thread/turns/list` still answered with the old single turn until a
resume ran. The backfill therefore counts `task_started` records on disk and
compares them with the `rootTurnId` entries the probe returned — fewer means
resume. If another app-server already holds the thread, resume answers
`already has an active writer`; the script reports `locked` without touching the
file, and the panel warns instead of claiming success. A rollout that is
*rewritten* with new turn ids still needs that thread's projection rows cleared
before the resume.

**Write.** A rollout needs its header, and `ordinal` must keep increasing across
appends:

```
{"timestamp":"…","ordinal":1,"type":"session_meta","payload":{"id":"<uuid from the file name>","session_id":"<same>","cwd":"…","history_mode":"paginated","cwd":"…","runtime_workspace_roots":["…"],"originator":"dsh-conversation-sync", …}}
{"timestamp":"…","ordinal":2,"type":"event_msg","payload":{"type":"task_started","turn_id":"<uuid>","root_turn_id":"<uuid>", …}}
{"timestamp":"…","ordinal":3,"type":"turn_context","payload":{"turn_id":"<uuid>","root_turn_id":"<uuid>","cwd":"…", …}}
{"timestamp":"…","ordinal":4,"type":"response_item","payload":{"type":"message","id":"…","role":"user","content":[{"type":"input_text","text":"…"}]}}
{"timestamp":"…","ordinal":5,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"item-1","content":[{"type":"text","text":"…","text_elements":[]}]}, …}}
{"timestamp":"…","ordinal":6,"type":"response_item","payload":{"type":"message","id":"…","role":"assistant","content":[{"type":"output_text","text":"…"}]}}
{"timestamp":"…","ordinal":7,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"item-2","content":[{"type":"Text","text":"…"}],"phase":"final_answer"}, …}}
{"timestamp":"…","ordinal":8,"type":"event_msg","payload":{"type":"task_complete","turn_id":"<uuid>","last_agent_message":"…"}}
```

## WorkBuddy / CodeBuddy

**Read.** One flat object per line, and the type is the discriminator:

- `{type:'message', id, role:'user'|'assistant', content:[{type:'input_text'|'output_text', text}], timestamp}` —
  `timestamp` is **milliseconds**.
- `{type:'reasoning', rawContent}` — thinking, not a reply.
- `{type:'function_call', callId, name, arguments}` and
  `{type:'function_call_result', callId, status, output}` — joined by `callId`,
  **not** `id`: `id` is the model message and is shared by parallel calls.
- Rows flagged `skipRun`, `isMeta`, `isCompactInternal` or `isCompacted` are
  internal artifacts and are skipped.

**Write.** `message` rows plus `function_call` / `function_call_result` rows with
a numeric `timestamp` and a matching `callId`. Reasoning is not invented.

## TRAE

**Read.** TRAE's CLI writes Codex-shaped rollouts, with two twists:

- Real user input arrives as `{type:'event_msg', payload:{type:'user_message', message}}`.
  A `role:"user"` response item with the same words is the request echo, so the
  reader keeps the `event_msg` copy and drops the duplicate — including when the
  two land in different reads.
- `{type:'history_mutation', payload:{operation:'replace'}}` is replayed history.
  Importing it duplicates the whole session, so it is skipped.

Everything else falls through to the Codex parser.

**Write.** TRAE CLI uses the Codex writer.

**TRAE IDE — international `Trae` / `TRAE SOLO`, China `Trae CN` / `TRAE SOLO CN`.**
Conversations live in `ModularData/ai-agent/database.db` (older builds:
`ModularData/ai-chat/database.db`) under the app data directory
(`~/.config/<App>` on Linux, `~/Library/Application Support/<App>` on macOS,
`%APPDATA%\<App>` on Windows). The file is a SQLCipher 4 SQLite database
(AES-256-CBC pages, 4096-byte pages, 80-byte reserve = 16-byte IV + 64-byte
HMAC-SHA512) encrypted with TRAE's shared application key. `lib/trae-ide.js`
decrypts the pages into a private temporary snapshot, applies the committed
WAL frames, and reads `chat_session` + `project` for the list and
`chat_message` + `chat_message_general` (user text) / `chat_message_task`
(plan items: `reasoning_content` / `thought` as reasoning, the `finish` tool's
`params.summary` as the assistant reply) for the messages. Databases without
`chat_message` fall back to `history_v2.messages.raw_messages`. The
`memory/*.jsonl` files under `~/.trae-cn` are keyword summaries, not
conversations.

**TRAE IDE export is offline only.** The plugin refuses to write while TRAE is
using the database (a running process on SSH, or the SQLite `-wal`/`-shm`
sidecars locally), backs up `database.db` + `-wal` + `-shm` under its backup
root, appends native rows to `chat_message` / `chat_message_general` /
`chat_message_task` / `chat_turn` / `task` / `agent_run` / `history_v2`,
checkpoints into one plaintext SQLite image, re-encrypts it with the same
shared key (fresh IV + HMAC-SHA512 per page), atomically replaces
`database.db`, removes `-wal`/`-shm`, then decrypts and reads the appended
turns back before reporting success. On any failure the backup is restored.
The `history_v2` user-input and assistant (`llm_default`) rows carry the raw
messages the IDE reads replies from, and the `finish` plan item mirrors TRAE's
own shape (`agent_id`, `agent_status`, a completed `tool_call_info.result`); a
bare finish item showed a blank assistant reply in TRAE. Only existing TRAE IDE
sessions can receive new turns; the plugin does not create new TRAE sessions.
The row identity is the TRAE session id (`externalSessionId`); `dbPath` names
the SQLite file, like OpenCode.

## Antigravity

**Read.** A step log, not a message list: `{step_index, source, type, status,
created_at, content, thinking, model, tool_calls, tokens}`.

| source / type | Meaning | Kept |
| --- | --- | --- |
| `USER_EXPLICIT` / `USER_INPUT` | the user's turn | yes |
| `MODEL` / `PLANNER_RESPONSE` | the model's reply, `tool_calls` on it | yes |
| `MODEL` / `GENERIC` status `DONE` | result of the earliest unanswered call (no id, paired FIFO) | kept as tool result |
| `MODEL` / `GENERIC` status `RUNNING` | progress noise | no |
| `SYSTEM` / `SYSTEM_MESSAGE` | runtime notice | no |
| `SYSTEM` / `ERROR_MESSAGE` | failed step | kept as an `[error] …` assistant step |
| anything / `CHECKPOINT` | compaction marker | no |

`thinking` on a `PLANNER_RESPONSE` is read as `reasoning`; `content` is the
visible reply. `tool_calls[].args` (or `arguments`) often wraps each value in a
JSON-quoted string, which is unquoted one level before becoming tool arguments.
A `GENERIC` row with no unanswered call is a harness log and is dropped; a new
user turn clears pending calls left over from the previous one. The legacy
`SYSTEM` / `TOOL_RESULT` + `call_id` shape is still recognised so older exports
stay readable.

User text is wrapped in `<USER_REQUEST>…</USER_REQUEST>` with an
`<ADDITIONAL_METADATA>` block appended; both are stripped so the title and
preview show what the person actually typed. `created_at` is RFC3339.

**Write.** Ascending `step_index`, the same `source`/`type` pairs, user text
re-wrapped, `thinking` on the model step when reasoning exists, tool calls as
`tool_calls` (`{name, args}`) on the model step and tool output as a `SYSTEM` /
`TOOL_RESULT` step with `call_id` (readable by this plugin; real Antigravity
2.40's `GENERIC` / `DONE` shape is accepted on import as well).

**The transcript is only a display mirror.** Antigravity's IDE lists and opens a
conversation from its SQLite step store (`conversations/<id>.db`, plus
`conversation_summaries.db` and `agyhub_summaries_proto.pb`), not from
`transcript.jsonl`. An export therefore writes both: the transcript mirror keeps
its monotonic `step_index`, and the new user/model turns are appended to the
database as protobuf `Step` rows using the last real rows of the same kind as
templates. Malformed user rows left by older builds are repaired on the next
sync.

## Gemini CLI

**Read.** A Gemini session is not a list of messages, it is a **patch log**. The
first line is metadata —

```json
{"sessionId":"…","projectHash":"…","startTime":"…","lastUpdated":"…","kind":"main"}
```

— and every turn after it appends

```json
{"$set": {"messages": [ …the whole conversation so far… ], "lastUpdated": "…"}}
```

`$set` **replaces** the list: the loader clears its message array before
re-adding. That is why a 24-line file can hold one conversation twelve times
over, and why the reader de-duplicates by `role:id` across lines.

Inside `messages` there is no `role`. `type` is the discriminator: `user`,
`gemini`, and uninteresting `info`/`error`/`warning` records. Content is
`[{text}]`. A tool call rides on the message as

```json
{"id":"c1","name":"read_file","args":{"path":"a.js"},"status":"success","result":[{"text":"…"}]}
```

so the result is attached to the call, not to a later line. The reader expands
that into the assistant text plus one tool record per call, because DSH keeps
results as separate messages.

**Where the file goes.** Two names decide whether the CLI ever shows the chat,
and both are owned by the tool rather than by us:

- the directory is `~/.gemini/tmp/<project>/chats/`, where `<project>` is the
  name registered in `~/.gemini/projects.json`
  (`{"projects": {"/abs/root": "helios"}}`), or the SHA-256 of the project root
  when the project was never registered — both schemes exist on a real machine;
- `projectHash` in the first line is the SHA-256 of that same root
  (verified: `a8a15f0a67741e7b…` for `…/workspace/helios`).

The session id has to agree too: it is repeated in the file name and in
`sessionId`. A made-up project folder or a placeholder `projectHash` leaves a
file the CLI never lists.

**Write.** One metadata line, then a **single** `$set` carrying the complete
list: the loader applies it exactly like the incremental ones, and the file
stays linear instead of quadratic. On a second export the writer replays the
last `$set` from disk first, so appending never loses the earlier turns.

A tool result whose call is not in the conversation is dropped. Turning it into
a user message would fabricate a turn the person never took.

## Kimi Code

**Read.** `wire.jsonl` is a small protocol log: a `{"type":"metadata"}` header,
then one `{"type":"context.append_message","message":{…}}` per turn. Roles are
`user`, `assistant`, `tool`; reasoning is a `{type:'think'}` part of the same
message rather than its own row; a tool result is its own message carrying
`toolCallId`. The title lives in the sibling `state.json`, not in the log.

**Where the file goes.** `~/.kimi-code/sessions/<workspace>/ses_<uuid>/agents/main/wire.jsonl`,
where `<workspace>` is `wd_<project>_<sha256(cwd)[:12]>` — verified against a
real session: `wd_sampleproject_0d262a334f5c` for `…/workspace/sample-project`, whose digest
really is `0d262a334f5c`. Beside the log, one level above `agents/`, sits
`state.json`, and that file is what the CLI lists: it holds the title, the
timestamps and `agents.main`. A wire log without it is a directory the tool
never shows, so the writer creates it when absent and never overwrites it.

**Write.** The same header, then one message per turn, with tool calls as
`message.toolCalls[].function.{name, arguments}` (arguments stay the JSON string
Kimi stores) and results as `role:"tool"` messages with `toolCallId`.

## Compressed rollouts

Codex (from 0.2.x) packs an idle rollout in place: the file becomes
`rollout-….jsonl.zst` and only the name changes. On one real machine **61 of 272**
Codex rollouts were compressed, seven-eighths of the sessions in some date
folders — a scanner that only looks at `.jsonl` silently loses them.

Reading is transparent: the magic `28 b5 2f fd` is checked, the frame is
decompressed with `zlib.zstdDecompressSync` (Node ≥ 22.15), and the resulting
text is scanned exactly like a plain file. The stored cursor is a TEXT offset,
so a file that gets compressed later keeps a valid cursor; a cursor pointing into
compressed bytes would land mid-frame.

Writing stays plain: we always create `.jsonl`, which the tool reads as well.

## OpenCode

OpenCode keeps its sessions in SQLite, not JSONL, and there are two schemas in
the wild: `session` + `session_message`, and the older `session_v2` + `message` +
`part`. The plugin copies the database (with its `-wal`/`-shm`) to a temporary
directory and opens it read-only, so a running OpenCode never contends with us.

OpenCode is **import only**. Writing into a live SQLite file from a plugin risks
corrupting it, so an export to an OpenCode source is refused with that reason
rather than attempted.

Reading keeps the structure instead of flattening an assistant message into a
blob: `text` blocks are the answer, `reasoning` blocks become `reasoning`, and a
`tool` block becomes an advertised call in `assistant.meta.calls` (id from
`callID`, arguments from `state.input`) followed by a `role:'tool'` result
record (text from `state.content`/`state.output`/`state.error`, `isError` when
`status:'error'`). In DSH that is a real `tool-call` block plus the
`tool/call` → `tool/result` lifecycle; the old reader produced prose like
`[tool_call bash] …` that the model only read as text. `file`/`patch`/`subtask`
parts degrade to `[image: …]` / `[patch: N files]` / `[subtask: …]`
placeholders (image bytes are not moved); `system`/`shell`/`skill`/`synthetic`
rows are not dialogue and are skipped. The legacy `message` + `part` layout goes
through the same structured conversion.

## Generic JSONL and DeepSeek export

**Generic JSONL** is the fallback: `role` (or `type`) plus `content`/`text`,
timestamps accepted as a number or an ISO string. It is what you pick when a
tool is not in the table above and its lines are simple.

**DeepSeek export** is a ZIP read through `fflate`; `export_format_version` must
be `3`. It is also import only, because the ZIP is a snapshot, not a store the
tool reopens.

## What a round trip guarantees

The `native` scenario in CI asserts, for Claude, Codex, WorkBuddy, Antigravity,
Gemini and Kimi:

1. The export produces at least two lines and every line carries `dshSyncId`.
2. Reading that file back with the source tag removed yields the **same message
   count** as the session that was exported.
3. Tool calls and results survive as a pair — joined by `call_id` in Codex and
   WorkBuddy, by `tool_use_id` in Claude, as `tool_calls` in Antigravity.

What it does **not** claim: byte-identical files. Timestamps of our lines are
the conversation's own times, ids are ours, and unknown fields of the original
lines are not carried through. Sync is about the conversation, not the file's
metadata.

Two deliberate refusals protect your data:

- A session is never invented from nothing. A 3-line compacted rollout imports
  as an error (`no importable messages`), not as an empty shell.
- A tool result is never turned into a user message. It stays a `tool_result`
  block, a `function_call_output` row, or a `SYSTEM` step.

## Adding a format

1. Add a parser to [`lib/adapters.js`](../lib/adapters.js) and register it in
   `JSONL_ADAPTERS`.
2. Add a native writer to [`lib/native.js`](../lib/native.js) and route it in
   `renderSessionLines`.
3. Add a fixture under `test/fixtures/` and a case to `test/fixtures.test.js`
   and `test/native.test.js`.
4. Add the root to `lib/discovery.js` if the tool stores files somewhere new.
5. Extend `FORMATS` in `scripts/ci/scenario.mjs` so the real harness proves it.
