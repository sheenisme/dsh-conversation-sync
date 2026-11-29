# 各家工具的会话格式

每个记录对话的工具都有自己的行格式。本插件读取其中六种，并在安全的前提下，把内容按它原来的形状写回。

一句话概括：我们写出的行，必须是**工具**能接受的行，而不只是**我们**能解析的行。这正是 [`lib/native.js`](../lib/native.js) 存在的理由；CI 里的 `native` 场景会导出一个会话再导入回来，用消息条数证明往返无损。

- [文件都在哪里](#文件都在哪里)
- [每种格式都要回答的四个问题](#每种格式都要回答的四个问题)
- [Claude Code](#claude-code)
- [Codex CLI](#codex-cli)
- [WorkBuddy / CodeBuddy](#workbuddy--codebuddy)
- [TRAE](#trae)
- [Antigravity](#antigravity)
- [Gemini CLI](#gemini-cli)
- [Kimi Code](#kimi-code)
- [OpenCode](#opencode)
- [压缩的 rollout](#压缩的-rollout)
- [通用 JSONL 与 DeepSeek 导出](#通用-jsonl-与-deepseek-导出)
- [一次往返能保证什么](#一次往返能保证什么)
- [新增一种格式](#新增一种格式)

## 文件都在哪里

| 工具 | 位置 | 形态 |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/<slug>/<session>.jsonl` | 每行一个 JSON 对象 |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` | 每行一个 JSON 对象 |
| Codex CLI（归档） | `~/.codex/archived_sessions` | 同上 |
| WorkBuddy / CodeBuddy | `~/.workbuddy/projects`、`~/.workbuddy-ai/projects`、`~/.codebuddy/projects` | 每行一个 JSON 对象 |
| TRAE | `~/.trae/cli`、`~/.trae-cn/cli` | Codex 形状的 rollout |
| Antigravity | `~/.gemini/antigravity{,-cli,-ide}/brain/<uuid>/.system_generated/logs/transcript.jsonl` | 每行一个 JSON 对象 |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.jsonl` | 元数据行 + `$set` 补丁行 |
| Kimi Code | `~/.kimi-code/sessions/<workspace>/ses_<uuid>/agents/main/wire.jsonl` | 协议日志，每行一条消息 |
| OpenCode | `~/.local/share/opencode/opencode.db`（SQLite） | 表，不是行 |
| DeepSeek 导出 | 你保存 ZIP 的任意位置 | ZIP 包着 JSON |

路径在**文件所在的那台机器**上解析：SSH 主机用的是**它**的家目录，规则与本地完全一致。

## 每种格式都要回答的四个问题

读取时要判断四件事，写出时要原样还原：

1. **谁在说话** —— 是 `role` 字段，还是 `source`/`type` 组合，还是由行类型本身决定。
2. **正文在哪里** —— `content` 块、纯字符串，还是嵌套的 `message.content`。
3. **工具调用是什么** —— 内嵌在助手消息里的块，还是靠 id 关联的独立行。
4. **什么是噪音** —— 注入的前言、重放的历史、压缩标记、框架步骤日志。这里漏判不会崩溃，但会得到一个错的标题或一个重复的问题，所以每种格式都需要自己的过滤规则。

## Claude Code

**读取。** `type` 是 `user` 或 `assistant`，`message.role` 重复一次。内容是一个块数组：`text`、`thinking`、`tool_use`、`tool_result`、`image`。

- 助手行的 `tool_use` 块**内嵌在** `message.content` 里，带 `id`、`name`、`input`。
- 工具结果作为一行返回，其 `type` 是 `user`，内容是带 `tool_use_id` 的 `tool_result` 块。并行调用时**一行里可能有多个块**，所以解析器返回数组。
- `parentUuid` 把各行串成链，会话第一行为 `null`。侧链（`isSidechain`）是子代理的碎话，会被保留但不当作主回合。
- 带 `dshSyncId` 的行是我们自己写回的，直接跳过，所以导出过的文件不会被当成新内容再次导入。

**写出。** 每个交换写一行，并串成链：

```
{"parentUuid":null,"isSidechain":false,"type":"user",
 "message":{"role":"user","content":[{"type":"text","text":"…"}]},
 "uuid":"…","timestamp":"…Z","cwd":"/work","sessionId":"…",
 "dshSyncId":"…","dshTitle":"…"}
```

助手行额外带 `message.model` 和 `stop_reason`（调用过工具是 `tool_use`，否则 `end_turn`），以及 `tool_use` 块。它的结果输出为一行 `type:"user"`、内含 `tool_result` 块 —— 与 CLI 自己的写法一致。`cwd` 是必需的，缺了它 CLI 打不开这个文件。

## Codex CLI

**读取。** 每行都是 `{timestamp, ordinal, type, payload}`，第一行是 `session_meta`。对话内容在 `response_item` 行里：

- `message` —— `{role, content:[{type:'input_text'|'output_text', text}]}`。`role:"developer"` 装的是系统提示，不是用户回合。
- `reasoning` —— 可读部分在 `summary`；`encrypted_content` 是不透明数据，只忽略、不当正文存储。
- `function_call` / `custom_tool_call` —— `call_id`、`name`、`arguments`（或 `input`）。
- `function_call_output` / `custom_tool_call_output` —— 同一个 `call_id`，正文在 `output`。

调用与输出是两行，靠 `call_id` 关联；`id` 是消息 id，绝不能拿来当关联键。`event_msg`（`task_started`、`thread_settings_applied`、`item_completed`）是界面事件，不是对话。被压缩过的 rollout 只剩 `session_meta`、一行加密的 `compaction` 和 `thread_settings_applied` —— 三行，没有对话。

**能不能被列出来。** rollout 文件不等于一个会话——得先被 Codex 的选择器接受，而选择器比
解析器严格得多。用 Codex 0.142.5 在隔离的 `CODEX_HOME` 上跑 `thread/list` 实测：

| 头部字段 | 接受 | 拒绝 |
| --- | --- | --- |
| `payload.source` | `"cli"` | 其他任何值 |
| `payload.model_provider` | `"openai"` —— 每个安装都会列的名字 | 选择器默认不列的 provider，哪怕已在 `[model_providers]` 里声明 |
| 用户回合以 `event_msg` 形式存在 | 有 | 只有 `response_item` 消息 |

provider 这一行值得单独说明：默认列表会按一个 provider 集合过滤，所以一个写着
*已声明但当前未启用* 的 provider（Codex 跑在 `"openai"` 时写 `"custom"`）的 rollout 会被
跳过——尽管显式指定 `modelProviders: ["custom"]` 请求 `thread/list` 时它是返回的。写一个
选择器默认不列的 provider，等于造出一个存在却看不见的会话。`openai` 是每个安装都会列的
名字，所以写入器在头部固定用它——它描述的是「这个 rollout 是在哪记下来的」，而不是用户的
token 流向哪里。CC Switch、`ai-provider-switcher` 这类切换器改的正是这个字段，所以它们
的改写对文件其余部分没有任何影响。

所以头部把 `originator` 和 `cli_version` 留作出处标记（两者都无害），但 `source` 写
`"cli"`、`model_provider` 写 `"openai"`。每个用户回合写两遍：
一遍 `response_item` 的 `message`，一遍 `event_msg`（`user_message` 加
`item_completed`），因为选择器的标题、预览和「有没有用户发言」全取自事件流。按这个形状
写，Codex 下次列表时会自己把文件登记进去：不用写数据库，它显示的标题来自第一句用户
发言，而不是我们的 `dshTitle`。

**写出。** rollout 需要头部，且 `ordinal` 在追加时要继续递增：

```
{"timestamp":"…","ordinal":1,"type":"session_meta","payload":{"session_id":"…","cwd":"…","originator":"dsh-conversation-sync", …}}
{"timestamp":"…","ordinal":2,"type":"response_item","payload":{"type":"message","id":"…","role":"user","content":[{"type":"input_text","text":"…"}]}}
{"timestamp":"…","ordinal":3,"type":"response_item","payload":{"type":"function_call","id":"…","call_id":"…","name":"…","arguments":"…"}}
```

追加前先读出已有的最大 `ordinal`（`maxOrdinal`），从它上面继续编号；第二次导出到同一文件绝不会再写一个 `session_meta`，因为两个头部会让 Codex 把文件当成两个会话。

## WorkBuddy / CodeBuddy

**读取。** 每行一个扁平对象，靠类型区分：

- `{type:'message', id, role:'user'|'assistant', content:[{type:'input_text'|'output_text', text}], timestamp}` —— `timestamp` 是**毫秒**。
- `{type:'reasoning', rawContent}` —— 思考过程，不是回复。
- `{type:'function_call', callId, name, arguments}` 与 `{type:'function_call_result', callId, status, output}` —— 靠 `callId` 关联，**不是** `id`：`id` 是模型消息，并行调用会共用。
- 带 `skipRun`、`isMeta`、`isCompactInternal`、`isCompacted` 标记的行是内部产物，跳过。

**写出。** `message` 行，加上 `function_call` / `function_call_result` 行，带数字 `timestamp` 和对应的 `callId`。不会凭空补出思考内容。

## TRAE

**读取。** TRAE 的 CLI 写的是 Codex 形状的 rollout，但有两处不同：

- 真正的用户输入在 `{type:'event_msg', payload:{type:'user_message', message}}` 里。同为这些字的 `role:"user"` response item 是请求回声，读取时保留 `event_msg` 那份、丢掉重复 —— 包括两者落在两次读取里的情况。
- `{type:'history_mutation', payload:{operation:'replace'}}` 是重放的历史。导入它会让整个会话重复一遍，所以跳过。

其余行交给 Codex 解析器。

**写出。** TRAE 使用 Codex 的写出器。TRAE 的 IDE 把会话存在加密数据库里（文件头 `efc957ea …`，不是 SQLite），这部分不读取；`~/.trae-cn` 下的 `memory/*.jsonl` 是关键词摘要，不是对话。

## Antigravity

**读取。** 它是步骤日志，不是消息列表：`{step_index, source, type, status, created_at, content, thinking, model, tool_calls, tokens}`。

| source / type | 含义 | 是否保留 |
| --- | --- | --- |
| `USER_EXPLICIT` / `USER_INPUT` | 用户回合 | 保留 |
| `MODEL` / `PLANNER_RESPONSE` | 模型回复，`tool_calls` 挂在上面 | 保留 |
| `MODEL` / `GENERIC` | 框架步骤日志 | 丢弃 |
| `SYSTEM` / `SYSTEM_MESSAGE` | 运行时提示 | 丢弃 |
| 任意 / `CHECKPOINT` | 压缩标记 | 丢弃 |

用户正文被包在 `<USER_REQUEST>…</USER_REQUEST>` 里，后面还跟着 `<ADDITIONAL_METADATA>` 块；两者都会被剥掉，这样标题和预览显示的是人真正打的字。`created_at` 是 RFC3339。

**写出。** `step_index` 递增，`source`/`type` 用同样的组合，用户正文重新包上，工具调用作为模型步骤上的 `tool_calls`，工具输出作为 `SYSTEM` 步骤。

## Gemini CLI

**读。** Gemini 的会话不是消息列表，而是**补丁日志**。第一行是元数据——

```json
{"sessionId":"…","projectHash":"…","startTime":"…","lastUpdated":"…","kind":"main"}
```

——之后每回合追加一行

```json
{"$set": {"messages": [ …到目前为止的全部对话… ], "lastUpdated": "…"}}
```

`$set` 是**整份替换**：加载器会先清空消息数组再重新写入。所以一个 24 行的文件里可能
装着同一段对话十二遍，读取时必须按 `role:id` 跨行去重。

`messages` 里没有 `role`，靠 `type` 区分：`user`、`gemini`，以及无意义的
`info`/`error`/`warning`。内容形如 `[{text}]`。工具调用挂在消息上：

```json
{"id":"c1","name":"read_file","args":{"path":"a.js"},"status":"success","result":[{"text":"…"}]}
```

结果是**附在调用上的**，不是后面单独一行。读取时会把它展开成助手正文加每个调用一条
工具记录，因为 DSH 把结果存成独立消息。

**文件放在哪。** 有两个名字决定 CLI 到底会不会显示这段对话，而它们都归工具管：

- 目录是 `~/.gemini/tmp/<project>/chats/`，`<project>` 是登记在
  `~/.gemini/projects.json` 里的名字（`{"projects": {"/abs/root": "helios"}}`）；
  项目没登记过时则是项目根目录的 SHA-256 —— 真实机器上两种命名同时存在；
- 第一行的 `projectHash` 是同一个根目录的 SHA-256（实测
  `…/myPapers/helios` → `b79d1ba4014d12ac…`）。

会话 id 也必须一致：它同时出现在文件名和 `sessionId` 里。随便造一个项目目录、或用占位
的 `projectHash`，留下的就是一个 CLI 永远列不出来的文件。

**写。** 一行元数据，然后**一条**携带完整列表的 `$set`：加载器的处理方式和增量补丁
完全一样，而文件保持线性、不会平方级膨胀。第二次导出时，写入器会先回放磁盘上最后一条
`$set`，所以追加不会丢掉之前的回合。

找不到对应调用的工具结果会被丢弃。把它变成用户消息，等于凭空造出一句用户从未说过的话。

## Kimi Code

**读。** `wire.jsonl` 是一份小型协议日志：一行 `{"type":"metadata"}` 头，之后每回合一行
`{"type":"context.append_message","message":{…}}`。角色是 `user`、`assistant`、`tool`；
推理是同一消息里的 `{type:'think'}` 片段而不是单独一行；工具结果是独立消息，带
`toolCallId`。标题在同目录的 `state.json` 里，不在日志里。

**文件放在哪。** `~/.kimi-code/sessions/<workspace>/ses_<uuid>/agents/main/wire.jsonl`，
其中 `<workspace>` 是 `wd_<project>_<sha256(cwd)[:12]>` —— 已对真实会话核对：
`…/myPapers/CoSRA` 对应 `wd_cosra_804a9c23b502`，摘要确实就是 `804a9c23b502`。日志旁边、
上一层 `agents/` 的兄弟位置是 `state.json`，而 CLI 列的正是它：标题、时间戳、
`agents.main` 都在里面。只有 wire 日志没有它，就是一个工具永远不显示的目录，所以写入器
在它缺失时补一份，已存在则绝不覆盖。

**写。** 同样的头，之后每回合一条消息，工具调用写成
`message.toolCalls[].function.{name, arguments}`（arguments 保持 Kimi 存储的 JSON
字符串），结果写成带 `toolCallId` 的 `role:"tool"` 消息。

## 压缩的 rollout

Codex 从 0.2.x 起会把闲置的 rollout 就地压掉：文件名变成 `rollout-….jsonl.zst`，内容
不变。在一台真实机器上，**272 个 Codex rollout 里有 61 个**是压缩的，某些日期目录里
八分之七的会话都是压缩的——只看 `.jsonl` 的扫描器会静默漏掉它们。

读取是透明的：先看魔数 `28 b5 2f fd`，再用 `zlib.zstdDecompressSync` 解压
（Node ≥ 22.15），解出来的文本与普通文件同样处理。游标存的是**文本**偏移，所以文件
之后被压缩也不会让游标失效；指向压缩字节的游标会落在帧中间。

写入仍然是普通 `.jsonl`，工具一样能读。

## OpenCode

OpenCode 把会话存在 SQLite 里而不是 JSONL，且市面上有两种 schema：`session` + `session_message`，以及更旧的 `session_v2` + `message` + `part`。插件把数据库（连同 `-wal`/`-shm`）复制到临时目录后只读打开，正在运行的 OpenCode 不会与它争用。

OpenCode **只能导入**。从插件往活的 SQLite 里写有损坏风险，所以导出到 OpenCode 会直接拒绝并说明原因，而不是硬写。

## 通用 JSONL 与 DeepSeek 导出

**通用 JSONL** 是兜底：`role`（或 `type`）加 `content`/`text`，时间戳接受数字或 ISO 字符串。当某个工具不在上表里、而它的行又足够简单时选它。

**DeepSeek 导出** 是 ZIP，用 `fflate` 读取，`export_format_version` 必须是 `3`。它同样只能导入，因为 ZIP 是一份快照，不是工具会重新打开的存储。

## 一次往返能保证什么

CI 中的 `native` 场景对 Claude、Codex、WorkBuddy、Antigravity、Gemini、Kimi 断言：

1. 导出至少两行，且每行都带 `dshSyncId`。
2. 去掉源标记后把文件读回来，得到的**消息条数与导出前一致**。
3. 工具调用与结果成对存活 —— Codex 与 WorkBuddy 靠 `call_id`，Claude 靠 `tool_use_id`，Antigravity 靠 `tool_calls`。

它**不**承诺：文件逐字节相同。我们写出的行用的是对话自身的时间戳、我们自己的 id，原行里未知的字段也不会被搬运。同步关心的是对话，不是文件的元数据。

两条刻意的拒绝，用来保护你的数据：

- 绝不凭空造会话。三行的压缩 rollout 会导入为一条错误（`no importable messages`），而不是一个空壳。
- 绝不把工具结果变成用户消息。它始终是 `tool_result` 块、`function_call_output` 行，或 `SYSTEM` 步骤。

## 新增一种格式

1. 在 [`lib/adapters.js`](../lib/adapters.js) 里加解析器，并注册到 `JSONL_ADAPTERS`。
2. 在 [`lib/native.js`](../lib/native.js) 里加原生写出器，并在 `renderSessionLines` 里分派。
3. 在 `test/fixtures/` 下加样本文件，并在 `test/fixtures.test.js` 与 `test/native.test.js` 里加用例。
4. 如果工具把文件放在新位置，就把它加到 `lib/discovery.js` 的根目录列表。
5. 扩展 `scripts/ci/scenario.mjs` 里的 `FORMATS`，让真实 harness 也验证它。
