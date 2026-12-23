# 会话同步 —— 技术说明

> 英文原文：[TECHNICAL.md](TECHNICAL.md)。

## 两个核心特性

- **双向同步。** 一个绑定把机器侧的外部会话（一个 JSONL 文件、一个 DeepSeek 导出 ZIP、……）
  与一个或多个 DSH 会话以及一个 `direction` 关联起来：`auto`（双向增量，默认）、`newer`
  （用较新的覆盖较旧的）、`in`（外部 → DSH）或 `out`（DSH → 外部）。同步始终是手动动作；
  宿主只按启用的方向搬运新记录，并给写入的内容打标记，以免把它回传。
- **Remote-SSH 作为平级机器。** 宿主在启动时（以及每 30 秒）读取本地
  `~/.ssh/config`。本机始终是机器 `local`；每一个 SSH `Host` 段都成为一台机器
  （`ssh:<pattern>`）；**每个 ProxyJump 目标也各自成为一台机器**
  （`isJump: true`）。经由跳板机到达的机器带有一条 `via[]`
  链，SSH 传输层通过 `forwardOut()` 把连接串起来——每一跳都用自己的私钥认证。
  仅含通配符的主机和 `Include` 指令会被跳过并给出警告（不展开配置语义就无法把它们
  解析成具体主机）。

## 支持的来源

| 类型 | 典型位置 | 说明 |
| --- | --- | --- |
| `claude` | `~/.claude/projects/<slug>/<sessionId>.jsonl` | 一个文件 = 一个会话；`user`/`assistant` 消息、工具调用/结果、思考块。`api-request-blob` 重复项和 sidechain/subagent 轮次会被跳过。工具调用变成真正的 `tool/call` → `tool/result` 事件，通过 `callId` 配对。 |
| `codex` | `~/.codex/sessions/YYYY/MM/DD/rollout-<ISO>-<threadId>.jsonl` | 按顶层 `ordinal` 排序；导入推理、function/`custom_tool_call` 及其输出、agent 消息。 |
| `workbuddy` | `~/.workbuddy/projects/**`, `~/.workbuddy-ai/projects/**`, `~/.codebuddy/projects/**` | 行类型有 `message`（内容块 `input_text`/`output_text`）、`reasoning`、`function_call` 和 `function_call_result`。调用通过 **`callId`**（而不是行 `id`）与结果关联。带有 `skipRun`/`isMeta`/`isCompactInternal`/`isCompacted` 标记的行会被跳过。 |
| `trae` | `~/.trae/cli/**`, `~/.trae-cn/cli/**` | Codex 形态的 rollout 加上 `event_msg`/`user_message`。每个用户轮次都会**写两遍**（真实事件 + 请求回显）；读取时回显会被丢弃，即使两者落在不同的读取批次里。`history_mutation` 中 `operation: replace` 会重放先前历史，因此会被跳过。 |
| `traeIde` | `<appData>/Trae{ CN}/ModularData/ai-agent/database.db`（以及 `TRAE SOLO{ CN}`，旧版 `ai-chat/database.db`） | SQLCipher 4 加密的 SQLite，使用 TRAE 共享的应用密钥（国际版与国内版相同）。逐页解密到私有临时快照（并入已提交的 WAL 帧）后用 `node:sqlite` 读取；行的唯一标识是 TRAE 会话 id（`path`/`externalSessionId`），`dbPath` 是数据库文件；`chat_session`+`project` 给出列表，`chat_message`+`chat_message_general`/`chat_message_task` 给出消息（没有 `chat_message` 的旧库回退到 `history_v2`）。**导入 + 离线导出**——TRAE 运行时拒绝导出；导出前备份库+WAL+SHM，追加原生行（含 `history_v2` 用户输入 + `llm_default` 助手回复以及 `agent_run`，`finish` plan item 仿照 TRAE 完整结构），重新加密快照并原子替换存储，最后再读回校验。 |
| `antigravity` | `~/.gemini/antigravity{,-cli,-ide}/brain/<uuid>/.system_generated/logs/transcript.jsonl` | `USER_EXPLICIT`/`USER_INPUT` 与 `MODEL`/`PLANNER_RESPONSE` 行是对话内容；`MODEL`/`GENERIC` 是 harness 的步骤日志，`SYSTEM`/`SYSTEM_MESSAGE` 和 `CHECKPOINT` 是噪声——全部跳过。用户文本会从 `<USER_REQUEST>` 和 `<ADDITIONAL_METADATA>` 中解包出来。 |
| `gemini` | `~/.gemini/tmp/<project>/chats/session-*.jsonl` | 一行元数据，之后是 `{"$set": {"messages": [...]}}` 补丁行，**整份替换**消息列表——一行就带着到目前为止的全部对话，所以记录要按 `role:id` 跨行去重（游标里保留 `geminiIds`）。消息记录没有 `role`，用 `type` 区分 `user`/`gemini`。工具调用自带 `result`，读取时展开成助手消息加工具记录。本机 518 个真实文件里没有一个含真正的对话（只有 `<session_context>` 前言），因此用户记录只有在不是注入文本时才算内容。 |
| `kimi` | `~/.kimi-code/sessions/<workspace>/ses_<uuid>/agents/main/wire.jsonl` | 协议日志：一行 `metadata`，之后每回合一行 `context.append_message`，角色为 `user`/`assistant`/`tool`。`{type:'think'}` 内容块是同一消息里的推理；工具调用是 `message.toolCalls[].function.{name,arguments}`，结果是独立消息并带 `toolCallId`。标题在同目录的 `state.json`。 |
| `opencode` | `~/.local/share/opencode/opencode.db` (also `$XDG_DATA_HOME`) | SQLite。现代（`session`/`session_message`）和旧版（`session_v2`/`message`/`part`）两种 schema 都会读取，按表是否存在来选择。数据库会连同 `-wal`/`-shm` 一起复制到临时目录并以只读方式打开，因此运行中的 OpenCode 永远不会被争用。**只导入**——从插件写入活跃的 SQLite 并不安全。 |
| `jsonl` | 任意路径 | 每行需要 `role`（`user`/`assistant`/`tool`/`system`）以及 `content` 或 `text`。时间戳可以是 ISO 字符串或 epoch 数字。 |
| `deepseekExport` | DeepSeek 网页导出 ZIP | 需要 `manifest.json` 中包含 `export_format_version: 3`；读取 `chat_session_index.json` 和 `chat_sessions/<id>.json`；每个会话对应一个 DSH 会话。**只导入**——压缩包是不可变的。 |

发现模块（`lib/discovery.js`）在每台机器上扫描
`~/.claude/projects`（深度 3）、`~/.codex/sessions`（深度 4）、
`~/.workbuddy/projects` 和 `~/.workbuddy-ai/projects` 以及
`~/.codebuddy/projects`（深度 3）、`~/.trae/cli` 和 `~/.trae-cn/cli`
（深度 4）、`~/.config/Trae{ CN}` / `~/.config/TRAE SOLO{ CN}` 及 macOS
`Library/Application Support` 下的 TRAE IDE SQLCipher 数据库探测、三个 Antigravity
`brain` 根目录（深度 4）、`~/.gemini/tmp`
（深度 3）、`~/.kimi-code/sessions`（深度 5），以及
`~/.dsh-conversation-sync/exports`（深度 2），上限 5000 个条目。
OpenCode 数据库单独探测（它是文件而不是目录树），且只在本机探测。工具根目录
不存在是正常的，会静默跳过；真正的读取失败则按机器分别报告。每个发现的会话
都带有 id、类型、名称、预览、消息数和字节大小，并显示在界面右侧栏中对应机器上。

