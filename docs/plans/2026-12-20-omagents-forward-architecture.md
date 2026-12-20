# OmAgents 面向未来的架构演进计划（2026 → 2027）

> **For agentic workers:** 本计划是架构演进路线图，不是立即实施的清单。任何 Phase 的实施都必须先经所有者批准对应阶段，再按 `superpowers:subagent-driven-development` 或 `superpowers:executing-plans` 拆成独立 Task 执行。复选框仅用于阶段跟踪。

**Goal:** 在不牺牲已验证安全契约的前提下，把 OmAgents 从"五宿主适配集合"演进为"契约驱动、证据驱动、宿主可插拔"的代理基础设施平台，使新增宿主、新增平台、新增工具生态的接入成本持续下降，且每一次能力扩张都可证明、可回滚。

**Architecture:** 保留 0.24.0 已验证的持久执行内核（单 writer tenure、单 mutation queue、统一 DTO/授权、不可变 action/artifact identity、fail-closed）。在此之上建立四层目标结构：**Contract Kernel（契约内核）→ Evidence & Capability Fabric（证据与能力织物）→ Durable Execution Core（持久执行内核）→ Host Adapters & Delivery（宿主适配与交付）**。前瞻性来自"契约与证据成为平台的一等公民"，而不是来自堆叠新功能。

**Tech Stack:** Node.js ESM（Core/OpenCode/Codex/Pi 纯 JS）、TypeScript/TSX（DSH Host/Client）、JSON Schema（版本化契约）、TypeScript AST（度量）、MCP/JSON-RPC、Playwright、npm workspaces + OIDC Trusted Publishing。

**Spec / 输入证据:**
- 既有架构基线：`AGENTS.md`、`docs/plans/2026-12-18-omagents-improvement.md`
- 技术债务审计：`.omagents/code-maintenance/findings.json`、`result-2026-12-20-2.json`（verified）
- 独立评审与裁定：`.omagents/code-maintenance/review-dependencies.md`、`review-engineering.md`、`review-adjudication.md`

---

## 0. 为什么需要前瞻，而不是继续修补

0.24.0 的安全骨架是正确的，审计没有发现骨架性错误。暴露的是四类**结构性趋势**，它们会随宿主与功能增加而放大：

1. **契约双轨。** `lsp-request-v1.json` 与 `validateRequest` 各自维护一份语义，已经发生漂移（嵌套未知字段、token 字符集、ID 格式）。任何"schema + 手写校验"的双轨都会随时间再次漂移。
2. **证据分散。** trust/grant/attestation/secureIO/process 能力分别在各宿主适配器里特判。每加一个宿主或平台，都要重新发明一次"如何证明"。
3. **供应链与工程门控边界。** 运行时 MCP 走未固定 `npx -y`，DSH 源码逃逸格式门，发布准备缺少 lease，依赖 advisories 的发布闭包与宿主 CLI 闭包被混用。
4. **复杂度向安全敏感点集中。** `validateRequest`(77)、`routeV2Event`(68)、`#prepareLaunch`(54) 恰好是契约、生命周期、启动准入口径最密集的地方。

结论：前瞻的重点不是"更多功能"，而是**让契约、证据、供应链、工程门控成为平台能力**，使未来的扩张不再重复这些成本。

## 1. 不变量（任何阶段都不得后退）

以下约束优先于所有路线图项，违反即视为该阶段失败：

- **Fail-closed。** 无法证明安全时返回 `unsupported`；永不引入 pathname fallback、自声明证据或"先放开再补证"。
- **无自动 stale takeover。** tenure 恢复仅在 writer 全部停止的维护窗口内，且需 operator 确认；模型不能批准。
- **单一 durable Board、单一 mutation queue。** 不引入第二 durable Board、全局 daemon 或跨进程硬配额。
- **效果不可证即 unknown。** 不伪造恰好一次、进程树回收、跨会话授权或恢复成功。
- **Prompt-cache 兼容。** Board note 仍只在请求尾部，驻留文本 marker 幂等，历史前缀字节稳定。
- **不抢跑上游标准。** MCP Tasks、宿主新证据通道、非标准 LSP 扩展，只有在上游标准化且能证明 durable pre-start barrier 时才评估。
- **安全与能力文档即契约。** 任何 `unsupported` 不得为了"消除限制"而被静默移除。

## 2. 目标架构（2027 视角）

