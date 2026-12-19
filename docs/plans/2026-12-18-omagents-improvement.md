# OmAgents 综合改进实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不改变五包结构和宿主原生分工的前提下，完成执行可靠性、类型化工件、能力/权限、统一验证和标准 LSP 改进。

**Architecture:** 增量修改现有 Core Board/storage、Pi runner 和宿主适配器。Core 提供宿主无关契约、profile ownership/fencing 和实现；宿主保留会话、权限、工具注册、原生启动与生命周期。每个 durable profile Board 都有可验证的单一 owner；非 owner 只有实例本地、非持久、unkeyed 的执行能力，不能写共享 Board/artifacts 或发起 keyed dispatch。本次不增加 MCP Tasks、跨进程 Board bridge、第二 durable Board、全局守护进程或新的 worktree 抽象。

**Tech Stack:** Node.js 24.22.3、JavaScript ESM、DSH TypeScript/TSX、Python 3、node:test、Playwright、`vscode-jsonrpc@10.0.2`、`vscode-languageserver-protocol@3.18.7`、`vscode-languageserver-textdocument@1.0.16`、`vscode-uri@3.2.0`、`typescript-language-server@6.1.0`、TypeScript 6.0.3/7.1.2 测试 fixture。

**Spec:** 本文件同时是唯一最终设计、实施计划和审核状态载体，不依赖独立 spec。被取代的草案、交接和旧评审内容不得作为实施依据。

**Baseline:** `0074dbdb13dfcb089e1d5d32fc7bcc3cf5b44ce3`。Pi `sleep` 轮询已由 `wait_for_jobs` 和 wake-on-idle 退休；等待/唤醒能力在该基线仍属 `Unreleased`，不写成已发布 npm 功能。

## Global Constraints

- 范围为 Core、OpenCode V2、Codex、DSH、Pi；不覆盖 OpenCode V1，不引入 DAP。
- 不新增 npm workspace package，不导入宿主 SDK，不改变五包发布结构。
- 不设置实验版本或实验开关；Task 只表示依赖顺序，每项都达到正式质量。
- 不实现 MCP Tasks，不新增 `job-tasks` MCP server，不导入 SDK Tasks/experimental Tasks API。
- Prewalk、Snapcompact、模型角色、顾问机制、共享守护进程、DAP 和新的 `createWorkspace` 抽象不进入实施范围；需要隔离时复用现有 worktree 流程。Pi 每个作业的短生命周期 supervisor 不是全局守护进程。
- Board snapshot 保持 v2；`result`、`launch`、`reaping` 是 job-level 可选、独立版本化子契约，不做 v3 迁移，不新增顶层 task/projection 集合。
- 保留 `parallel_status`、`cancel_task`、`/ps`、DSH Remote/watch 和宿主原生默认；所有读取、等待、取消和工件访问都使用宿主提供的 principal/scope 授权。
- 不伪造续跑、转向、输入、确认、缓存命中、进程回收、外部效果恰好一次或跨进程硬配额。
- 不自动安装语言服务器；测试服务器只使用固定 dev/test 依赖，packed/offline/browser gate 不联网。
- LSP 使用标准 LSP 3.18 语义和单一 action 工具；所有写 action 提供 preview，但实际 mutation 必须同时具有 per-root transaction ownership 和可验证的 secure mutation capability，否则返回 `unsupported`，禁止 path-based fallback。
- 不覆盖现有未提交 cache-probe 修改；先在独立 worktree/分支确认其归属和合并方式。
- 跨 Linux、macOS、Windows；无法验证的进程树、权限或文件能力必须返回 `unsupported/unknown`，不得猜测成功。
- 用户可见变化随对应功能 Task 同步更新五语言 README、CHANGELOG 和现有 doctor/health 输出；Task 13 只做最终一致性检查。
- 未经用户另行授权，不 commit、不 push、不 tag、不 publish。

## Review Focus

1. 未来 schema 与畸形版本必须分流；Tasks 1、4 固定 `3/99` 与 `0/-1/"3"/null` 的相反处理，宿主不得回退为空 Board。
2. 终态不等于进程回收；Task 3 固定 per-job supervisor、group-leader 信号、stdio 截止、spawn not_created、迟到输出和后代未知。
3. 启动去重不等于恰好一次；Task 5 固定 durable attempt、ownership、取消/启动门、迟到 attempt、effects-unknown 和过期 key。
4. 诊断和写入必须防伪；Tasks 9–10 固定 response-time disk hash、well-formed UTF-16、grant replay、跨进程 journal、conditional mutation 和 recovery outcome lookup。
5. 凭据与权限不得随适配器扩张；Tasks 2、4、6、10–12 固定 trusted dispatch、逐请求授权、watch delivery authorization、工件 quota/GC 和精确 grant。

## File Structure

- 现有修改：`packages/core/src/{storage,job-board}/`、`packages/pi/src/`、`packages/opencode/src/`、`packages/dsh/src/{host,client}/`、`packages/codex/src/`。
- 新增共享契约：`packages/core/src/{profile-ownership.js,artifacts.js,authorization.js,capabilities.js,env.js,job-dto.js,research-registration.js,research-dispatch.js,research-result.js,request-contract.js}`、`packages/core/src/job-board/launch.js`、`packages/core/src/lsp/`。
- 新增 Codex 薄传输：`packages/core/mcp-servers/lsp/`；没有 `packages/core/mcp-servers/job-tasks/`。
- 新增版本化 schema：`packages/core/schemas/{artifact-ref-v1,job-dto-v1,job-result-v1,research-completion-v1,lsp-config-v1,lsp-request-v1,lsp-result-v1,lsp-transaction-v1}.json`。
- 新增证据：`packages/core/test/{profile-ownership,artifacts,authorization,lsp-*,job-board-model}.test.js`、宿主测试、`evals/lifecycle/`。
- 每个文件只承担一个职责；配置、JSON-RPC framing、文档同步、WorkspaceEdit、transaction journal 和宿主权限不得塞进同一模块。

## Core 最终契约

### Profile ownership、fencing 与 legacy adoption

- Core `acquireProfileOwnership(lockDirectory)` 只用原子 `mkdir(lockDirectory)` 获取持续持有的 tenure。正常 acquisition 没有 stale takeover 分支；另一个 acquirer 已胜出就返回非 owner，不删除其目录。
- tenure 覆盖操作准入、temp write/fsync、atomic replace、directory fsync、flush 和 readback。close 先停止新准入并排空队列，再 flush/close，最后释放目录。整个提交期间 ownership 不变，不需要 PID/namespace 探测或 token check-and-act。
- crash、lock 不可读或 ownership 不确定只进入 `recovery_required` 只读状态，**本次 rollout 不支持自动 stale recovery**。只有 operator 在外部确认所有可能的 writer 均已停止后，才能发起一次维护操作清理锁并恢复；模型不能批准，且不支持并发 recoverers。无法提供该静止窗口时保持只读/unsupported。
- LSP root transaction 使用同一 tenure 规则，apply/rollback/recovery/GC 都在锁内串行；root crash recovery 同样只在维护窗口执行。
- 同一 profile path 在同一进程内使用 refcounted singleton runtime。Pi 按 **legacy lock file → tenure directory** 顺序获取，tenure 失败立即释放 legacy file；只有两把锁同时持有才是 durable owner，队列排空后按反序释放。旧 Pi writer 与新 writer 不能仅凭其中一把锁进入 durable path。
- OpenCode/DSH 的旧版本没有可兼容的跨进程锁，因此 **mixed-version concurrent writers 一律 unsupported**：升级前必须在维护窗口停止全部 legacy writers，降级前必须停止全部 new writers。新 tenure 不宣称能 fence 未实现该协议的旧 OpenCode/DSH 代码；只有 Pi 使用上述 dual-lock 兼容路径。
- owner 才能 durable write、keyed/research dispatch、共享 artifact write/GC 和 reconcile 其他 job。非 owner 可保留实例本地 in-memory Board 执行 unkeyed child，但只能返回有界 inline result；不得打开同一 durable Board 文件、写共享 artifact root、执行 keyed/research dispatch 或 GC。
- `profileId` 持久化在内部 job scope。Pi/DSH 的物理 store 已限定 config/profile，可在 trusted open 时把旧 v2 job adopt 到该唯一 profile；OpenCode 以 canonical storage root 的稳定 hash 作为 installation/profileId，仅 adopt 同一 root 的旧记录。禁止 wildcard profile。
- 旧 job 没有 artifacts，因此 adoption 不创造 artifact owner；新 artifact 只继承已 adopt 且当前授权匹配的 job owner。覆盖旧 v2 status/wait/cancel/reconcile、restart 和 downgrade。

| 宿主        | Durable Board/artifact 边界                        | 非 owner 行为                                |
| ----------- | -------------------------------------------------- | -------------------------------------------- |
| OpenCode V2 | 现有 OpenCode OmAgents storage + Core profile lock | 实例本地 unkeyed Board，inline-only          |
| Pi          | `<config-dir>/omagents/` + 现有 Board lock         | 保持现有实例本地 Board，共享写/派单关闭      |
| DSH         | `<active-profile>/omagents/` + Core profile lock   | 同进程 singleton；跨进程非 owner inline-only |

### Board v2 兼容、结果身份与未来版本

- `UnsupportedJobSnapshotVersionError` 只用于整数 snapshot version 大于 2；`0`、负数、字符串、`null`、缺失版本和已知版本 malformed 仍是 corrupt。未来版本原文件逐字节不变，store 永久拒绝后续 `save/flush/close`。
- v2 job 的 `result/launch/reaping.schemaVersion` 当前均为 1。已知版本的非法子字段是 corrupt；未来子版本作为 opaque JSON 保留，当前代码不解释、不修复、不删除，相关操作返回 `unsupported`。未知 root/job 字段原样保留。
- `resultSummary` 是旧 reader 的有界兼容投影，`result` 是 typed artifacts/tasks 的权威子契约，execution/notification 字段仍是作业状态权威。
- `result.contentHash` 是必需字段，覆盖 canonical `{schemaVersion,summary,tasks,artifacts,diagnostics}`，排除 `legacyProjection`。`fingerprintCurrentOutcome()` 纳入 contentHash，保证同 summary 不同 typed payload 也会重新投递。
- `result.legacyProjection={resultSummary,executionState}` 只记录同步状态。typed result 已存在或有 resultBinding 时，legacy `resultSummary` **永远不合并进 typed result**；只有受信 host result writer 可修改 typed 字段。两者不同则保留双方并派生 `RESULT_PROJECTION_CONFLICT`，不得冒充同步。
- 对没有 typed result 的普通 legacy job，现有 `markTerminal(resultSummary)` 行为不变。typed summary 缺失也不能由任意 legacy/native terminal 文本补齐。
- `launch` 是 admission 历史，终态本身不会使其 stale；hostTaskId/attempt/requestHash 不匹配才是 conflict。`reaping` 是独立证据，legacy writer 改变 executionState 不得推出 direct exited 或 descendants reaped。
- 旧 v2 reader 能读取新增可选字段；旧 writer 可留下 projection conflict，但不能改变 typed contentHash、tasks、artifacts 或 research outcome。增强 launch idempotency 只在当前 owner/writer 下保证。
- 测试矩阵覆盖旧 reader、旧 writer 任意 summary、completion-before-native-terminal、同 summary 不同 artifacts、未来子版本、未知 root 字段、prune/restart/downgrade；snapshot 3/99 永远失败关闭。

