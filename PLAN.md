# OmAgents Job Board 架构彻底重构计划（去 Board Service 化 + Session 级收敛）

- **状态**：待评审（供执行 Agent 审阅并整合进当前 `feat/pi-antigravity-subagent-experience` 大重构）
- **日期**：2026-12-27
- **目标范围**：`@omagents/core`、`@omagents/omagents`（OpenCode）、`@omagents/omagents-dsh`（DSH）、`@omagents/omagents-pi`（Pi）；`@omagents/omagents-codex` 保持无 Job Board 现状。
- **关联文档**：
  - `docs/specs/2026-12-26-pi-antigravity-subagent-experience-design.md`
  - `docs/plans/2026-12-26-pi-antigravity-subagent-experience.md`

---

## 1. 背景、根因与整合时机

### 1.1 当前方案为何成为“万错之源”

当前 Job Board 及其配套设施已膨胀至近 **2 万行代码**，核心问题在于：**为了给本地 CLI 工具共享一个全局 Profile 级 JSON 快照，系统被迫从零构建了一套分布式单主共识 + 本地 TCP RPC 守护进程 + 目录租约 + 运维恢复协议**：

| 故障源模块 | 当前规模 | 引发的典型故障（见 `v0.25.0`–`v0.27.0` 历史） |
| :--- | :--- | :--- |
| `packages/core/src/board-service/*` | ~3,180 行 | 打包后 Bun/Pi `process.execPath` 误启动（需 `BUN_BE_BUN=1`）；双进程冷启动 `SQLITE_BUSY` 无人当选；RPC 客户端镜像回滚旧快照；Loopback TCP 超时与重连竞态 |
| `packages/core/src/profile-ownership.js` | 805 行 | 进程异常退出后残留 `profile-tenure` 导致整个 profile 锁死在 `recovery_required`，必须人工执行 `doctor --repair --yes` + `.recovery-claim` |
| `packages/core/src/job-board/job-board.js` + `storage/*` | ~5,030 行 | 单一大 JSON 全量原子覆写（Windows 共享冲突）；所有无关项目/终端强共享同一写锁与快照文件 |
| `packages/core/src/artifacts.js` | 1,553 行 | 因多会话混池，被迫维护 4 状态机、跨会话授权、全局 quiescent GC |
| OpenCode / DSH 影子持久化适配 | ~5,500 行 | 在已有原生后台 subagent 的宿主外层叠影子状态机；插件存储故障触发 **Fail-Closed**（如 `ERR_DSH_BOARD_UNAVAILABLE`）反过来阻断宿主原生 `subagent` / `subagent_fork` |

> **关键历史盘点（实际依赖面远小于表象）：**
> 1. **LSP 已在三宿主全部进程内化**：`packages/opencode/src/lsp.js`、`packages/dsh/src/host/register-lsp.ts`、`packages/pi/src/lsp.js` 均已直接创建进程内 `LspEngine` / `LspEnginePool`，**没有使用 Board Service**。
> 2. **OpenCode 与 DSH 不写 Artifact，也不支持 `research_dispatch`**，它们对 Board Service 的唯一依赖是镜像原生子代理事件供面板/状态查询。
> 3. **Pi 是唯一真正拉起子进程、写入 transcript、执行 Deep Research 的宿主**。

### 1.2 为什么必须趁本次 `feat/pi-antigravity-subagent-experience` 大重构一并整合？

检查当前分支的 `docs/plans/2026-12-26-pi-antigravity-subagent-experience.md`（Task 3 & Task 4）可以看到，为了在多客户端共享的 `BoardService` 上实现 `send_message`（lane 续聊与 FIFO 排队），不得不额外叠加了极其脆弱的分布式补丁：
- `board-service/runtime.js` 里的 `Map<jobId, peer>` 连接归属追踪与断连结算；
- `authorizedSnapshot()` 携带 `liveOwnedJobIds` 跨客户端推测远端 `prepared` 节点是否存活；
- `client.js` 的 `targetRevision` / `refreshRequested` / `inflightRefresh` 脏刷新循环；
- `job-board.js` 跨客户端 `ERR_LANE_SUCCESSOR_EXISTS` 尾部抢占重试；
- `wait.js` 为规避 RPC 镜像延迟引入的单飞 `confirming` 确认门闩与每次读取前的 `await board.refresh?.()`。

**如果把底座一次性切换为“Session 级进程内 + Append-only JSONL”：**
- **上述跨客户端分布式补丁 100% 消失**；
- 当前分支已经完成的**全部产品层成果 100% 保留**（`lanes.js`、`session-store.js`、`agents-view.js`、`viewer.js`、`transcript.js`、`unicode.js`、`runner.js` session header 校验、`tools.js` 的 `subagent_fork`/`send_message`/`wait_for_jobs`/`subagent_log`、DSH `subagent_fork`/workflow 追踪修复、`host-manifest`/`tool-policy` 更新）。

