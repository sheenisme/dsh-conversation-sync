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
- `isMeta: true` 的 user 行是宿主塞进转录的非提问内容（上下文回执、后台命令输出、skill 正文）。它们**不开新回合**，直接跳过；旧行为把它当提问，会在工具循环中间凭空切出一个新回合。
- `thinking` 块读成独立的 `reasoning`，不再拼成 `[thinking] …` 混进正文；只有思考没有正文的步骤也不会把思考当成回复。

**写出。** 首次写出时先写 `mode`、`permission-mode` 两行头（与真实转录一致，追加时不重复），每个交换写一行并串成链；有标题时在首个 user 行之后写 `custom-title`（Claude Code 的改名载体，`dshTitle` 只是我们自己的字段，CLI 不认）：

```
{"parentUuid":null,"isSidechain":false,"type":"user",
 "message":{"role":"user","content":[{"type":"text","text":"…"}]},
 "uuid":"…","timestamp":"…Z","cwd":"/work","sessionId":"…",
 "dshSyncId":"…","dshTitle":"…"}
```

助手行额外带 `message.model` 和 `stop_reason`（调用过工具是 `tool_use`，否则 `end_turn`），以及 `tool_use` 块；有推理时在正文前写 `{type:'thinking', thinking, signature:''}`。它的结果输出为一行 `type:"user"`、内含 `tool_result` 块 —— 与 CLI 自己的写法一致。`cwd` 是必需的，缺了它 CLI 打不开这个文件。

## Codex CLI

**读取。** 每行都是 `{timestamp, ordinal, type, payload}`，第一行是 `session_meta`。对话内容在 `response_item` 行里：

- `message` —— `{role, content:[{type:'input_text'|'output_text', text}]}`。`role:"developer"` 装的是系统提示，不是用户回合。
- `reasoning` —— 可读部分在 `summary`；`encrypted_content` 是不透明数据，只忽略、不当正文存储。Codex 把 reasoning 写在它所属的助手步骤**之前**，所以它先进缓冲，等下一步助手消息（或只有工具调用的步骤）开启时作为 `{type:'reasoning'}` 块挂上去；不再自造一条 `[reasoning] …` 助手消息。
- `function_call` / `custom_tool_call` —— `call_id`、`name`、`arguments`（或 `input`）。
- `function_call_output` / `custom_tool_call_output` —— 同一个 `call_id`，正文在 `output`。

调用与输出是两行，靠 `call_id` 关联；`id` 是消息 id，绝不能拿来当关联键。`event_msg`（`task_started`、`thread_settings_applied`、`item_completed`）是界面事件，不是对话。被压缩过的 rollout 只剩 `session_meta`、一行加密的 `compaction` 和 `thread_settings_applied` —— 三行，没有对话。

**能不能被列出来。** rollout 文件不等于选择器里的一个会话，而且原因根本不在文件里。
VSCode 扩展的会话列表读的是 `~/.codex/state_5.sqlite`，从不扫描 `sessions/`。所以把一个完美的
rollout 丢进 `sessions/` 里，在有人以该 rollout 的 id 建出一行 `threads`、**并且**把它的轮次
投影进去之前，它一直是不可见的。在 0.174.0-alpha.17 上，用一个「一句用户 + 一句助手」的
rollout 逐次实测，每次都去数 `thread_history_1.sqlite`：

| 调用 | `threads` 行 | `thread_turns` / `thread_items` |
| --- | --- | --- |
| app-server 启动 | 无 | 0 / 0 |
| `thread/list`（只读数据库，编辑器发的那种） | 无 | 0 / 0 |
| `thread/list`（扫描式，不带 `useStateDbOnly`） | 仅第一次 | 0 / 0 |
| `thread/read {threadId}` | **有** | 0 / 0 |
| `thread/resume {threadId, modelProvider}` | **有** | **1 / 2** |

其中两行是陷阱。`thread/read` 看着就是答案 —— 它写了行，选择器也列出来了 —— 但它从不写投影，
而「有行、没投影」的会话**点开是空的**。扫描式的列表看着像另一个答案，其实更糟：它只在第一次
运行时推出一行，同时把 `backfill_state` 置成 `complete`，此后永远不再推导，所以「导出时触发
一次重扫」只救得了升级前就存在的 rollout，救不了它自己写出的任何一个。