### 统一 principal、scope、公开 DTO 与 watch

```text
JobScope = { host, profileId, parentSessionId }
InvocationContext = {
  principal: { host, profileId, sessionId, kind: "local" | "subagent" | "remote" },
  scope: JobScope,
  manageAll: boolean,
  trustedRoot?: canonical-path
}
ArtifactOwner =
  | { kind: "job", host, profileId, parentSessionId, jobId }
  | { kind: "lsp-transaction", host, profileId, sessionId, root, transactionId }
```

- `profileId/sessionId/parentSessionId` 来自真实宿主 invocation 或 trusted legacy adoption。模型参数、prompt、Remote 请求体不能自称 principal、manageAll 或 trustedRoot。
- `authorizeJob(job,invocation)` 默认要求 host/profileId/parentSessionId 全部相等。`manageAll:true` 只能由宿主本地管理能力显式授予；普通工具、subagent child、远程调用和 fallback 都没有该能力。
- OpenCode V2、Pi、DSH 的旧版 `parallel_status`、`cancel_task`、`wait_for_jobs`、`/ps`、`read_artifact` 使用同一授权函数。不可见 job/artifact 与未知 ID 返回相同 not-found；status 默认只列当前 scope。
- DSH Remote 的显式 denied scope 保持 `remote-access/denied`；按 job cancel/read 时不可见与未知都为 `omagents/job-not-found`。unscoped read 逐项过滤，不能泄露其他 scope 的计数、存在性或 revision。
- `toPublicJobDto(job,invocation,{now})` 在 Task 2 先于新内部字段接入所有 presenter/Remote/client。allowlist 为 `schemaVersion,id,alias,host,parentSessionId,agent,description,executionState,notificationState,launchedAt,updatedAt,terminalAt,cancelRequestedAt,elapsedSeconds,resultPreview,resultPreviewTruncated,projectionConflict,artifacts,error`。
- 内部/global job.revision 不进入公开 DTO；status 顶层只带由 visible semantic DTO（排除 elapsedSeconds 及所有 now-derived 字段）计算的 scopeProjectionHash，不能借全局 revision 或时钟泄露隐藏活动。
- DSH `JobDto` 不再是 `DshJobRecord` alias。Remote wire codec 使用 strict `schemaVersion:1` object、`additionalProperties:false`；React 不再渲染 hostTaskId/childName/resultSummary，改用 resultPreview/artifacts。hostTaskId、物理 path/URI、owner、launch、reaping、内部 handle 和 raw diagnostics 不得出线。
- `resultPreview` 按 UTF-8 最多 4096 bytes 并带截断标记；error 只含有界 code/message，不含 stack、秘密或物理路径。`parallel_status` 是当前授权 scope 的完整权威读取。
- DSH watch frame 使用 `{schemaVersion:1,connectionEpoch,sequence,jobs}`，不暴露 global Board revision。内部只 coalesce revision；delivery/dequeue 时重新授权并从最新 Board 生成 DTO。sequence/发帧只由 **stable watch projection hash** 驱动，该 hash 排除 elapsedSeconds 和所有 now-derived 字段；invisible-only 更新即使时钟前进也无帧，client 继续本地 tick。
- watch 订阅宿主 authoritative revocation/session-lifecycle event，并每 5 秒仅重评授权作为有界 fallback（不查询 Board/jobs）；idle revocation 也必须关闭 stream、返回 denied 并清空 client。宿主既无事件又不支持有界重评时，long-lived watch 为 unsupported。其他 Remote response 也在 return 前重新授权。
- Remote health 仅限 local/manageAll 或宿主明确批准的 principal，返回有界 sanitized health DTO，不含物理路径、raw errors、秘密或 cross-scope counts。

### 有界工件、读取与 GC

```text
ArtifactRef = {
  schemaVersion: 1,
  id: opaque-deterministic-id,
  mediaType,
  sha256,
  sourceBytes: non-negative-integer | null,
  storedBytes: non-negative-integer,
  complete: boolean
}
```

- 公开 ArtifactRef 不含 path、URI 或 owner。内部 metadata 才保存 ArtifactOwner、blob 位置、引用状态和时间；路径只能由验证后的 opaque id 派生。
- 每个 profile 只有 **一个 mutation queue**：Board result/reference/prune、artifact reservation/link/refcount 和 GC 都在其中串行。`createArtifactStore({root,ownership,authorize,limits,clock})` 返回 `{writeArtifact,createArtifactWriter,importArtifact,readArtifact,abortReservation,reconcileMaintenance}`；非 owner/锁丢失返回 `unsupported`。LSP recovery 使用对应的 root queue。
- 每次 `readArtifact({artifactId,offsetBytes,maxBytes},invocation)` 都按 owner.kind 分别调用 `authorizeJob` 或 `authorizeRecovery`；offset 非负，maxBytes 最大 65536。parent invocation 可读取其授权 scope 内任意可见 job 的 artifacts，job-bound child 只能读自己的 job；授权集合外的 cross-job/parent/profile 与未知 ID 同错。OpenCode/Pi/DSH 注册原生 `read_artifact`；DSH 浏览器只有实际需要时才增加同 scope Remote read。
- job artifact owner 来自受信 launch/job，LSP recovery owner 来自受信 transaction；二者都不来自模型输入。外部 research evidence 必须经受信 export/validator 读取到 owner-reserved staging，再导入 managed blob；Board 不保存外部物理路径。
- SHA-256 只覆盖 stored bytes；`complete=true` 当且仅当干净 EOF 且 `sourceBytes===storedBytes`。截断时 complete=false；已证明 EOF 则 sourceBytes 为实际总数，否则 null。stdout/stderr 独立，不声称跨 pipe 顺序。
- 默认限制：单 blob 64 MiB、每 job 16 个/128 MiB、每 parent 512 MiB、每 root 2 GiB/10000 个、每 job 100 条诊断且每条 4 KiB、最多 64 个 in-flight reservations。quota 计算包含 referenced、in-flight、temp 和有界 metadata。
- 每次 import/write 都有 binding-scoped logical key：research 使用 `{runId,dispatchId,leaseAttempt,taskId,artifactKind,evidenceSha256}`，Pi output 使用 `{jobId,hostAttemptId,artifactKind}`。`ArtifactRef.id=SHA256(canonicalJson({schemaVersion:1,owner,importKey}))`，天然跨 retry 稳定且跨 owner 隔离，不再维护随机 ID 映射。
- 首个 temp byte 之前，在 mutation queue 内持久化 reservation `{importKey,artifactId,reservedBytes,metadataBytes}` 并预充最大额度；stream 不得超 allowance。任何 source-read/validation/overflow/write/fsync/finalize/cancel 失败都在 `finally` 走幂等 `reserved→aborted`，释放全部未提交 charge 并清理 temp；retry 以同一 artifactId 重新 reservation，不保留失败 charge。
- 只有完整校验后的 blob 才能进入 `link_pending`，此状态保留稳定 ref 供 Board ingestion retry；进入 link_pending 后的 Board write failure 不 abort blob。commit 将 charge 转为实际 bytes 并释放余额，metadata/refcount 与 reservation 更新同属一个 queue。
- import 采用 `reserved → link_pending → referenced`：Board result flush 后标 referenced。维护时若 Board ref 存在则 roll-forward link。`link_pending` 只能在授权方作出 durable ingestion-abandonment 决定后转 unreferenced，进程不活跃或 native job terminal 本身不是 abandon 证据。
- `reconcileMaintenance` 在静止窗口先把每个已确认无 active writer 的 `reserved` 原子转为 `aborted`，释放 charge 并清理 temp，再允许同 ID retry；crash 发生在 reservation、temp write/fsync 或 finally 之前均按此恢复。`link_pending` 始终保持受保护，直到 Board roll-forward 或显式 abandonment，不能在维护窗口直接 GC。
- Board tombstone 在同一 snapshot 中保存被 prune job 的 artifact IDs。维护 reconciliation 发现“job 不存在 + 有效 tombstone”即可标 unreferenced并以 prunedAt 计时，不需要第二份 prune intent；live job 或 same-hash live refs 仍阻止删除，corrupt/future/ambiguous Board 一律 abort。
- 物理 GC 只在 **quiescent maintenance window**：ownership 有效、mutation queue 已停止新准入且排空、Board 可读且版本受支持。此时才做最终引用扫描和删除；正常在线路径不执行物理 GC，因此不存在 Board commit 与 unlink 交错。无法取得静止窗口就保留数据并返回 unsupported。
- LSP recovery 使用独立 root queue 和同一维护规则；journal resolved 7 天后才可 GC，普通 job prune 不能删除。

### Trusted Deep Research dispatch 与 completion

#### 原生 run 注册与 dispatch 入口