---

## 2. 目标架构（Target Architecture）

### 2.1 核心设计原则

1. **宿主原生优先（Host-Native First）**：宿主持有原生后台子代理生命周期时，宿主本身就是唯一真相源（Single Source of Truth）；插件绝不维护第二套持久化写库，绝不因插件存储状态异常阻断宿主原生工具。
2. **严格作用域隔离（Scope Isolation）**：
   - 子代理运行态归 **Session**（`Session-Scoped`）；
   - Deep Research 任务归 **Run 目录**（`Run-Scoped`）；
   - LSP 归 **Workspace**（`Workspace-Scoped`，已实现）；
   - **彻底消灭全局 Profile 级共享写锁与常驻 RPC Daemon**。
3. **Fail-Open 崩溃自愈（Zero Operator Repair）**：进程异常退出或 `kill -9` 后，下次启动/resume 自动收敛未终结记录（标记 `interrupted`），**永久移除 `recovery_required` 与 `doctor --repair --yes` 锁死机制**。
4. **行业主流持久化范式**：进程内内存状态为主 + Append-only JSONL 落盘（与 Claude Code、Codex、Pi 自身 session 存储完全同构）。

### 2.2 四宿主职责边界对比

```mermaid
flowchart TB
    subgraph Core["@omagents/core（纯共享能力，无常驻 Daemon）"]
        DTO["JobDto / Presenters / Sanitizer"]
        Policy["Host Manifest / Tool Policy / Capabilities"]
        Env["Child Env Allowlist / Atomic FS / Platform Path"]
        LSP["In-Process LSP Engine Pool"]
        SkillsMCP["Skills / MCP / Python Venv"]
        Research["Run-Scoped Deep Research Engine"]
    end

    subgraph OC["OpenCode V2"]
        OCMem["进程内轻量内存 JobBoard<br/>（监听原生 subagent 事件，无落盘/无 RPC）"]
    end

    subgraph DSH["DeepSeek Harness (DSH)"]
        DSHMem["Cordis 进程内内存 JobBoard<br/>（无 AdmissionGuard 阻断，直接服务 OmAgentsRemote & React UI）"]
    end

    subgraph Pi["Pi"]
        PiSession["SessionSubagentBoard（按 parentSessionId 隔离）<br/>内存 Map + sessions/<sid>/board.jsonl<br/>+ subagents/*.jsonl + transcripts/*.jsonl"]
    end

    subgraph Codex["Codex"]
        CodexStatic["静态配置 / MCP / Skills / Stdio LSP（无 JobBoard）"]
    end

    OC --> Core
    DSH --> Core
    Pi --> Core
    Codex --> Core
```

| 宿主 | 存储/运行形态 | 子代理真相源 | 崩溃/异常策略 | Artifact / Transcript |
| :--- | :--- | :--- | :--- | :--- |
| **Codex** | 无 Job Board | 宿主原生 | 不适用 | 宿主原生 |
| **OpenCode V2** | 进程内纯内存状态（按会话过滤） | OpenCode 原生 `subagent` | 重启清空内存，Fail-open，永不拦截原生工具 | 宿主原生 |
| **DSH** | Cordis Host 进程内纯内存状态 | DSH 原生 `SubagentRuntime` | 重启由 `subagent-tracker` 查原生运行时对账，Fail-open，永不拦截 `subagent`/`subagent_fork` | 宿主原生 |
| **Pi** | **Session 级本地存储**（进程内内存 + `sessions/<parentSessionId>/board.jsonl`） | Pi Extension + `runner.js` | 启动/resume 回放 `board.jsonl`，死 PID 自动追加 `interrupted`，Fail-open | 直接写 `sessions/<parentSessionId>/transcripts/<jobId>.jsonl` |

---

## 3. 关键不变量与存储契约（Invariants & Contracts）

> 本节是执行 Agent 必须严格遵守的硬约束。

### 3.1 Pi Session 目录布局

每个 Pi 父会话拥有完全独立的目录（权限 `0700`，所有路径操作通过 Core `platformPath`）：

```text
<configDir>/omagents/sessions/<parentSessionId>/
├── board.jsonl                  # Append-only 状态与事件日志（核心事实）
├── session.lock                 # 可选轻量 advisory lock（记录 pid+startedAt，仅防同 session 误双开）
├── subagents/
│   └── <ts>_<rootJobId>.jsonl   # 子代理持久化 Pi 会话（复用 session-store.js）
└── transcripts/
    └── <attemptJobId>.jsonl     # 子代理有界/完整输出日志（替代全局 ArtifactStore）
```

