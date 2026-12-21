# Board Service Architecture Plan (2026-12-21)

> **For agentic workers:** 本文档把 session 中发现的 Job Board 多进程可用性问题纳入前瞻架构路线图，作为 **Phase 4（Board Service 架构）**。实施前需所有者批准对应 Task，再按 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans` 拆分执行。复选框仅用于任务跟踪。

**Goal:** 把 Job Board 从“profile 单写者锁 + 非 owner 进程退化为 in-memory”的架构，演进为“独立 Board Service + 按需启动/复用 + flock 内核锁”的架构，使所有 Pi/DSH/OpenCode/Codex 进程都能访问同一个 durable Board，而不是只有第一个进程可用。

**Architecture:** 每个 OmAgents profile 运行一个独立的 **Board Service**（唯一 durable writer 与唯一 mutation queue 所在进程）。客户端进程（各宿主）通过本地 RPC 访问该 service。服务按需启动、已有则复用；用 **flock 内核锁**判断服务是否存活，进程崩溃/`kill -9`/断电后由内核自动释放，下一次启动可重新获得锁并清理残留。**不使用 systemd**，保持用户级、跨平台。

**Tech Stack:** Node.js ESM（Core 与各宿主）、本地 socket/named pipe RPC、POSIX `flock()` 与 Windows 等效内核锁（`LockFileEx`/命名互斥体）、现有 `JsonJobStore`/Board/tenure 语义。

**Spec / 输入证据:**

- Session：`~/.pi/agent/sessions/--home-duanhongyi-Sources-workflow--/2026-12-21T01-28-36-200Z_01a29636-fe67-769d-9710-4e597bc250de.jsonl`
- 现有实现：`packages/pi/src/board.js`（非 owner → instance-local in-memory Board）、`AGENTS.md`（profile 单写者 tenure 契约）

---

## 1. 问题确认（为什么必须改进）

当前实现里，profile 只有一个 durable writer。第一个 Pi 进程取得 `job-board.lock` 与 `profile-tenure` 后，**第二个及后续进程/终端只能拿到 instance-local in-memory Board**：

- 后续 session 的 `parallel_status` 显示 `persistence.mode: "isolated"`、`board.durable: false`、`board.writable: false`、`board.artifacts: false`；
- 后台任务不能写入共享 Board、不能写 shared artifacts、不能做 keyed/research dispatch；
- 对 Pi 常见的“多个终端、多个 session 同时使用”的方式，持久化 Job Board 在第二个及后续 session 中接近不可用。

这正是 session 中用户发现的问题（另一个仍在运行的 `pi` 持有 profile 锁，导致当前 session 的 Board 是 in-memory）。

**结论：** profile 单写者锁保证了数据安全，但牺牲了多进程可用性。需要一种既保留“单写者/单队列”安全语义、又让所有进程都能访问同一 durable Board 的结构。

## 2. 目标架构

```
Pi A ─┐
Pi B ─┼─ 本地 RPC（socket / named pipe）
Pi C ─┤
      │
      ▼
Board Service（每个 OmAgents profile 一个）
  • 唯一 durable writer
  • 唯一 mutation queue
  • JsonJobStore / Board / artifacts / research / LSP journal
  • flock 内核锁（存活判定 + 意外释放）