- 统一 `authorizeRun(registration,invocation)`：host/profileId/parentSessionId 必须精确匹配，canonical workspace 必须位于 invocation.trustedRoot 内并经 securely opened/no-follow 解析；create continuation、seal、adopt、dispatch、export、ingestion 都在任何 plan/evidence read 或 mutation 前调用它。不可见与未知 run 同 not-found。
- `research_create_run({workspace})` 先验证上述 root，拒绝 foreign/pre-existing layout；再由宿主生成高熵 runId，在 **profile-owned registration store** 创建 registration。outside-root 或 legacy adoption 只能 manageAll + 显式宿主 grant，不能 wildcard claim。
- `research_seal_run({workspace,runId})` 同样先 authorizeRun，再一次性读取 canonical plan，把 **sealed bytes 本身和 planHash 保存到 profile store**。相同 planHash 的 repeat seal 幂等，不同 reseal 或 dispatch preparation 后 seal 均拒绝； sibling/child 不能替 owner seal。
- registration 的 create/seal/adopt/dispatch records 全部在 profile ownership + mutation queue 内写入。`research_dispatch({workspace,runId,dispatchId})` 先 authorizeRun，再让 `native-dispatch` 使用 profile-owned sealed plan bytes + canonical lease，不存在 planHash check-to-use。Codex 没有 Core Board，不获得 typed Board binding。
- registration 分离 **semantic action template** 与 **per-native-attempt record**。template 固定 sealed-plan/task 内容、rendererVersion/searchProvider；首次 preparation 持久化 `{action,actionDigest,leaseDigest,leaseGeneration,hostAttemptId,leaseAttempts,launchKey,resultBinding,date}`，同 attempt transport retry 原样复用。权威 terminal requeue 后的新 native start 使用新 hostAttemptId/job、`leaseAttempts` 和 `launchKey=dispatchId:leaseGeneration` 创建新 record，不得复用旧 terminal identity。lease prepared/starting 仅接受对应当前 record digest + generation 的 conditional transition。
- `hostAttemptId` 是宿主生成的随机 Board/native attempt；`leaseAttempts={taskId:integer}` 保留 group 每成员独立重试代数，两者都进入 request/content hash。模型最终文本不能修改这些身份。
- 在 native call 之前，existing run-scoped completion transaction 将 lease 标为 `prepared(hostAttemptId,leaseAttempts)`；spawn 边界再原子标为 `starting`。restart/resume 遇到 prepared/starting 而没有 admitted binding 时只返回 `reconcile/effects-unknown`，不得重新 start。
- Pi 使用 per-attempt record 中持久化的 `launchKey=dispatchId:leaseGeneration` 作为 Board launchKey；plain `dispatchId` 只保留为 run/lease identity。OpenCode/DSH 的通用 keyed `subagent` 返回 `unsupported`；research_dispatch 依靠上述 durable lease + profile owner 防止 replay。host-assigned ID 返回后，job+binding 在同一 Board transaction 中持久化，随后 lease bind 以同一 hostAttemptId 可恢复地记录 admission；两个存储之间不宣称单事务，crash 后按 Board/lease identity 对账，不能重复 start。
- 如果宿主无法实现该原生入口，research keyed dispatch 直接 `unsupported`，不得从 prompt/dispatch JSON 提取权威信息。

#### Completion 重建与 ingestion

1. `bind_job` 只绑定 lease/admission，不接收或写 Board result。
2. `complete_task` 扩展现有 completion digest/recovery transaction，把每 task 的 `{leaseAttempt,outcome,evidencePath,evidenceSha256}` 与 queue/lease completion 一起可恢复地提交。group manifest 只是 derived cache，不是完成事实的唯一副本。
3. `export-completion` 先通过 authorizeRun，再在 run lock 内从 queue/lease/evidence 确定性重建 group result。即使 crash 发生在最后 queue/lease commit 后、manifest rename 前，也能重建，不重跑 research。
4. manifest 永远是 **untrusted hint**。受信 host ingestion 每次都调用 deterministic findings validator 重验 exact evidence bytes 和 no_evidence usage/reason，重新计算 outcome/summary，不信任 manifest 的 completed 断言或自算 hash。
5. evidence 只接受 run-relative canonical path；拒绝 absolute、traversal、symlink 和 non-regular file。validator 通过 securely opened parent/no-follow descriptor 读取同一 FD，并把 bytes + recomputed manifest 写入 owner-reserved staging；host 校验 staging hash 后导入。无法安全读取时 ingestion `unsupported`，不能 confused-deputy 读取任意路径。
6. `ingestBoundResult(job)` 先通过 authorizeRun，再验证 registration action/lease digest、Board binding、job、hostAttemptId、leaseAttempts、scope 和 typed contentHash，最后调用 `recordResult`。Python/MCP 不写 Board；临时失败保留下一次 observation 重试。
7. `recordResult` 对相同 contentHash 幂等，只填补缺失 task/result 字段，冲突报错；terminal backfill 重新置 notification pending，但 executionState 不复活。native completed 不冒充 evidence completed。

### Task 5 启动 attempt 状态机

- `canonicalLaunchRequest(launch)` 用现有 `canonicalJson` + SHA-256，覆盖 host、profile、parent、agent、prompt、canonical cwd、model/thinking、resultBinding、hostAttemptId/leaseAttempts 和显式环境身份。秘密值只参与内存 hash，不进日志/manifest。
- Board key namespace 为 `[host,profileId,parentSessionId,launchKey]`；同 key 不同 requestHash 抛 `LAUNCH_KEY_CONFLICT`。每个 native start 有独立 hostAttemptId/job ID；`prepareLaunch` 返回 `{action:"start"|"reuse"|"reconcile",job,attemptId,replay}`。
- Pi 使用 **preallocated binding**：启动前生成合法非空 hostTaskId 并传入 runner。prepare、flush 和授权 readback 成功后才进入 start gate；不使用空 hostTaskId 或伪 native session ID。
- OpenCode/DSH 只有 host-assigned post-admission record；通用 keyed launch 明确 `unsupported`。research_dispatch 的 durable lease 是 pre-start replay barrier，不能把 Board before-start memory reservation当成 durable。
- store-less、非 owner、fencing 失效、degraded 或 readback 失败的 Board 不支持 keyed/research start。普通 unkeyed job 保持 `replay:"never"`。

| admission     | 进入条件                                                 | 同 key + 同 hash                                                                                                          | replay                        | native/恢复动作                        |
| ------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | ----------------------------- | -------------------------------------- |
| `prepared`    | Pi durable prepare + readback 完成，尚未进入 starting    | 当前进程 `reuse` 并 join 同一 start                                                                                       | `safe` 仅限同进程尚未 start   | restart 后只 reconcile，不自行 start   |
| `starting`    | 同一 in-memory launch gate 已通过，即将/已经 native call | 返回 `reuse`/effects-pending                                                                                              | `never`（跨 restart）         | cancel/dispose 与 gate 原子协调        |
| `admitted`    | native 返回，attempt/hostTaskId 匹配并 durable           | 返回原 job                                                                                                                | `never`                       | 只查询原 attempt                       |
| `unknown`     | 调用后异常、crash、readback 不可信或身份无法核对         | `reconcile`/effects-unknown                                                                                               | `never`                       | 可记 interrupted，禁止自动 relaunch    |
| `failed-safe` | 明确证明 native process not_created                      | 同 key 只返回原 failed job，不再 start；显式 retry 必须新 generation-qualified launchKey + 新 attempt/job + previousJobId | `safe`（cancel/dispose 除外） | 旧 terminal 不复活                     |
| terminal      | Board executionState 已终态                              | admitted 返回原 job；unknown 只 reconcile                                                                                 | 通常 `never`                  | result backfill 合法，execution 不复活 |
| expired       | launch key 30 天保留期已过                               | 抛 `LAUNCH_KEY_EXPIRED`                                                                                                   | `never`                       | 必须提供新 launchKey                   |

- `prepared → starting` 是与 cancellation/disposal 共享的 atomic in-memory gate。立即进入 gate 前重新验证 job active、ownership tenure、attemptIdentity；cancel-before-start 抑制 spawn 并以 cancelled/not_created/replay-never 结算，dispose-before-start 以 interrupted/not_created 结算。gate 通过后 effects 至少 unknown，直到 admission。
- host-assigned native call 在 starting 时建立 per-attempt cancellation/disposal intent，并将 handoff 持久化为 `pending|sent|unknown`。ID 返回后先保留 native handle；若 intent 已设置，在 `finally` 中即调用 host interrupt，即使 Board/lease persistence 失败也不能跳过。Board/lease 再记录 admitted/cancelling + handoff 状态，不能返回 not_created。
- restart 遇到 admitted/cancelling + pending/unknown handoff 时，只在宿主提供幂等 interrupt 的情况下重发并记 sent，否则返回 unsupported/effects-unknown；“只调用一次”仅限进程内 dedup，跨 crash 不宣称恰好一次。disposal 最多等待 5 秒 handoff；ID 未到或 delivery 不可证时保留 effects-unknown，不能声称 child 已回收。
- key reservation 和 Board 更新经同一 owner launch queue 串行。Pi prepare/admission/failed-safe/retry link 是单 snapshot transaction，随后 flush，再 `store.load()` 验证 revision/job/attempt。readback 不是锁替代品，ownership 必须先成立。
- `prune` 只有在 outcome 可 prune 且 launch key 到期后才移除 job；tombstone 增加可选 `launch={key,requestHash,attemptId,expiresAt}`，阻止同 key 静默复用。

### Pi supervisor、stdio 与回收状态机