### 3.2 `board.jsonl` 事件模型与格式规范

- **写入方式**：每次状态变更以单行 compact JSON + `\n` 追加写入（`fs.appendFile` / 文件描述符顺序追加队列，无需全量覆盖文件）。
- **容错规则**：读取回放时按行解析；**若最后一行因断电/`kill -9` 截断导致 `JSON.parse` 失败，记录一条 warning 诊断并丢弃该残行，不中断启动**。
- **隐私约束**：**禁止将用户或模型 `prompt` 原文、`message` 正文、环境变量值、物理绝对路径写入 `board.jsonl` 公共字段**（与既有安全不变量保持一致；queued prompt 依然仅存在于进程内存）。
- **最小闭合事件集（Schema v1）**：

```jsonc
// 1. 创建新 attempt（initial / fork / follow-up）
{"v":1,"type":"launch","ts":1735260000000,"jobId":"...","rootJobId":"...","previousJobId":null,"alias":"t1","childName":"worker-a","agent":"subagent","description":"...","resumable":true,"ephemeral":false,"mode":"fresh"}

// 2. 子进程真实启动（绑定 PID 与子会话相对文件名，不暴露宿主机绝对路径前缀）
{"v":1,"type":"started","ts":1735260000120,"jobId":"...","pid":12345,"sessionFileName":"2026-12-27_rootJobId.jsonl"}

// 3. 请求取消
{"v":1,"type":"cancelling","ts":1735260005000,"jobId":"..."}

// 4. 终结（单向不可逆：completed | failed | cancelled | interrupted）
{"v":1,"type":"terminal","ts":1735260010000,"jobId":"...","state":"completed","summary":"...","transcriptFileName":"jobId.jsonl","error":null,"exitCode":0,"writerSafe":true}

// 5. 补充进程回收证据（仅在 terminal 时 writerSafe 尚未确认的情况下追加）
{"v":1,"type":"reaped","ts":1735260010200,"jobId":"...","writerSafe":true,"direct":"exited"}

// 6. 终结结果已注入父模型上下文
{"v":1,"type":"injected","ts":1735260011000,"jobId":"..."}
```

### 3.3 崩溃收敛与同 Session 双开策略

1. **崩溃/重启自动收敛（替代 `recovery_required`）**：
   - `SessionSubagentBoard.open()` 回放 `board.jsonl`。
   - 对任意仍处于 `prepared` / `running` / `cancelling` 的 `jobId`：
     - 若从未收到 `started`（无 PID，例如 queued follow-up）→ 直接追加 `terminal`（`state: "interrupted"`, `error: { code: "HOST_RESTARTED", ... }`, `writerSafe: true`）。
     - 若已有 `pid` → 检查进程是否存活（`process.kill(pid, 0)`）：
       - 进程已死（`ESRCH`）→ 追加 `terminal`（`state: "interrupted"`, `error: { code: "HOST_RESTARTED", ... }`, `writerSafe: true`），该 lane 的历史 session 文件依然可 `send_message` 续聊。
       - 进程仍存活（罕见孤儿进程）→ 标记 `writerSafe: false`（拒绝向同一子 session 写入直到进程退出或显式取消），追加 `terminal`（`state: "interrupted"`），不阻塞其他健康 lane。
2. **同一 Session 误双开保护（替代 `profile-tenure`）**：
   - 仅针对**同一个 `<parentSessionId>`**，使用轻量的 OS 生命周期锁（例如 `session.lock` + live PID 检查，或者轻量文件锁）：
   - 若检测到**另一个存活进程**正在打开**同一个 `parentSessionId`**：
     - 当前后打开的进程不破坏原文件，自动退化为**只读观察模式**（允许查看历史 `/ps`、`/agents`，禁止修改该 session 的 `board.jsonl` 或续聊），并在 footer 显示清晰提示；
     - **完全不影响其他任何 Session 或终端窗口**。
   - 若锁文件里的 PID 已死或内容不可读：**直接接管覆写**，绝不要求用户跑 `--repair`。

### 3.4 必须保留的现有行为不变量