```
┌──────────────────────────────────────────────────────────────┐
│ Host Adapters & Delivery（宿主适配与交付）                     │
│ OpenCode V2-only · Codex · DSH · Pi · 未来第 6 宿主           │
│ 声明式 host manifest + 薄 adapter；发布/供应链/三 OS 门         │
├──────────────────────────────────────────────────────────────┤
│ Durable Execution Core（持久执行内核，已存在，继续硬化）        │
│ Board · tenure · queue · launch admission · artifacts        │
│ research dispatch · LSP journal · quiescent GC               │
├──────────────────────────────────────────────────────────────┤
│ Evidence & Capability Fabric（证据与能力织物，新建）           │
│ trust · grant · attestation · secureIO · process · session   │
│ 静态能力元数据 + 运行证据；unproven ⇒ unsupported            │
├──────────────────────────────────────────────────────────────┤
│ Contract Kernel（契约内核，新建）                              │
│ 单一 schema 来源 → request/result/DTO/journal/event          │
│ 校验、错误码、边界值、差分测试、文档由同一来源派生             │
└──────────────────────────────────────────────────────────────┘
```

各层职责与边界：

- **Contract Kernel：** 每个版本化契约只有一个权威定义。运行时校验、JSON Schema、错误码与优先级、合法/非法边界样例、差分测试、文档片段全部由该来源派生。LSP 是第一块试验田，随后推广到 JobDto、job-result、research、lsp-transaction。
- **Evidence & Capability Fabric：** 把"宿主能证明什么"建模为可组合证据（会话身份、工作区、角色、信任、grant、secureIO、进程能力）。静态元数据与运行证据分离；`unknown` 与 `unsupported` 同样拒绝。新宿主只提交证据提供者，不改 Core 判定逻辑。
- **Durable Execution Core：** 保持现有语义，仅做模块化与规模化（launch admission 状态机、V2 event 有序路由表、LSP action 表、artifact 静止窗口 GC、profile singleton）。语义不变是重构的验收条件。
- **Host Adapters & Delivery：** 宿主以 manifest 声明能力、工具映射、策略与生命周期；adapter 只做传输与证据采集。OpenCode V1 于 **2027-05-01** 按既定 checklist 移除，作为"宿主可消亡"的第一次实战。

## 3. 路线图

> 阶段之间以"验收门禁"解耦，而不是以日期强绑定；只有 OpenCode V1 的 2027-05-01 是硬日期。每个阶段都可独立发布、独立回滚。

### Phase 0 — 契约与工程门控止血（0.24.x → 0.25）

**目标：** 先消除已证实的不一致与门控缺口，让后续演进站在一致基线上。

- **C1 契约统一（最高优先）。** 以 `lsp-request-v1.json` 为权威，补齐 `validateRequest` 对嵌套未知字段、applyToken/transactionId/codeActionId 字符集与长度、code-action diagnostics 形状的校验；为每个 action 建立 schema/runtime 差分测试（合法边界、非法输入、错误优先级）。先统一语义，再考虑抽取函数。
- **C2 工程门控补盲。** 根 `format`/`format:check` 纳入 DSH src/test/bin/config（排除生成的 `dist`），单独评审格式化 18 个文件；新增"每个 workspace  authored roots 都被覆盖"的门控测试，防止未来宿主再次逃逸。
- **C3 依赖与供应链拆分。** 区分"@omagents/omagents-dsh 发布闭包"与"独立 DSH CLI 宿主闭包"；把 `fflate@0.8.2`（GHSA-px8p-9vwx-vf98）纳入 DSH 宿主迁移；Pi 通过**重建的宿主 bundle**修复 semver/minimatch，而非仅靠 lockfile override；对 `agentmemory`/`codegraph`/本地 `context7` 的未固定 `npx -y` 做出 pinning 或显式风险接受决策。
- **C4 发布工程。** 同 checkout release lease、per-tag GitHub Actions `concurrency`（不取消进行中的发布）、版本/文档/lockfile 的 staged 写入与恢复；根 `engines.node` 对齐 `packages/dsh/package.json:44-46`，增加一个版本管理清单。动机包括本会话已观察到的并发 release 干扰与 Node 24.14.0 的实际 gate 失败。

**验收：** 差分测试覆盖全部 LSP action 且 schema 与运行时零分歧；格式覆盖 100% 工作区；依赖报告按闭包正确归因；release lease 与并发故障注入测试通过；完整三 OS 单测/packed/browser 门绿。