只有 `thread/resume` 两样都写。对本插件刚写出的 rollout 它是安全的：它要的 writer 锁只会跟
编辑器已经打开的 thread 冲突，而那种 thread 本来就已可见，被拒也不损失什么。它写的投影是持久的
—— 跨两个进程实测过，恢复的那个进程退出之后投影仍在。

`resume` 比 `read` 多一个硬要求：调用里必须点名 `modelProvider`，否则报
`-32600 modelProviderNotConfigured`；而且这个值必须是**目标机自己**当前激活的 provider ——
见下面 provider 那一行。所以导出时会从 rollout 落地的那个 home 旁边的 `config.toml` 里读出
`model_provider` 传给调用，配置里没写就退回 `openai`（Codex 自己的默认值）。

所以导出改成让 Codex 去 resume 这个 thread。写完 rollout 之后，插件会去找界面真正在用的 Codex
可执行文件（扩展自带的那份优先于 `PATH`，因为 PATH 上装的常常是 schema 不同的旧版本），把
`initialize`、`thread/resume` 以及编辑器自己那个「只读数据库」的 `thread/list` 通过管道喂给
`codex app-server`（`CODEX_HOME` 指向该 rollout 所在的 home），并以那份列表作为收据：在里面
就是成功，不在就是失败。`title`、`preview`、`history_mode`、`cli_version` 由 Codex 自己从
rollout 推导。不需要写 SQLite，代码里也没有去写 —— 远端机器上甚至可能没有 `sqlite3` 客户端。

**头部决定这个会话存不存在。** `session_meta` 不是装饰；其中三个字段会改变行为，均在
codex-cli 0.173/0.174 上实测：

| 字段 | 取值 | 否则会怎样 |
| --- | --- | --- |
| `payload.id`、`payload.session_id` | **文件名**里的那个 UUID | `thread/resume` 报 `no rollout found for thread id …`：Codex 按文件名定位 rollout，不看头部 |
| `payload.history_mode` | `"paginated"` | `"legacy"`（也是建表默认值）或该键缺失会**丢掉每一条助手消息**；写成无效值会整个轮次消失 |
| `payload.model_provider` | **不写** | 写一个目标机不用的 provider，`thread/resume` 会直接失败：`Cannot change this thread's model provider from \`openai\` to \`custom\` on resume`（`-32600`）。文件会在配置各异的机器之间流动，唯一处处正确的取值就是不写 —— 让打开它的机器用自己的配置。**这也正是选择器唯一真正的过滤器**，见下 |
| `payload.cwd`、`payload.runtime_workspace_roots` | 目标机上的目录 | 缺 `cwd` 的头会被 `thread-store internal error: … does not start with session metadata`（`-32603`）拒绝 —— 这个报错点名的是错的字段，会让人去查首行形状 |
| `payload.cli_version` | `"0.150.0-alpha.9"` | 低于扩展的 `threadTimeline` 门槛（或写成 `0.0.0` 哨兵值）会让 `canonicalVoiceHistory` 变成 false，会话打开后**完全没有历史** |

`source: "cli"` 以及 `originator` 只是出处标记。`cli_version` **不是**：扩展会拿它去比对一张
按功能分列的最低版本表（26.1201 这个构建里 `threadTimeline` 是 `"0.150.0-alpha.9"`），通过之后
才肯读 paginated 的 rollout。所以一个写自己版本号的导出器——那个很自然的
`0.0.0-dsh-conversation-sync`——产出的是「列表里有、点开是空的」会话。写入器因此只声明它
**真正写出**的那些功能所需的最低版本，而不是它能叫出的最新版本：声明得更高会打开后续功能
（轮次血缘、工具输出保留、附件），而那些记录我们并没有写，且这种失败是静默的。选择器显示的
标题来自第一句用户发言，而不是我们的 `dshTitle`。

**选择器唯一真正的过滤器是 provider。** 扩展会把 `threads.model_provider` 和它自己
`config.toml` 里当前激活的 provider 相比，不一致的行直接丢掉。用一条真实 rollout 只改这一列
实测：`custom`（该机激活值）→ 列出，共 30 行；`openai` → 缺席，29 行；`codex-deepseek`
（`config.toml` 里定义了但没激活）→ 缺席；`nonexistent-xyz` → 缺席。反过来改 `config.toml`，
答案跟着一起变。别的字段从来都不是过滤器：`source`、`originator`、`threadSource`、`name`、
`gitInfo`、`project_id` 都逐一被清空或伪造过，结果不变；`creator_user_id` 在扩展 bundle 里
一次都没出现。