- **Pi 产品体验契约**：`subagent`、`subagent_fork`、`send_message`、`wait_for_jobs`、`cancel_task`、`parallel_status`、`subagent_log`、`/agents`、`/send`、`/ps`、Antigravity 上方 widget 与交互行为全部保留。
- **Lane/Attempt 语义**：终结的 attempt 永不回退为 running；每次 `send_message` 创建新 attempt 并通过 `previousJobId` 链接；同一 lane 内通过进程内 `withLaneLock(rootJobId)` 严格串行化（空闲立即 resume，运行中 FIFO 排队）；无 mid-process steer。
- **Fork 安全边界**：`prepareFork` 严格截断至最后一个已完成的 assistant turn，不包含未结算的 `toolCall`，不直接传父 session 路径给 `--fork`，保留 `realpath` 越界防护与 `SESSION_ID_MISMATCH` 首帧头校验。
- **公共 DTO 与安全脱敏**：`JobDto`（`packages/core/src/job-dto.js`）字段集合与脱敏规则不变；未知与越权 ID 返回完全一致的 not-found 错误；`tasks[]` 保持稳定，Pi 的 `lanes` 仍作为顶层增量字段。
- **DSH Web Client 契约**：`OmAgentsRemote`（`listJobs` / `watchJobs` / `cancelJob` / `getHealth`）的 wire schema 与 React 客户端组件行为 100% 保持兼容。

---

## 4. 分阶段实施计划（Executable Task Breakdown）

> 建议按 **Stage 0 → Stage 1 → Stage 2 → Stage 3 → Stage 4** 顺序推进；每个 Stage 结束均可独立通过对应工作区测试。

---

### Stage 0：与当前分支 `feat/pi-antigravity-subagent-experience` 对账整合

**目标**：梳理当前工作区未提交的 47 个改动文件，明确“保留 / 简化 / 回滚”清单，避免在废弃的 Board Service 路径上继续投入精力。

- [ ] **保留（直接沿用至新架构）**：
  - `packages/pi/src/lanes.js`、`packages/pi/src/agents-view.js`、`packages/pi/src/unicode.js`、`packages/pi/src/viewer.js`、`packages/pi/src/transcript.js`、`packages/pi/src/runner.js`（session descriptor + 首帧校验）、`packages/pi/src/contract.js`
  - `packages/pi/src/session-store.js`（仅调整根目录按 `parentSessionId` 分桶）
  - `packages/dsh/src/host/subagent-tracker.ts`（`subagent_fork` 与 workflow 追踪修复）、`packages/dsh/src/host/prompt.ts`
  - `packages/core/src/hosts/host-manifest.js`、`packages/core/src/hosts/tool-policy.js` 及其测试/基线
- [ ] **撤销/不再继续扩展（已被 Session 级架构淘汰）**：
  - `packages/core/src/board-service/{client.js,runtime.js,service.js}` 中为多客户端 lane 续聊新增的 `attemptOwners`、`liveOwnedJobIds`、断连结算、`targetRevision/refreshRequested` 刷新循环；
  - `packages/core/src/job-board/job-board.js` 中仅用于跨客户端竞争的 `ERR_LANE_SUCCESSOR_EXISTS` 校验逻辑（单进程内 `withLaneLock` 天然串行，无需跨进程抢占重试）；
  - `packages/core/test/board-service-rpc.test.js` 中新增的多客户端 RPC 用例。

---

### Stage 1：DSH 与 OpenCode 彻底摘除 Board Service

**目标**：让两个已有原生后台子代理的宿主率先彻底脱离守护进程、锁文件与 fail-closed 阻断。

#### Task 1.1：DSH 迁移至进程内内存 JobBoard

- **涉及文件**：
  - 修改：`packages/dsh/src/host/runtime.ts`
  - 修改：`packages/dsh/src/host/index.ts`
  - 修改：`packages/dsh/src/host/subagent-tracker.ts`
  - 修改：`packages/dsh/src/host/register-tools.ts`
  - 修改：`packages/dsh/src/host/remote-service.ts`（清理 `boardUnavailable` 死路径或仅在 dispose 后返回）
  - 修改：`packages/dsh/bin/doctor.js`（移除 Board Service / `profile-tenure` `--repair` 检查）
  - 更新测试：`packages/dsh/test/loader.test.ts`、`packages/dsh/test/subagent-lifecycle.test.ts`、`packages/dsh/test/remote-service.test.ts`、`packages/dsh/test/doctor.test.js`、`packages/dsh/test/browser-job-board.spec.ts`
  - 重建产物：`npm run build --workspace @omagents/omagents-dsh`（确保 `packages/dsh/dist/` 与源码同步）