### Phase 1 — 契约内核与宿主适配层（0.25 → 0.26）

**目标：** 把"单一事实来源"从 LSP 推广为平台机制，把宿主接入从代码改为声明。

- **K1 Contract Kernel 落地。** 抽象契约定义→校验/错误码/样例/文档的派生管线，先服务 LSP，再覆盖 JobDto、job-result、research-completion、lsp-transaction。Ajv 当前仅 root devDependency，是否进入 Core 生产依赖与发布闭包需单独评审（包表面与离线闭包影响）。
- **K2 宿主 manifest。** 在现有 `hosts/tool-policy.js` 基础上，把能力元数据、工具命名/映射、驻留策略、生命周期事件、证据需求抽为声明式 manifest；adapter 仅负责传输与证据采集。`auditHostToolPolicy()` 继续作为一致性证明。
- **K3 安全敏感点模块化。** `validateRequest`→按 action 的校验表（语义已由 C1 统一）；`routeV2Event`→candidate/legacy 分离的有序路由表（保持提前返回与 legacy fallback 顺序）；`#prepareLaunch`→既有尝试分类与新尝试构建分离（保持单 queue、requestHash、generation、readback、unknown-effect 语义）。全部 characterization/property tests 先行。
- **K4 OpenCode V1 退役准备。** 现在只保留回归守卫；在 **2027-05-01** 首个发布按 `packages/opencode/src/host-support.js` 的 checklist 移除 V1，并提前一个版本发布迁移说明。禁止半移除（保留 `server()` 而无接线会静默失效）。

**验收：** 在测试中加入一个"参考宿主"，仅凭 manifest + adapter 完成技能/MCP/工具/证据接入，Core 零改动；契约漂移数为零；V1 移除后 V2 全门绿；热点复杂度只降不升且行为测试全绿。

### Phase 2 — 证据织物与跨平台能力（0.26 → 0.27）

**目标：** 让"证明"成为可复用能力，并在不降低契约的前提下扩展平台覆盖。

- **E1 统一证据模型。** 将 trust/grant/attestation/secureIO/process/session 建模为可组合证据与评估器；`capabilities.js` 继续区分静态与运行证据，`assertCapability()` 对 unknown 一律拒绝。Codex 的 `one-connection-one-session/v1`、DSH 的 trust 缺失、Pi 的 grant 缺失都迁移到同一评估路径。
- **E2 secureIO 后端接口。** 将 `/proc/self/fd` 实现抽象为后端接口；为 macOS/Windows 研究等价 ancestor-pinning/handle 原语与对抗测试（symlink、stale hash、TOCTOU、句柄替换）。**只有在等价证明成立的平台才启用受控子集，其余平台继续 `unsupported`。**
- **E3 上游证据通道跟踪。** 对 Codex/DSH 的版本升级，先跑真实宿主探测（连接隔离、会话/根/角色/trust/grant），再决定是否开放 LSP/研究能力；不通过自声明环境变量伪造证明。
- **E4 供应链可复现。** 运行时 MCP 精确 pin 与更新归属、SBOM/lockfile 证明、offline seal 与可复现 `dist`、OIDC tag 流程作为默认发布路径。

**验收：** 至少一个非 Linux 平台在等价证明下启用受控子集并有对抗测试；未证明平台仍返回 `unsupported`；所有宿主证据只经 fabric 评估；运行时未固定依赖数降为零或有书面风险接受。

### Phase 3 — 规模化与生态（2027+）

**目标：** 让平台在规模与生态变化下仍保持可证明与可维护。

- **S1 规模与性能。** Board 增长与保留策略、artifact 静止窗口 GC、LSP engine 池化与上限、profile singleton 生命周期；以 lifecycle eval 的指标与原始轨迹为验收。
- **S2 可观测性。** 统一 health/诊断证据模型，doctor/health CLI 与宿主 health 记录一致；degraded 状态可定位、可操作，不在启动时刷屏。
- **S3 生态评估。** 仅当 MCP Tasks 或宿主新能力可证明 durable pre-start barrier 与授权语义时才接入；新宿主/新平台继续以 manifest + 证据提供者接入。
- **S4 架构治理。** 将下列适应度函数纳入常规门控，防止架构腐化回潮。

## 4. 架构适应度函数（前瞻性保障，持续执行）