对写入器有两条推论：

- 头部钉了 `model_provider` 的 rollout，在任何配置不同的机器上都是隐藏的 —— 这就是头部不能带
  它的原因；
- `thread/resume` 是把 **调用参数** 写进行的 `model_provider`，不是头部，所以参数才决定可见性。
  传一个该机没有激活的 provider，得到的是一行存在、却依然看不见的记录。

两者不一致时的失败形态值得记住，因为那一行看上去是对的：`头部 openai` + `resume openai` →
`ok`、行 `openai`、在 `custom` 机器上**缺席**；`头部 openai` + `resume custom` → `-32600`、
行 `custom`、列出来了但打不开；`头部 none` + `resume custom` → `ok`、行 `custom`、列出。
只有第三种是对的，这也正是导出器要在 resume 之前清掉旧头部里的钉子的原因：钉子一去，第一种就
退化成第三种。

**列表只取一次。** 选择器在窗口加载时以及少数几个显式动作里才会请求会话列表；它没有定时器，
`chatgpt.openSidebar` 也只是聚焦那个视图。所以 VSCode 运行期间导出的会话，要等窗口重载之后
才会出现。这是扩展的行为，不是导出器能推动的——插件会触发 Codex 的回填，让那一行先就位，
重载窗口则是用户那一步。

**每个轮次、每条消息都要有对应的事件。** 只有一条 `response_item` 消息是产生不出条目的 ——
对话面板是按 `event_msg` 事件渲染的。写入器对每个轮次依次写：

- `event_msg`/`task_started` —— 这条记录才**创建**轮次；没有它这个轮次根本不存在。它带
  `turn_id`、`root_turn_id` 和 `turn_attribution`。
- `turn_context` —— Codex 恢复时使用的 cwd、审批策略和模型。这个对象是严格反序列化的：0.177.4
  实测，缺少 `model` / `permission_profile` 会记 `skipping unknown rollout line during projection …
  missing field`，旧版写法里的 `collaboration_mode` 还会触发 `missing field settings`。写入器输出
  最小可接受集合（`model`、`effort`、`summary`、`multi_agent_version`、`realtime_active` 与只读
  根的托管 `permission_profile`），隔离 CODEX_HOME 中四轮全部投影且零跳过。
- 用户的 `response_item` 消息，然后 `event_msg`/`item_completed`，`item.type` 为
  `"UserMessage"`，正文块用**小写** `text`。
- 每个助手段落一条 `response_item` 消息，然后 `item_completed`，`item.type` 为
  `"AgentMessage"`，正文块用**大写** `Text`，并带 `phase`（工具调用前是 `commentary`，
  最后一段是 `final_answer`）。
- `event_msg`/`task_complete`，带 `last_agent_message`。

`ordinal` 在追加过程中必须唯一且递增；重复会让 Codex 把同一条消息重放两次，而分页式 rollout
的最后一条记录若没有 `ordinal` 就完全无法恢复。`maxOrdinal` 会先读出磁盘上已有的最大值，第二
次导出也绝不会再写一个 `session_meta`。

**哪些内容不会渲染，以及为什么。** 工具活动只保留为 `response_item` 的
`function_call`/`function_call_output` 对。Codex 的 `commandExecution`/`mcpToolCall` 条目是
从它自己写的记录推导出来的，伪造这两种 `item_completed` 会被静默丢弃 —— 实测写入
`CommandExecution`、`FunctionCall`、`ToolCall`、`McpToolCall`、`CustomToolCall` 五种条目，
五种全部消失。`FileChange` 和 `WebSearch` 条目**确实**能投影出来，但对话正文才是重点，所以
写入器不去猜工具条目的形状。