对 SSH 机器，私钥按固定顺序解析，因此一台在终端里已经能连通的主机通常完全
不需要配置：

1. 为该机器保存为 DSH 凭据的**路径**
   （`conversation-sync/ssh-key/<machineId>`，通过界面上的
   `Set key path` 按钮设置）；
2. 主机自身在 `~/.ssh/config` 里的 `IdentityFile`；
3. 常规的 `~/.ssh/id_ed25519`、`id_ecdsa`、`id_rsa`，取第一个存在的。

只保存路径；密钥内容从不进入插件配置，文件在连接时才读取。`via[]` 链中的每一跳
都按同样的规则解析自己的密钥。当三者都不适用时，错误会点名机器并列出这些选项，
而不是报告缺少凭据引用。如果路径存在但无法读取，错误会点名密钥文件——以前错误的路径
会显示为 `cannot resolve home: ENOENT … /home/me/.ssh/…`，指向的是远端 home 目录
而不是本地密钥。

## 同步模型

**外部 → DSH（`in`）。** 对 JSONL 来源，字节偏移游标只读取新增字节；末尾不完整的行会
缓冲到完整为止。缩小或轮转过的文件会从偏移 0 重新开始。记录按自身身份以及本插件写入
行上的 `dshSyncId` 标记去重。新记录以 DSH v4 事件追加，只使用已知的事件类型
（`turn/start`、`step/start`、`system/message`、`user/message`、`assistant/message`、
`tool/call`、`tool/result`、`step/end`、`turn/end`、`session/title`），序列号连续、
时间戳单调递增。导入的会话通过 `sessionPersistence.create()` 物化，并挂到唯一的
`会话同步` 工作区 `~/.dsh/conversation-sync/workspaces/sync`。是一个工作区，而不是
每台机器一个：`dsh-workspace` 的 `attachSession()` 只有在会话的 `cwd` 恰好解析为
工作区路径时才不会抛错，而 `candidateMatches` 也按同样的相等性过滤，所以按机器分目录
就必须各自成为一个工作区。机器改为通过会话标题前缀来区分
（`BAAI-Ascend · <title>`；本地会话保留裸标题）。活跃会话通过 `Session.append()` 追加，
这样 agent 循环才能看到它们。

v4 格式很严格，其中两条规则很容易出错，而且只有在回读日志时才会显现：

- `tool/result` 必须是一等公民的 **`role: 'tool'`** 消息，其 `toolCallId` 等于
  `source.callId`，内容为纯文本。旧的形状（`role: 'user'` 包一个 `{type: 'tool-result'}`
  块）会被拒绝，报 *"requires a tool-role message"*。
- 每个 `tool/call` 都必须先在前面的 `assistant/message` 中作为 `{type: 'tool-call'}`
  块**声明**，且 `id`/`name`/`arguments` 相同。否则日志解析失败，报 *"has no advertised tool lifecycle"*，
  整个会话会被读成损坏的。

一轮中的多条 assistant 记录（例如先推理后回答，或工具结果之后的回答）在同一个轮次内
各自拥有自己的 `step/start`…`step/end` 对；把它们合并成一个 step 会丢掉第一条之后的
所有消息。

**DSH → 外部（`out`）。** 已绑定 DSH 会话上的新事件按 DSH 序列号读取——不只是消息：
`tool/call` 与 `tool/result` 也会读出来（见 `lib/dsh-sessions.js` 的
`readDshSessionExchanges`），这样一对工具调用能完整跨过去。随后每种工具从
`lib/native.js` 得到它自己的原生行格式，带上 `dshSyncId` 标记，通过该机器的传输层追加
到外部文件。每会话的序列水位线可防止重复。

为什么要单独一套写出器，而不是复用适配器的渲染器：一行扁平的
`{"role":"user","content":"…"}` **我们的**解析器读得懂，但那个工具读不懂。Claude Code
需要 `parentUuid` 链、`cwd`、带模型名的助手消息以及 `tool_use`/`tool_result` 块；Codex
需要一个 `session_meta` 头部，以及追加时保持递增的 `ordinal`。CI 的 `native` 场景会导出
一个会话再导入回来并断言消息条数不变，所以连真实工具都会拒绝的形状会让构建失败。
有两种形状需要特别处理，逐工具细节见 [FORMATS.zh-CN.md](FORMATS.zh-CN.md)：
Codex 的 rollout 还会把每个用户回合写成 `event_msg` 行（它的列表靠**事件流**判断线程里
有没有用户文本，而不是靠 `response_item` 行）；Gemini 的文件是补丁日志，所以写出器只发
**一条**携带完整消息列表的 `$set`，并在追加前先回放文件里最后一条 `$set`。
另外，**放在哪里本身也是契约的一部分**——`lib/layout.js`（`suggestPath`）按对真实文件核对
过的规则推出每种工具自己的路径与 id：Claude 是 cwd 别名目录下的 `<uuid>.jsonl`，Codex 是
`YYYY/MM/DD` 下的 `rollout-<time>-<uuid>.jsonl`，Kimi 是
`wd_<project>_<sha256(cwd)[:12]>/ses_<uuid>/agents/main/wire.jsonl` 外加供列表用的
`state.json`，Gemini 是 `~/.gemini/tmp/<projects.json 别名|sha256(root)>/chats/` 且头部
`projectHash` 要与之匹配。形状正确但放进自造目录，就是工具永远列不出来的会话。
逐工具的字段规则见 [FORMATS.zh-CN.md](FORMATS.zh-CN.md)。DeepSeek 导出 ZIP 和
OpenCode 是只导入的；TRAE IDE 只允许离线导出（TRAE 运行时拒绝写入，详见 FORMATS）。
未知的 DSH 会话 id 会失败并提示 *"DSH session … does not exist; re-select it on the left"*
——以前它会返回 `written: 0`，就好像导出成功了一样。

**双向运行** 会带上 `dshSyncId` 标记与 DSH 序列水位线，防止无限回传；配置的方向决定运行哪几条腿（见下文「两种双向方向」）。

**刷新节奏。** 两条独立的时间表，在面板上也有各自独立的控件。**会话刷新**
（`scanRefreshHours`，默认 12 小时）由 30 秒 tick 检查是否到期，到期就重扫已启用的机器并
重新读取 DSH 会话列表；**刷新会话** 按钮调用 `sessions {force:true, wait:false}`，启动重扫
但不阻塞窗口。**绑定刷新**（`bindingRefreshHours`，默认 1 小时；面板提供五档间隔——
10 分钟、30 分钟、1 小时、3 小时、6 小时，`normalizeBindingRefreshHours()` 会把其它取值
吸附到最近的一档，0 或非法值回退到 1 小时）由 `pollIntervalMs` tick
检查是否到期，到期就重新比较每个已勾选且启用的绑定两端；**刷新绑定** 按钮调用
`refreshBindings`，立刻对所有绑定做同一件事。两者都只更新状态、绝不写入；同步始终是显式
的 `sync` RPC。每次同步完成后，还会通过同一个 `refreshBindingsStatus()` 对刚同步的绑定
再刷新一次，因此“较新一侧”反映的是同步之后的状态。会话树高度是 `treeHeight` 偏好
（默认 240px，限制在 120–640px）：拖动会话树下方的握柄，松开时通过 `setPreferences`
保存。插件停用时会释放所有定时器与 SSH 连接。