- POSIX 使用 **每个作业一个短生命周期 supervisor process**，不是全局 daemon。supervisor 以 `detached:true` 创建新 session/group 并成为 group leader；Pi child 是该 group 的后代。parent 与 supervisor 只经受信 IPC 通信。
- parent 永不调用 `kill(-pgid)`。cancel/timeout 只发送 IPC 命令；仍存活的 supervisor 在自己的 group leader 上下文内先武装 5 秒 KILL timer，再发送 group TERM。因为 leader 在 syscall 时仍存活且新 session 只含其后代，PGID 不能在该窗口被无关进程复用。supervisor 处理 TERM 以维持升级 timer，KILL 后由 parent 走 bounded settlement。
- supervisor IPC 命令带单调 commandId + acknowledgement；传输 deadline 为 1 秒，parent 可用同一 commandId 重传，supervisor 去重，不能产生第二次语义 cancellation。未确认时 parent 关闭 IPC 并以 `SUPERVISOR_IPC_FAILED` failed/unknown 结算，不永远停留 cancelling。
- active child 期间 parent 每 2 秒 heartbeat，supervisor 5 秒未收到 heartbeat 或遇到非预期 IPC EOF 就自行先武装 KILL timer再发 group TERM。只有 direct outcome 与 stdio 已 clean settlement 才允许 clean disconnect；parent SIGKILL 不等价于 clean disconnect，不支持 reattachment 时 restart 只记 interrupted/reaping unknown，不能阻碍 deadman。
- supervisor 退出或 group ownership 不可证明后不得再 group signal；逃逸 session、不可验证后代记 unknown。Windows 或无安全 group 能力的平台只用可验证的 OS process-handle direct signal；没有能力则 cancel 返回 unsupported 且 Board 保持 running，不发可能误伤的信号。
- direct evidence 为 `not_created | exited | unknown`。native `spawn` event/pid 与 supervisor report 共同判定；ENOENT 且没有 spawn/creation evidence 才能 failed-safe。post-spawn error 或任何歧义都是 unknown，不能 safe replay。
- cancel 第一次才发 IPC，重复 cancel 不重发。cancellation 在 deadline 前已 admission 则后续 timeout 不改 failed；timeout 先记录 failed 则后续 cancel 不改状态。两类 kill/drain deadline 独立。
- `reaping` 持久化 direct、stdout/stderr close、parserEnded、descendants 和 evidence；`updateReaping()` 可在 terminal 后补证据，但不改 execution/notification。
- success 必须等 direct exit code 0、两个 stdio clean close、`parser.end()`、artifact finalize、无 stopError、严格 UTF-8/JSONL 有效且有最终 assistant 文本。
- direct exit 或 spawn failure 后有 5 秒 stdio drain deadline。截止时销毁 parent 本地 streams、abort parser、以 incomplete/sourceBytes=null finalize，stdio/descendants 记 unknown；普通 outcome 以 `STDIO_SETTLEMENT_TIMEOUT` failed，cancel 可 cancelled 但不得声称 clean EOF/reaped。late events 只更新 evidence。
- artifact write/finalize/fsync/quota failure 以 `ARTIFACT_FINALIZE_FAILED` failed 结算，不能悬挂或视为 launch failed-safe。timeout 已 failed 时不倒退。
- stdout/stderr writer 有背压；溢出保存有界前缀、complete=false，发送 terminate，并受同一 drain deadline 约束。无法证明 EOF 时 sourceBytes=null。非 owner 不写共享 artifacts，只保留有界 inline preview 和截断标记。

## LSP 最终设计

### 定位、宿主与标准边界

- grep、ast-grep、codegraph 负责文本与语法检索；LSP 负责类型语义、跨文件引用、WorkspaceEdit 和 code actions；项目 lint/typecheck/compiler/tests 始终是最终验证。
- Core 引擎位于 `packages/core/src/lsp/`；`protocol.js` 是唯一允许导入 `vscode-*` 的模块，其他代码只使用 OmAgents 普通 JSON DTO。使用固定 vscode 协议库，不设计供应商替换层，不提供 raw request 或私有扩展。
- OpenCode V2 是首个完整实现，原生 `lsp` 工具按 canonical directory 持有引擎；Pi/DSH 条件注册原生 `lsp`；Codex 使用同一引擎的薄 `mcp__lsp__lsp`。
- Codex 只有在宿主证明“一个 stdio connection 对应一个 session”并提供 canonical workspace/trust 时才注册功能工具：connectionId 在 server 启动时随机生成，principal/root 来自该宿主证据快照。无法证明连接隔离或 root 时工具不注册或所有调用 unsupported；禁止合成 process-wide principal，模型传入的 principal/session/root 一律忽略。
- 所有 read/preview 能力按宿主证据开放。真实 apply 还要求 secure mutation capability；当前宿主无法证明时写 action 返回 `unsupported`，read/preview 不受影响。条件注册不进入默认 `base.json`，无服务器时无工具/进程。

### 版本化配置与 TypeScript 解析

用户配置为 `path.join(os.homedir(),".omagents","lsp.json")`，项目配置为 `<canonical-root>/.omagents/lsp.json`，schema 为 `lsp-config-v1.json`：

```json
{
  "schemaVersion": 1,
  "servers": {
    "typescript": {
      "command": "/approved/path/to/server",
      "args": ["--stdio"],
      "documentSelector": [
        { "language": "typescript", "scheme": "file", "pattern": "**/*.{ts,tsx}" }
      ],
      "initializationOptions": {},
      "env": { "APPROVED_NAME": "value" }
    }
  },
  "formatOnWrite": false,
  "diagnosticsOnWrite": true,
  "diagnosticsOnEdit": false,
  "deduplicateDiagnostics": true
}
```

- precedence 为 defaults < user < trusted project。同名 project server 完整替换 user entry；布尔自动化项按项目覆盖。`documentSelector` 使用标准 DocumentFilter，custom server 必须显式提供。
- canonical parsed config 的 SHA-256 是 configGeneration；配置变化使 engine、preview token、cursor 和 grant 全部失效并重启对应 server。
- 项目配置、项目本地 binary、项目 env 和 checker 只有在宿主证明项目 trusted 且命令位于批准 allowlist 时可用。`NODE_OPTIONS`、`NODE_PATH`、loader/require hook 和秘密继承默认拒绝。
- 自动检测只开放已验证的 TypeScript 6.0.x 与 7.1.x：6.0.x 使用已安装 `typescript-language-server --stdio`，7.1.x 统一 `tsc --lsp --stdio`。其他版本（包括未来 major/minor）为 `unsupported` 且不 spawn；新增支持必须先增加对应 fixture。TS6/TS7 fixture 断言 executable、initialize serverInfo 和实际 `tsc --version`。

### Core-owned request/result union

- `lsp-request-v1.json` 与 `lsp-result-v1.json` 是唯一共享契约，使用 closed `oneOf` branches、constant `action`、closed properties 和结构化 error union；四个宿主只生成/适配 schema，不各自增删字段。Core 每次 `execute(request,{invocation,signal,grant?})` 都接收宿主 out-of-band InvocationContext，read/cursor/preview/apply/recovery/artifact read 均不得从公共 request 获取 principal。
- 每次 execution 先执行统一 LSP path authorization，再做任何 disk read/server notification：file/source/destination 必须位于 invocation.trustedRoot 或宿主明确批准的 additional read roots；server 返回的 Location/WorkspaceEdit paths 也按同一边界过滤。没有授权 root 或路径越界时 fail closed，不能把文件内容发给服务器。
- 所有 document read/rehash 都调用 `openAuthorizedFile(path,invocation)`：securely opened parent handles + no-follow/beneath resolution + regular-file verification，返回已打开 FD、identity、raw bytes 和 contentHash，读取只使用该 FD。response settlement 重新走同一授权/open 流程并比对当前 identity/hash；file/parent swap 或平台无法提供该能力时 read action 为 unsupported，不能退化为 pathname read。
- read-only action 不含 apply；format/rename/rename_file/code_actions 的 preview/list branch 必须 `apply:false`，apply branch 必须 `apply:true`。code_actions 另以 `operation:"list"|"select"|"apply"` 判别。
- 公共参数只接受绝对 native path；`Position={line,character}` 与 `Range={start,end}` 是零基 UTF-16。success 为 `{schemaVersion:1,action,ok:true,serverResults,truncated,nextCursor?}`；failure 为 `{schemaVersion:1,action,ok:false,error:{code,message,retryable,details?}}`，details 同样 sanitize。

| action                                              | `apply:false` / read 输入                                                                                  | `apply:true` 输入                 | 成功 payload                              |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------- |
| `diagnostics`                                       | `{file,cursor?}`                                                                                           | 无                                | per-server freshness + diagnostics        |
| `definition` / `type_definition` / `implementation` | `{file,position,cursor?}`                                                                                  | 无                                | Location/LocationLink 归一化集合          |
| `references`                                        | `{file,position,includeDeclaration,cursor?}`                                                               | 无                                | Location 集合                             |
| `hover`                                             | `{file,position}`                                                                                          | 无                                | bounded markup                            |
| `symbols`                                           | document：`{file,cursor?}`；workspace：`{query,cursor?}`                                                   | 无                                | 标准 symbol DTO                           |
| `format`                                            | `{file,options,range?}`                                                                                    | `{applyToken}`                    | TextEdit preview/apply report             |
| `rename`                                            | `{file,position,newName}`                                                                                  | `{applyToken}`                    | prepareRename + 文本 WorkspaceEdit report |
| `rename_file`                                       | `{source,destination}`                                                                                     | `{applyToken}`                    | 文件操作 + per-server notification report |
| `code_actions`                                      | list：`{operation:"list",file,range,diagnostics?}`；select：`{operation:"select",file,range,codeActionId}` | `{operation:"apply",applyToken}`  | action list/resolved edit/command report  |
| `status` / `capabilities`                           | `{server?}`                                                                                                | 无                                | runtime evidence/标准 capabilities        |
| `reload`                                            | `{server?}`                                                                                                | 无                                | 旧/新 generation                          |
| `recovery`                                          | `{transactionId? ,applyToken? ,decision:"inspect"}`                                                        | `{transactionId,decision:"accept" | "rollback"}`                              | sanitized journal/outcome report |

- apply 不重复接收 paths、edit 或 newName。公共 schema 没有 `approvePaths`；宿主 grant 只能内部传入 `applyWorkspaceEdit(token,{grant,signal})`。
- `references` 显式传 includeDeclaration；`rename` 使用 prepareRename/textDocument/rename，只接受文本 WorkspaceEdit。`format` 使用 formatting/rangeFormatting。`codeActionId` 绑定 range、diagnostics、generation 和 action digest。
- `workspace/executeCommand` 本次 **preview-only**：code action 可展示 command/args，但实际执行返回 `unsupported`，因为 allowlist/grant 不能约束服务器后续副作用。任何同时含 edit + command 的 selected/resolved action 也在 apply preflight 返回 unsupported，且必须先于 grant consumption/authorized transition；只有纯 WorkspaceEdit action 可经 SecureMutationAdapter apply，不新增 command sandbox。
- `rename_file` 使用 willRenameFiles → 文件操作 → live at-most-once didRenameFiles。为保持首版简单，willRenameFiles 只接受 null/empty WorkspaceEdit；返回非空 edit 时在签发 apply token 前返回 unsupported，不得丢弃 server 请求的 import edits。folder URI 正确解析并参与 registration filter；无法保证 secure no-overwrite 的 move 返回 unsupported。
- cursor 为高熵 opaque ID，绑定 action/args/principal/root/configGeneration/serverGeneration/document version/contentHash/顺序，5 分钟过期。cursor/preview 上限明确是 **engine-instance scope**：每 principal+engine 64 cursors/16 previews，每 engine 总计 256/64，并由单一 synchronous allocation queue 原子占位，不宣称跨进程内存硬上限。每 canonical root 最多 64 个 unresolved journals，必须由 root transaction tenure 内的 durable reservation 执行。超额在分配前返回 capacity；monotonic sweeper 只清理已过期且未进入 authorized/applying 的项，active journal 不逐出。

### 诊断、文档与资源边界

