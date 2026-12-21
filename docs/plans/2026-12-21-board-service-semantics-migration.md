# Board Service 语义变更设计（Task 4 迁移）

**状态：** 已实施并验证（Pi、DSH、OpenCode 均完成迁移；完整发布门通过）
**前置：** `docs/plans/2026-12-21-board-service-architecture.md`（Phase 4 总计划）、`d491ec7`（服务进程与内核锁）、`176481b`（服务侧 JSON-RPC）

本文件解决 Task 4 的真正难点：切换不是"改几行代码"，而是**改变一条产品语义**，因此先逐条定义变更、再定义既有测试如何按新语义更新。

---

## 1. 变更的那一条语义

| | 旧语义（profile 单写者） | 新语义（Board Service） |
|---|---|---|
| 谁可以持久写入 | 仅第一个持有 `job-board.lock` + `profile-tenure` 的进程 | 唯一持内核锁与 tenure 的 **service 进程** |
| 第二个进程 | 退化为 instance-local in-memory Board，`durable=false`，不能 keyed/research dispatch | 通过 RPC 共享同一 durable Board，`durable=true`，keyed/research dispatch 正常 |
| 第二个进程的后果 | 多 Pi 终端下第二个及后续 session 的 Board 接近不可用 | 所有终端共享同一 Board |

**这是一次有意的语义变更**，来源是用户在生产使用中报告的真实缺陷。切换后"第二个进程被拒绝"不再正确。

## 2. 不变的安全不变量（不得因迁移放宽）

- 单写者：service 独占内核锁与 tenure；`recovery_required` 时不开放 mutation。
- 单 mutation queue：Board prune 与 artifact 操作继续共用。
- 授权与边界：`InvocationContext`/`authorizeJob`、64 KiB artifact 读、quiescent GC、不可变 action/artifact identity。
- 崩溃效果 `unknown`：内核锁释放后需显式 reconciliation，不自动接管、不伪造恰好一次。
- 混合版本并发写：不支持；legacy 文件被采用，但不得与旧 writer 同时写。
- fail-closed：`unknown`/`unsupported` 仍拒绝；无 pathname 或自声明 fallback。
- Prompt-cache：Board note 仍在请求尾部，驻留文本 marker 幂等。

## 3. 受影响的既有测试与处理方式

按"保留/更新/删除"三类处理，删除必须有明确理由。

### 3.1 必须按新语义更新（保留断言强度）

| 测试 | 现断言 | 新语义下的断言 | 理由 |
|---|---|---|---|
| `packages/core/test/launch-idempotency.test.js`「a second Pi process never admits a keyed launch on another process's Board」 | `second.durable===false`、`launchKeyed` 返回 `unsupported`、两个 runner 都没启动 | 第二个进程 `durable===true`，`launchKeyed` 经共享 service 正常准入，只启动一次 | 该测试断言的正是本次要修复的缺陷 |
| 同上「Pi still interrupts once when the late admission cannot be persisted」 | mock `JsonJobStore.prototype.save` | mock service 侧 `board.recordLaunchAdmission`/`flush` 失败 | 持久化已不在宿主进程，mock 点必须移动到 RPC 边界 |
| 「Pi disposal interrupts a late native handle exactly once during admission」 | 依赖宿主本地 Board | 同上，断言不变、mock 点移动 | 同上 |
| 「Pi keyed result writes use the event attempt…」 | 直接读本地 Board | 读共享 service 的 Board | 同上 |
| 「Pi applies late trusted failed-safe evidence after terminal execution」 | 本地 Board | 共享 service | 同上 |
| 「Pi cancellation sends the native interrupt before durability can fail」 | 本地 Board 注入失败 | 在 RPC 边界注入失败 | 同上 |
| 「Pi disposal is bounded when the durability settlement never resolves」 | 本地 Board | 在 RPC 边界注入 | 同上 |
| 「Pi launch settlement is bounded when the late handle never acknowledges」 | 本地 Board | 在 RPC 边界注入 | 同上 |
| `packages/pi/test/board.test.js`「a lock held by a live process keeps its jobs untouched…」 | 旧 legacy lock 持有者仍存活 → 仍 durable 且不改 lock 文件 | 保留：shared service 不写 legacy lock；但断言"由 service 提供 durable" | 语义不变的部分保留 |
| `packages/dsh/test/*` 单条失败 | DSH 本地 Board 预期 | DSH 经 service | 同上 |

### 3.2 保留不变

- 授权/artifact/GC/retention 相关全部测试（`artifacts`、`reaping`、`core-artifact-gc-quiescence`、`authorization`）。
- 崩溃未知效果测试（`Pi … never failed-safe`、`unknown` 相关）。
- prompt-cache 相关（`packages/pi/test/contract.test.js`、`tests/opencode-recovery.test.js`）。

### 3.3 明确推迟：OpenCode

OpenCode 的 candidate protocol 与同步 Board 深度耦合（`captureCurrentDelivery`、outbox、`fencedStore`）。本次**不切换 OpenCode**，原因：需要独立的 candidate-outbox 迁移设计，强行切换会使 9 个 candidate 测试失效且无明确新语义。OpenCode 保持现有 profile 单写者路径，文档记录为后续子任务。

## 4. 实施顺序与验收

1. **设计文档**（本文件）——先落盘，避免"改测试充当架构"。
2. **Pi 切换**：`createPiBoard` 经 `createBoardServiceClient`；按 3.1 更新测试。
3. **DSH 切换**：`createDshRuntime` 同上。
4. **负载稳定性**：启动有界重试与 per-profile 合并、测试内 per-temp-profile service 确定性清理；`npm test` 连续两次 0 failure 且不挂起。
5. **完整门**：`npm run test:eval -- --suite all`、`format:check`、`git diff --check`、`release:check`。

验收标准：多进程共享同一 durable Board 有真实测试证明（两个独立进程各自 launch，彼此可见）；没有任何安全性断言被删除或放宽；全量测试连续两次绿色。