- **具体改造要求**：
  1. `createDshRuntime(ctx)` 不再调用 `createBoardServiceClient()` 或 `acquireProcessProfileRuntime()`；直接实例化进程内内存 `new JobBoard({ host: "dsh", profileId })`（或极简内存 `DshJobBoard` 实现）。
  2. 移除 `registerDshAdmissionGuard()` 对原生 `subagent` / `subagent_fork` 工具调用的拦截；`boardCustody` 始终为进程内可用（不再出现 `"unavailable"` / `"unsupported"` 阻断原生工具）。
  3. `subagent-tracker.ts` 移除所有 `isAsyncBoardResult` 兼容分支，全部改为同步内存更新；启动时通过既有 `reconcile` 查询 DSH `SubagentRuntime` 同步当前活跃子代理。
  4. `register-tools.ts` 保留 `parallel_status`、`cancel_task`、`research_dispatch`（显式 unsupported 占位）；对 `read_artifact` 若 DSH 无产物源则返回明确 not-found 或按能力矩阵隐藏/保留兼容桩（确保 `tool-policy` / `host-manifest` 一致）。
  5. `OmAgentsRemote` 与 React Web Client (`packages/dsh/src/client/`) 的 `listJobs` / `watchJobs` / `cancelJob` / `getHealth` 保持完整可用。

- **验收命令**：
  - `npm run build --workspace @omagents/omagents-dsh`
  - `npm test --workspace @omagents/omagents-dsh`

#### Task 1.2：OpenCode V2 迁移至进程内内存 JobBoard

- **涉及文件**：
  - 修改：`packages/opencode/src/parallel.js`
  - 修改：`packages/opencode/bin/doctor.js`
  - 评估移除：`packages/opencode/src/durable-v2/`（若无任何非测试生产调用，整体移除）
  - 更新测试：`packages/opencode/test/*`

- **具体改造要求**：
  1. `packages/opencode/src/parallel.js` 移除 `createBoardServiceClient()`、`entry.client`、`entry.artifacts`、`storageDurable`、`serviceUnavailable`、`storageUnsupported`、`ownership` 校验与所有降级拒绝路径。
  2. 每个 OpenCode 进程上下文直接持有一个内存态 `JobBoard` 实例，通过 `parentSessionId` 隔离不同会话的视图；继续通过事件订阅更新子代理状态、渲染 `/ps`、`parallel_status`、`cancel_task`、context note 与 TUI 状态文件。
  3. 任何插件侧状态异常仅记录 debug/health 诊断，**永不拦截 OpenCode 原生 `subagent` 工具**。
  4. OpenCode `bin/doctor.js` 移除 `board-service` 与 `profile-tenure` `--repair` 逻辑。

- **验收命令**：
  - `npm test --workspace @omagents/omagents`

---

### Stage 2：Pi 切换到 Session 级 Subagent Manager（核心重构）

**目标**：用约 400–600 行高内聚的 Session 级事件存储取代 `BoardService` + `ArtifactStore` + `profile-ownership`，同时让 `feat/pi-antigravity-subagent-experience` 的全部新特性更简洁、无竞态。

#### Task 2.1：实现 `packages/pi/src/session-board.js`

- **新建文件**：
  - `packages/pi/src/session-board.js`
  - `packages/pi/test/session-board.test.js`

- **核心职责与接口**：
  1. `openSessionBoard({ configDir, parentSessionId, clock, platform, fs })`：
     - 创建/打开 `<configDir>/omagents/sessions/<parentSessionId>/`（`0700`）；
     - 获取轻量 `session.lock`（校验 live PID；若同 session 已被另一存活进程独占则以 `readOnly: true` 降级打开并记录诊断，死 PID 锁自动覆盖）；
     - 顺序读取 `board.jsonl` 重建内存状态（尾行截断自动忽略并记录诊断）；
     - 执行一次性启动收敛：对未终结的记录检查 PID，已退出或无 PID 的自动追加 `terminal (interrupted / HOST_RESTARTED, writerSafe: true)`，仍存活的孤儿进程标记 `writerSafe: false`；
     - 串行写入队列（`appendEvent(event)`），单行 JSON + `\n` 追加，绝不阻塞读取。
  2. 提供简洁同步读 + 异步落盘 API：
     - `list()` / `get(idOrAlias)` / `listPendingOutcomes()` / `subscribe(listener)`
     - `recordLaunch(...)` / `recordStarted(jobId, { pid, sessionFileName })` / `requestCancellation(idOrAlias)` / `recordTerminal(jobId, update)` / `recordReaped(jobId, evidence)` / `markInjected(ids)`
     - `writeTranscript(jobId, content)` / `readTranscript(jobId, { offset, limit })`（直接读写 `sessions/<parentSessionId>/transcripts/<jobId>.jsonl`，复用 64 KiB 分页读取上限，**完全替代 `ArtifactStore`**）
     - `flush()` / `close()`（释放 `session.lock`，等待未完成 append 落盘）
  3. `readOnly` 模式：允许 `list`/`get`/`readTranscript`，拒绝 `recordLaunch` 等写操作并给出清晰诊断（仅影响被误双开的同一 session）。

#### Task 2.2：调整 `packages/pi/src/session-store.js` 按 Session 分桶