- 每 server+document 串行磁盘同步和 pull/push 关联。每次调用读取当前 raw bytes，严格 UTF-8 解码，发送标准 didOpen/didChange full sync。
- 结果包含 `status:fresh|stale|unknown|failed`、请求/观察版本、contentHash、bootId、serverGeneration、source、diagnostics、error。
- `fresh` 只用于当前版本 pull，或精确关联的 versioned push，并且 **response settlement 时重新读取的 disk hash 仍等于 contentHash**；不一致返回 stale/unknown，空数组同样适用。无 host hook 的 MCP 也执行该 rehash。
- `unchanged` 只有匹配同一 root/bootId/generation/document/resultId 且当前 disk hash 未变才 fresh。文档变化、reload、restart 立即使旧结果 stale；旧 generation 不覆盖新状态。多 server 分别返回，聚合取最差 freshness。
- raw bytes 用于 hash，保留 BOM/CRLF 和未编辑区域字节。非法 UTF-8、NUL、越界 UTF-16、split-surrogate position、unpaired-surrogate newText、重叠 edit 都在 preview token 签发前拒绝。同位置零长度 insert 按 LSP 数组顺序。
- 默认上限：JSON-RPC header 8 KiB、frame 1 MiB、document raw/序列化 sync frame 各 1 MiB、8 并发、64 pending requests/server、200 项/页、256 KiB/页、hover/stderr ring 各 64 KiB、initialize/普通请求 30 秒、idle 5 分钟。
- `protocol.js` 使用显式 bounded MessageReader/framing adapter，在 body 分配前验证 Content-Length；JSON-RPC request/cancel 由 vscode-jsonrpc 处理。outbound sync 超 frame 同样失败。
- 超限文档返回 document-too-large，queue 满/30 秒未执行返回 busy/timeout；shutdown 使用独立 2 秒宽限，之后 TERM，5 秒后 KILL。

### Preview grant、路径与 secure mutation capability

- preview token 至少 128-bit 高熵随机值，绑定 principal/session/root/editDigest/请求路径/configGeneration/serverGeneration/document hashes/5 分钟 expiry；持久层只保存 tokenHash。
- 宿主 grant 绑定 **同一 tokenHash + transactionId**、principal/session/root/editDigest、精确 approved paths 和 expiry。grant 与 token 在同一 durable transition 原子消费；同 edit/command 的另一个 preview token 必须重新获得批准。grant cache 不能跨 token/transaction 复用。
- server 主动 `workspace/applyEdit` 只在当前 active operation 且 edit digest 完全匹配时进入同一 journal，否则返回标准 `{applied:false,failureReason}`。
- 每次 apply/rollback/recovery/GC 都持有 per-canonical-root 跨进程 transaction lock + owner fencing；contender 返回 busy 或当前 recovery state。stale lock 获取前先检查 journal，锁不能替代下述文件系统安全原语。
- `SecureMutationAdapter` 必须提供：securely opened parent-directory handles、no-follow/beneath resolution、source file identity 校验、conditional create/replace/unlink/no-overwrite rename、同文件系统 staging 和 fsync evidence。mutation 必须相对已验证 parent handle，并在实际 syscall 绑定 expected identity。
- 仅 identity 相同仍不够：adapter 还必须提供 **content-generation compare-and-swap**，或能在 validation→mutation 全程排除 in-place external writes 的 writer-exclusion lease。无法证明时 apply/rollback/recovery 均 unsupported；另一个 pathname hash recheck 不算 CAS，post-mutation hash 也不能挽回已覆盖的 external B。
- 如果宿主/OS 无法提供上述能力，apply 返回 `unsupported`；禁止以 realpath 再检查、per-path mutex、atomic rename 或 link+unlink 冒充 conditional mutation。这样同时关闭 parent symlink/junction swap 和 hash-check 后外部 B 被覆盖/删除的问题。
- 每 path 的 cooperative 排序仍由 root lock 提供；engine-originated writethrough 使用 transaction suppression token并核对 before/after hash。grant cache 按 principal/trust/configGeneration 隔离。
- 服务器以 argv 和最小环境启动；日志、stderr、诊断和 recovery DTO 有界且清理敏感内容。未批准 apply 时适配器不主动修改工作区，但不谎称服务器不会写缓存或联网。

### WorkspaceEdit durable journal、恢复与取消

```text
{
  schemaVersion, transactionId, tokenHash, principal, sessionId, root,
  configGeneration, serverGeneration, editDigest, grantDigest,
  operations: [{id,kind,source,destination?,expectedHashes,expectedIdentities,mode,
                backupPath,stagingPath,state,afterHash?}],
  notificationIntents: [{server,state:"pending"|"sent"|"failed"|"unknown"|"resynced"}],
  phase, outcome?, resolvedAt?, createdAt, updatedAt
}
```

- phase 为 `prepared → authorized → applying → applied | partial | rolling_back → rolled_back | rollback_failed | recovery_required → resolved`。resolved 的 outcome union 为 `accepted-applied | accepted-partial | accepted-rollback | aborted-before-mutation`，并带 resolvedAt；journal 还记录 `journalRevision` 与 `resyncRequired:[server]`。
- token/grant 在 `authorized → applying` durable transition 原子消费。preview 后、首次 staging 前持久化 prepared intent；prepared crash 证明无 workspace mutation，仅清理 orphan staging。staging/backup 在同文件系统写入并校验 hash/mode/fsync；journal temp + fsync + rename + directory fsync 后才可 applying，实际 mutation 只能经 SecureMutationAdapter。
- startup 采用统一规则：**prepared/authorized 只要 notification-intent 集合非空就进入 recovery_required，空集合才可走 mutation-free direct abort**。其中 `pending/failed/unknown` 规范化为 unknown 并加入 resyncRequired，`sent/resynced` 始终保持不倒退；随后处理其他 phase：`applying/rolling_back → recovery_required`，`partial/rollback_failed/recovery_required` 保持。完成 required resync 后仍须 grant-backed accept/rollback 才能 resolved，任何 phase 都不得自动 replay mutation/notification。
- 中央 `isJournalResolved()` 只在 phase 为 applied/rolled_back/resolved、resolvedAt 已持久化、所有 notification intents 均为 sent 或 resynced 且 resyncRequired 为空时放行。`authorized/applying/partial/rolling_back/rollback_failed/recovery_required` 全部阻止新写；恢复检查覆盖每个 phase 和 operation。
- `recovery:accept/rollback` 除 `authorizeRecovery` scope 外，还必须取得新的 **host-issued recovery grant**，绑定 principal/session/root、transactionId、当前 journalRevision、decision、current filesystem hashes 和 durable expected source/destination identities（含 absent sentinel）。accept 前重新读取 operation state：全部 afterHash + identity 才 accepted-applied，全部 beforeHash + identity 才 accepted-rollback，其余只能 accepted-partial；rollback_failed 不得伪装 accepted-rollback；若平台不能在 post-crash syscall 持久表示并比较 identity，accept/rollback 均保持 recovery_required/unsupported，禁止 hash-only recovery。
- `authorizeRecovery` 对 inspect/accept/rollback/artifact read 校验 invocation principal/profile/session/root/manageAll；不可见与未知 transaction 同 not-found。返回 sanitized DTO，只含 workspace-relative approved paths、operation states/hashes 和 recovery ArtifactRef，不含 principal internals、backup/staging physical paths。
- didRenameFiles intent 在 send 前持久化，只承诺 live at-most-once send。failed/unknown 不自动重发，而是设置 resyncRequired；受影响 server 必须 reload + 全量文档/磁盘 resync 成功后，在同一 root transaction 中将这些 intents 标为 resynced 并清除对应 resyncRequired。不得把 resynced 改写成 sent。rollback 若已通知原 rename 也同样处理。未 resync 前相关 navigation/diagnostics 标 stale/unavailable，所有新 apply 封锁。
- 只有 grant-backed durable accept/rollback 完成、所有 notification intents 均为 sent 或 resynced 且 resyncRequired 为空后，才写 resolved/resolvedAt、解除 gate 并启动 7 天 GC clock。apply token 可按同一 principal + tokenHash 幂等查询；terminal fsync 后 response 丢失时返回 already_consumed + transactionId + report，不重复 mutation。
- abort 在 applying 前不消费 token、无 workspace 写入：只有不存在 notification intents 时，才在 root lock 内清理 staging，durably 进入 rolled_back，outcome=aborted-before-mutation、resolvedAt 写入后可放行；token/grant 同时标记 retired，重试只返回 aborted report。prepared/authorized + 任意非空 notification-intent 集合均不走该捷径，统一进入 recovery_required；其中 pending/failed/unknown 先转 unknown，经完整 resync 标 resynced 后再由 grant-backed decision 结束，sent/resynced 原样保留。applying 后只在 operation durable boundary 停止并转 recovery_required，不隐式 rollback；rollback 中 abort 同样保持封锁。
- 对外状态为 applied/partial/rolled_back/rollback_failed/recovery_required/resolved，声明 `failureHandling:"undo"`，不宣称文件系统事务。apply 后运行项目检查，检查失败不伪造回滚。

### 宿主自动化与验收

- `formatOnWrite`、`diagnosticsOnWrite/Edit` 只能由真实宿主 writethrough/lifecycle hook 实现；纯 MCP 只提供按需磁盘同步诊断。
- fake server 覆盖生命周期和故障；固定真实 TS6/TS7 fixture 覆盖导航、诊断、重命名和 actions。SecureMutationAdapter 使用 capability fake 做 syscall race/crash injection，真实宿主无 capability 时必须验证 unsupported 且无外部效果。
- 覆盖未配置无进程、路径/symlink/junction swap、外部 B replace/unlink race、秘密不继承、旧 generation、in-flight disk change、split surrogate、两 token grant replay、两进程 root lock、每个写入/rename/notify/rollback 阶段 crash/abort、终态 response 丢失和 Windows 路径。
- 评估按能力分 suite：core lifecycle、lsp-navigation、lsp-recovery；只有 owning implementation 完成后才运行对应 suite，UNPROVEN 不算通过。

---

### Task 1: 未来 Job Snapshot 版本失败关闭

**Files:**

- Modify: `packages/core/src/storage/{schema.js,json-job-store.js}`
- Test: `packages/core/test/{json-job-store,migration-v2}.test.js`

**Interfaces:**

- Produces `UnsupportedJobSnapshotVersionError extends TypeError`，包含 `code="ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION"`、`version`、`supportedVersions`。
- Produces store diagnostic `code="ERR_JOB_STORE_UNSUPPORTED_VERSION"`；未来版本后 save/flush/close 均拒绝且不修改原文件。