这些是防止未来倒退的自动门禁，随对应阶段引入并长期保留：

1. **契约差分：** 每个版本化契约的 schema 与运行时对合法/非法样例判定一致，错误码与优先级一致。
2. **工程覆盖：** 每个 workspace 的 authored source 都在格式/静态检查范围内；新增宿主默认被覆盖。
3. **表面预算：** Core/宿主导出表面、包发布 allowlist、生产依赖闭包只减不增（新增需评审）。
4. **复杂度预算：** 已命名热点只降不升；新增安全敏感函数需附带校验表或状态机结构。
5. **缓存不变量：** Board note 仅在请求尾部；任何驻留文本变更都有 marker 幂等与字节前缀稳定测试。
6. **发布完整性：** release lease、并发组、staged 写入、指纹/ tarball 哈希、顺序 registry 确认、resume 行为均有故障注入测试。
7. **供应链可见：** 运行时依赖可定位到版本与 advisory 状态；未固定 `npx` 项必须有显式风险接受记录。
8. **证据完整：** 新能力声明必须附运行证据；`unknown`/`unproven` 不得进入可用路径。

## 5. 风险与权衡（前瞻性决策的代价）

- **契约生成的依赖与包表面。** 代码生成/运行校验可能引入新生产依赖与发布闭包膨胀。对策：优先生成期派生 + 轻量运行校验；Ajv 入生产需单独评审。
- **证据模型过度抽象。** 过早统一会抹平宿主差异。对策：先三类真实证据（Codex/DSH/Pi）再抽象；无法统一时保留宿主特定评估器，不强行归一。
- **跨平台原语不可证明。** macOS/Windows 可能无法提供等价 ancestor pinning。对策：接受长期 `unsupported`，把成果限定为研究与受控子集，不承诺全平台。
- **V1 移除的迁移成本。** 用户可能滞留旧宿主。对策：提前一个版本发布迁移指南与明确日期；保留回归守卫直到移除。
- **复杂度重构的行为风险。** 路由/启动/校验都是高风险路径。对策：characterization/property tests 先行，语义不变作为验收，禁止顺带改行为。
- **前瞻变膨胀。** 任何不能降低接入成本或提高可证明性的"未来功能"都应被拒绝。

## 6. 度量指标（衡量前瞻是否兑现）

- 新增宿主接入：Core 改动行数（目标趋近 0）、adapter/manifest 规模、接入所需评审点数。
- 契约健康：schema/运行时漂移数（目标 0）、差分样例覆盖 action 比例（目标 100%）。
- 供应链：未固定运行时依赖数、advisory 按闭包归因准确率、修复 lead time。
- 发布纪律：并发冲突次数、撕裂/回滚次数、lease 故障注入通过率。
- 可维护性：命名热点复杂度趋势、导出表面大小、三 OS packed/browser 绿率。
- 能力诚实度：`unsupported` 中有证据背书的比例（目标 100%），不得为提升"可用率"而放松证据。

## 7. 近期可执行动作（批准后才启动）

- **30 天：** 完成 Phase 0 的 C1（LSP 契约统一 + 差分测试）与 C2（DSH 格式门控 + 覆盖测试）。这两项是当前已证实的不一致，优先于一切新能力。
- **60 天：** 完成 C3（依赖闭包拆分、fflate 纳入、Pi bundle 修复、npx 策略）与 C4（release lease/并发、根 engines）；启动 K1 契约内核的 LSP 试点。
- **90 天：** 完成 K2 宿主 manifest 与"参考宿主零 Core 改动"验证；推进 K3 模块化；发布 V1 移除的迁移说明；启动 E2 跨平台原语研究（不承诺落地）。

## 8. 明确不做（防止前瞻失控）

- 不做全局 daemon、第二 durable Board、跨进程硬配额或自动 stale takeover。
- 不做 MCP Tasks、非标准 LSP 扩展或新的 worktree 抽象（除非上游标准化且可证明）。
- 不为消除 `unsupported` 而引入 pathname/自声明/降证据 fallback。
- 不用 `npm audit fix --force` 处理依赖；不在未验证 bundle 的情况下宣称 Pi 修复。
- 不在 Phase 0 契约一致前引入新宿主、新平台或新能力面。

---

**本计划自所有者批准之日起生效；批准前不修改产品代码、不调整依赖、不创建实施分支。各阶段启动前需再次确认该阶段范围与验收门禁。**