**投影不是实时跟随 rollout 的。** Codex 把轮次/条目投影缓存在 `thread_history_1.sqlite` 里，
只有 `thread/resume` 才会推进它。实测 0.177.4：向一个已有 1 轮的 rollout 追加 3 轮后，
`thread/turns/list` 仍只返回旧的 1 轮，直到 resume 才变成 4 轮。因此回填脚本会数磁盘上
`task_started` 的条数并与探针返回的 `rootTurnId` 条数比较——少于磁盘就 resume；resume 时若
另一个 app-server 已持有该 thread（返回 `already has an active writer`），脚本输出 `locked`
且不碰文件，插件给出告警而不是假装成功。被**重写**过（换新 turn id）的 rollout 同样要清掉该
thread 的投影行再 resume。

**写出。** rollout 需要头部，且 `ordinal` 在追加时要继续递增：

```
{"timestamp":"…","ordinal":1,"type":"session_meta","payload":{"id":"<文件名里的 uuid>","session_id":"<同一个>","cwd":"…","history_mode":"paginated","cwd":"…","runtime_workspace_roots":["…"],"originator":"dsh-conversation-sync", …}}
{"timestamp":"…","ordinal":2,"type":"event_msg","payload":{"type":"task_started","turn_id":"<uuid>","root_turn_id":"<uuid>", …}}
{"timestamp":"…","ordinal":3,"type":"turn_context","payload":{"turn_id":"<uuid>","root_turn_id":"<uuid>","cwd":"…", …}}
{"timestamp":"…","ordinal":4,"type":"response_item","payload":{"type":"message","id":"…","role":"user","content":[{"type":"input_text","text":"…"}]}}
{"timestamp":"…","ordinal":5,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","id":"item-1","content":[{"type":"text","text":"…","text_elements":[]}]}, …}}
{"timestamp":"…","ordinal":6,"type":"response_item","payload":{"type":"message","id":"…","role":"assistant","content":[{"type":"output_text","text":"…"}]}}
{"timestamp":"…","ordinal":7,"type":"event_msg","payload":{"type":"item_completed","item":{"type":"AgentMessage","id":"item-2","content":[{"type":"Text","text":"…"}],"phase":"final_answer"}, …}}
{"timestamp":"…","ordinal":8,"type":"event_msg","payload":{"type":"task_complete","turn_id":"<uuid>","last_agent_message":"…"}}
```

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

**写出。** TRAE CLI 使用 Codex 的写出器。

**TRAE IDE——国际版 `Trae` / `TRAE SOLO`，国内版 `Trae CN` / `TRAE SOLO CN`。**
会话存在应用数据目录下的 `ModularData/ai-agent/database.db`（旧版：
`ModularData/ai-chat/database.db`；Linux 为 `~/.config/<App>`，macOS 为
`~/Library/Application Support/<App>`，Windows 为 `%APPDATA%\<App>`）。文件是
SQLCipher 4 的 SQLite 数据库（AES-256-CBC，4096 字节页，页尾 80 字节保留区 =
16 字节 IV + 64 字节 HMAC-SHA512），使用 TRAE 共享的应用密钥加密。
`lib/trae-ide.js` 把各页解密到私有临时快照、并入已提交的 WAL 帧，再从
`chat_session` + `project` 读取会话列表，从 `chat_message` + `chat_message_general`
（用户正文）/ `chat_message_task`（plan item：`reasoning_content` / `thought` 作为推理，
`finish` 工具的 `params.summary` 作为助手回复）读取消息。没有 `chat_message` 的旧库
会回退到 `history_v2.messages.raw_messages`。`~/.trae-cn` 下的 `memory/*.jsonl` 是关键词摘要，
不是对话。

**TRAE IDE 导出只允许离线进行。** 插件在 TRAE 仍占用数据库时拒绝写入（SSH 上查进程，
本机查 SQLite 的 `-wal`/`-shm` 边车文件）；写入前把 `database.db` + `-wal` + `-shm` 备份到
插件备份目录，向 `chat_message` / `chat_message_general` / `chat_message_task` /
`chat_turn` / `task` / `agent_run` / `history_v2` 追加原生行，合并 checkpoint 成一个明文
SQLite 镜像，用同一把共享密钥重新加密（每页新 IV + HMAC-SHA512），原子替换 `database.db`、
删除 `-wal`/`-shm`，最后再解密读回追加的轮次后才报告成功。任何一步失败都会恢复备份。
`history_v2` 的 user-input 与 assistant（`llm_default`）行保存 IDE 读取回复所用的原始消息；
`finish` plan item 必须仿照 TRAE 自己的结构（`agent_id`、`agent_status`、已完成的
`tool_call_info.result`）——只写一个裸 finish 时 TRAE 里助手回复会显示为空白。只支持向已存在
的 TRAE IDE 会话追加新轮次；插件不会新建 TRAE 会话。行的唯一标识是 TRAE 会话 id
（`externalSessionId`），`dbPath` 指向 SQLite 文件（与 OpenCode 相同）。