## 自动回滚 / 失败诊断

在任何外部写入之前，`SyncRollback.begin()` 会把外部文件复制到
`~/.dsh/conversation-sync/backups/` 下带时间戳的备份中，并记录 DSH 序列水位线。
如果任何步骤失败，`SyncRollback.fail()` 会：

1. 从该备份还原外部文件（针对 `out`/`both` 方向），
2. 给出可读的 `reason` 以及用户在重试前必须满足的 `conditions` 列表
   （例如修复 SSH 密钥权限、检查主机可达性、让路径可写、腾出磁盘空间、
   提供有效的 DeepSeek 导出、修复 DSH 会话），
3. 把失败、备份路径和清理提示存入绑定状态，并在界面中原地渲染出来。

DSH 侧**绝不**通过直接操作文件来修改。如果失败前事件已经追加进了 DSH，报告会指示用户
通过 DSH 界面删除它们（第三方插件不得截断其他组件的会话日志）。

> **警告——回写会修改活跃文件。** 导出会把行追加到原工具活跃的会话文件里。每次写入前
> 都会备份，失败时会还原，但仍可能发生数据丢失。对不能承受丢失的来源，请自行备份，
> 并关闭 `out`/`both` 方向。

## 存储与生命周期

- 绑定、游标、DSH 序列水位线、上次同步状态和失败报告存放在 DSH 存储域
  `conversation_sync`（JSON 后端，版本 1）中，表为 `bindings` 和 `states`。
- 机器列表、发现的会话和密钥路径引用保存在内存中，并由发现 tick 刷新；密钥路径是
  持久化的 DSH 凭据。
- SSH 走系统 `ssh` 二进制，而不是捆绑的 SSH 库。这不是偏好问题：`ssh2` 带有原生构建脚本，
  除非 *profile* 通过 `allowBuilds` 显式选择加入（而插件无法提出这个要求），否则 pnpm
  拒绝安装带未批准构建脚本的依赖。把它声明为可选 peer 意味着干净安装后根本没有 SSH，
  每台远程机器都会以 `Cannot find package 'ssh2'` 失败。改用 `ssh` 去掉了原生依赖，
  并继承用户真实的 `~/.ssh/config`：`ProxyJump`、`IdentityFile`、`Include`、`Match` 块、
  agent 转发和 `known_hosts` 的行为都与用户在终端里完全一致。如果 `ssh` 不可用，
  旧的 `ssh2` 路径仍作为后备保留。
- 认证分三步解析密钥：为本机器保存的路径，然后是主机自身在 `~/.ssh/config` 中的
  `IdentityFile`，再到常规的 `~/.ssh/id_ed25519` / `id_ecdsa` / `id_rsa`。已保存但不再
  存在的路径会回退到后面的步骤并记录警告，而不是让机器失败，因为密钥被移走以前意味着
  「完全没有会话」且没有任何提示。`.pub` 路径表示「使用 agent」。
- 连不上的机器只报告一次。传输层会记住连接级失败（认证、拒绝、DNS、主机密钥、超时），
  该传输层上的后续命令都会立即失败，因为发现流程会先取远端 home 目录、再取每个工具根目录：
  没有这个机制，一台宕掉的主机要付出四次完整连接尝试，并产生四份相同的错误。用真实的、
  含不可达主机的 `~/.ssh/config` 实测，每台机器的扫描时间从 70-112s 降到约 5s。
- 一次扫描用一个 `find` 向每个根目录索取整棵树，并用一个 `wc`/`stat`/`head` 取每个文件的
  大小、行数和开头字节。这在隧道上很重要：第一版每次往返只列出一个目录，并按 256 KB
  分块读取最多 8 MB 来数行，对于一台有 55 个 rollout 的主机，这相当于大约 1900 次往返——
  扫描永远跑不完。现在同一台主机约 20 秒就能完成。
- 主机密钥由 `ssh` 自身通过用户的 `known_hosts` 检查，此外还会记录到插件数据目录的
  `known_hosts.json` 中，供 `ssh2` 后备路径使用。默认 `hostKeyMode` 是 `accept-new`：
  首次见到的服务器会被信任并记录（trust on first use），而*发生变化的*密钥会被拒绝——
  这正是关键的情形，因为一台你已经在同步的机器上的主机密钥变化，意味着机器被重建或遭到
  中间人攻击。设为 `verify` 可连未知服务器一并拒绝，设为 `off` 则跳过检查。这里刻意不静默：
  拒绝会通过常规的失败诊断报告出来，并说明该怎么处理。
- 每个绑定跟踪两个游标，而且它们是不同的数字。`dshSeqs` 记录 DSH 会话已经写到哪里
  （导入游标）；`outSeqs` 记录其中有多少已经被复制到外部文件（导出游标）。共用一张
  map 曾是一个真实的 bug：导入一段对话会把共享游标推到末尾，于是之后第一次导出会认为
  没有新内容，写出一个空文件。
- 连接按机器池化：发现每 30 秒运行一次，每次同步轮询也需要同一台主机，所以没有连接池时
  每个 tick 都会为每一跳新建 TCP 连接、密钥交换和认证。池化连接只有在调用于链路层失败时
  （SFTP 通道死掉、socket 断开）才丢弃；像「那个文件不存在」这样的普通错误会保持连接，
  因为重连会每个 tick 浪费一次握手。插件卸载时会关闭连接池，因此重新加载不会泄漏 socket。
- system-ssh 传输层为每台机器保持一条多路复用的主连接
  （`ControlMaster`/`ControlPersist`），而不是每次调用一条 SFTP 通道，因此扫描多个根目录
  只需一次握手，而不是每条命令一次。
- 创建目录时逐级遍历路径，而不是使用 `fs.mkdir(..., {recursive: true})`。在 Linux 上，
  当文件系统对一个已存在的父目录返回 ENOENT 时（`/proc` 就会这样），递归 mkdir 可能
  无限循环，导致整个同步挂起且没有错误；逐级遍历会把它变成正常的报告失败。每个本地
  文件系统调用也有 30 秒上限，因此卡死的挂载不会无限期拖住轮询循环。
- HTTP 路由 `/api/conversation-sync/rpc`（POST）暴露 `status`、`machines`、`sessions`、
  `bindings`、`setKey`、`pair`、`unbind`、`sync`。和所有 DSH Web 路由一样，它仅限所有者
  访问。在存储打开之前它返回 `503 not ready`；面板把它当作加载状态，因为把它渲染成
  「没有会话」会让面板刚打开的头几秒看起来是空的。

## 导入的会话必须被「宣告」，而不只是被写入

写一份会话日志和创建一个会话是两件事，只有后者会告诉宿主的其余部分：这个会话存在。