- [ ] **Step 1: 写失败测试。** 固定 3/99 原字节保留、无 quarantine/后续写入；`0/-1/"3"/null` 仍 corrupt；v1→v2 和未知 root 字段行为不变。
- [ ] **Step 2: 验证失败。** Run: `node --test packages/core/test/json-job-store.test.js packages/core/test/migration-v2.test.js`。
- [ ] **Step 3: 实现最小修改。** 在 generic validation 前识别未来整数版本；专用错误不被 corrupt catch 吞掉，设置永久 read-failure latch。
- [ ] **Step 4: 验证通过。** 重跑 Step 2，再运行 `npm test --workspace @omagents/core`。
- [ ] **Step 5: Commit（仅获授权时）。** `fix(core): fail closed on future job snapshots`

### Task 2: Scope-safe DTO、授权工件与 profile ownership

**Files:**

- Create: `packages/core/src/{profile-ownership.js,artifacts.js,authorization.js,job-dto.js}`
- Create: `packages/core/schemas/{artifact-ref-v1,job-dto-v1,job-result-v1}.json`
- Modify: `packages/core/src/{storage/schema.js,job-board/*,index.js}`、三宿主 Board runtime/tools、DSH Remote codecs 和 React client
- Test: `packages/core/test/{profile-ownership,artifacts,authorization,migration-v2}.test.js`、DSH wire/client 测试

**Interfaces:**

- 实现 profile ownership/fencing、legacy adoption、InvocationContext/authorizeJob、唯一 public JobDto 和 ArtifactStore；非 owner 共享写/派单/GC 返回 unsupported。
- `result` 含必需 contentHash 和 legacyProjection；只有受信 host result writer（Pi runner 或 research ingestion）可通过 `recordResult` 改 typed 字段，legacy summary 永不污染 typed result。job 可选 launch 子契约在本 Task 允许最小 `{schemaVersion:1,hostAttemptId}`，供 Task 3 持久化输出身份，Task 5 再补齐 admission 语义。
- 原生 `read_artifact({artifactId,offsetBytes,maxBytes})` 每次授权且最大 64 KiB。

- [ ] **Step 1: 写 ownership/DTO 失败测试。** 覆盖同进程双 runtime、双进程同 revision save、A 在 pre-rename pause 时 B acquisition 必须失败、close 排空后才释放、stale lock 只读且无自动接管、仅维护窗口 recovery、Pi dual-lock 顺序/部分获取回滚、OpenCode/DSH mixed-version writer 必须维护窗口升级/降级、旧 v2 adoption、DTO 泄露、strict wire/client、watch invisible revision、时钟前进、delivery-time/idle revocation 和 health 授权。
- [ ] **Step 2: 写 artifact/result 失败测试。** 覆盖 reservedBytes 预充电/超 allowance 拒绝、各类 pre-commit failure 幂等 abort 后 valid retry 成功、crash 后 reserved 维护回收、link_pending 在 Board flush 前维护后仍可 retry 且不被 GC、deterministic ArtifactRef.id、双进程写/refcount/GC、非 owner unsupported、prune/link crash roll-forward、future/corrupt Board GC abort、仅静止窗口物理 GC、逐次 read 授权、storedBytes/sourceBytes/complete 和 contentHash fingerprint。
- [ ] **Step 3: 验证失败。** Run: `node --test packages/core/test/profile-ownership.test.js packages/core/test/artifacts.test.js packages/core/test/authorization.test.js packages/core/test/migration-v2.test.js`。
- [ ] **Step 4: 实现 Core ownership 和 DTO。** 在所有新内部字段之前切换 presenter/Remote/client；watch 只 coalesce 内部 revision，delivery 重新授权/投影并抑制 invisible frames。
- [ ] **Step 5: 实现授权工件和 recordResult。** deterministic ArtifactRef.id + reserved/link_pending/referenced/aborted 状态机 + 单一 mutation queue；pre-commit finally/maintenance abort 均释放 charge，物理 GC 只在 quiescent window；typed contentHash 排除 legacyProjection 并进入 outcome fingerprint。
- [ ] **Step 6: 验证通过。** Run: `npm test`。
- [ ] **Step 7: Commit（仅获授权时）。** `feat(core): add owned scoped result artifacts`

### Task 3: Pi 有界 JSONL、per-job supervisor 与 stdio 结算

**Files:**

- Create: `packages/pi/src/{jsonl.js,process-supervisor.js}`
- Modify: `packages/pi/src/{runner.js,board.js,tools.js}`
- Test: `packages/pi/test/{runner,board,process-supervisor}.test.js`

**Interfaces:**

- `createBoundedJsonlParser` 提供有背压 write/end/abort；stdout/stderr 分工件。
- `createProcessSupervisor` 实现 per-job detached group leader、受信 IPC、leader 内 TERM/KILL、direct not_created/exited/unknown 和 reaping evidence。Task 3 在首次 launch 即生成并持久化 hostAttemptId 传给 runner，供 deterministic output import key 使用；Task 5 只消费该身份。

- [ ] **Step 1: 写失败测试。** 覆盖 UTF-8/CRLF/超长行/畸形 JSONL、输出超限、ENOENT pre-spawn、post-spawn error、timeout/cancel 两种顺序、IPC command ack 丢失/同 ID 重传、heartbeat timeout、parent SIGKILL、artifact finalize failure、descendant-held pipes 和 late output。
- [ ] **Step 2: 写 supervisor 安全测试。** 在 check-to-kill 窗口注入 exit/PGID reuse，断言 parent 从不 negative-PGID signal，只有存活 leader 自己 group signal；无法证明能力时 cancel unsupported、无信号。
- [ ] **Step 3: 验证失败。** Run: `node --test packages/pi/test/runner.test.js packages/pi/test/process-supervisor.test.js`。
- [ ] **Step 4: 实现 parser、supervisor 和 bounded settlement。** 实现 5 秒 drain、stream destroy/parser abort/incomplete artifact；success 等 direct exit + clean close + parser.end + finalize。
- [ ] **Step 5: 接入 Board。** timeout/cancel 单调顺序、updateReaping 终态后补证据、artifact failure failed-safe 禁止误用；output-finalization retry 必须复用同一 ArtifactRef.id。
- [ ] **Step 6: 验证通过。** Run: `npm test --workspace @omagents/omagents-pi && npm test --workspace @omagents/core`。
- [ ] **Step 7: Commit（仅获授权时）。** `fix(pi): supervise output and process reaping`

### Task 4: 宿主能力、版本错误传播与凭据最小化

**Files:**

- Create: `packages/core/src/{capabilities.js,env.js}`
- Modify: `packages/core/src/index.js`、`packages/pi/src/{runner.js,runtime.js,extension.js}`、`packages/opencode/src/parallel.js`、`packages/dsh/src/host/runtime.ts`、Codex 对应检查
- Test: `packages/core/test/{capabilities,env}.test.js`、各宿主未来版本回归

**Interfaces:**

- `getHostCapabilities` 只返回静态元数据；`resolveHostCapabilities({host,hostVersion,evidence})` 合并 trust、delayed capability、hook、OS、ownership、Board durability。
- `assertCapability(resolved,operation)` 失败关闭；`buildRestrictedEnv` 只保留系统必需项和显式批准名称。

- [ ] **Step 1: 写失败测试。** 覆盖取消/续跑/输入/LSP/进程树/secure mutation 运行时证据、未知版本、环境大小写和危险变量。
- [ ] **Step 2: 写未来版本宿主测试。** OpenCode/DSH/Pi 对 3/99 保留原字节、禁止 launch/replay、暴露 sanitized health diagnostic；OpenCode/DSH 不空 Board fallback，Pi 释放 lock。
- [ ] **Step 3: 验证失败。** Run: `node --test packages/core/test/capabilities.test.js packages/core/test/env.test.js` 及宿主新测试。
- [ ] **Step 4: 实现能力、错误传播和环境最小化。** 专用版本错误在原 fallback 前 rethrow/latch；其他 I/O 降级不支持 keyed/artifact write。项目 env 需 trust + 批准。
- [ ] **Step 5: 验证通过。** Run: `npm test`。
- [ ] **Step 6: Commit（仅获授权时）。** `feat(hosts): enforce capabilities and credentials`

### Task 5: 启动准备、attempt 幂等绑定与重放分类

**Files:**

- Create: `packages/core/src/job-board/launch.js`
- Modify: `packages/core/src/{job-board/*,storage/schema.js}`、`packages/pi/src/{board.js,tools.js,runner.js}`、`packages/opencode/src/parallel.js`、`packages/dsh/src/host/subagent-tracker.ts`
- Test: `packages/core/test/launch-idempotency.test.js`、三宿主启动窗口测试

**Interfaces:**

- 实现启动状态机中的 canonicalLaunchRequest、prepareLaunch、recordLaunchAdmission、bindHostTask 和 readback；通用 OpenCode/DSH keyed launch 为 unsupported。
- Pi prepared→starting gate 与 cancel/dispose 原子协调；所有 mutation 校验 hostAttemptId/requestHash/ownership tenure。

- [ ] **Step 1: 写失败测试。** 覆盖同 key 并发/retry、hash 冲突、prepare/start 各 crash、cancel/dispose-before-start、deferred host ID 到达前的 cancel/dispose、late admission 后进程内一次 interrupt、crash 后 pending/unknown handoff 对账且不虚报恰好一次、spawn not_created/post-spawn error、重复 bind、迟到旧 attempt、failed-safe 同 key 幂等返回、fresh generation-qualified key retry linkage、同 key 不同 hash 冲突且未 spawn、旧 attempt late admission/result 被拒绝、unknown 禁止 retry、key expiry 和双进程 ownership。
- [ ] **Step 2: 验证失败。** Run: `node --test packages/core/test/launch-idempotency.test.js`。
- [ ] **Step 3: 实现 Core launch queue/transaction。** owner + single snapshot + flush/readback；非 owner/degraded 返回 unsupported。
- [ ] **Step 4: 接入宿主。** Pi preallocated hostTaskId 和 start gate；OpenCode/DSH 只做 admitted record，不声明 Board pre-start key dedup。
- [ ] **Step 5: 验证通过。** Run: `npm test`。
- [ ] **Step 6: Commit（仅获授权时）。** `feat(board): make launch admission idempotent`

### Task 6: Trusted Deep Research dispatch 与 completion 传播