```

- **每个 OmAgents profile 一个 service**，而不是“不同 `PI_CODING_AGENT_DIR` 也只能共用一个”——不同 profile 目录可以有各自独立的 service。
- **按需启动、已有则复用**：启动 Pi 时先尝试连接；没有存活 service 才启动一个新的，随后通过 RPC 使用。
- **客户端不再退化**：任何进程只要 service 存活，就能读写同一 durable Board，而不是非 owner 只能用 in-memory。

## 3. 核心机制

### 3.1 按需启动与复用

启动流程：

1. 计算本 profile 的 service 地址（socket/pipe 路径）与锁文件路径。
2. 尝试连接：成功则直接复用现有 service。
3. 连接失败则尝试取得 **flock 内核锁**：
   - 若取得失败 → 说明已有进程正在启动或已持有 service → 等待其 ready 后连接。
   - 若取得成功 → 自己启动 service，标记 ready，释放“启动锁”，随后通过 RPC 使用。

### 3.2 flock 内核锁（而非锁文件存在判断）

**锁文件存在 ≠ service 被占用；成功持有 flock = 当前没有存活 service 持有该锁。**

- POSIX：使用 `flock()`（或 `fcntl()` 等价）在锁文件上取得排他内核锁；进程退出、`kill -9`、断电后内核自动释放。
- Windows：使用等效内核互斥机制（`LockFileEx` 或命名互斥体），同样由 OS 在进程终止时释放。
- 获得锁后再清理残留的 socket/pipe/锁文件，避免把“锁文件存在”误判为“service 存活”。

意外关机处理：

- 锁文件和 socket 文件可能仍在磁盘上，但内核锁已自动释放；
- 下次启动仍能重新获得锁，随后清理残留文件并启动新 service。

### 3.3 RPC 与作用域

- 传输：本地 Unix domain socket（POSIX）或 named pipe（Windows）。
- 作用域：每个 OmAgents profile 一个 service；`PI_CODING_AGENT_DIR` 不同则 service 独立。
- 协议：复用现有 Board/artifact/research/LSP 的请求-响应与 watch 语义（`parallel_status`、`cancel_task`、`read_artifact`、`research_*`、`lsp`），以版本化 JSON-RPC 承载；`JobDto` 与授权边界保持不变。

### 3.4 与现有安全契约的关系

保持不变的安全语义：

- **单写者**：service 是该 profile 唯一 durable writer；客户端不直接写 Board 文件。
- **单 mutation queue**：service 内部仍只有一个 mutation queue；Board prune 与 artifact 操作继续共用该队列。
- **授权与边界**：`InvocationContext`/`authorizeJob`/artifact 64 KiB 上限/quiescent GC/不可变 action/artifact identity 不变；`unknown`/`unsupported` 仍 fail-closed。
- **无伪造**：不承诺恰好一次、不伪造进程回收；service 崩溃的效果按 `unknown` 处理并需 reconciliation，而不是自动接管。

变化的只是访问方式：客户端从“非 owner 只能 in-memory”变为“通过 RPC 访问共享 durable Board Service”。

### 3.5 不使用 systemd

- 不引入 systemd 依赖：macOS、Windows、容器、精简 Linux、SSH、Nix/rootless 环境都可用。
- service 由客户端按需启动，作为普通子进程运行，**用户级、跨平台**，不要求安装/启用/维护任何系统服务。

## 4. 实施阶段（Task 拆分）

- [x] **Task 1 — Board Service 进程与 flock 内核锁**
  - 新增 `packages/core/src/board-service/`：service 进程模型、按需启动/复用、flock 内核锁（POSIX `flock()` + Windows 等效）、残留清理。
  - 测试：启动/复用、崩溃后锁自动释放与残留清理、并发启动仅一个 service 生效。
- [x] **Task 2 — 本地 RPC 与客户端接入**
  - 版本化 JSON-RPC over socket/named pipe；`parallel_status`、`cancel_task`、`read_artifact`、`research_*`、`lsp` 经 RPC；保持 `JobDto` 与授权边界。
  - 各宿主 adapter 从直接持有 Board 改为连接 Board Service；`JobBoard`/artifact/research 逻辑留在 service。
- [x] **Task 3 — 意外关机恢复与跨平台兼容**
  - 崩溃/`kill -9`/断电场景的锁自动释放、残留清理、效果 `unknown` 与 reconciliation。
  - POSIX `flock()` 与 Windows 等效实现的对抗测试；不启用未证明的平台路径。
- [x] **Task 4 — 迁移与完整验证**
  - 现有 profile 单写者 → Board Service 的迁移路径与兼容（旧 `job-board.lock`/`profile-tenure` 处理）。
  - 完整 `release:check`（format、build、全测试、eval all、pack、packed、browser）。

## 5. 验收标准

- 多个 Pi/DSH/OpenCode/Codex 进程/终端同时运行时，**所有** 客户端都能读写同一 durable Board（不再有 in-memory 退化）。
- 崩溃/`kill -9`/断电后，内核锁自动释放，下一次启动能重新获得锁并清理残留；效果按 `unknown` 处理而非自动接管。
- 无 systemd 依赖；POSIX `flock()` 与 Windows 等效内核锁均有对抗测试。
- 单写者、单 mutation queue、授权边界、quiescent GC、不可变 action/artifact identity 与 fail-closed 行为全部保持。
- 完整发布门通过，并附多进程并发、崩溃恢复、跨平台的原始测试轨迹。

## 6. 风险与约束

- **复杂度**：引入 service 进程与 RPC 增加了生命周期与故障面，必须用确定性的启动/复用/恢复测试覆盖，不能用“锁文件存在”简化判断。
- **跨平台锁语义**：Windows 没有 `flock()`，必须使用等效内核互斥机制并验证崩溃释放；无法证明的平台路径保持 `unsupported`。
- **兼容性**：必须保留现有 durable Board 文件、profile 目录与授权边界；旧锁文件只能在维护窗口内处理，不做自动 stale takeover。
- **不做的事**：不引入第二 durable Board、全局 daemon 常驻（service 按需启动而非系统级常驻）、MCP Tasks、或跨进程硬配额。

---

**状态：Tasks 1–4 已实施、独立验证并通过完整发布门；Pi、DSH、OpenCode 均经共享 Board Service。**