`ctx.sessionProjectionCache` 为每个会话保存一行持久记录，写入时机是它收到
`session/created` 事件——该事件由 `SessionStore.announce` 发出，而 `announce` 只对
经过 `sessions.prepare` 的会话执行。插件若直接调用
`ctx.sessionPersistence.create(...)`，写出的日志完全合法，但没有任何东西去宣告它，
于是投影行永远不会被写入。会话本身仍能打开（读取时会从日志重建），但每一个
「优先读缓存而不是读日志」的列表都会迟到，或者根本看不到它。

0.2.2 没有宣告这一步可走，缓存为此提供了 `coldSnapshot(header, 0, events)`。该方法在
0.2.3+ 已被移除，替代做法是按宿主自己的方式存储会话：

```js
const data = await ctx.sessionData.create(header, { seed: events, signal })
const handle = await ctx.agents.createFromData(data, { mode: 'create', signal })
await handle.dispose()
```

`createFromData` 负责存储种子、宣告会话并接管这份数据；`dispose` 随后释放 agent。
本插件在两个服务都存在时这样做，都不存在时退回旧的「先写日志再 `coldSnapshot`」路径
——这正是同一个发行版能同时覆盖两条版本线的原因。结论来自实测而非推断：在
0.3.0-rc.1 与 0.3.0-rc.2 上导入后，`storages/session_projcache/sessions/<id>.json` 里出现了该会话的
创建行；而走不到新路径的构建上，`session_projcache` 目录根本不存在。

## 为什么凭据名称是生成的，而不是派生的

保存的 SSH 密钥路径位于 DSH 凭据库中，通过一个引用名称寻址。该库强制
`REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/`，并在加载时校验整个 YAML 文件——
不符合该语法的名称会在启动时变成 `TypeError`，而不是警告。

机器 id 并不是合法的标识符：`ssh:BAAI-Ascend` 带有冒号和连字符。早期版本通过拼接来
构造引用，`conversation-sync/ssh-key/${machine.id}`，于是保存密钥路径会把
`conversation-sync/ssh-key/ssh:BAAI-Ascend` 写进 `~/.dsh/.credentials.yaml`，
导致 DSH 再也无法启动。插件自己也修不了：它根本没机会运行。

现在引用是生成的：

```js
keyRefFor('ssh:BAAI-Ascend') // conversation_sync_ssh_key_ssh_BAAI_Ascend_1e701114
```

语法之外的每个字符都会变成 `_`，原始 id 的截断 SHA-1 可防止两个归一化后相同的 id
（`ssh:A-B` 与 `ssh:A_B`）共用同一份凭据。`isValidKeyRef()` 守卫每一次读写，因此
不符合语法的名称会被当作「没有保存任何内容」，而不是抛错。

`keys` CI 场景断言的是 YAML 文件而不是 RPC 回复，因为只有到下一次进程启动才被拒绝的
名称，单元测试是看不见的。1.0.5 及更早的构建会写出这样的名称；这些版本从未发布到 npm，
因此任何已发布版本都不可能产生这样的名称。

## Testing

`npm test` 运行 402 个单元测试（`node:test`，不需要网络也不需要 DSH）。每种工具格式在
`test/fixtures/` 里都有一个 fixture，会被推过真实的流水线——
`readJsonlDelta` → `buildEvents` → `messagesFromEvents`——因此断言针对的是导入后的对话
内容，而不是内部结构。`test/dsh-sessions.test.js` 固定了列表契约（一行的 `count` 是消息数，
绝不是原始事件数）以及导出所需的 `strict` 读取。`test/openssh.test.js` 通过在 PATH 上放置
一个替身 `ssh` 来驱动 system-ssh 传输层，于是命令构造、shell 引号处理、退出码映射以及
「只失败一次，而不是每个根目录失败一次」的缓存都能在没有服务器的情况下被覆盖。
`test/client.test.js` 通过桩模块加载器加载 `client.js`，让浏览器那一半也可测：当某个 service
被使用却不在 `inject` 中时（这是一个真实的 bug——没有 `sessions`，侧边栏永远不知道刚导入
的会话）、当 `settings.section` 条目未注册时、或当某个 `en`/`zh` 键发生漂移时，测试都会失败。
`test/native.test.js` 覆盖 `lib/native.js` 里的写出器：它断言每种工具要求的信封（Claude Code
需要 `parentUuid` 链和 `cwd`，Codex 需要 `session_meta` 与递增的 `ordinal`）、追加时继续
编号而不是重复使用，以及工具结果绝不会变成用户消息。对 Codex 来说这层信封不是装饰：
`history_mode: 'paginated'` 决定助手消息到底存不存在，`task_started` 记录才是「一个轮次」的
来源，`item_completed` 事件才是「一条消息」的来源，所以 `test/native.test.js` 断言的是完整的
记录序列，而不只是头部是否存在。`test/codex-backfill.test.js` 覆盖选择器的刷新：Codex 自己的
界面从 `state_5.sqlite` 读会话列表、从不扫描 rollout 目录，因此导出的 rollout 在工具扫描之前
是不可见的。测试钉住了它生成的脚本（两个 JSON-RPC 调用、`CODEX_HOME` 导出、先搜扩展目录再
搜 `PATH`），以及没有 shell 的机器会被跳过，而不是在本地对着远程路径执行。CI 的 `native`
场景把闭环补上：导出一个会话再导入回来，于是连真实工具都会拒绝的形状会让构建失败。

`scripts/ci/` 存放 harness 级别的检查，正是它们能抓住单元测试 fixture 抓不到的格式 bug：

| 脚本 | 用途 |
| --- | --- |
| `install-dsh.mjs` | 安装一个 DSH 版本，使其能在纯 Node 下真正运行——它从 registry 读取 `@deepseek-ai/dsh-app-boot` 的 peer 范围，因为 npm 不会安装传递依赖的 peer |
| `harness.mjs` | 共享的 profile 引导、健康行等待、激活检查与 auth-cookie 握手 |
| `boot-check.mjs` | 「这个 DSH 版本是否支持插件」：安装、启动、导入、回读 |
| `recent-versions.mjs` | 从 npm 解析 CI 矩阵：最新 3 个稳定通道（正式版/rc）与 3 个开发通道（alpha/beta）DSH 版本，跳过已知损坏版本，并读取每个版本要求的 Node 版本 |
| `scenario.mjs` | `import`、`export`、`native`、`formats`、`failure`、`empty`、`reimport`、`codex`、`panel`、`scan`、`direction`、`keys`、`ssh`、`safety`、`placements`、`bindings`、`continuation`、`traeide`、`traeideRounds`——在真实 RPC 接口上走完用户旅程 |

`.github/workflows/ci.yml` 运行三个 job：

| 任务 | 证明了什么 |
| --- | --- |
| `unit` | 纯模块行为正常，覆盖最旧的支持版本 Node (24.9.0) 和最新的 24.x |
| `compatibility` | 插件在**最新 3 个稳定版 + 3 个开发版 DSH 版本**上都能激活并导入对话 |
| `functional` | 在全部六个版本（3 稳定 + 3 开发）上走用户旅程：导入、导出、全部支持的格式、失败报告、不重复重新导入、显式同步方向被遵守、SSH 密钥解析顺序、通过 SSH 传输层完成一次完整的发现与导入，Codex CLI / Claude Code / Antigravity / WorkBuddy / TRAE / Kimi Code 的多轮双向续聊，加密 TRAE IDE 数据库的三轮双向续聊，以及该数据库的扫描、导入与离线导出 |

