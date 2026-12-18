[English](README.md) · **中文**

# dsh-conversation-sync

[![npm version](https://img.shields.io/npm/v/dsh-conversation-sync)](https://www.npmjs.com/package/dsh-conversation-sync)
[![downloads](https://img.shields.io/npm/dw/dsh-conversation-sync)](https://www.npmjs.com/package/dsh-conversation-sync)
[![downloads](https://img.shields.io/npm/dm/dsh-conversation-sync)](https://www.npmjs.com/package/dsh-conversation-sync)
[![license](https://img.shields.io/github/license/sheenisme/dsh-conversation-sync)](https://github.com/sheenisme/dsh-conversation-sync/blob/main/LICENSE)
[![dsh-plugin](https://img.shields.io/badge/topic-dsh--plugin-7a3ef3)](https://github.com/topics/dsh-plugin)

由 [@sheenisme](https://github.com/sheenisme) 维护 · [主页](https://github.com/sheenisme/dsh-conversation-sync) · [npm](https://www.npmjs.com/package/dsh-conversation-sync) · [Issue](https://github.com/sheenisme/dsh-conversation-sync/issues) · [English](README.md)

![dsh-conversation-sync —— 对话来去自如，双向保持同步](docs/cover.png)

把你在各种工具里的对话导入 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)，
并且**双向**保持同步——本机或通过 SSH 的远端机器都可以。

**两个核心特性：**

1. **真正的双向同步。** 任意一侧新增的消息都会同步到另一侧。每一对会话的方向由你
   决定：导入、导出，或两种双向模式之一。Codex CLI、Claude Code、Antigravity
   都有双向多轮续聊的端到端测试覆盖，推理块与工具调用在往返中都会保留。
2. **Remote-SSH 机器是平级来源。** 会话不必在本机。插件读取 `~/.ssh/config`，把本机、
   每一台 SSH 主机、以及每一台**跳板机**都当作可同步的来源。

## V1.2.0 更新

- **两个刷新控件。** 会话刷新位于两棵会话树上方（默认 12 小时），绑定刷新位于绑定表
  下方（默认 1 小时）；各自有独立的间隔和手动刷新按钮。每次同步完成后，该绑定的状态
  会自动刷新一次。
- **更完整的格式保真。** Codex CLI、Claude Code、Antigravity、OpenCode 的推理块、
  工具调用与工具结果都会保留；Claude Code 导出带有 CLI 的 mode 头部和真实标题记录。
- **多轮双向续聊。** `auto` 现在是双向增量同步：两次同步之间两侧各自的后续问答都会
  保留，并在 Codex CLI、Claude Code、Antigravity 上有端到端测试。
- **CI 覆盖六个 DSH 版本**——最新三个稳定版和最新三个开发版。
- **焕新的面板**：基于主题语义 token 的配色，以及完整的中英文文案。

## 安装

```bash
dsh plugin --profile <name> add dsh-conversation-sync
```

也可以在界面里：**插件 → 安装 bundle**。bundle 自带 `cordis.patch.yml`，不需要手工
修改 profile 清单。

## 快速开始

1. 打开面板：**设置 → 会话同步**、**左侧边栏图标**，或 **插件 → 会话同步**——前两个
   入口默认都开，页面上的开关可以分别关掉。
2. 右侧列出本机以及 `~/.ssh/config` 里的每一台主机（含跳板机）。**SSH 主机默认不扫描，
   勾选它那一行的「扫描」开关之后才会去读**——配置里是你这辈子配过的所有机器，全扫既慢，
   又会把无关机器上的会话塞进来。本机永远扫描。SSH 机器还需设置一次**私钥路径**，它保存为
   DSH 凭据而不是插件配置。指向对应的 `.pub` 文件即可通过 `ssh-agent` 认证。
3. 左右**各选一个**会话——左侧是被写入的一方，右侧是来源或目标——然后选择它们的行为。
4. 所有导入都落在同一个 `会话同步` 工作区。远端会话的标题会带上机器前缀
   （`BAAI-Ascend · …`），因为 DSH 要求会话的工作目录与工作区路径完全相等，按机器
   分文件夹就必须各自成为一个工作区。旧版本按机器分出去的工作区会在下次启动时自动
   合并进来。

## 支持的来源

| 类型 | 典型位置 |
| --- | --- |
| Claude Code | `~/.claude/projects/<slug>/<sessionId>.jsonl` |
| Codex CLI | `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` |
| WorkBuddy / CodeBuddy | `~/.workbuddy/projects/**`、`~/.workbuddy-ai/projects/**`、`~/.codebuddy/projects/**` |
| TRAE | `~/.trae/cli/**`、`~/.trae-cn/cli/**` |
| Antigravity | `~/.gemini/antigravity{,-cli,-ide}/brain/<uuid>/.system_generated/logs/transcript.jsonl` |
| Gemini CLI | `~/.gemini/tmp/<project>/chats/session-*.jsonl` |
| Kimi Code | `~/.kimi-code/sessions/<workspace>/ses_<uuid>/agents/main/wire.jsonl` |
| OpenCode | `~/.local/share/opencode/opencode.db`（SQLite） |
| 通用 JSONL | 每行带 `role` 和 `content`/`text` 的 JSONL |
| DeepSeek 导出 | 网页导出的 ZIP（`export_format_version: 3`） |

OpenCode 和 DeepSeek 导出是**只导入**的：OpenCode 的会话在一个活跃的 SQLite 库里，
而导出 ZIP 是快照，不是工具能继续的对话。

每种工具的行格式都不一样，同步必须按各自的格式来：Claude Code 的文件需要
`parentUuid` 链和 `tool_use`/`tool_result` 块，Codex 的 rollout 需要 `session_meta`
和递增的 `ordinal`，Gemini 的文件是补丁日志，`$set` 行会整份替换消息列表。压缩过的
rollout（`.jsonl.zst`）直接读取——Codex 会把旧会话就地压掉，不读它就等于漏掉大部分会话。

Codex 在导出之后还需要一步：它的编辑器选择器从 `state_5.sqlite` 读会话列表，从不扫描
rollout 目录；而所谓「重扫」的那次列表是每台机器只跑一次的迁移，补不上这张表。所以插件改让
Codex 把这个 thread resume 一遍（`thread/resume`），它才会写下选择器要查的那一行、以及对话
面板要读的轮次投影，再用编辑器自己发的那份列表做收据。resume 会点名目标机自己的
`model_provider`，因为 provider 与那台机器当前激活值不一致的行，在选择器里等同缺席。少了这一步，
对话就在磁盘上、却不在选择器里。逐工具、逐字段的规则见
[docs/FORMATS.zh-CN.md](docs/FORMATS.zh-CN.md)。

### Antigravity：transcript 只是展示镜像

Antigravity IDE 的会话列表和打开内容来自 SQLite 步骤库（`conversations/<id>.db`、
`conversation_summaries.db` 与 `agyhub_summaries_proto.pb`），而不是
`transcript.jsonl`。所以导出会同时写两处：transcript 镜像保持 `step_index`
单调递增；新增的用户/模型轮次以 protobuf `Step` 行的形式追加进数据库，模板取自
最近的真实同类行。旧版本遗留的畸形用户行会在下一次同步时自动修复。

### 刷新节奏

两条时间表彼此独立，在面板上也有各自独立的位置、间隔和按钮：

- **会话刷新**（在面板上方、两棵会话树之上；`scanRefreshHours`，默认 **12 小时**）：
  重新发现机器及其会话，并重新读取 DSH 会话列表。旁边的 **刷新会话** 按钮会立刻
  重扫。插件加载后就会在后台启动扫描，不需要打开配置页面。
- **绑定刷新**（在绑定表下方；`bindingRefreshHours`，默认 **1 小时**）：重新比较
  每个绑定的两端，刷新“哪边更新”一列。旁边的 **刷新绑定** 按钮会立刻比较一次。
  它只刷新状态、绝不自动同步；每次同步完成后也会自动刷新该绑定一次。同步本身始终
  由你手动触发。

## 安全性

两个方向都走同样三步，所以一次同步要么完整落地，要么完全不动：

1. **事前检查（只读）。** 数据目录可写、来源可读、目标会话存在、方向已知。任一检查
   不过就在**动手之前**拒绝，并指出是哪一项。
2. **备份。** 外部文件与 DSH 会话的整个磁盘目录都复制一份，然后读回校验——读不回来
   的备份不算备份，同步中止。
3. **校验，失败则回滚。** 写入后重新读两侧。不一致就从备份还原到之前的状态。

备份是有上限的。每次成功同步后，插件会把备份裁剪到每个会话/文件最新的
`keepBackups` 份（默认 10），并删掉超过 `backupMaxAgeDays` 天（默认 7）的旧备份。
没有这个上限，快速轮询会无限累积——真实事故中不到六小时写了 11,596 份备份、
占掉 393 MB。同步失败时备份会保留给随后的回滚使用；插件认不出命名规则的条目
永远不会被删除。

> **警告——导出会修改活跃文件。** 导出会把消息追加到原工具的会话文件里。每次写入前
> 都会备份、失败会自动还原，但仍可能发生数据丢失。对不能承受丢失的来源，请关掉导出。

## 开发

```bash
npm test        # 单元测试，node:test，不需要网络也不需要 DSH
```

388 个单元测试覆盖纯模块；CI 另外会把打包后的插件装进六个真实 DSH 版本——最新三个
稳定版与最新三个开发版——并通过十七个场景驱动真实的 RPC 接口，其中包括 Codex CLI、
Claude Code、Antigravity 的双向多轮续聊。每个 CI 任务证明了什么、如何在本地跑测试环境，见
[docs/TECHNICAL.zh-CN.md](docs/TECHNICAL.zh-CN.md#testing)。

## 许可证

[MIT](LICENSE) © 2026 sheenisme

## 致谢

- **[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)**（MIT）——
  宿主本身。官方 `dsh-deepseek-chat-import` 插件与 session format 包是事件形状、
  `tool/call` → `tool/result` 生命周期、以及插件如何注册 Web 路由的参考。
- **[dsh-remote](https://github.com/sheenisme/dsh-remote)**（MIT）——SSH 层的范本：
  连接池、主机密钥指纹、避免触发 `MaxAuthTries` 的密钥排序、以及可操作的失败分类。
- **[dsh-chat-import](https://github.com/Nwflower/dsh-chat-import)**（MIT）——通过
  `sessionPersistence` 物化会话的参考。
- **[DeepSeek 余额小挂件](https://github.com/meteornox/deepseek-balance-whale-widget)** ——
  封面图里的小鲸鱼，其 `assets/` 素材为原样提供（见 [docs/ASSETS.zh-CN.md](docs/ASSETS.zh-CN.md)）；本插件免费且非商用，在此原样使用并致谢，如作者要求会立即移除。
- **[dsh-plugin-cc](https://github.com/cpj-dev/dsh-plugin-cc)**（MIT）——bundle 结构与
  如何为 DSH 插件写测试的干净示例。