**Files:**

- Create: `packages/core/src/{research-registration.js,research-dispatch.js,research-result.js}`、`packages/core/schemas/research-completion-v1.json`
- Create: `packages/core/skills/deep-research/scripts/artifact_result.py`
- Modify: deep-research `{layout.py,orchestrate.py,leases.py,deep_research.py}` 和 prompts、三宿主原生 tools/tracker
- Test: `packages/core/test/deep-research-artifact-result.test.js`、`tests/deep_research_artifact_result_test.py`、layout identity tests、三宿主端到端测试

**Interfaces:**

- 原生 create/seal/adopt/dispatch/export/ingestion 共用 authorizeRun；seal 保存 profile-owned plan bytes，dispatch 使用不可变 action snapshot。公共 subagent 不接受 resultBinding。
- `resolve_registered_layout(registration)` 使用 registration 的 exact runId/workspace/projectRoot，layout.py 不再为受信 run 重算 slug；legacy derived-ID 仅在显式授权 adoption 时使用。`export-completion` 从同一 layout 的 queue/lease/evidence 重建并验证 result，manifest 仅 derived/untrusted；`ingestBoundResult` 复验后 recordResult。

- [ ] **Step 1: 写 trusted dispatch 失败测试。** 覆盖模型伪造 prompt/binding/manifest、outside-root workspace、unregistered/cross-parent create/seal/adopt/dispatch/export、不同 planHash reseal、plan/action/lease digest 改变、非 owner、prepared/starting restart、host-assigned admission crash、mixed leaseAttempts 和 late hostAttempt；所有越权均在 file read/lease mutation/native call 前 not-found；另覆盖 registration runId 与 layout-derived slug 不同、authoritative-terminal requeue 获得新 hostAttemptId/job 和跨午夜/provider 不变的同 attempt retry；Pi 端断言同 attempt retry 复用原 Board job，requeue 使用 `dispatchId:<newGeneration>` 创建新 job 且无 LAUNCH_KEY_CONFLICT，旧 attempt late result不能绑定新 generation。
- [ ] **Step 2: 写 completion/crash 失败测试。** 在每个 queue/lease/manifest 点 crash，最后 completion 后仍可重建；在 stable ref 选择、blob rename、metadata commit、Board recordResult 和 response loss 各点重试均复用同一 ArtifactRef.id/contentHash；伪造 outcome/hash、absolute/symlink evidence、部分 group、completion-before-terminal 和 typed/legacy conflict 均失败关闭。
- [ ] **Step 3: 验证失败。** Run: `node --test packages/core/test/deep-research-artifact-result.test.js`；用隔离解释器执行 `python -m unittest discover -s tests -p "deep_research_artifact_result_test.py"`。
- [ ] **Step 4: 实现 run registration 和 native-dispatch。** create/seal 固定 owner/root 并保存 sealed plan bytes；layout.py 使用 registered exact runId；semantic template 与 per-attempt record 分离，同 attempt retry 跨午夜/provider 变化仍复用，权威 requeue 生成新 identity；conditional lease transition，prepared/starting 只 reconcile，不自动重发。
- [ ] **Step 5: 实现 deterministic export/ingestion。** 重跑 findings validator、secure FD read、owner staging、binding-scoped stable import key/contentHash、terminal backfill；三宿主 Board 断言 result map/artifacts。
- [ ] **Step 6: 验证通过。** 通过 root `npm test` 的 Python 桥接运行完整 deep-research suite，不使用 POSIX-only env assignment。
- [ ] **Step 7: Commit（仅获授权时）。** `feat(research): dispatch and ingest trusted results`

### Task 7: 完整请求契约与真实原生生命周期

**Files:**

- Create: `packages/core/src/request-contract.js`
- Modify: `packages/pi/src/{contract.js,extension.js}`、`packages/opencode/src/{index.js,parallel.js}`、`packages/dsh/src/host/register-context.ts`
- Test: `packages/core/test/request-contract.test.js`、各宿主 prefix/capability 测试

**Interfaces:**

- `fingerprintRequestManifest` 返回 `{schemaVersion:1,hash,parts}`；缺失信息 unknown，秘密不进 parts。
- Pi Board note 保持请求尾部；OpenCode 只暴露真实 continuation，Pi 一次性 steer/resume/input unsupported；没有 createWorkspace API。

- [ ] **Step 1: 写失败测试。** 固定 Board 更新、工具结果、压缩、重启、技能/MCP 加载后的前缀和真实 cwd/continuation。
- [ ] **Step 2: 验证失败。** Run: `node --test packages/core/test/request-contract.test.js packages/pi/test/contract.test.js`。
- [ ] **Step 3: 实现 manifest 与能力门。** 不新增统一 steer/input 或 worktree/cleanup 抽象。
- [ ] **Step 4: 验证通过。** Run: `npm test`。
- [ ] **Step 5: Commit（仅获授权时）。** `feat(hosts): version request and lifecycle capabilities`

### Task 8: 统一生命周期评估与有效缓存基准

**Files:**

- Create: `evals/lifecycle/{runner.js,cases.json,schema.json,README.md}` 和 fixtures
- Modify: `package.json`、`scripts/{check-release.js,pack-all.js,packed-harness.js,test-browser.js,prepare-browser-clean-room.js}`、`.github/workflows/{ci.yml,publish.yml}`
- Test: `tests/{lifecycle-eval,cache-probe-replay,release-workflow}.test.js`

**Interfaces:**

- `node evals/lifecycle/runner.js --suite <core|lsp-navigation|lsp-recovery|all> --case <id> --host <host> --output <dir>` 生成 trace/metrics/validity。
- 根 `test:eval` 默认 core；final `test:eval -- --suite all`。cache gate 固定版本、token 等价、交错对照、真实 cache read/write、TTFT/总时延/费用。

- [ ] **Step 1: 写失败测试与 core cases。** 覆盖启动、结算、取消、回收、重启、watch、输出超限、schema 拒绝和越权；LSP cases 分 navigation/recovery suite。
- [ ] **Step 2: 验证失败。** Run: `node --test tests/lifecycle-eval.test.js`。
- [ ] **Step 3: 实现离线 runner 和 suite 激活规则。** 无效/未实现样本不得冒充通过；真实 provider cache 命令独立。
- [ ] **Step 4: 接线 release/CI/publish。** release 顺序 format→build→test→`test:eval -- --suite all`→pack→packed→browser；开发期间的 Task 8 只运行 core suite。新增 `cache:seal:offline` 只重算 source/schema/eval fingerprints 并验证现有 cache，不联网；联网 CI/publish preparation 显式执行 cache seed 和 pinned browser install，verification-only scripts 不联网。
- [ ] **Step 5: 接线 fingerprint/cache。** source fingerprint 纳入 schemas/evals/gate scripts；Task 8 只建立 core seal format、五包当前生产闭包和准备命令，LSP production/test closure 由 Task 9 在加入依赖后补充。缺 seal/browser fail-fast。
- [ ] **Step 6: 验证通过。** Run: `node --test tests/lifecycle-eval.test.js && npm run test:eval`。
- [ ] **Step 7: Commit（仅获授权时）。** `test(evals): add lifecycle and offline cache evidence`

### Task 9: Core LSP 引擎与 OpenCode V2 导航/诊断

**Files:**

- Create: `packages/core/src/lsp/{engine.js,protocol.js,documents.js,results.js,config.js,paths.js}`
- Create: `packages/core/schemas/{lsp-config-v1,lsp-request-v1,lsp-result-v1}.json`、`packages/opencode/src/lsp.js`
- Modify: `package.json`、`package-lock.json`、`packages/core/{package.json,src/index.js}`、`packages/opencode/src/index.js`
- Test: `packages/core/test/{lsp-engine,lsp-diagnostics}.test.js`、`packages/opencode/test/lsp.test.js`

**Interfaces:**

- `createLspEngine({root,servers,env,limits,evidence})` 返回 `{execute(request,{invocation,signal,grant?}),dispose}`；未配置且未可靠检测到 binary 时不创建。
- 实现 Core-owned request/result schemas、配置、诊断、navigation/status/capabilities/reload；`paths.js` 在本 Task 提供 `openAuthorizedFile` 及 FD identity/read 测试，写 preview 在 Task 10 加入同一 union。

- [ ] **Step 1: 写失败测试。** 覆盖无进程、argv/env、DocumentFilter、outside-root read、file/parent swap 时 FD-bound read/rehash、server-returned location 越权、Location/LocationLink、UTF-16、BOM/CRLF、分页/cursor scope/capacity、取消、queue/frame 上限和迟到响应。
- [ ] **Step 2: 写 freshness 失败测试。** in-flight disk A→B 后 nonempty/empty pull 和 versioned push 都不得 fresh；unchanged resultId 需当前 disk hash 匹配。
- [ ] **Step 3: 验证失败。** Run: `node --test packages/core/test/lsp-engine.test.js packages/core/test/lsp-diagnostics.test.js`。
- [ ] **Step 4: 实现引擎与 OpenCode 工具。** bounded MessageReader + vscode-jsonrpc、串行 full sync、response rehash、标准 shutdown。
- [ ] **Step 5: 真实服务器验证。** TS6.0.3 使用 typescript-language-server 6.1.0 `--stdio`，TS7.1.2 使用 `tsc --lsp --stdio`；未来版本 fake fixture 不 spawn。
- [ ] **Step 6: 接线依赖/格式/离线资源。** 固定 vscode production dependencies 和 TS dev/test fixtures；新增依赖若尚未入 cache，先显式运行联网 `cache:seed`，再运行 `cache:seal:offline` 验证 LSP production/test closure，guards 覆盖 runtime/schema/eval；运行 root tests 和 navigation suite。
- [ ] **Step 7: 验证通过。** Run: `npm test && npm run test:eval -- --suite lsp-navigation`，不得要求 Task 10 recovery cases。
- [ ] **Step 8: Commit（仅获授权时）。** `feat(lsp): add semantic navigation and diagnostics`

### Task 10: LSP preview、secure mutation、durable journal 与恢复

**Files:**

- Create: `packages/core/src/lsp/{edits.js,transactions.js,mutation-adapter.js}`
- Modify: `packages/core/src/lsp/paths.js`
- Create: `packages/core/schemas/lsp-transaction-v1.json`
- Modify: `packages/core/schemas/{lsp-request-v1,lsp-result-v1}.json`
- Modify: `packages/core/src/lsp/engine.js`、`packages/opencode/src/{lsp.js,index.js}`
- Test: `packages/core/test/{lsp-edits,lsp-transactions}.test.js`、`packages/opencode/test/lsp-writethrough.test.js`