只有 `boot-check` 退出 0，一个版本才算受支持，这要求既没有 bundle 激活失败，也确实有
对话落进了 DSH 会话。版本列表在运行时由 `scripts/ci/recent-versions.mjs` 解析，而不是
写死在 workflow 里，因此矩阵不会悄悄腐烂：按发布时间取稳定通道（正式版与 `-rc.*`）最新
3 个、开发通道（`-alpha.*`、`-beta.*`）最新 3 个。上游真正损坏的版本会连同原因列在该
脚本的 `BROKEN` map 中，跳过时不会占用该通道的名额，并表现为 CI 警告而不是红灯 job。

在本地对任意已安装的 DSH 运行 harness：

```bash
node scripts/ci/install-dsh.mjs --version 0.2.2-rc.5 --dir /tmp/dsh
node scripts/ci/boot-check.mjs --dsh /tmp/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js \
  --tarball "$(npm pack --silent)" --home /tmp/dsh-home
```

harness 需要 `pnpm` 在 `PATH` 上（`dsh plugin add` 会调用它），并且需要绝对的 tarball 路径——
`dsh plugin add` 会先切换到 profile 目录，因此相对路径会被当作 registry 包名来解析。

### 发布

`.github/workflows/publish.yml` 在 `v*` tag 上运行，除非 tag 等于 `package.json` 的版本且
tarball 包含插件运行时需要的文件，否则拒绝发布，然后用 **npm Trusted Publishing (OIDC)**
发布——没有长期有效的 token。npm 会验证 workflow 的 OIDC 身份，并为该版本附上
provenance 声明。

这需要一次性手动设置：该包的 npm 设置页面需要一条 *Trusted Publisher* 记录，指向本仓库和
这个 workflow 文件。没有它，发布步骤会在认证时失败。

带有「Bypass 2FA」的细粒度 token 已被刻意弃用。npm 正在弃用用于直接发布的 2FA 绕过
token，而没有该标志的 token 认证正常，随后会以 `EOTP` 加上一个 CI 里没人能打开的浏览器
URL 告终——第一次打 tag 的发布正是如此。

### 只有 harness 才能发现的问题

这个插件里有几个缺陷对单元测试不可见，因为它们存在于 RPC 接口与模块之间的接线处，
而不是某个模块内部：

- `tool/result` 按已废弃的 V3 形状写出——每个含工具调用的对话都导入失败；
- `tool/call` 没有在前面的 `assistant/message` 中声明——会话日志随后回读为损坏；
- `syncAll` 丢掉了它的方向参数——点击导出却执行了导入；
- 导出游标与导入游标共用一张 map——第一次导出写出空文件却报告成功；
- 没有记录的导入物化出了一个只有标题的会话——已压缩的 rollout 看起来导入成功，
  却什么也不显示。

`empty` 场景固定了最后一个问题：它导入一个真实的已压缩 Codex rollout，断言导入被拒绝
并给出原因、没有创建会话，且列表里没有留下死绑定。

`direction` 场景专为 `syncAll` 和游标缺陷而存在。它把一个存储为 `in` 的绑定用显式 `out`
同步，并断言文件收到了内容；只有在这个层面上该 bug 才可观察。

`bindings` 场景覆盖绑定契约，这些都是单元测试触及不到的：新绑定是手动的
（`autoSync === false`）且被勾选，会话刷新默认 12 小时、绑定状态刷新默认 1 小时，
列表会报告哪一侧更新，`refreshBindings` 只重新比较而不写入，同步完成会返回该绑定刷新后的
比较结果，五档绑定刷新间隔可以往返保存，取消勾选会把该绑定从批量运行中移除（证据是它的
`lastSyncAt`，因为配对本身就执行了第一次同步），重新勾选会把它放回去并写入一个非空文件，
方向 `auto` 在没有任何变化时什么都不做、一旦来源被追加就会同时跑两个增量方向，方向 `newer`
在来源被编辑后只导入（`direction: 'in'`）而两侧一致时什么都不做。

`traeide` 场景把一个加密的 SQLCipher 夹具放到
`$HOME/.config/Trae CN/ModularData/ai-agent/database.db`，扫描它，用 `auto` 方向配对
`traeIde` 绑定，断言 DSH 会话被创建、重复同步是空操作；再把一个由 Claude 夹具导入得到的
DSH 会话导出到第二个 TRAE IDE 会话，断言扫描到的消息数增长，并且重新导入该 TRAE 会话能
读到追加的轮次。CI 中无 TRAE 进程运行，所以本机的 `-wal`/`-shm` 离线守卫满足。

`traeideRounds` 场景是 TRAE IDE 版本的 `continuation`：先用与插件导出相同的原生行形状
（history_v2 + agent_run + 完整 finish，进程守卫用 stub）直接向加密夹具库写入一轮 TRAE
侧后续，再同步进 DSH；接着通过一个小 Claude 转录让 DSH 增长，再同步回 TRAE。共三轮，
每轮断言恰好导入/导出一对用户+助手消息、文本只出现一次、DSH 回显不会绕回、每导出
一对 TRAE IDE 行的计数恰好 +2，并验证重复同步是空操作。

`continuation` 场景对 **Codex CLI、Claude Code、Antigravity、WorkBuddy、TRAE、Kimi Code** 各跑三轮双向续聊：每轮先向
外部工具的原生转录追加一次后续问答并同步进 DSH；随后一次重复同步必须是空操作；再让 DSH
自己增长（把另一份转录导入同一个 DSH 会话，效果等同于用户在 DSH 里继续提问），主绑定必须
把这一轮以该工具自己的原生格式恰好导出一次，并且不会把刚导出的内容当作回显再导入。
三轮里还会断言每次后续导入/导出恰好一对用户+助手（2 条记录），问题和回答在工具的原生规范行中各只出现一次。
这个场景暴露了一个真实的比较 bug：DSH 建会话时写入的元数据事件带的是当前墙钟时间，而导入
的后续问答带的是原转录里更早的时间戳，于是日志明明增长了，“最新事件时间”却没变。
`state.dshEventCountAtSync` 记录上次同步时日志的事件数，`compareSides()` 把事件数变化
也视为 DSH 有变动。

## 标题是对话的一部分

DSH 的会话头部没有标题字段：`dsh-session-title` 折叠的是日志中最后一条 `session/title`
事件（`events.findLast(item => item.type ===
'session/title')`），因此改过两次名的会话显示的是第二个名字，而只读头部会看到过期的名字。
所以 `listDshSessions()` 读取最新的标题事件，`readDshSessionTitle()` 为导出路径返回相同的值。

另一个方向上，标题作为 `dshTitle` 字段随导出的行一起走。`titleFromLine()` 在解析任何 JSON
之前先检查这个标记——一次扫描会从完全不知道 DSH 标题的工具里读取成千上万行——而
`readJsonlDelta()` 会把它找到的第一个标题附到返回的每条记录上，因此即使会话是新建的，
导入也能恢复名称。

「标题属于对话」这条原则引出两条规则：