- **涉及文件**：
  - 修改：`packages/pi/src/session-store.js`
  - 修改：`packages/pi/test/session-store.test.js`

- **具体改造要求**：
  1. `createPiSessionStore({ configDir, parentSessionId, platform })` 将子代理会话文件存入 `<configDir>/omagents/sessions/<parentSessionId>/subagents/`（验证 `parentSessionId` 合法性，防止路径穿越）。
  2. 完整保留既有安全与校验逻辑：`0700` 权限、regular file + `realpath` 越界防护、首行 header `id === rootJobId` 强校验、`prepareFork` 严格截断未完成 turn、`materializeFork` `wx` 原子创建。

#### Task 2.3：瘦身重构 `packages/pi/src/board.js`

- **涉及文件**：
  - 修改：`packages/pi/src/board.js`
  - 修改：`packages/pi/test/board.test.js`

- **具体改造要求**：
  1. **删除所有 Board Service 耦合代码**：移除 `createBoardServiceClient`、RPC mirror、`artifacts.writeArtifact`/`markReferenced`/`abandonArtifact`、`ERR_PI_BOARD_RECOVERY_REQUIRED`、`DEGRADED_ADAPTER_CODES`、`liveOwnedJobIds`、`ERR_LANE_SUCCESSOR_EXISTS` 远端重试循环。
  2. **改由 `SessionSubagentBoard` 驱动**：
     - 保留 `withLaneLock(rootJobId, fn)` 进程内串行化（因为单 session 单写者，进程内锁就是 100% 严格的线性化点！）；
     - 保留 `startAttempt` 统一启动路径（ordinary `subagent`、`subagent_fork`、`send_message`）；
     - 保留 FIFO queued follow-up（内存中保存排队 prompt，`drainLaneQueue(rootJobId)` 在本地前驱 settlement + `writerSafe === true` 后直接出队启动，无跨进程等待）；
     - 保留 `pendingLocalReaping` 与 `onReapingClosed`（确保同一 child session JSONL 绝不会在前驱进程尚未退出时被后继写入）；
     - 保留 graceful disposal（`close()` 时取消/等待当前 session 的所有活跃子进程和队列项，标 `interrupted` 并 `flush()`）；
     - Transcript 直接写入 `sessionBoard.writeTranscript(jobId, ...)`，在 `JobDto` / `subagent_log` / `/ps history` 中统一读取。
  3. 目标代码量：将 `packages/pi/src/board.js` 从当前 ~2,300 行压缩到 **700–900 行以内**，逻辑一目了然。

#### Task 2.4：改造 `packages/pi/src/extension.js` 会话生命周期绑定

- **涉及文件**：
  - 修改：`packages/pi/src/extension.js`
  - 修改：`packages/pi/test/extension.test.js`

- **具体改造要求**：
  1. 将原全局单例 `boardPromise` / `currentBoard` 改为 **按 `activeSessionId` 生命周期管理**：
     - `session_start`（获取真实 `ctx.sessionManager.getSessionId()`）→ 打开或切换到该 session 对应的 `PiBoard`；
     - 若发生 session 切换（不同 `sessionId`）→ 平滑关闭旧 session board（清理订阅与 timer，不再跨 session 串扰）；
     - `session_shutdown` → 关闭当前 session board、清理活跃子进程、释放 `session.lock`。
  2. 若在临时无 `sessionId` 的无会话模式（如 `--no-session` 一次性运行）：自动退化为纯内存临时 board（ephemeral，子代理用 `--no-session`），绝不报错或阻塞启动。
  3. 完整保留 Antigravity 风格 widget、`/agents`、`/send`、`/ps`、wake 唤醒、context 注入与 footer diagnostics。

#### Task 2.5：简化 `packages/pi/src/wait.js` 与 `packages/pi/src/tools.js`

- **涉及文件**：
  - 修改：`packages/pi/src/wait.js`
  - 修改：`packages/pi/src/tools.js`
  - 修改：`packages/pi/test/wait.test.js`、`packages/pi/test/tools.test.js`

- **具体改造要求**：
  1. `wait.js` 移除为规避 RPC 镜像延迟设计的 `await board.board.refresh?.()` 和 `confirming` 单飞二次确认门闩——在进程内 Session Board 下，`subscribe` + 内存快照天然是线性化且零延迟的。
  2. 完整保留 lane-aware wait 语义：root/alias/`childName` 跟踪整个 lane 的所有活跃与排队 attempt；non-root attempt ID 只等待该单次 attempt；超过 32 条 attempt 的有界输出与精确计数不变。
  3. `tools.js` 保持全部工具 schema（`subagent`、`subagent_fork`、`send_message`、`wait_for_jobs`、`cancel_task`、`parallel_status`、`subagent_log`）不变；移除 `read_artifact` 对全局 `ArtifactStore` 的依赖，改由当前 session 的本地 transcript 读取支撑（或保持同名工具薄代理）。

