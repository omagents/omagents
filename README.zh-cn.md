# OmAgents

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-Plugin-blue)](https://opencode.ai)
[![npm version](https://img.shields.io/npm/v/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![npm downloads](https://img.shields.io/npm/dm/@omagents/omagents.svg)](https://www.npmjs.com/package/@omagents/omagents)
[![GitHub stars](https://img.shields.io/github/stars/omagents/omagents?style=social)](https://github.com/omagents/omagents/stargazers)

[English](README.md) | [简体中文](README.zh-cn.md) | [日本語](README.ja.md) | [한국어](README.ko.md) | [Türkçe](README.tr.md)

**少一些仪式，多一些能力。**

OmAgents 为 **OpenCode**、**Codex**、**DeepSeek Harness (DSH)** 和 **Pi** 提供 **31 个 skills（16 个 OmAgents + 15 个 Superpowers）**、MCP 集成、持久后台任务、自适应 Deep Research 和 Python 工具链；共享 Core 包负责统一状态及宿主无关行为。

- **默认尊重原生。** 宿主工具、subagents 和交互界面仍由宿主掌控——没有第二套 agent loop、第二个 LLM router，也不强制方法论。
- **关键之处保持确定性。** 代码负责状态、预算、租约和验证；模型负责语义与叙述判断。
- **能力扩展，不让提示词膨胀。** 常驻引导与 Board/状态上下文保持精简；完整 skills 和大型 MCP schemas 按需加载。

---

## 安装

请选择与你的宿主对应的软件包。安装器不接受宿主位置参数。

```bash
# OpenCode
npx @omagents/omagents

# Codex
npx @omagents/omagents-codex

# DeepSeek Harness
dsh plugin --profile web add @omagents/omagents-dsh

# Pi
npx @omagents/omagents-pi
```

安装后重启宿主。`@omagents/core` 会作为依赖自动安装；**不要将它作为 plugin 单独安装**。当前发布候选版本将五个软件包统一为 **0.27.0**。

Python 驱动的 skills 要求 PATH 中可使用 Python 3.11+。DSH 要求 Node.js `^24.22.3 || >=26.13.1` 和 DSH `>=0.3.0-rc.4 <0.3.1-0`。Pi 要求 Pi `>=1.10.0 <2`。按 profile 运行的 Board Service 使用宿主的 Node.js/Bun 运行时；像 Pi 这样的打包 Bun 宿主会使用其内嵌 Bun（`BUN_BE_BUN=1`），因此共享 Board 无需单独安装 Node.js 或 Bun。

## 支持矩阵

| 宿主或角色                       | 软件包                     | 安装                                                  | Skills                                     | 后台执行与恢复                                                                                                         | 管理界面                                                                  |
| :------------------------------- | :------------------------- | :---------------------------------------------------- | :----------------------------------------- | :--------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------ |
| **OpenCode 1.x 和 OpenCode 2.x** | `@omagents/omagents`       | `npx @omagents/omagents`                              | **31**：16 个 OmAgents + 15 个 Superpowers | V1 使用 `task(background: true)`；V2 使用原生 `subagent(...)`，始终在后台运行。持久化 Core Job Board、结果投递和恢复。 | `/ps`、`parallel_status`、`cancel_task`、父上下文结果和 OpenCode TUI 状态 |
| **Codex**                        | `@omagents/omagents-codex` | `npx @omagents/omagents-codex`                        | **31**：16 个 OmAgents + 15 个 Superpowers | Codex 原生 subagents。不安装 OpenCode 并行引擎或 DSH Web Job Board。                                                   | Codex 原生界面和 skills                                                   |
| **DeepSeek Harness (DSH)**       | `@omagents/omagents-dsh`   | `dsh plugin --profile web add @omagents/omagents-dsh` | **31**：16 个 OmAgents + 15 个 Superpowers | 原生异步 `subagent` 生命周期、持久化 `job-board.json`、取消、恢复、`/ps`、`parallel_status` 和 `cancel_task`           | 经授权的 Remote `watchJobs` 流和原生 React Web Job Board                  |
| **Pi**                           | `@omagents/omagents-pi`    | `npx @omagents/omagents-pi`                           | **31**：16 个 OmAgents + 15 个 Superpowers | 通过共享 Core Job Board 运行真实的后台 `pi` 子会话，持久化到 `job-board.json`，支持取消和重启恢复                      | `/ps`、`parallel_status`、`cancel_task` 和父上下文结果                    |
| **共享库，不是宿主 plugin**      | `@omagents/core`           | 作为依赖自动安装，无需用户单独安装                    | 共享 skill 定义和 Superpowers 资源         | 宿主无关的执行状态、持久化、MCP 解析、研究资源和 Python 环境                                                           | 无独立 UI                                                                 |

所有宿主软件包只依赖相同版本的 Core，互不依赖。

**OpenCode 1.x 已冻结。** 上游已停止发布（最后版本 `v1.19.6`，2026-11-17），其安装程序现在会提示升级到无法加载 V1 插件代码的 OpenCode 2。OmAgents 只保留双入口以让 1.x 用户继续可用，不再新增任何 V1 专属功能，并在 **2027-05-01** 当天或之后的首个版本中移除该支持。

## 更新

OmAgents 的 OpenCode 插件遵循 OpenCode 的插件更新规则。

- 安装器以裸包名（`@omagents/omagents`）记录插件。裸包名会停留在 OpenCode 已安装的版本上，永远不会自动更新；重新运行 `npx @omagents/omagents` 只会刷新配置（包括 `websearch` 默认值），不会更新已安装的插件本体。
- 随时手动检查并安装更新：

  ```bash
  opencode plugin check                      # 报告可用更新
  opencode plugin update @omagents/omagents  # 安装最新已发布版本
  ```

- 要启用自动更新——启动时和每 24 小时检查一次、原地重载、新版本加载失败时保留旧版本继续运行——请在 `opencode.json` 中跟随一个版本：

  ```json
  { "plugins": ["@omagents/omagents@latest"] }
  ```

  版本范围（如 `@omagents/omagents@^0.17`）只在范围内移动。编辑该条目后请重启 OpenCode。

- Codex、DSH 和 Pi 通过重新运行各自的安装器更新：`npx @omagents/omagents-codex` 会刷新复制的 Search Proxy 和 provider/凭据快照，`dsh plugin --profile web add @omagents/omagents-dsh` 会刷新 DSH bundle 行，`npx @omagents/omagents-pi` 会刷新 `~/.pi/agent/settings.json` 中的 Pi 软件包条目。

## Prompt Cache 兼容性

缓存由宿主的 AI 层和模型路由负责；OmAgents 只决定自身每轮内容的位置。下表记录的是这种放置方式，不代表实测收益。

| 宿主         | Token cache 优化 | 每轮 OmAgents 内容                       | 放置位置                                             |
| :----------- | :--------------- | :--------------------------------------- | :--------------------------------------------------- |
| **OpenCode** | ✅               | Job Board 文本 part                      | 最后一条 user 消息的最前面；更早的历史保持逐字节一致 |
| **DSH**      | ✅               | Runtime-context 快照（固定说明 + Board） | 独立的尾部 user 消息，仅在内容变化时提交             |
| **Pi**       | ✅               | Job Board note                           | 最后一条 user 消息内，或工具结果之后追加             |
| **Codex**    | —                | 无                                       | 安装期生成的静态 skills 和 MCP 配置                  |

✅ 表示 OmAgents 的每轮内容不会让已缓存的历史前缀失效；这不代表任何路由上的缓存命中率、token 节省或成本下降承诺。

## 按需加载

OpenCode、DSH 和 Pi 在保留紧凑引导路由以及当前 Board/状态指引的同时，不会把庞大目录常驻在提示词中。Codex 则使用安装时生成的静态 skills 和 MCP 配置，没有每次请求注入的 OmAgents 路由契约或 Job Board。

- **Skills：**所有宿主都获得相同的 31 个 skills。DSH 注册原生 skill provider，Pi 通过 `resources_discover` 注册原生惰性目录；两者都先提供每个 skill 的名称、描述和绝对路径，仅在模型选择时才加载渲染后的 `SKILL.md` 正文。完整的 `using-superpowers` 工作流从不常驻。如果更高优先级的用户级技能目录已经提供同名 skill，或受信任项目中的项目级目录提供了同名 skill，Pi 就不再物化 OmAgents 的副本，因此 Pi 会保留该 skill 且不会输出冲突警告。
- **MCP 工具：**内置 server 通过各宿主原生 MCP 支持注册。DSH 将大型目录（`agentmemory`、`github`）标记为 `on-demand`，在调用 `mcp__<server>__load_tools` 之前，其 schema 不会出现在任何 agent 的工具列表中；小型且研究关键的 server 保持 eager。Pi 以 `mcp__<server>__<tool>` 暴露同一目录，并声明 server 级 `exposure`（两个大型目录为 `deferred`，其余为 `direct`）。
- **Python：**只有 `jinja2` 是自动安装的，但配置时机随宿主而异。OpenCode V2 在 plugin setup 时以非阻塞方式启动持久 base 配置，V1 则在 `session.created` 时进行配置；DSH 会等到选中的 skill 正文引用 base 解释器；Pi 在 `session_start` 启动配置，不阻塞首次会话。Codex 使用生成的 SessionStart 配置钩子。项目 overlay 仅在项目需要时创建。
- **路由契约：**OpenCode、DSH 和 Pi 在每次 provider 请求时注入紧凑的 Superpowers 与 OmAgents 契约。它提供选择工具和 skill 的引导，不嵌入完整 skill 正文，也不强制工作流；直接使用原生工具仍是默认方式。在 Pi 与上游 Superpowers 共存时，OmAgents 会携带稳定的上游标记使上游让路；若上游先运行，则先移除旧的完整 bootstrap，再插入紧凑契约。这样统一并替换重复引导，而不是仅仅根据标记跳过 OmAgents。
- **并行委派：**Core 策略按真正有用且已就绪的独立问题域分配任务，而不是机械地按文件拆分；避免重复侦察，合批同形小编辑，并要求完整的 owner brief 和基于风险的验证。Pi 子任务继承调用方的模型与思考级别；后续工作通过携带先前结果和精确反馈的新一次性子任务继续，并在依赖或汇总屏障处 join。
- **Pi Job Board：**`subagent` 启动真实的 `pi` 子进程并立即返回 Job Board ID。终态结果只注入一次并标记为 `injected`；Pi 没有确认边界，因此 OmAgents 绝不会声称 `acknowledged`。

## 语言中立的技能路由

全部 31 个技能在五种宿主上共享语言中立的能力边界；不会创建 locale 后缀的技能文档或语言专用目录变体。Core 在发现和渲染前应用同一份有效描述覆盖，同时保留上游 Superpowers 正文和资源；贡献者绝不编辑 `node_modules/superpowers`。每条有效描述都必须符合既定的 `Use`/`Trigger` 语法，并且最多为 320 个 JavaScript UTF-16 code units。

[路由与证据指南](docs/skill-routing.md) 区分结构性 Office 编辑（`officecli`）与显式 Python 工作流或不受支持的求值（`agents-python-tools`），区分只读审计与重构、删除和清理，区分需求探索、计划与执行，区分请求审查与处理已收到的反馈，区分发布门禁与完成检查，以及代码调试与 Superpowers 会话诊断。

静态语料库验证只检查声明，不是模型行为证据。实时观察必须记录 fresh session、实际技能加载事件以及活动路径和哈希。原始事件未被复现，因此不声称路由得到因果改进。Pi 的 shadow warning 仅表示 Core 副本未激活，并不表示获胜的用户副本缺失或过期，也绝不授权修改用户技能。

## 核心特性

| 功能                      | 提供的能力                                                                                                                       |
| :------------------------ | :------------------------------------------------------------------------------------------------------------------------------- |
| **Loop Engineering**      | 为迭代 skills 提供持久任务队列、重试、验证和可恢复状态                                                                           |
| **Superpowers**           | Brainstorming、TDD、系统化调试、计划、代码审查、worktrees 和验证                                                                 |
| **Deep Research**         | 有硬性预算的 `auto`/`quick`/`standard`/`deep` 模式、lease 安全恢复、来源支撑的证据、确定性审计和 Jinja2 报告                     |
| **Parallel Execution**    | 在 OpenCode、DSH 和 Pi 上通过共享 Core 执行模型使用宿主原生后台 agents                                                           |
| **持久 Job Board**        | 每个 profile 单一 writer、受限 `read_artifact` 访问、类型化结果身份，以及显式的恢复/不支持状态                                   |
| **DSH Web Job Board**     | 原生 React 筛选、详情、通知状态、确认取消、重连和健康状态显示                                                                    |
| **Pi 后台 Subagents**     | 真实 `pi` 子进程、即时 Job Board ID、取消升级和重启核对                                                                          |
| **内置 MCPs**             | agentmemory、codegraph、context7、websearch/keenable/youdotcom 和 github/grep_app                                                |
| **Python 工具链**         | 持久 agent base 和按需项目 overlay，不修改已有项目 `.venv`                                                                       |
| **文档与 Web 工具**       | MarkItDown 转换、OfficeCLI 文档和 Playwright 抓取                                                                                |
| **Code Intelligence**     | 共享原生 `lsp` 工具（Codex 为 `mcp__lsp__lsp`），先预览后应用编辑，通过 MCP 使用 codegraph，以及带 grep 回退的 AST 感知搜索/重写 |
| **Hyperplan 与 Refactor** | 风险自适应计划审查（0-3 个有价值的独立 reviewer）和证据约束的行为保持重构                                                        |

## Python 环境

持久 agent base 只会自动配置 `jinja2`。MarkItDown、Playwright 等可选 Python 工具仅在对应 skill 需要时**按需安装**，不属于自动设置内容。项目依赖使用按需 overlay，绝不会要求修改已有项目 `.venv`。

环境选择、跨平台路径和 CLI 用法请参阅 `agents-python-tools` skill。本仓库的项目命令由 `packages/core/hooks/project-venv.js` 实现。base 和项目环境都不会被自动删除。

base 环境由具体解释器创建，而不是版本管理器的软链，因此 nix/Homebrew 升级不会悄悄把已有环境指向另一个 Python。若已经发生，下一次使用 Python 的请求会依据 `pyvenv.cfg` 就地修复解释器软链；无法修复时给出精确的重建命令，而不是只报一句 `No module named pip`。`omagents-pi-doctor` 会报告同样的漂移。Pi 同时保持启动静默：降级状态（内存 Job Board、skill 或 MCP 失败、Python 配置失败）只出现在 `omagents` 页脚状态和 `/ps` 中，不再打印到 TUI 上方。

## Loop Engineering 与 Deep Research

小型、边界清晰的任务保持直接执行。Deep Research 使用 run 级队列；代码维护变更模式只有在经过验证的计划为真正的大型 campaign 设置 `plan.campaign.required` 时，才创建持久批次。队列状态保存在 `.omagents/loops/<skill>/tasks.json`，上下文清除后仍可恢复。`init` 只创建新队列并拒绝覆盖已有队列；`ensure --plan` 将恢复绑定到精确的计划字节，不重置已有结果。`maxAttempts` 耗尽后会阻止选择新任务，必须经过用户审查并提高额度；`maxTasks` 只限制后续追加的行，两种限制都会保留已完成证据。`next` 只读取而不认领任务，因此可信变更批次必须按项目根目录串行执行。

结构化失败区分 `transient`、`permanent`、`interrupted` 和 `cancelled`；只有带有新假设或新证据的 transient 失败才会重新排队，重复的失败 key 会提前阻止无进展重试。旧式字符串失败仍在累计三次失败后 blocked。`complete --evidence` 要求精确的计划身份、匹配的结果字节以及同操作验证证据。`status --json` 区分 `noPending`、`allRowsCompleted` 和 `allRowsVerified`：空队列、存在 blocked 行或 `next = null` 都不代表成功；成功的证据 campaign 必须满足 `allRowsVerified: true`。共享代码维护工具验证带类型的 findings，以精确 argv 执行项目声明的检查，保留日志和哈希，并在失败时关闭通过路径；只有 lint 证据不能证明行为保持不变。

Deep Research 的 `--workspace <dir>` 只用于公开交付物。计划、原始发现、检查点、派生产物、provenance 和 run 级队列保存在 `.omagents/deep-research/<run-id>/`。如果 workspace 会包含这些内部状态，新运行会被拒绝；旧布局 workspace 仍可读取和恢复，不会自动迁移。Jinja2 模板位于 `packages/core/skills/deep-research/templates/`，不存在根级 `templates/` 目录。

### 自适应研究模式与证据

`--mode auto` 对明确的 `quick`/`brief`/`simple`/`fact[-\s]?check` 请求选择 `quick`，对明确的 `deep dive`/`exhaustive`/`comprehensive`/`multi[-\s]round`/`full research` 请求选择 `deep`，其余情况选择 `standard`；显式指定的模式始终优先。所有模式都有经过验证的硬性预算：

| 预算                             | `quick` | `standard` |  `deep` |
| :------------------------------- | ------: | ---------: | ------: |
| Items / 初始任务数               |   1 / 1 |      6 / 6 | 24 / 24 |
| 每个任务的来源数                 |       2 |          4 |       8 |
| 并发 children 数                 |       1 |          3 |       6 |
| 每个任务的 search / fetch 调用数 |   3 / 2 |      8 / 6 | 16 / 12 |
| 每个证据任务的秒数               |     300 |      1,800 |   7,200 |
| 默认缺口轮数                     |       0 |          1 |       3 |

只有查询需要领域发现或时效性时，才运行 landscape discovery 和当前年份搜索指引；quick 绝不会自动启动 discovery。`--discover` 可强制启用 discovery，`--skip-pre-research` 可将其关闭。稳定的历史或架构问题不会自动添加年份过滤条件。

Dispatch lease 保留任务、尝试、dispatch 和原生 job 的身份，因此恢复时会返回现有 lease，而不会重复分派工作。只有实际观测到权威的 `failed`、`interrupted` 或 `cancelled` 结果，才能显式 requeue，并使用新的 dispatch ID 和递增的 attempt；`completed` 与 `no_evidence` 不能当作失败工作重新排队。

任务只有在获得有来源支撑的可用证据，或具有包含 attempted queries、原因以及预算内经校验的 search/fetch/elapsed `usage` 的明确 `no_evidence` 结果时才算完成。确定性审计在合成前检查证据，最终验证在合成后检查引用、必需章节、图表块以及 checkpoint/run 身份。语义冲突、来源独立性和额外缺口由父模型判断，而不是由字符串比较判断。

### 受信任的研究派发

Pi 还将受信任的研究路径暴露为原生工具：`research_create_run` 在当前项目根目录内注册精确的 run 身份，`research_seal_run` 封存规范化 plan 字节，`research_dispatch` 在带 key 的后台子进程上启动一个不可变 action，`research_status` 读取注册与 attempt 状态且绝不启动工作。completion 导出会在受信摄入前重新校验 findings 与证据，然后以确定性工件身份记录类型化结果；重复派发会复用原 attempt，只有权威终态才能开启新 generation。OpenCode 与 DSH 仅把 `research_dispatch` 暴露为显式 `unsupported` 能力，因为它们由模型调用的 subagent 接口无法证明持久化的启动前屏障；上文的常规 deep-research 流程不变。

受信任的注册读取在需要通过描述符相对父目录读取来固定证据与封存 plan 字节时仅限 Linux：JavaScript 读取器要求 Linux `/proc/self/fd`，Python 注册读取在无法固定父目录时（包括 Windows）失败关闭。因此 macOS 和 Windows 上的受信任注册路径返回 `unsupported`；注册/状态仍可报告既有状态，但需要固定读取的 completion 摄入不可用。旧版非注册 deep-research 保留其单 FD 回退，行为不变。

### Board 所有权与受限结果

每个持久化 profile Board 只有一个 owner，通过 Core tenure 目录获取。获得该 tenure 的 runtime 是持久写入者。每个 profile 的 Board Service 持有该 tenure，是 OpenCode、DSH 和 Pi 的唯一持久写入者，因此同一 profile 上的所有宿主进程都通过带版本的 RPC 镜像读写同一个持久化 Board；DSH 在同一进程内对每个 profile 路径使用一个带引用计数的 singleton，因此第二个 loader 会加入同一 Board 而不是争用。当该 service 无法启动或无法拥有 profile 时，OpenCode 和 DSH 失败关闭：不创建看似持久的宿主本地 Board，通过持久化健康状况报告降级，并使 Board 与 Remote 操作不可用；Pi 仅保留实例本地的非持久 Board 来运行自己的 unkeyed 子任务并返回有界 inline 结果，它不会写入共享 Board、写入或回收共享工件，也不会启动 keyed 或 research 工作。崩溃、owner 文件不可读或所有权不确定时，持久状态保持只读并进入 `recovery_required`；本次 rollout 不支持自动接管陈旧锁或陈旧 tenure。恢复需要在所有可能的 writer 都已停止的、由操作者确认的维护窗口内显式清除 tenure：在所有宿主停止后，宿主 doctor 的 `--repair --yes`（Core `recoverBoardServiceProfile()`）会归档 Board Service 崩溃证据并清除陈旧 tenure；若仍有存活的 service 持有该 profile，则返回 `ERR_BOARD_SERVICE_RECOVERY_BUSY`。该 service 先获取 Pi 旧的 `job-board.lock`，再获取同一个 `profile-tenure` 目录，并按相反顺序释放两者，仅删除旧锁绝不能在 tenure 失败后恢复持久性。所有宿主都不支持混版本并发 writer。

结果可以通过不透明 ID 引用工件，OpenCode、DSH 和 Pi 通过 `read_artifact` 读取：偏移按字节计算，单次调用最多返回 64 KiB，每次调用都重新检查 job scope，缺失与越界 ID 返回相同的 not-found。类型化结果由 content hash 标识，因此相同 summary 的不同 payload 会再次投递，旧版 summary 也永远不会覆盖它。终态并不证明进程树已被回收：Pi 记录直接 leader 的证据，并将后代状态保持为 `unknown`。

### 代码智能（LSP）

所有宿主共用同一套 Core LSP 引擎：OpenCode、DSH、Pi 使用原生 `lsp` 工具，Codex 使用 `mcp__lsp__lsp`。支持 `diagnostics`、`definition`、`type_definition`、`implementation`、`references`、`hover`、`symbols`、`status`、`capabilities`、`reload`，以及先预览的编辑动作 `format`、`rename`、`rename_file`、`code_actions` 和持久事务的 `recovery` 检查。请求本身从不携带 principal、root 或 grant：授权始终来自宿主会话。

服务器配置来自 `~/.omagents/lsp.json`（用户级）或 `<project>/.omagents/lsp.json`（仅在项目受信任且命令已获批准时）。已验证的 TypeScript 6.0.x 与 7.1.x 布局会被自动检测。语言服务器始终由用户自行安装，不会自动下载；工作区解析不到服务器时既没有工具也没有进程。读取限定在工作区内，并在结果结算时重新哈希，因此过期结果会被如实报告而不是编造。

每个写动作先返回带 apply token 的预览。真正应用还需要与这次预览精确绑定的宿主 grant，以及宿主能够证明的安全变更能力；缺少任何一项时，apply、rollback 与 recovery 都返回 `unsupported` 且不触碰工作区，也不存在基于路径的回退。

注册、`status` 与 `capabilities` 在能解析到服务器时可用。需要读取或重新哈希工作区文档的动作——导航、hover、symbols、诊断校验、reload 同步以及所有编辑预览或应用——需要描述符相对的 secure read，而 JavaScript 引擎仅在 Linux（`/proc/self/fd`）提供；在 macOS 和 Windows 上这些动作返回 `unsupported`，不会回退到路径检查。应用编辑还需要仅限 Linux 的 secure mutation 原语和带外 grant。Codex 通过复制进插件缓存的 stdio MCP 服务器接入同一引擎，并且只有在宿主明确声明「一个 stdio 连接恰好服务一个会话」并给出会话角色与规范化工作区根目录时才暴露该工具。默认安装器不提供这类证据，因此在宿主提供之前 Codex 保持失败关闭。

## Skills 与 MCP Servers

16 个 OmAgents skills 为：

`deep-research`、`privilege-escalation`、`agents-python-tools`、`markitdown-converter`、`officecli`、`playwright-web-scraping`、`init-deep`、`remove-ai-slops`、`remove-deadcode`、`github-triage`、`tech-debt-audit`、`ast-grep`、`work-with-pr`、`pre-publish-review`、`hyperplan` 和 `refactor`。

诊断使用确定性的独立 doctor/health CLI：OpenCode 用 `omagents-doctor`，Codex 用 `omagents-codex-doctor`，DSH 用 `omagents-dsh-doctor`，Pi 用 `omagents-pi-doctor`。它们默认只读且离线，`--json` 输出结构化健康信息，DSH 还支持通过 `--runtime-health <path>` 读取导出的原生健康记录。每份报告的 `health` 映射统一使用 `ready`/`degraded`/`unknown`，诊断只包含有界的 `code`/`reason`/`remediation`；未证实的能力保持 `unknown`，health/doctor 文本会移除物理路径、URI 和凭据值。Pi 通过 `parallel_status` 暴露同一映射，DSH 也在 `parallel_status` 和 `/ps` 中提供；无需模型可调用的诊断 skill。原生后台执行、`/ps`、`parallel_status`、`cancel_task`、共享的 `lsp` 工具，以及通过 MCP 提供的 codegraph 仍可直接使用，无需专门的路由 skill。

Superpowers 另外提供 15 个流程 skills。Core 为 `opencode-v1`、`opencode-v2`、`codex`、`dsh` 和 `pi` 渲染共享 skills；控制流程不同时使用完整的宿主专用覆盖版本。对于 Superpowers skills，所有以 `docs/superpowers` 为根目录的文档路径都会渲染为以 `docs` 为根目录，并保留后续目录（例如 `docs/specs/` 和 `docs/plans/`）。每个渲染后的 Superpowers skill 还附带一条文档路径注记：项目中扁平化之前的遗留目录树是只读历史，新文档一律写入扁平化后的 `docs/` 路径。现有文档永远不会被自动迁移、移动或删除。OpenCode V2、DSH 和 Pi 使用原生 `subagent` 语义，均不带 `background` 参数。

<!-- prettier-ignore -->
| MCP                   | 类型                                 | 行为                                                                                                      |
| :-------------------- | :----------------------------------- | :-------------------------------------------------------------------------------------------------------- |
| `agentmemory`         | 本地                                 | Session 记忆和审计                                                                                        |
| `codegraph`           | 本地                                 | 代码库符号图和探索                                                                                        |
| `context7`            | 本地                                 | 通过 `@upstash/context7-mcp` 搜索文档                                                                     |
| `websearch`           | `auto` 时为本地；显式 `exa` 时为远程 | 自动使用 `Exa → Keenable → You.com` Proxy，或匿名/通过 `EXA_API_KEY` 鉴权直连托管 Exa MCP                 |
| `keenable` | 远程                                 | 选择 `keenable` provider 时使用带密钥的私有 MCP 或免密钥公共端点                                          |
| `youdotcom`           | 远程                                 | 选择 `youcom` provider 时使用带密钥的 `https://api.you.com/mcp` 或免密钥的 `https://api.you.com/mcp/free` |
| `github` / `grep_app` | 远程                                 | 有 token 时使用 GitHub Copilot MCP；否则通过 `mcp.grep.app` 搜索公开代码                                  |

用户定义的 MCP 配置优先于内置注册。

## 搜索 Provider 与可选 API Keys

```bash
export OMAGENTS_SEARCH_PROVIDER="auto"  # 默认；使用 "exa"、"keenable" 或 "youcom" 可仅直连一个 provider
export EXA_API_KEY="your-exa-key"
export KEENABLE_API_KEY="your-keenable-key"  # 可选
export YDC_API_KEY="your-youcom-key"  # 可选
export CONTEXT7_API_KEY="your-context7-key"
export GITHUB_TOKEN="your-github-token"
```

- **`OMAGENTS_SEARCH_PROVIDER`**：支持 `auto`、`exa`、`keenable` 和 `youcom`；`auto` 是未设置或为空时默认值。凭据不会切换 provider，不支持的值会明确报错。
- **`EXA_API_KEY`**：通过 `x-api-key` 为托管 Exa 鉴权；未设置时，同一端点可匿名使用。此行为同时适用于自动 Proxy 和显式直连 Exa 注册。
- **`KEENABLE_API_KEY`**：自动回退和显式 `keenable` 均可选。设置后通过 `X-API-Key` 使用 `https://api.keenable.ai/mcp`；未设置时使用免密钥的 `https://api.keenable.ai/mcp-public`。公共层按 IP 限制为每小时 1,000 次请求和每秒 10 次请求，并记录搜索查询或抓取的 URL 和 prompt，以及 IP、User-Agent 和 `X-Keenable-Title`。对于 Codex，已配置的密钥会像 Exa 的一样写入 `.mcp.json`。
- **`YDC_API_KEY`**：自动回退和显式 `youcom` 均可选，显式直连注册名为 `youdotcom`。设置后通过 `Authorization: Bearer <YDC_API_KEY>` 使用 `https://api.you.com/mcp`；未设置时使用免密钥的 `https://api.you.com/mcp/free`，不发送 Authorization header，也不需要 OAuth 流程。官方 [You.com MCP 文档](https://you.com/docs/agents/mcp-server#choose-your-setup)说明免密钥端点限额为每天 100 次查询。免密钥表示不需要账户凭据，并不表示网络流量匿名或 provider 不记录日志。
- **`CONTEXT7_API_KEY`**：本地 `@upstash/context7-mcp` server 的可选速率限制凭据。
- **`GITHUB_TOKEN`**：启用 GitHub Copilot MCP。未设置时，OmAgents 使用 `mcp.grep.app` 搜索公开代码。

在 `auto` 下，一个本地 `websearch` Search MCP Proxy 初始按 **Exa → Keenable → You.com** 顺序调用：先调用 Exa，并且只在出现符合回退条件的 Exa 失败后最多尝试一次 Keenable，随后只在出现符合回退条件的 Keenable 失败后最多尝试一次 You.com。一旦出现符合回退条件的 Exa 失败，同一 Proxy 进程此后的所有调用（包括共享该进程的其他 session）都改为 **Keenable → You.com → Exa**。重建 Proxy（通常通过重启宿主 service）后恢复初始顺序；该状态仅保存在内存中，没有冷却时间。成功的空结果、身份验证或权限失败、无效参数、明确标记的不可重试失败以及调用方取消都不会触发回退或改变顺序。每次调用中每个 provider 最多尝试一次，每个后端尝试 30 秒的上限包括延迟初始化和工具调用。完整三次尝试的调用因此具有约 90 秒的后端总上限，不含少量本地处理时间。

Proxy 提供通用的 `search` 和 `fetch` 工具；`fetch` 只接受恰好一个 `http` 或 `https` URL。OpenCode 1.x 中的名称是 `websearch_search` 和 `websearch_fetch`；OpenCode 2.x 通过 Code Mode 以 `tools.<server>.<tool>` 形式暴露 MCP 工具，因此显示为 `tools.websearch.search` 和 `tools.websearch.fetch`；Codex 和 DSH 中的名称是 `mcp__websearch__search` 和 `mcp__websearch__fetch`。显式 `exa`、`keenable` 和 `youcom` 保留其直连注册和 provider 原生工具名称；You.com 直连使用 `youdotcom` 以及 `you-search` 和 `you-extract`（在 OpenCode 2.x Code Mode 下分别为 `tools.youdotcom.you-search` 和 `tools.youdotcom.you-extract`）。

在 You.com 尝试中，通用 search 映射到 `you-search`：将 `query` 原样转发，并将 `maxResults` 映射为 `count`（默认 10，范围 1–50）。通用 fetch 只向 `you-extract` 传递 `url`，使用 keyed/keyless 的共同参数子集。You.com 没有与 `objective` 或 `maxCharacters` 直接对应的参数；Proxy 仅在该尝试中忽略它们，不会在本地改写查询或截断响应。Exa 和 Keenable 的成功元数据保持不变。You.com 在两次符合回退条件的失败后成功时，会报告 `provider: "youcom"`，保留描述首次失败的 `fallback`，并添加有序的 `fallbacks` 元数据，同时为每次此前符合回退条件的失败添加一行可读的 `Fallback`。

**OpenCode 内置 websearch：**OpenCode 2.x 还自带一个 `websearch` 工具，名称与 Proxy 的路由工具（OpenCode 1.x 为 `websearch_search` 和 `websearch_fetch`，OpenCode 2.x 为 `tools.websearch.search` 和 `tools.websearch.fetch`）十分接近，agent 可能选错，且内置工具没有 OmAgents 回退保障。因此安装器在解析出的 `opencode.json` 不含 `websearch` 键时写入 `"websearch": false`，移除内置工具，让 Proxy 的路由工具成为唯一的 websearch。已显式设置的 `websearch` 值决不会被覆盖；传入 `--keep-websearch` 可跳过该默认行为；删除该键（或自行改回）并在重启后即可恢复内置工具。OpenCode 1.x 没有内置 websearch 工具，该设置在 1.x 上不起作用。OpenCode 的 `webfetch` 不受影响。

**隐私与退出自动回退：**自动回退可能将相同的搜索查询或可选 `objective` 披露给 Exa、Keenable 和 You.com。具体而言，符合回退条件的 Exa 失败可能将相同的搜索查询发送给 Keenable；未配置 Keenable 密钥时，还适用其公共层日志记录。随后符合回退条件的 Keenable 失败可能再将查询发送给 You.com。You.com 不会将 `objective` 作为原生参数接收，但此前的 provider 可能已经接收。要保留直连 Exa 行为并防止自动回退，请显式选择 `exa`；显式 `keenable` 和 `youcom` 也是单 provider 退出选项，均绕过 Proxy。只有通过内置 Proxy 的调用才具有此回退保证：宿主原生 Web 工具不在保证范围内（插件无法在运行时禁用它们；对 OpenCode，安装器会按上文说明改为将内置 `websearch` 工具从工具集中移除）；用户自定义的 `websearch` 或 `youdotcom` MCP 仍归用户所有、优先于内置注册，并且不会被包装。

**Codex 配置时机：** Codex 会在安装器运行时固化 provider 和凭据配置。请在安装前设置环境变量；更改 provider 或密钥（包括 `YDC_API_KEY`）后，请重新运行安装器，例如 `OMAGENTS_SEARCH_PROVIDER="keenable" npx @omagents/omagents-codex`，然后使用相同环境重启 Codex。重新安装会刷新复制的 Proxy，并替换过期的 provider 条目和凭据。

对于 Codex，Bearer 环境变量间接引用按 MCP server 所有者确定：`github` 使用 `bearer_token_env_var = "GITHUB_TOKEN"`，而直连 `youdotcom` 使用 `bearer_token_env_var = "YDC_API_KEY"`，不会序列化 Bearer 密钥。对于自动本地 Proxy，已配置的 `YDC_API_KEY` 仍是 `.mcp.json` 中的 stdio `env` 值。Codex plugin 的 `.mcp.json` 合约不为 Exa 的 `x-api-key`、Keenable 的 `X-API-Key` 或 Context7 的 stdio `env` 提供等效间接引用，因此已配置的 Exa、Keenable 和 Context7 值会写入该文件。在支持 POSIX 权限模式的平台上，安装器以 `0700` 创建私有目录，并以 `0600` 写入或重写 `.mcp.json`。

## OpenCode V2 Job Board 投递

OpenCode V2 会让 `pending` 和此前 `injected` 的结果在启发式空闲确认之前继续可在主上下文中投递，因此未确认的结果可能跨多个主上下文重复出现。真正迟到的结果/错误补全会重新打开通知，即使此前已经确认。投递是尽力而为的：崩溃或其他投递结果不确定的情况可能产生重复通知；确认不证明模型已理解内容，也不保证 exactly-once（恰好一次）投递。`parallel_status` 是所有保留记录的权威完整读取接口；提示词预览不能替代它。

## DSH Job Board 行为

DSH 软件包安装完整的 Host 和 Web Client，而不是仅有 skills 的 plugin。Web Job Board 使用带 revision 的 Remote 全量集合帧，在重连后以新的 baseline 开始，并且不会轮询运行中的任务。它提供全部/运行中/需注意/已完成筛选、结果和错误详情、通知状态、取消确认、stale/permission/degraded 视图以及 DSH 主题集成。

取消请求被接受并不代表已确认终止。本地中断会停止子 agent 的**当前轮次**，其**后代会继续运行**，除非分别取消。**External one-shot** 运行会永久停止，且**无法恢复**。在 UI 中查看详情绝不会确认模型通知。

重启后，DSH 会根据宿主权威状态核对持久化任务。只有在**没有可权威观测到的活动运行**时，缺失或不可读的结果才会变为 `interrupted`，绝不会伪造成功。已观测到的 **active external** 运行遇到 **cold session-not-found**（冷启动会话缺失）时仍保持活动状态，不会被误判为中断。Remote 访问受活动 DSH profile 和已授权 parent-session scope 限制。有关 UI、取消、恢复、授权、安全和故障排除的详情，请参阅 [DSH 软件包指南](packages/dsh/README.md)和 [Job Board 指南](packages/dsh/docs/job-board.md)。

## Pi Job Board 行为

Pi 软件包注册 `subagent`、`subagent_log`、`wait_for_jobs`、`parallel_status`、`cancel_task` 和 `/ps`。每次 `subagent` 调用都会以 `OMAGENTS_PI_ROLE=subagent` 启动一个独立的 `pi` 子进程并立即返回，因此一条 assistant 消息可以同时启动多个 lane。记录持久化在 `<config-dir>/omagents/job-board.json`，其中 config 目录为 `PI_CODING_AGENT_DIR` 或 `~/.pi/agent`。它还会注册 `subagent_log` 以读取有界的授权子代理记录，在失败任务的 Board note 和 `wait_for_jobs` 中加入简短失败轨迹，并在 TUI 编辑器上方以非模态方式显示实时活动；`/ps <jobRef>` 钉住任务，`/ps history <jobRef>` 打开记录浮层。记录是有界的派生工件（原始 stdout/stderr 工件仍是权威来源），实时活动仅限启动进程，已完成的可信研究任务只在内存中保留记录。

`wait_for_jobs` 会等待当前会话的后台任务，默认超时为 120000 毫秒，并返回 `settled`、`timeout`、`aborted` 或 `no-active`；超时不代表子任务失败。Board 变化和 15 秒心跳通过 partial result 更新工具行，这些更新不会进入对话；结果正文仍由 Board note 投递。中止等待绝不会取消子任务。需要同步点时可显式调用它，也可以在 TUI 中结束回合，由 wake-on-idle 恢复工作流。原生 `agent_start`/`agent_settled` 只向有待处理结果的空闲 TUI 父会话发送一次去重后的轻量 `omagents-board-wakeup`，其中只有别名和状态，没有结果正文。忙碌或正在等待的父会话继续使用普通 Board note；非 TUI 会话和启动核对不会自动唤醒。始终禁止 `sleep` 轮询。

实际子进程结果决定任务是否完成，空闲本身绝不会把任务标记为完成。若子进程连续在显式的 `OMAGENTS_PI_TASK_TIMEOUT_MS` 截止时间（默认一小时，有输出会重新计时，非正值禁用）内没有产生输出，则记录为 `CHILD_TIMEOUT` 失败：截止时间发送 `SIGTERM`，五秒后再发送 `SIGKILL`。取消会发送 `SIGTERM`，五秒后升级为 `SIGKILL`，并在子进程退出前保持 `cancelling`；仅接受取消请求并不等于 `cancelled`。profile Board 由每 profile 的 Board Service 拥有：它先占用旧的 `omagents/job-board.lock`，再占用 Core 的 `omagents/profile-tenure` 目录，并按相反顺序释放两者。旧的锁在持有者消失后可能被接管，但这本身绝不恢复持久性：遗留或不可读的 Core tenure 会让 Board 保持只读并进入 `recovery_required`，直到操作者在所有 writer 停止的静止维护窗口内确认并显式清除 tenure（所有 Pi 会话停止后，`omagents-pi-doctor --repair --yes` 执行这一显式维护动作）；仅删除 `job-board.lock` 不是恢复。第二个仍在运行的 Pi 进程会连接同一个 service 并共享持久 Board；若 service 无法启动或无法拥有 profile，Pi 只为自己的任务维护实例本地的非持久 Board。父进程重启会将未完成任务核对为 `interrupted`；OmAgents 绝不会重新附着旧进程或推断成功。Pi 没有确认边界，因此终态结果只注入一次并保持 `injected`；`parallel_status` 是权威完整读取接口。

## Pi 会话与文件历史

Pi 可通过 `OMAGENTS_PI_FILE_HISTORY=1` 选择启用会话与文件联合切换。受管的 `/tree`、`/fork`、`/clone` 和 `/resume` 会同时恢复会话位置与 Git 工作区状态，`/new` 记录新的基线；不提供仅恢复文件、`/rewind` 或模型工具。快照存放在每个工作区独立的私有裸 Git 仓库 `<config-dir>/omagents/file-history/<workspace-id>/snapshot.git` 中，绑定记录在隐藏的 Pi custom entries 和 fork 谱系中；用户仓库的 HEAD、index、refs、stash 和对象数据库永不被修改。该存储包含明文敏感本地数据，不是备份。切换需要 TUI 确认，并在无界面恢复、分支摘要伴随非空文件恢复、跨工作区 resume、子模块和未绑定旧位置时 fail closed。仅限人工使用的 `omagents-pi-history` CLI 提供默认 dry-run 的可达性 GC（`--apply --yes` 要求确认工作区已停止所有 Pi 进程）、显式 `forget`，以及 recovery 的 inspect/accept/rollback；被保留会话或 fork 引用的快照不会仅因时间久远而被删除。

## 架构

```text
┌─────────────────────────────────────────────────┐
│ 用户选择层（不打包）                             │
│ OpenSpec · gstack · custom workflows · none     │
├─────────────────────────────────────────────────┤
│ 流程 skills 层（打包的 Superpowers）              │
├─────────────────────────────────────────────────┤
│ OmAgents 基础设施与共享 Core                     │
│ Skills · MCP · Job Board · research · Python    │
├─────────────────────────────────────────────────┤
│ OpenCode · Codex · DeepSeek Harness · Pi        │
└─────────────────────────────────────────────────┘
```

OmAgents 提供基础设施和引导式路由，不强制指定开发方法论；直接使用原生工具仍是默认方式。Superpowers 提供可复用流程 skills。OpenSpec、gstack 等方法论仍是用户的独立选择。

## 开发

本仓库是私有 npm-workspaces 根，包含 `packages/core`、`packages/opencode`、`packages/codex`、`packages/dsh` 和 `packages/pi`。仓库中的 `.opencode/plugins/index.js` 仅是开发用 re-export；产品代码位于各软件包中。Deep Research 模板保留在 `packages/core/skills/deep-research/templates/`。

```bash
# 所有根测试和 workspace 测试
npm test

# 离线生命周期评估（core、LSP navigation/recovery 或 all）
npm run test:eval -- --suite all

# 构建并测试 DSH
npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh

# 先校验离线 cache seal，再验证打包产物与浏览器流程
npm run cache:seal:offline
npm run pack:all
npm run test:packed
npm run test:browser
```

只有显式的准备命令 `npm run cache:seed` 和 `npm run browser:install` 可以联网。`npm run test:packed` 需要已存在的离线 seal，缺少依赖或 fingerprint 不符时立即失败；`npm run test:browser` 只接受 `OMAGENTS_PLAYWRIGHT_EXECUTABLE` 或预置的固定版本 Chromium。

每个版本都必须使用统一版本号，并**一起构建、测试、打包和发布全部五个软件包**，顺序固定为：

`@omagents/core → @omagents/omagents → @omagents/omagents-codex → @omagents/omagents-dsh → @omagents/omagents-pi`

Core 首先发布，因为所有宿主都依赖它。四个宿主顺序发布只是为了确定日志和失败处理顺序；它们之间不存在依赖关系。验证要求和当前平台/浏览器确认范围请参阅 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 卸载

使用所选宿主的 plugin 管理功能移除或禁用对应的 OmAgents 软件包。对于 DSH，禁用指向软件包根目录的 `@omagents/omagents-dsh` Loader 行会同时禁用 Host 和 Web Client。对于 Pi，使用 `pi remove @omagents/omagents-pi` 或从 `~/.pi/agent/settings.json` 中删除该条目。Core 仅作为已安装宿主的依赖保留。Python 环境不会自动删除。

## 许可证

MIT —— 详见 [LICENSE](LICENSE)。