* 没有随行标题的导入会以第一条用户消息命名，绝不以文件路径命名。绑定的 `name` 默认是
  外部路径，直接把它传下去会让每个导入的会话都以文件名命名——第一个端到端断言抓到了它
  （`the session is still named after its path`）。
* 一行的 `name`（工具自己的 id）保留作绑定键，但只作为小字次要信息显示。读者看到的是
  标题，因为 UUID 和 rollout 时间戳无法区分两段对话。

## 三行也可以是对话

Codex 会把几种 rollout 写进 `~/.codex/sessions`。它们靠 `session_meta.payload.thread_source`
区分：

- `user` —— 一个人发起的对话。
- `guardian_review` —— 对另一个线程的自动评审。
- `subagent` —— 由另一个会话派生的 worker。

在开发所用的机器上，40 个可读 rollout 中有 18 个是 `user`；其余都是自动生成的。只有勾选
**automated threads** 时面板才会列出这些自动线程，因为「我自己的会话去哪了」是一个被
报告过的问题，而答案是「它们在那里，只是和 22 个评审混在一起」。

被摘要过的线程恰好只剩三行：`session_meta`、一个负载为
`{"type":"compaction","encrypted_content":"…"}` 的 `response_item`，以及
`event_msg/thread_settings_applied`。压缩正文是加密的，所以没有东西可导入。
`scanLines()` 对这些行报告 `importable: false`，面板把它们渲染成灰暗且不可选，
机器标题会打印出它们的数量。在此之前，它们看起来和普通行一样，选中一个后只会在点击之后
报 `sync failed: … has no importable messages`。

`compacted` **不是**「我们看见了压缩标记」，而是 `importable === false`。用标记作判据
看起来精确，实际上是错的：Codex 的 `session_meta` 一行就有约 19 KB，8 KB 的头部窗口
结束在**这一行内部**，永远到不了那条 compaction 负载。于是开关是关的，压缩存根却还留在
屏幕上。空才是诚实的信号——含有真实消息的线程永远不会是空的——标记只作旁证。
`test/discovery.test.js` 用 40 KB 的 `session_meta` 把这个情形固定了下来。

构建过程中发现两个坑，如今都已写进测试：

1. **大小不是证据。** 第一版根据「读了多少字节」判断 `importable`：窗口在文件末尾之前
   结束，就认为「里面一定还有对话」，于是大文件被当作对话、小文件不被当作对话。拿真实
   数据一量，这条规则恰好是反的——30 个 Claude 会话里有 15 个被隐藏（其中四个是小文件但
   含有完整一轮问答，十三个在 150 KB 左右），而所有超过 624 KB 的文件仅凭体积就被列出。
   现在扫描会问该工具自己的适配器：读到的字节里有没有消息或工具调用；如果答案是没有，
   就读一个尾部窗口再放弃。一个文件是对话，是因为它**装着**什么，而不是因为它有多大。
2. **坐在用户位置上的人不是用户。** Codex 会把 `<environment_context>`、
   `# AGENTS.md instructions`、`<external_ide_context>` 以及它自己的多 agent 简介作为
   `role: "user"` 消息注入。从这些消息取标题时，每一行都读成
   `<environment_context> <cwd>/Users/…`。`isInjectedText()` 会跳过它们；标题应该是人真正
   打出的第一句话。

归档的线程会移到 `~/.codex/archived_sessions`，不再位于 `sessions/` 下。该目录也会被扫描——
否则归档一段对话会让它从列表里消失，即使文件完好无损。

## 闲置的面板不应该有成本

面板打开时会轮询，而每一次轮询过去都会为每个绑定向宿主询问「哪一侧更新」。每次比较都是一次
跨该绑定传输的 `stat`，在 SSH 上就是一次网络往返——于是留在后台标签页里的面板会每五秒钟
拨一次每台远端机器，永远如此，只为了回答一个没人正在看的问题。改动有三处：

- 用 `document.hidden` 控制定时器。隐藏的标签页不做任何事，重新可见时立刻刷新一次，用户
  回来时面板不会是过期的。
- 比较结果缓存两秒，并按 Promise 去重，所以两个同时在飞的轮询共享一次 `stat` 而不是叠加。
  同步成功或失败都会清掉对应条目，因为此时两侧都刚刚变动，缓存答案按定义就是错的。
- 每次 `load()` 取一个世代号。一次慢轮询如果用户在按下按钮之后才返回，就会把它那份更旧的
  快照写到更新的快照之上——面板可能刚被用户勾选就显示成未勾选。现在过期响应会被丢弃，
  而不是被应用。

## 机器要被扫描，是因为用户勾了它，不是因为它被配置过

`~/.ssh/config` 是一份「用户这辈子配置过的所有机器」的清单。这台机器上有十四台：跳板机、
构建服务器、一个早就不存在的容器、别人的工作站。默认全扫一次错在三个地方——冷启动要
110 秒；三台连不上的机器让连接超时永远在跑；面板里塞满了用户从没关心过的机器上的会话。

所以开关是按机器来的，默认是**关**：

- `preferences.scanMachines` 是「机器 id → `true`」的映射。不在映射里就是关——正是这一点让
  默认值是安全的。本地机器根本不进这个映射：它永远被扫描，因为它是每个绑定的 DSH 那一侧，
  而且只要几毫秒。
- `setPreferences` 对这个映射是**合并**而不是替换。面板一次只发一个开关
  （`{ scanMachines: { 'ssh:host': true } }`），替换会把其它每一台机器悄悄关掉——这种 bug
  要等用户发现自己没碰过的机器不再被扫描时才会暴露。
- 拨动开关会立刻清缓存并起一次扫描，而不是等 30 秒的定时器。取消勾选还会**丢掉**那台机器
  已缓存的行，所以刚被关掉的机器不会一直显示它的会话直到下次重启。
- 关掉的机器显示「这台机器没有开启扫描……」，而不是一个空列表。空列表是对机器的断言，
  这句话是对设置的断言，两者不能长得一样。

`scan` 这个 CI 场景把上面每一条都钉住了，而且用一个会把每次调用追加进日志的假 `ssh` 来证明
「根本没拨过」：冷扫描之后日志是空的，勾了两台里的一台之后日志里只有那一台。用时间断言
是分不清「没扫描」和「扫了但很快」的。

## 面板在应用启动时就加载，而不是等被打开

以前，打开页面是整条链路上第一次向宿主索取会话列表的动作。两个后果：点击之后的第一帧永远
是转圈，因为缓存按构造就是空的；而从没打开过页面的用户根本没触发过扫描，所以数据永远停在
上次访问时的样子。

现在 `apply()` 在客户端挂上时就预热缓存——`status`、带 `wait: false` 的 `sessions`、以及
`machines`——并在三秒后重试一次，覆盖「客户端已挂上、宿主还没打开存储」这个窗口。
`wait: false` 是这一切免费的原因：有该扫的就起一次扫描，然后立刻返回缓存里已有的东西，
所以预热永远不会因为某台慢机器而卡住界面。

## 面板不能等最慢的那台机器

面板曾经永远停在「正在加载会话……（插件宿主还在启动）」。问题不在宿主：它 12 毫秒就回答了
`status`，而且是 `ready: true`。真正花掉 **119 秒**的是 `sessions` 路由，它会等待对全部机器
的一整轮扫描，而这次调用正躺在面板的 `Promise.all` 里——于是一个像素都没画出来，连立刻就能
拿到的版本号也没有。