**Interfaces:**

- `previewWorkspaceEdit`、`applyWorkspaceEdit(token,{grant,signal})`、`previewFileRename/applyFileRename` 和 recovery outcome lookup 实现最终契约；Task 10 仅扩展 Task 9 `paths.js` 的 mutation-specific source/destination 与 conditional-operation primitives。
- `resolveSecureMutationAdapter(host,root,evidence)` 无完整能力时返回 unsupported；不存在 pathname-only fallback。

- [ ] **Step 1: 写 grant/path/race 失败测试。** 两 token 同 digest replay、cross-session cursor/recovery inspect、split surrogate、parent symlink/junction swap、外部 B replace/unlink/in-place write、两进程 root lock、executeCommand 和 edit+command preflight unsupported、非空 willRenameFiles edit 在 token 前 unsupported；无 capability 必须 unsupported 且无外部效果。
- [ ] **Step 2: 写 journal crash/abort/outcome 测试。** 覆盖每个 durable phase 的 startup transition、prepared/authorized 空 intent 直接 abort、任意非空/mixed intent 集合统一 recovery_required、每种 intent state 的 startup/resync/后续 apply、resynced intent 在 applied/resolved journal 上 restart 不倒退、每个 before/after mutation、pending send 前及 send 后/记录前 crash 均 unknown→resynced→resolved、rollback-after-notification、terminal fsync/response 丢失、rollback_failed restart、durable file identity 不符、grant-backed recovery accept/resolved/GC 和 token outcome lookup；同时验证新 schema branches 的 closed properties/apply/operation discriminants。
- [ ] **Step 3: 验证失败。** Run: `node --test packages/core/test/lsp-edits.test.js packages/core/test/lsp-transactions.test.js`。
- [ ] **Step 4: 实现 edits/adapter/journal。** conditional mutation、root fencing、中央 resolved predicate、sanitized recovery DTO、grant+token 同事务消费和 abort boundary。
- [ ] **Step 5: 接入宿主权限与 writethrough。** grant 绑定 tokenHash+transactionId；engine write suppression；真实宿主缺 capability 时 apply unsupported，preview/list 可用。
- [ ] **Step 6: 验证通过。** Run: `npm test && npm run test:eval -- --suite lsp-recovery`。
- [ ] **Step 7: Commit（仅获授权时）。** `feat(lsp): add journaled authorized semantic edits`

### Task 11: Pi、DSH、Codex 接入同一 LSP 引擎

**Files:**

- Create: `packages/pi/src/lsp.js`、`packages/dsh/src/host/register-lsp.ts`
- Create: `packages/core/mcp-servers/lsp/index.mjs`、`packages/codex/src/lsp.js`
- Modify: 各宿主入口/package exports、`packages/core/src/skills/render.js`、`packages/codex/src/setup.js`
- Test: 各宿主契约、Codex installer 和 packed/offline 测试

**Interfaces:**

- Pi/DSH/OpenCode 原生工具为 `lsp`；Codex 为 `mcp__lsp__lsp`。共享 config/protocol/DTO/diagnostics/edits/journal/authorization。
- Codex installer 复制 Core LSP entry/src/schemas 和完整生产依赖闭包到 plugin cache；`.mcp.json` 只引用 cache 内 entry。

- [ ] **Step 1: 写各宿主失败测试。** 固定 trust、cwd、共享连接、子角色、写 grant、secure mutation unsupported 和无服务器无进程；Codex 另测两个 connection/root 隔离、模型伪造 principal/root 和无法证明 session binding 时不注册/unsupported。
- [ ] **Step 2: 写 Codex 自包含测试。** 隐藏 source checkout 和原 node_modules 后 offline initialize/tools/list 成功；config 不含源路径，重装刷新 stale runtime。
- [ ] **Step 3: 验证失败。** 分别运行 Pi、DSH、Codex 新测试。
- [ ] **Step 4: 实现薄适配和运行时复制。** 按 package exports/resolved paths 复制生产闭包，不靠 npm hoisting；语言服务器仍由用户安装。
- [ ] **Step 5: 验证通过。** Run: `npm test && npm run cache:seal:offline && npm run pack:all && npm run test:packed`。Task 11/12 的源码变化必须先刷新 offline fingerprint，verification 不得联网。
- [ ] **Step 6: Commit（仅获授权时）。** `feat(lsp): support pi dsh and codex`

### Task 12: 全宿主 DTO/scope 复核与 Board 模型检查

**Files:**

- Modify: Task 2 已接入的 DTO/Remote/client/presenters 和 Tasks 3–11 新增出口
- Test: `packages/core/test/job-board-model.test.js`、DSH watch/Remote/client、OpenCode/Pi scope 测试

**Interfaces:**

- Board 模型检查覆盖 execution/notification、result contentHash backfill、restart、prune/tombstone、reaping 和 scoped projection；没有 MCP taskProjection。

- [ ] **Step 1: 复核所有 DTO/health/read 出口。** 注入 path/URI/owner/launch/reaping/hostTaskId/raw errors，断言无泄露、preview 有界、artifact read 可分页。
- [ ] **Step 2: 写授权和模型序列。** cross-scope status/wait/cancel/read、manageAll、invisible-only watch 在时钟前进时也无帧、delivery/idle revocation、terminal backfill、旧 revision 不复活和 terminal 后 reaping。
- [ ] **Step 3: 验证失败并修复遗漏。** Run: `node --test packages/core/test/job-board-model.test.js` 及宿主测试。
- [ ] **Step 4: 验证通过。** Run: `npm test && npm run cache:seal:offline && npm run test:packed`。
- [ ] **Step 5: Commit（仅获授权时）。** `test(board): verify scoped public projections`

### Task 13: 文档、全门验证与交付

**Files:**

- Modify: 五语言 README、CHANGELOG、相关 host README、AGENTS.md 和受影响技能说明；功能 Task 应已同步，本 Task 只补齐遗漏。
- Modify: `docs/` 中受实现影响的最终状态；不恢复旧 specs/交接草案或 `lsp-guide`。

- [ ] **Step 1: 对照实现更新文档。** 不写未实现能力，不宣称 MCP Tasks、恰好一次、自动下载、无条件 LSP apply 或全进程树回收。
- [ ] **Step 2: 格式与静态检查。** Run: `npm run format:check && node --check packages/opencode/src/index.js && node --check packages/core/mcp-servers/lsp/index.mjs && npm run typecheck --workspace @omagents/omagents-dsh`。
- [ ] **Step 3: 完整单元门。** Run: `npm test`，包括完整 Python suite 和全部 workspace。
- [ ] **Step 4: 完整离线评估。** Run: `npm run test:eval -- --suite all`，确认原始轨迹、失败样本和 UNPROVEN 项完整。
- [ ] **Step 5: 打包与浏览器门。** Run: `npm run pack:all && npm run test:packed && npm run test:browser`；验证阶段不得触发网络安装。
- [ ] **Step 6: 最终 review。** 检查完整 diff、tarball、health 和五语言同步；未获授权不 commit/push/tag/publish。

## Offline 与发布接线

- `productionClosureEntries` 从五个 workspace 的生产 dependencies 计算递归闭包，明确包含四个 vscode 包及 transitive dependencies；测试固定实际版本。
- TS6/TS7/typescript-language-server 是 root dev/test 依赖，以独立 alias fixture 锁定；offline seal 记录 production/test fixture closure、schema/eval fingerprint 和 source/lock hash。
- `npm run cache:seal:offline` 只重算 fingerprints 并验证 cache 完整性，不联网；Tasks 9、11、12 在 pack/test:packed 前运行它。`npm run test:packed` 只验证 seal 并执行 `npm ci --offline --ignore-scripts`；缺 seal/依赖/fingerprint 不符立即失败。只有显式 `npm run cache:seed` 可联网。
- `npm run test:browser` 只接受 `OMAGENTS_PLAYWRIGHT_EXECUTABLE` 或预置 pinned Chromium；缺浏览器 fail-fast。只有显式 `npm run browser:install` 可安装，CI/publish 在联网 preparation 中先执行 cache:seed 和 browser:install。
- `publish.yml` 与 CI 都调用相同 preparation/verification scripts；`check-release` 和 `publish-all --execute` 不隐式联网补资源。测试缺失资源 fail-fast 和确切命令顺序。
- format/syntax/package-assets guards 覆盖 LSP runtime、schemas、evals、Codex copied runtime 和所有新入口；Tasks 9、11、12 运行 root tests。
- 所有命令在 Windows 通过 Node 设置环境，不使用 POSIX-only env assignment。

## Execution Notes

- Task 1 先完成；Task 2 先建立 ownership/DTO/authorization，Task 3 才能安全写结果工件。
- Tasks 4–5 先建立 runtime capability 和 launch attempt，Task 6 才实现 trusted research dispatch/ingestion，禁止以后续接口“先凑合”。
- Task 8 从 Task 1 同步补 core fixture；Task 9 只启用 navigation suite，Task 10 才启用 recovery suite，Task 13 运行 all。
- LSP Tasks 9–11 不得跳过权限、诊断、crash/race injection 和真实服务器测试；无 secure mutation capability 的真实宿主必须验证 unsupported。
- 每个 Task 失败后先修复再进入下一项，不积累未验证接口变化。
- 快模型执行仍需细分验证：Task 2 ownership/DTO/artifact、Task 3 supervisor/stdio、Task 5 Core/宿主启动、Task 6 dispatch/completion、Task 8 生命周期/offline、Task 11 三宿主、Task 12 DTO/model 分别测试。
- 用户要求的实施模型是 `deepseek-flash`；模型选择不降低任何测试、授权、审核或验证要求。

## Review Status

- 最终架构只保留单 writer tenure、静止窗口维护、单一 mutation queue、统一 run/LSP 授权和不可变 action/artifact identity；不支持自动 stale recovery 或不可证明的外部效果。
- 第八轮三路均 **APPROVED**：security 全部 0；architecture 0 CRITICAL/0 HIGH/1 MEDIUM（Task 9 根 package.json 文件归属，已补齐）；edge-cases 全部 0。
- 当前状态：**APPROVED。全部 CRITICAL/HIGH 已关闭，可以按 Task 1 开始实施；仍须逐 Task 验证，不得提前宣称整体完成。**
- 详细权威结果记录于 `docs/plans/2026-12-18-omagents-improvement-review.md`。