#### Task 2.6：将 `packages/pi/src/research.js` 收口为 Run-Scoped

- **涉及文件**：
  - 修改：`packages/pi/src/research.js`
  - 修改：`packages/core/src/research-registration.js`、`packages/core/src/research-dispatch.js`、`packages/core/src/research-result.js`（仅解除对 `BoardService` RPC / 全局 `ArtifactStore` 写租约的强耦合）
  - 修改：`packages/pi/test/research.test.js`、`packages/core/test/deep-research-artifact-result.test.js`

- **具体改造要求**：
  1. Deep Research 的 run 注册、plan seal、dispatch 幂等记录、completion manifest 与产出文件全部收口到 **Run 自己的工作目录 / 注册目录**（`Run-Scoped`），不再向 `BoardService` 申请全局 `research_writer_acquire` RPC 租约。
  2. 保留 Linux `readPinnedFile()` 祖先目录固定校验与 sealed plan 完整性校验（安全边界不降级）。
  3. 子进程执行继续复用 Pi `runner.js`（保持 `--no-session` 与非续聊语义），通过当前 session board 展示进度。

- **Stage 2 验收命令**：
  - `npm test --workspace @omagents/omagents-pi`

---

### Stage 3：彻底清理 `@omagents/core` 冗余基础设施与 Doctor

**目标**：确保没有死代码、幽灵导出或陈旧的运维解锁路径残留，让代码库真正瘦身。

#### Task 3.1：移除废弃 Core 模块

- **删除目录/文件**：
  - `packages/core/src/board-service/`（整个目录，11 个文件，~3,180 行）
  - `packages/core/src/profile-ownership.js`（805 行）
  - `packages/core/src/storage/json-job-store.js`（245 行）及 `schema.js` 中仅用于跨版本全局快照迁移的冗余路径
  - `packages/core/src/artifacts.js` 中全局 profile 产物库、4 状态机与 GC 代码（若 `artifact-ref.js` 或小工具仍被 `research-result.js` 使用，拆出纯辅助模块保留）
  - 对应废弃测试与 fixture：
    - `packages/core/test/board-service*.test.js`（5 个测试文件）
    - `packages/core/test/fixtures/board-service-*.js`（4 个 fixture）
    - `packages/core/test/profile-ownership.test.js`
    - `packages/core/test/json-job-store.test.js`
    - `packages/core/test/artifacts.test.js`（按保留范围精简）

#### Task 3.2：精简 `packages/core/src/job-board/job-board.js`

- `JobBoard` 瘦身为**轻量的进程内状态容器**（供 DSH、OpenCode 内存追踪及 Core 单元测试使用），去除持久化 store 回调、launch gate 远端状态同步、全局 tombstone 清理、durable-v2 checkpoint/delivery segment 等重型代码，目标从 3,745 行缩减至 **800 行以内**。

#### Task 3.3：清理 Doctor 与运维 `--repair`

- **涉及文件**：
  - `packages/core/src/doctor/files.js`、`packages/core/src/doctor/index.js`、`packages/core/src/doctor/cli.js`、`packages/core/src/doctor/catalog.js`
  - `packages/pi/bin/doctor.js`、`packages/dsh/bin/doctor.js`、`packages/opencode/bin/doctor.js`
  - `packages/core/test/doctor.test.js`、`packages/pi/test/doctor.test.js`、`packages/dsh/test/doctor.test.js`
- **改动**：移除 `recoverBoardServiceProfile`、`profile-tenure` 检查、`service.recovery` 检查及 `--repair --yes` 运维解锁流程；在 Pi doctor 中保留轻量目录权限与 session 目录健康检查（只读、清晰、无锁死概念）。

#### Task 3.4：更新 Core 导出、基线与打包验证脚本

- **涉及文件**：
  - `packages/core/src/index.js`（清理已删除模块的导出）
  - `packages/core/test/fixtures/host-policy-manifest-baseline.json`（同步能力与工具策略变化）
  - `scripts/prepare-browser-clean-room.js`、`scripts/test-packed-installs.js`（移除对 Board Service 进程清理或旧探测路径的假设）
  - `packages/pi/test/remove-temp-profile.js`、`packages/pi/test/unsupported-version.test.js`（清理不再适用的全局快照版本拒绝用例）

---

### Stage 4：文档、迁移说明与全量回归验证

#### Task 4.1：文档与规范同步

