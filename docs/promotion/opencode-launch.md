# OmAgents for OpenCode launch kit

## Positioning

**One-liner:** Background subagents you can actually see — one durable Job Board for OpenCode.

**Who this is for:** OpenCode users who dispatch several background tasks and then lose track of
which lane is alive, which finished, and what it returned.

**What it is not:** not a replacement for OpenCode's background execution. V1 keeps
`task(background: true)` and V2 keeps native `subagent(...)`. OmAgents adds the durable record,
`/ps`, `parallel_status`, and honest cancellation around them.

**Lead with:** one Board for native background work, durable state across restarts, and
`interrupted` instead of fake success.

**Do not lead with:** "34 skills" alone. Skill packs are crowded; the visibility layer is the
sharper reason to install.

## Assets

| Asset | Path | Use |
| --- | --- | --- |
| Cover (1600×900) | `docs/assets/opencode/opencode-package-cover.png` | GitHub/npm README hero |
| 40s demo (MP4) | `docs/assets/opencode/opencode-demo.mp4` | GitHub release, posts |
| 40s demo (GIF) | `docs/assets/opencode/opencode-demo.gif` | Social posts and chat previews |
| Video poster | `docs/assets/opencode/opencode-demo-poster.png` | README video link preview |
| Board still | `docs/assets/opencode/opencode-board.png` | Cover source, docs |
| Sources | `capture.mjs`, `render.mjs`, `demo.html`, `cover.html` | Rerun `node docs/assets/opencode/capture.mjs` then `render.mjs` |

The demo is a real OpenCode 2.5.1 TUI screen capture: `tmux` captured every screen with its real
SGR colors while a real model started two background subagents, `/ps` showed them running, and a
second `/ps` showed both completed. No staged Job Board data and no hand-authored animation.

## Copy

### X / Bluesky

```text
OpenCode already runs subagents in the background. It just doesn't show you the whole board.

OmAgents adds the durable Job Board, /ps, parallel_status, and honest cancellation around native execution.

One install: npx @omagents/omagents
```

### GitHub Release (v0.21.2)

````markdown
## OmAgents for OpenCode: background work you can see

`@omagents/omagents` now has a focused package README and a 40-second demo recorded from the real
OpenCode 2.5.1 TUI.

- **Native execution, observed:** V1 keeps `task(background: true)`; V2 keeps native `subagent(...)`
  and reads the real child session ID from the tool result.
- **Durable Job Board:** records persist under the OpenCode data directory, survive a restart, and
  reconcile from authoritative execution state.
- **Honest cancellation:** `cancel_task` admits an interrupt; only host settlement produces
  `cancelled`, `completed`, `failed`, or `interrupted`.
- **Batteries included:** 34 skills (19 OmAgents + 15 pinned Superpowers), the shared MCP catalog,
  and the automatic Search Proxy.
- **New in this release:** package README, package cover, and a real TUI demo.

Install:

```bash
npx @omagents/omagents
```

The demo is a real OpenCode 2.5.1 screen recording, not staged data.
````

### Show HN

Title:

```text
Show HN: OmAgents for OpenCode – a durable Job Board for background subagents
```

Body:

```text
OpenCode already has background tasks and native subagents. What I kept missing was a single answer to "what is still running, what finished, and what did it return?" — especially after a restart.

OmAgents wraps that native execution instead of replacing it:

- V1 keeps task(background: true); V2 keeps subagent(...) and reads the real child session ID.
- Jobs persist to job-board.json and reconcile from authoritative execution state. Missing outcomes become `interrupted`, never success.
- /ps is a human view; parallel_status is the authoritative read; cancel_task is idempotent and waits for host settlement.

One install also adds 34 skills, the shared MCP catalog, and a local Search Proxy that follows Exa -> Keenable -> You.com.

MIT, no telemetry. The 40-second demo is a real tmux capture of the OpenCode 2.5.1 TUI.

Install: npx @omagents/omagents
Repo: https://github.com/omagents/omagents
```

### Reddit / other communities

Post only where self-promotion is allowed and disclose maintainership. Lead with the
"where did my background tasks go?" problem, show the GIF, then the install command. Ask for
feedback on Board semantics and cancellation.

### Chinese post (V2EX / 即刻 / 朋友圈)

```text
【开源自荐】给 OpenCode 的后台 subagent 加一块不会撒谎的看板

OpenCode 本来就能后台跑任务，但任务一多就不知道谁还在跑、谁完成了、结果是什么。OmAgents 在原生执行外面加了一层：

- V1 保留 task(background: true)，V2 保留原生 subagent(...)，只读取真实的子会话 ID
- 任务落盘，重启后按权威执行状态恢复；无法确认的结果标为 interrupted，不会假装成功
- /ps 给人看，parallel_status 是权威读取，cancel_task 等宿主确认后才算取消
- 一次安装附带 34 个 skills、MCP 目录和本地 Search Proxy

一条命令：npx @omagents/omagents
仓库（MIT）：https://github.com/omagents/omagents

40 秒演示是真实 OpenCode 2.5.1 TUI 的 tmux 录屏，不是预置数据。
```

## Launch checklist

1. **Repository discovery metadata**
   ```bash
   gh repo edit omagents/omagents \
     --description "Agent toolkit for OpenCode, Codex, Pi, and DeepSeek Harness: 34 skills, MCP, durable background subagents" \
     --add-topic opencode \
     --add-topic opencode-plugin \
     --add-topic subagents \
     --add-topic job-board
   ```
2. **Publish the metadata release** so npm picks up the README, cover, description, and keywords.
   Follow `node scripts/set-release-version.js <version>`, the full release gate, and tag push.
3. **Verify the package page** after propagation:
   - https://www.npmjs.com/package/@omagents/omagents
   - Confirm the cover loads and `npx @omagents/omagents` is visible.
4. **Post in this order:** GitHub Release → X/Bluesky → Chinese communities → Show HN/Reddit
   only if earlier posts get substantive feedback. Do not post the same link everywhere in one day.
5. **Measure:** weekly npm downloads, GitHub traffic referrers, and install-to-first-session
   issues. Reply to substantive comments before promoting again.

## Guardrails

- The OpenCode demo **is** a real screen recording (`tmux capture-pane -e` frames replayed at
  10 fps). Say so; do not call it a rendering.
- Never claim an acknowledged outcome proves model comprehension or human reading. On released
  OpenCode 2.5.1, acknowledgment is heuristic and best-effort through the idle hook.
- Never imply OpenCode has Pi's configuration-directory Board or Codex's `multi_agent_v1` tools;
  keep host claims aligned with the root support matrix.
- Do not ask for upvotes, do not use multiple accounts, and disclose maintainership.