## Antigravity

**读取。** 它是步骤日志，不是消息列表：`{step_index, source, type, status, created_at, content, thinking, model, tool_calls, tokens}`。

| source / type | 含义 | 是否保留 |
| --- | --- | --- |
| `USER_EXPLICIT` / `USER_INPUT` | 用户回合 | 保留 |
| `MODEL` / `PLANNER_RESPONSE` | 模型回复，`tool_calls` 挂在上面 | 保留 |
| `MODEL` / `GENERIC` status `DONE` | 最早一个未决工具调用的结果（不带 id，按 FIFO 配对） | 保留为工具结果 |
| `MODEL` / `GENERIC` status `RUNNING` | 进度噪音 | 丢弃 |
| `SYSTEM` / `SYSTEM_MESSAGE` | 运行时提示 | 丢弃 |
| `SYSTEM` / `ERROR_MESSAGE` | 失败步骤 | 保留为 `[error] …` 助手步骤 |
| 任意 / `CHECKPOINT` | 压缩标记 | 丢弃 |

`PLANNER_RESPONSE` 的 `thinking` 读成 `reasoning`，`content` 是正文；`tool_calls[].args`（或 `arguments`）里常是一层 JSON 引号包着的字符串，会解开一层再写成工具参数。没有未决调用的 `GENERIC` 行是框架步骤日志，丢弃；新用户回合会清空上一回合没等到结果的未决调用。旧写法 `SYSTEM` / `TOOL_RESULT` + `call_id` 也继续识别，保证历史导出可回读。

用户正文被包在 `<USER_REQUEST>…</USER_REQUEST>` 里，后面还跟着 `<ADDITIONAL_METADATA>` 块；两者都会被剥掉，这样标题和预览显示的是人真正打的字。`created_at` 是 RFC3339。

**写出。** `step_index` 递增，`source`/`type` 用同样的组合，用户正文重新包上，有推理时在模型步骤写 `thinking`，工具调用作为模型步骤上的 `tool_calls`（`{name, args}`），工具输出作为 `SYSTEM` / `TOOL_RESULT` 步骤（带 `call_id`，本插件可回读；真实 2.40 的 `GENERIC` / `DONE` 形态也已兼容导入）。

**会话列表与 SQLite 步骤库（transcript 只是展示镜像）。** Antigravity IDE 的会话列表和打开内容来自 SQLite 步骤库（`conversations/<id>.db`、`conversation_summaries.db` 与 `agyhub_summaries_proto.pb`），而不是 `transcript.jsonl`。所以导出会同时写两处：transcript 镜像保持 `step_index` 单调递增；新增的用户/模型轮次以 protobuf `Step` 行的形式追加进数据库，模板取自最近的真实同类行。旧版本遗留的畸形用户行会在下一次同步时自动修复。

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
  `…/workspace/helios` → `a8a15f0a67741e7b…`）。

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
`…/workspace/sample-project` 对应 `wd_sampleproject_0d262a334f5c`，摘要确实就是 `0d262a334f5c`。日志旁边、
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

读取时保留结构，不再把一条助手消息压平成一段文字：`text` 块是正文，`reasoning` 块进 `reasoning`，`tool` 块拆成一条 `assistant.meta.calls` 里的调用（`id` 取 `callID`，参数取 `state.input`）加一条紧跟其后的 `role:'tool'` 结果（正文取 `state.content`/`state.output`/`state.error`，`status:'error'` 标错）。导入 DSH 后就是真正的 `tool-call` 广告块 + `tool/call` → `tool/result` 生命周期；旧行为把 `[thinking]`、`[tool_call]`、`[tool_result]` 全拼进正文，续聊时模型看到的是关于工具的散文。`file`/`patch`/`subtask` 块写成 `[image: …]`/`[patch: N files]`/`[subtask: …]` 占位文本（图片字节不搬运）；`system`/`shell`/`skill`/`synthetic` 行不是对话，跳过。旧版 `message` + `part` 布局同样走结构化转换。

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