- 更新 `AGENTS.md`（删除 “Durable Board and Result Contracts” 中关于 `profile-tenure` / `Board Service` / `recovery_required` / `--repair --yes` 的整段描述，替换为新的 Session-Scoped 架构说明）
- 更新 `packages/pi/AGENTS.md`、`packages/pi/README.md`
- 更新 `docs/specs/2026-12-26-pi-antigravity-subagent-experience-design.md` 与 `docs/specs/2026-12-26-pi-subagent-continuation-semantics-migration.md`（记录本次底层架构收敛）
- 更新 `CHANGELOG.md` 与五语言 `README*.md`（`README.md`、`README.zh-cn.md`、`README.ja.md`、`README.ko.md`、`README.tr.md`）

#### Task 4.2：全量验证矩阵

执行以下全套验证，全部通过方可收尾：

```bash
# 1. Core 单元测试
npm test --workspace @omagents/core

# 2. OpenCode 单元测试
npm test --workspace @omagents/omagents

# 3. Codex 单元测试
npm test --workspace @omagents/omagents-codex

# 4. DSH 构建与全量测试（含 Client & Host）
npm run build --workspace @omagents/omagents-dsh
npm test --workspace @omagents/omagents-dsh

# 5. Pi 全量测试（含真实 session manager / subagent / fork / resume / wait / doctor）
npm test --workspace @omagents/omagents-pi

# 6. 打包与离线洁净室安装验证（五包一致性）
npm run test:packed

# 7. DSH 真实浏览器 E2E（验证 React Job Board 面板无回归）
npm run test:browser
```

**额外必测的故障回归场景（验证架构痛点已根治）**：
1. 同时打开 5 个独立 Pi/OpenCode/DSH 进程，并行启动子代理 → **零锁冲突、零选举失败、零端口占用**。
2. 强杀（`SIGKILL`）正在运行子代理的 Pi 进程 → 立即重开同一 session → **自动收敛为 `interrupted`，无需任何 `--repair`，已有 lane 仍可正常 `send_message` 续聊**。
3. 人为截断 `board.jsonl` 最后一行模拟断电 → 重开 session → **忽略残行正常启动并记录 warning，不崩溃、不锁死**。
4. 两个 Pi 进程同时打开同一个 `parentSessionId` → **后开者平稳降级为只读模式并提示，先开者不受任何影响，其他 session 完全无感**。
5. DSH 环境下模拟插件存储目录只读/异常 → **DSH 原生 `subagent` / `subagent_fork` 依然 100% 正常工作，绝不被拦截**。

---

## 5. 给执行 Agent 审阅的 5 个关键决策点（Open Decisions）

请执行 Agent 在开始编码前审阅以下 5 个边界点，如无异议直接按推荐选项落地：

1. **Pi Session 存储选型：`board.jsonl`（推荐） vs Session 级 `node:sqlite` (WAL)**
   - **推荐**：`board.jsonl`（Append-only JSONL）。零原生依赖差异、与 Pi 自身 `.jsonl` 会话存储完全同构、人工可直接 `cat`/`jq` 排错、断电截断天然可恢复。
   - **备选**：若后续需要复杂索引或支持同一 Session 多进程高并发同时写，可在 `SessionSubagentBoard` 接口不变的前提下，把内部存储实现无缝替换为 session 级 `board.sqlite` (WAL)。
2. **旧版全局数据（`~/.xxx/omagents/jobs.json`、`profile-tenure/`、旧 `subagent-sessions/`）迁移策略**
   - **推荐**：**只读忽略、不自动迁移、不主动删除**（历史文件留作只读遗产，避免误删用户历史数据；新会话直接写入 `sessions/<parentSessionId>/`；Pi doctor 可提示存在可手动清理的 legacy 文件）。
3. **OpenCode `packages/opencode/src/durable-v2/` 去留**
   - **推荐**：确认无生产用户开启实验性 `durable-v2` 后在本轮一并移除（可净减 ~1,500 行高耦合代码 + 若干重型测试）；若仍有历史兼容诉求，请明确标注暂留边界。
4. **Pi Trusted Deep Research（`research.js`）的安全契约**
   - **推荐**：**安全等级不降级**（继续保留 Linux `readPinnedFile`、sealed plan 校验、不可续聊 `--no-session` 约束），仅将“持久化注册表与写锁”从全局 Board Service RPC 收口到各自的 `runId` 工作目录内。
5. **`@omagents/core` 废弃导出的 SemVer 策略**
   - **推荐**：鉴于当前处于 `0.x` 演进阶段且 `@omagents/core` 是内部自动依赖（非独立面向用户的公共 SDK，见 `AGENTS.md`），建议在 Stage 3 直接移除 `BoardService` / `ProfileOwnership` 导出，并在 `CHANGELOG.md` 明确记录 Breaking Change；避免维护两套并行心智负担。
