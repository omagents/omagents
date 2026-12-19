# OmAgents 综合改进最终评审记录

- 评审基线：`0074dbdb13dfcb089e1d5d32fc7bcc3cf5b44ce3`
- 唯一实施依据：`docs/plans/2026-12-18-omagents-improvement.md`
- 最终主计划 SHA-256：`95632c0cbb1960475d05c7ce6487161de8fecc6506d35a63e8e4d6120093a413`
- 最终结论：**APPROVED / 全部 CRITICAL/HIGH 已关闭**
- 产品边界：尚未修改产品源码、commit 或 push；实施必须从 Task 1 开始并逐 Task 验证

## 1. 最终方案

主计划只保留以下最终设计，不以旧草案、交接文件或独立 specs 为依据：

1. 原子 `mkdir` 单一 writer tenure；没有自动 stale takeover，恢复/物理 GC 只在 writer 停止后的维护窗口执行。
2. Board 与 artifact 共用一个 mutation queue；LSP root 使用一个 root queue。
3. run 使用统一 `authorizeRun`、registered exact layout、profile-owned sealed plan bytes 和 semantic action template/per-attempt record。
4. LSP 使用统一 path authorization + FD-bound read；SecureMutationAdapter 必须提供 identity + content-generation CAS 或 writer exclusion，否则 unsupported。
5. ArtifactRef 使用 deterministic identity，reservation/link/abandon/GC 状态完整。
6. Pi 使用 generation-qualified launchKey；failed-safe 同 key 幂等返回，显式 retry 必须新 key/new attempt/new job。
7. prepared/authorized 仅在 notification-intent 集合为空时直接 abort；非空集合统一 recovery_required，sent/resynced 不倒退。
8. 不实现 MCP Tasks、第二 durable Board、全局 daemon、实验开关或新的 worktree 抽象。

## 2. 第八轮权威结果

三路均已完成并写入 hyperplan loop，没有 failed/cancelled/interrupted critic。

| Critic       | Job                                             | CRITICAL | HIGH | MEDIUM | LOW | 结论         |
| ------------ | ----------------------------------------------- | -------: | ---: | -----: | --: | ------------ |
| Security     | `pi-7` / `04f94325-a6cc-495c-842b-974f87337146` |        0 |    0 |      0 |   0 | **APPROVED** |
| Architecture | `pi-8` / `1624ab10-9aef-4c57-9996-b1b453b6c122` |        0 |    0 |      1 |   0 | **APPROVED** |
| Edge cases   | `pi-9` / `fec8f9c6-0291-4db4-a76f-9e7644214b6d` |        0 |    0 |      0 |   0 | **APPROVED** |

Architecture 的唯一 MEDIUM 是 Task 9 的 Files 漏列根 `package.json`，已在最终主计划中补齐：

```text
Modify: package.json、package-lock.json、packages/core/{package.json,src/index.js}、packages/opencode/src/index.js
```

该修改关闭最后一个已知的计划归属遗漏，不改变已批准的架构。

## 3. 最终整改摘要

- failed-safe 同 key 不再创建新 attempt；显式 retry 必须新 generation-qualified launchKey + 新 attempt/job + previousJobId。
- prepared/authorized 的非空 notification-intent 集合统一进入 recovery_required；空集合才允许 mutation-free direct abort。
- pending/failed/unknown 统一经 unknown→full resync→resynced→grant-backed resolution；sent/resynced restart 不倒退。
- `paths.js` 和 `openAuthorizedFile` 归 Task 9，Task 10 只扩展 mutation-specific primitives。
- `cache:seal:offline` 负责 Tasks 9/11/12 的离线 fingerprint 刷新；新 Python test 位于 root discovery 覆盖的 `tests/deep_research_artifact_result_test.py`。
- 所有第二至第七轮的 CRITICAL/HIGH 已转化为上述最终契约，并由第八轮三路审核确认关闭。

## 4. 执行环境与实施门

经用户授权，已安装 `/tmp/omagents-pi-bundle-dist/omagents-omagents-pi-0.21.3.tgz` 自包含包，内含当前 Pi、Core 和 Superpowers，不引用工作树。新 RPC 进程 `get_state/get_commands` 成功且 `/ps` 可用，Pi 包 139 项测试通过。`tools.wait_for_jobs` 已完成真实 join；`tool_search` 只索引 deferred 工具，因此 direct/model-only 的 wait_for_jobs 不出现在该索引中，并非未注册。

上述环境变化不构成产品源码修改或 npm 发布。实施使用 `doopai/deepseek-flash`，仍须遵守主计划的逐 Task 测试、审核和验证门；不得提前宣称整体实现完成。