扫描慢是有真实原因的。十四台机器里有十三台加起来不到 20 秒；只有 `BAAI-Ascend` 一台就花了
100 秒，因为它的跳板机每次往返约 700 毫秒，而每条 rollout 需要三次往返。四处改动：

- **`sessions` 不再总是等待扫描。** `{ wait: true }`（或没有 `wait: false` 的 `force`）仍然等待，
  CI 场景需要这个行为。其余调用立刻返回当前缓存并在后台开始扫描，所以面板能先用已知内容画出来。
- **快照如实说明自己不知道什么。** 它带着 `scanning` 和 `pending`（尚未回报的机器 id），
  树里对它们显示「正在查找这台机器上的会话……」。没回报的机器不能看起来像一台没有会话的机器。
- **每台机器各自保留结果和各自的两分钟 TTL。** 过去整块缓存共用一个 TTL，30 秒的定时器会把
  一轮从没跑完的扫描重新开始，于是慢机器被无限重扫、永远没机会贡献结果。
- **面板收到哪个 RPC 就先应用哪个。** `load()` 发五个调用；过去一个失败就藏起另外四个。现在
  每个分支在世代号保护下各自应用自己那一片，`loading` 由 `status` 的回答清掉。

最后一条由 `panel` CI 场景钉住，改动前值得先读它：这个卡顿必须被*制造*出来，而显而易见的方法
都不行。大量本地 rollout 扫描只要 70 毫秒——堆数量什么也证明不了。拒绝连接的端口会立刻失败。
真正有效的是一个只接受 TCP 连接却一言不发的 `net` 服务器，`ssh` 会在自己的 `ConnectTimeout`
之后死于 banner 交换；此外 `IdentityFile` 必须真实存在（否则传输层在拨号之前就拒绝了）。场景
随后断言快速回答在五秒以内、等待的扫描超过一秒，且快速回答至少比它拒绝等待的扫描快五倍——
因为在一个「本来就快」的机器上跑绿，什么也证明不了。

## 面板依赖哪些「必须成立」的细节

有三处细节很容易写错，因为它们都是静默失败：

- **RPC 路径是根绝对路径。** 路由挂在 `/api/conversation-sync/rpc`。相对的 `api/…` 在
  外壳挂载于 `/` 时能用，一旦应用被部署在某个路径前缀下就会 404。
- **样式表活在 effect 里。** `<style>` 节点只追加一次，并在插件卸载时移除。只追加不提供
  清理函数，会让 CSS 在禁用或重载之后残留，而模块级的「已应用」标记会让再次应用永远无效。
- **slot 标签是函数，不是字符串。** 侧边栏和设置导航调用 `t('settings.nav')`；宿主在语言
  修订变化时重新读取标签。硬编码的标签会让英文用户看到中文，而且永远不更新。

`locale/*.json` 里的 `meta.detail` 是第四处：宿主会读取该路径，如果文件不存在就报
`plugin-manager/detail-unavailable`，而**不会**回退到 README。中英两种语言都直接指向项目
根目录的 README（`README.md` / `README.zh-CN.md`），所以插件详情页显示的就是仓库的介绍
本身，并跟随界面语言。两个文件都随包发布（`files`），`test/manifest.test.js` 固定住
`meta.detail` 指向它们且文件存在，同时也覆盖宿主按名字读取的其它 manifest 细节
（`exports`、bundle patch、`engines.dsh`、可选 peer）。

## 状态条用于暴露过期的宿主

`{action:'status'}` 报告 `version`、`startedAt` 以及最近 20 条活动记录。这不是装饰：
每次页面重载都会重新提供客户端 bundle，而宿主进程要等应用重启才会换掉旧代码，所以更新后
面板可能调用宿主从未听说过的 action（`unknown action: setBindingAll` 正是这种情况）。
显示正在运行的版本让这种不匹配变得可见而不是神秘，而且现在每次配对、同步和删除都会记录
一行，于是一次点击的结果能在重载后保留。

## 两种双向方向，以及为什么两者都存在

`auto` 和 `newer` 回答的是不同的问题，这就是面板提供两者而不是一个「双向」开关的原因：

- **`auto` —— 双向增量。** 默认值。只要任一侧自上次同步后有变化，两个方向都做增量追加
  （先导出、后导入）；两侧一致时结果为 `none`，什么都不会写入。它不选单一「较新」赢家，
  因为两侧在两次同步之间各自续聊的内容都必须保留。
- **`newer` —— 用较新的覆盖较旧的。** 比较两端，只运行来自较新一侧的那条腿：来源更新时
  为 `in`，DSH 更新时为 `out`，两侧一致时什么都不做。来源缺失或为空时只能导出。这条腿仍是
  增量的——把较旧一侧补齐到较新一侧已有的内容，不会截断较旧的文件。
- **`both` —— 历史存储值。** 1.2.2 之前保存的绑定可能仍是 `both`，它过去表示「两边互相
  补齐」，这正是现在 `auto` 的行为，所以读取或同步旧绑定时会把 `both` 规范化为 `auto`。
  面板只提供 `auto`、`newer`、`in`、`out` 四个选项。

双向同步里两个环节的顺序很关键：**导出先于导入**。先导出会推进 `state.outSeqs`，越过所有
等待导出的 DSH 消息；如果先导入，外部工具的新消息会先追加进日志，导出游标随后被推到日志
末尾，之前 DSH 侧的新回复就被静默跳过。`appendSession` 也不再信任 `state.dshSeqs`（它只
记录导入进度，用户一续聊就过期），而是读取实时日志当前长度作为下一个 seq，于是第二次续聊
的导入会接在用户自己的回合之后，而不会因 append-seq mismatch 被拒绝。

这里曾有一个真实的 bug，直到某个场景把它抓住：`state.outSeqs[sessionId]` 记录的是
**最后导出的 seq**，而 `readDshSessionMessages({fromSeq})` 把 `fromSeq` 当作**包含端点**的
起点。因此每次重复同步都会重新导出那一条消息，`both` 绑定每运行一次，文件就多出一行重复。
现在游标以排他方式存储（`seq + 1`），并且 `safety` 场景断言第二次运行 `both` 时导入 0、
写入 0。

另外两个游标 bug 是在真机上跑验收流程时发现的，都由 `codex` 场景钉住：

- **`both` 会把刚导入的内容再导出回去。** `syncIn` 把外部记录追加进 DSH 后没有推进
  `state.outSeqs`，于是同一次同步里的导出环节立刻把它们重新渲染了一遍：6 条记录的导入得到
  `imported: 6, written: 6`，rollout 里出现 14 个重复的 `ordinal`——而重复的 ordinal 会让
  Codex 把同一条消息重放两次。现在 `syncIn` 的每个分支都会把 `state.outSeqs[id]` 推进到
  刚追加的最后一条 seq。
- **被删掉的 rollout 永远不会重建。** 游标只有在它计数的那份文件还在时才有意义。用户删掉
  rollout（或某次失败的同步把它截断）之后，游标仍指向文件末尾之外，于是后续每次同步都报告
  成功却什么都没写。现在 `syncOut` 在目标文件不存在或为空时重置该会话的游标。

