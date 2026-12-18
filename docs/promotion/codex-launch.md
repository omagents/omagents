# OmAgents for Codex launch kit

## Positioning

**One-liner:** 31 skills and the MCP catalog that fit inside Codex's context budget — installed in
one command.

**Who this is for:** Codex users who want the shared OmAgents toolbox without giving up Codex's own
multi-agent execution, and who have hit the skills catalog budget.

**What it is not:** not a new agent loop and not a subagent runtime. Codex keeps `spawn_agent`,
`send_input`, `resume_agent`, `close_agent`, and `wait_agent`. OmAgents installs skills, MCP, and
the Search Proxy.

**Lead with:** the skills catalog budget fix, the one-command MCP install, and native subagents
left untouched.

**Do not lead with:** "31 skills" as a raw count. The sharper story is that they remain visible
instead of being truncated away.

## Assets

| Asset | Path | Use |
| --- | --- | --- |
| Cover (1600×900) | `docs/assets/codex/codex-package-cover.png` | GitHub/npm README hero |
| 30s demo (MP4) | `docs/assets/codex/codex-demo.mp4` | GitHub release, posts |
| 30s demo (GIF) | `docs/assets/codex/codex-demo.gif` | Social posts and chat previews |
| Video poster | `docs/assets/codex/codex-demo-poster.png` | README video link preview |
| Result still | `docs/assets/codex/codex-result.png` | Cover source, docs |
| Sources | `capture.mjs`, `render.mjs`, `demo.html`, `cover.html` | Rerun `node docs/assets/codex/capture.mjs` then `render.mjs` |

The demo is a real Codex 0.178.0 TUI screen capture: one prompt asks Codex to spawn two background
subagents with its native multi-agent tools, both run `sleep 15; echo lane finished` in their own
lane, the parent waits once, and both real outputs return in the same session. No staged output and
no hand-authored animation.

## Copy

### X / Bluesky

```text
Codex's multi-agent tools are good. The toolbox around them is the gap.

OmAgents for Codex installs 31 skills, the shared MCP catalog, and the Search Proxy — and raises the skills catalog budget so names don't silently disappear.

One install: npx @omagents/omagents-codex
```

### GitHub Release (v0.21.2)

````markdown
## OmAgents for Codex: the toolbox, without a second agent loop

`@omagents/omagents-codex` now has a focused package README and a 30-second demo recorded from the
real Codex 0.178.0 TUI.

- **Native subagents untouched:** `spawn_agent`, `send_input`, `resume_agent`, `close_agent`, and
  `wait_agent` stay Codex's own. OmAgents adds no dispatcher and no parallel engine.
- **Skills stay visible:** the installer writes the documented `skills.max_context_tokens = 10000`
  only when unset, because 31 skill rows can exceed the default 2% catalog budget.
- **One-command MCP:** Context7, codegraph, agentmemory, GitHub (or grep.app without a token), and
  the copied local Search Proxy, with credential indirection instead of serialized secrets.
- **Install-time snapshot:** provider and credential settings are captured when the installer runs;
  rerun it after changing a key, then restart Codex.
- **New in this release:** package README, package cover, and a real TUI demo.

Install:

```bash
npx @omagents/omagents-codex
```

The demo is a real Codex 0.178.0 screen recording, not staged data.
````

### Show HN

Title:

```text
Show HN: OmAgents for Codex – 31 skills and MCP without replacing native subagents
```

Body:

```text
Codex's multi-agent tools are already good, so I didn't want another dispatcher. The gap I kept hitting was the toolbox: a large skill catalog that silently gets truncated, MCP servers that need per-project setup, and search that depends on one provider.

OmAgents installs as a real Codex plugin:

- 31 skills rendered for Codex, plus the documented skills catalog budget (10000) when you haven't set one — otherwise whole skills can disappear from the model's list.
- Context7, codegraph, agentmemory, GitHub (or grep.app), and a local Search Proxy copied into the plugin cache.
- Codex's spawn_agent / send_input / resume_agent / close_agent / wait_agent stay native. No second runtime.
- Credentials are an install-time snapshot, so rerunning the installer is the update path.

MIT, no telemetry. The demo is a real tmux capture of Codex 0.178.0 spawning two native subagents from one prompt.

Install: npx @omagents/omagents-codex
Repo: https://github.com/omagents/omagents
```

### Reddit / other communities

Post only where self-promotion is allowed and disclose maintainership. Lead with the "skills
silently disappear" problem, show the GIF, then the install command. Ask for feedback on the
catalog-budget default and the install-time credential snapshot.

### Chinese post (V2EX / 即刻 / 朋友圈)

```text
【开源自荐】给 Codex 补齐技能和 MCP，但不碰它原生的多 agent

Codex 的多 agent 工具已经很好，我不想再塞一个调度器。真正缺的是外围工具箱：技能多了会被静默截断、MCP 要逐个配、搜索还绑死一个 provider。

OmAgents 作为一个真正的 Codex 插件安装：

- 31 个按 Codex schema 渲染的 skills；未设置时写入官方上限 skills.max_context_tokens = 10000，避免技能从模型列表里消失
- Context7、codegraph、agentmemory、GitHub（无 token 时用 grep.app），以及复制进插件缓存的本地 Search Proxy
- spawn_agent / send_input / resume_agent / close_agent / wait_agent 全部保持原生，没有第二套运行时
- 凭据在安装时快照，改 key 后重跑安装器再重启

一条命令：npx @omagents/omagents-codex
仓库（MIT）：https://github.com/omagents/omagents

30 秒演示是真实 Codex 0.178.0 TUI 的 tmux 录屏，不是预置数据。
```

## Launch checklist

1. **Repository discovery metadata**
   ```bash
   gh repo edit omagents/omagents \
     --description "Agent toolkit for OpenCode, Codex, Pi, and DeepSeek Harness: 31 skills, MCP, durable background subagents" \
     --add-topic codex \
     --add-topic codex-cli \
     --add-topic subagents
   ```
2. **Publish the metadata release** so npm picks up the README, cover, description, and keywords.
   Follow `node scripts/set-release-version.js <version>`, the full release gate, and tag push.
3. **Verify the package page** after propagation:
   - https://www.npmjs.com/package/@omagents/omagents-codex
   - Confirm the cover loads and `npx @omagents/omagents-codex` is visible.
4. **Post in this order:** GitHub Release → X/Bluesky → Chinese communities → Show HN/Reddit
   only if earlier posts get substantive feedback. Do not post the same link everywhere in one day.
5. **Measure:** weekly npm downloads, GitHub traffic referrers, and installer issues. Reply to
   substantive comments before promoting again.

## Guardrails

- The Codex demo **is** a real screen recording (`tmux capture-pane -e` frames replayed at 10 fps).
  Say so; do not call it a rendering.
- Never claim OmAgents provides Codex background jobs, `/ps`, or a Job Board. Codex keeps its own
  multi-agent lifecycle; only native subagents apply.
- Never imply the installer edits unrelated plugins or deletes existing MCP entries. It does not.
- Do not ask for upvotes, do not use multiple accounts, and disclose maintainership.