`codex` 场景同时断言了 Codex 自己强制的 rollout 契约：头部 id 必须等于文件名里的 UUID
（`thread/resume` 按文件名定位 rollout，而不是按 `session_meta.id`）、`history_mode` 必须是
`paginated` 否则所有助手消息会被静默丢弃、每条用户消息要开一个 `task_started` 轮次、每条
消息要以 `item_completed` 收尾、ordinal 必须唯一。

## 为什么侧边栏条目需要一个 `key`

`sidebar.panellist` 条目以 `id` 为键，但它打开的页面位于 `main` 插槽中，而后者以 `key`
为键。点击条目会调用 `ctx.layout.selectPanel(id)`，并且 `LayoutController.selectPanel` 会抛出

    layout.selectPanel: main panel "<id>" is not registered

除非 `ctx.slots.entries('main').some(entry => entry.options.key === id)`。
因此用 `id` 注册 `main` 会产生一个看起来已安装、却什么都打不开的条目——控制台没有错误，
也没有可见变化。两个值必须完全相同，`test/client.test.js` 断言的正是这一点。

图标是单独绘制的：侧边栏渲染
`renderFactorySlot('sidebar.panel.icon', {id, size, active}, {only: id})`，因此插件只需注册
panellist 条目（连同其组件），让侧边栏自己去取图标字形。

## 哪一侧更新

`lib/newer.js` 根据比较结果决定方向，而比较以 `lastSyncAt` 加上上次成功同步时记录的标记
（文件的 mtime 和大小、最新的 DSH 事件时间，以及 DSH 日志的事件数）为基准，而不是直接比较
两个时间戳。

原因是这两个数字含义不同。DSH 事件的 `time` 是对话自身的时间戳，因此导入一年前的
rollout 会写入一年前的时间戳；文件的 `mtime` 是它落到这块磁盘上的时间，所以复制一下就能
让古老的内容看起来很新。直接比较会把刚复制过来的旧文件永远判成胜者，下一次比较在
每次轮询时都会重新导入它——这正是实际发生的事：某个对话有 329 天历史的 fixture 被报告为
"the source changed 329d after DSH did"，因为它的 mtime 很新。

事件数之所以必要，是因为只看事件时间无法发现一次导入的后续问答：DSH 建会话时写入的
元数据事件带的是当前墙钟时间，而导入的消息带的是原转录里更早的时间戳，所以日志增长了，
“最新事件时间”却可能没有变化。因此 `state.dshEventCountAtSync` 只要变了，就视为 DSH
有变动；时间比较则保留给尚未记录事件数的旧状态。

改问*这一侧自上次同步后有没有变化？*是对称的，也没有这种失效模式。两个后果已被测试固定：

- 空的或不存在的来源文件永远不会被判为「较新」——里面没有东西可读，所以同步会执行导出
  （`the source file is empty` / `the source file does not exist yet`）；
- 没有任何变化的 `auto` 会解析为 `none`，并且 `syncBinding` 返回
  `{imported: 0, written: 0, direction: 'none', skipped: true}`，不触碰任何一侧。
  重写一个本来就正确的文件会让「它变了吗？」变得无法回答。

## 事前检查、备份与校验

每次同步、两个方向都有三道保障，而且三道都由 `safety` 场景覆盖，因为单元测试看不到其中
任何一道：

1. `lib/rollback.js` 中的 `preflight()` 是只读的，在任何写入之前运行。它检查插件数据目录
   （`data-root`）、来源是否可读（`source-read`）、目标 DSH 会话是否存在（`dsh-session`）
   以及方向是否已知。拒绝时返回与真实失败相同的 `{reason, conditions}` 结构，外加
   `preflight: true` 和失败的检查 id，这样面板能指出*哪个*前置条件出了问题，而不是笼统地
   说「同步失败」。
2. `SyncRollback.begin()` 复制外部文件**以及** DSH 会话的整个目录，然后把两者都读回校验。
   字节数与原文件不一致的备份会在第一次写入前中止同步——不能用来还原的备份比没有备份更糟，
   因为它看起来像安全保障。
3. `SyncRollback.verify()` 在写入后重新读取两侧。导出的文件必须以刚写入的字节结尾，导入的
   会话必须包含可读的消息。其他任何情况都会以 `phase: 'verify'` 抛出，并由调用方回滚。

DSH 侧在文件层面还原，因为 `SessionPersistence` 没有暴露删除或截断操作。因此
`lib/dsh-store.js` 会复制会话目录（`backupSessionDir`）、把它复制回去（`restoreSessionDir`），
或在同步创建了会话时删除它（`removeSessionDir`）。会话日志是多帧 zstd，所以这里每个读取器
都按 `28 b5 2f fd` 魔数分割帧——解压整个文件只会得到头部帧。

### 锁的 inode 是回滚唯一不能碰的东西

`dsh-session-persistence-jsonl` 对每个写句柄在其生命周期内持有一个
`session.lock` 上的非阻塞 `flock(2)`，而 POSIX 锁命名的是 **inode**，不是路径。旧版本通过
删除活动目录、再把备份复制进一个新目录来还原会话。这会把被锁的 inode unlink 掉：驻留的
DSH 会话仍持有孤儿 inode 上的 flock，下一个写入者新建 `session.lock` 并成功加锁，于是两个
写入者共用一个日志。DSH 自己的租约模块把这件事点名为「harness 里没有任何地方会这么做」：

> A POSIX lock names an inode, not a path … Removing a live session's lock file
> therefore forfeits exclusion on POSIX (nothing in the harness does so).

所以现在还原是**就地**的：日志经由其既有路径覆写，锁文件既不还原也不删除，inode 因此存活，
DSH 的互斥得以保持。`restoreSessionDir` 与 `removeSessionDir` 都会在会话仍驻留时直接拒绝
（`ESESSIONRESIDENT`），因为在活动写入者脚下覆写日志是一种更安静的破坏：内存里的日志会保留
文件上已经没有的事件。用户会被告知关闭该会话，这是让文件成为权威的唯一方式。
`test/dsh-migrate.test.js` 用三个测试钉住这个不变量：还原前后 inode 不变、会话驻留时删除被拒、
被拒的还原不会改动活动日志的任何一个字节。

`lib/dsh-migrate.js` 用同样的帧处理来迁移旧版本导入到按机器分的工作区中的会话：它复制
目录，重写第一帧中的 `cwd`（每个事件帧保持字节不变），删除原目录，然后由调用方把会话挂到
唯一的 `会话同步` 工作区。仅仅搬动文件还不够——只有当工作区的记录列出了某个会话，它才会
出现在该工作区里，这就是为什么迁移后的会话可能躺在磁盘上却在界面里不可见。

两个追加 bug 由单元测试而非场景固定，因为两者都能在事件流中看到：`persistence.stat().eventCount`
对同一进程中创建的会话报告 `0`，因此 `appendSession` 从日志中推导当前长度
（`inspectDshLog`），而下一个轮次号来自 `data.turn`（而不是 envelope），所以追加永远不会从
turn 1 重新开始——后端会以 `append seq mismatch` 和
`turn/start does not open the expected turn` 拒绝这两种情况。
