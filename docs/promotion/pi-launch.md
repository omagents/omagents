# OmAgents for Pi launch kit

## Positioning

**One-liner:** Run Pi subagents in the background — durable, cancellable, restart-safe. No tmux.

**Who this is for:** Pi users already running long tasks in parallel terminals, and
people who want OmAgents' skills, MCP catalog, and Python tooling without switching to
another harness.

**What it is not:** not a new harness, not a hosted service, and not a replacement for
Pi's native tools. The extension adds a background job layer and the shared OmAgents
catalog; Pi keeps its own skills, MCP, and TUI semantics.

**Lead with:** a real `pi` child process, a Job Board that survives restarts, and
`interrupted` instead of fake success.

**Do not lead with:** "31 skills" alone. Skill packs are crowded; the durable
background lane is the sharper reason to install.

## Assets

| Asset            | Path                                                    | Use                                                 |
| ---------------- | ------------------------------------------------------- | --------------------------------------------------- |
| Cover (1600×900) | `docs/assets/pi/pi-package-cover.png`                   | GitHub/npm README hero, pi.dev gallery (`pi.image`) |
| 30s demo (MP4)   | `docs/assets/pi/pi-demo.mp4`                            | pi.dev gallery (`pi.video`), GitHub release, posts  |
| 30s demo (GIF)   | `docs/assets/pi/pi-demo.gif`                            | Social posts and chat previews                      |
| Video poster     | `docs/assets/pi/pi-demo-poster.png`                     | README video link preview                           |
| Sources          | `docs/assets/pi/cover.html`, `docs/assets/pi/demo.html` | Re-render with `node docs/assets/pi/render.mjs`     |

The demo is a real transcript from Pi 1.10.0 with `glm-flash`: install, a
background subagent running `sleep 25; echo demo complete`, `/ps` while running,
and `/ps` after completion. No staged Job Board data.

## Copy

### X / Bluesky

```text
Pi is a great minimal harness. It just doesn't have a durable background job layer.

OmAgents for Pi adds real `pi` child sessions, a Job Board, `/ps`, cancel, and restart-safe outcomes.

No tmux. One install:
npx @omagents/omagents-pi

https://pi.dev/packages/@omagents/omagents-pi
```

### Pi Discord

Post in the package/showcase channel if one exists (server invite:
`https://discord.com/invite/3cU7Bz4UPx`); otherwise use the general extensions
channel. Disclose that you maintain it, attach the GIF, and lead with the problem:

```text
Hey — I maintain OmAgents, a Pi package for background subagents.

The pitch: `subagent` starts a real `pi` child process and returns a Job Board ID immediately. `/ps` shows the board, `cancel_task` cancels, and restarting Pi marks unfinished jobs `interrupted` instead of pretending they succeeded. It also brings 31 lazy skills, the shared MCP catalog, and a Python base.

Install: npx @omagents/omagents-pi
Package page: https://pi.dev/packages/@omagents/omagents-pi
Repo (MIT): https://github.com/omagents/omagents

I'd love feedback on the Job Board semantics and anything that feels un-Pi-like.
```

### GitHub Release (v0.21.2)

````markdown
## OmAgents for Pi: background subagents without tmux

`@omagents/omagents-pi` now has a focused Pi landing page and a 30-second demo.

- **Real background `pi` children:** `subagent` starts an independent Pi child session and returns a Job Board ID immediately.
- **Durable Job Board:** `/ps`, `parallel_status`, and `cancel_task` read and update `<config-dir>/omagents/job-board.json`.
- **Honest recovery:** restarting Pi marks unfinished jobs `interrupted`; outcomes stay `injected` because Pi has no acknowledgement boundary.
- **Batteries included:** 34 lazy skills (19 OmAgents + 15 pinned Superpowers), the shared MCP catalog, PATH setup, and a nonblocking first-session Python base.
- **New in this release:** Pi gallery cover/video metadata (`pi.image`, `pi.video`), refreshed Pi README, and Pi-specific discovery keywords.

Install:

```bash
npx @omagents/omagents-pi
```

Package page: https://pi.dev/packages/@omagents/omagents-pi

The demo is a real Pi 1.10.0 session, not staged data.
````

### Show HN

Title:

```text
Show HN: OmAgents for Pi – background subagents that survive a restart
```

Body:

```text
I built OmAgents because I kept running long Pi tasks in tmux and losing track of which ones had actually finished. Pi is intentionally minimal, so I added a durable background-job layer as a Pi package rather than a separate harness.

How it works:
- `subagent` spawns a real `pi` child session with its own context and returns a Job Board ID immediately.
- `/ps` is a human view; `parallel_status` is the authoritative read; `cancel_task` sends SIGTERM and escalates to SIGKILL after five seconds.
- Jobs persist to job-board.json. Restarting Pi marks unfinished jobs `interrupted` — it never guesses success or reattaches to a dead process.
- One install also adds 31 skills (16 OmAgents + 15 Superpowers), the shared MCP catalog, PATH setup, and a nonblocking first-session Python base.

It is MIT, open source, and has no telemetry. The demo is a real Pi 1.10.0 session.

Install: `npx @omagents/omagents-pi`
Package page: https://pi.dev/packages/@omagents/omagents-pi
Repo: https://github.com/omagents/omagents

I'd appreciate feedback on the restart/cancellation semantics and the Pi integration.
```

### Reddit / other communities

Only post where self-promotion is allowed and disclose that you maintain the project.
Prefer a problem-first title over a feature list:

```text
Title: I built a durable background-subagent layer for Pi (no tmux)
Body: Start with the tmux pain, show the 30s GIF, list the three honest semantics (real child, durable board, interrupted on restart), then the install command. Ask for feedback on the semantics, not upvotes.
```

Read each community's rules first; several subreddits restrict LLM-written copy and
self-promotion frequency.

### Chinese post (V2EX / 即刻 / 朋友圈)

```text
【开源自荐】给 Pi 加一个不会撒谎的后台 subagent 看板

Pi 很轻，但长任务只能开一堆终端或 tmux。OmAgents for Pi 给 Pi 加了一层持久化后台任务：

- `subagent` 启动真实的 `pi` 子进程，立刻返回 Job Board ID
- `/ps`、`parallel_status`、`cancel_task` 查看/取消任务
- 任务落盘到 `job-board.json`；重启 Pi 后未完成的任务标记为 `interrupted`，不会假装成功
- 一次安装附带 31 个懒加载 skills、MCP 目录、PATH 和 Python 环境

一条命令：`npx @omagents/omagents-pi`
包页：https://pi.dev/packages/@omagents/omagents-pi
仓库（MIT）：https://github.com/omagents/omagents

30 秒演示是真实 Pi 1.10.0 会话录制的，不是预置数据。
```

## Launch checklist

1. **Repository discovery metadata**
   ```bash
   gh repo edit omagents/omagents \
     --description "Agent toolkit for OpenCode, Codex, Pi, and DeepSeek Harness: 31 skills, MCP, durable background subagents" \
     --add-topic pi \
     --add-topic pi-package \
     --add-topic pi-coding-agent \
     --add-topic pi-extension \
     --add-topic subagents \
     --add-topic job-board
   ```
2. **Publish the metadata release** so npm and pi.dev pick up the new description,
   README, `pi.image`, and `pi.video`. Follow the repository release automation
   (`node scripts/set-release-version.js <version>`, full release gate, tag push).
3. **Verify the package pages** after npm propagation:
   - https://www.npmjs.com/package/@omagents/omagents-pi
   - https://pi.dev/packages/@omagents/omagents-pi
   - Confirm the cover/video load and the install command is visible.
4. **Post in this order:** GitHub Release → Pi Discord → X/Bluesky → Chinese
   communities → Show HN/Reddit only if the earlier posts get substantive feedback.
   Do not post the same link to many communities in one day.
5. **Measure:** weekly npm downloads for `@omagents/omagents-pi`, pi.dev package page
   referrals, GitHub traffic referrers, and install-to-first-session issues. Reply to
   every substantive comment before promoting again.

## Guardrails

- Never claim the demo is a raw screen recording; it is a real session transcript
  rendered into a terminal animation. The commands and outputs are from a live Pi run.
- Never claim `acknowledged` outcomes on Pi; the adapter only reaches `injected`.
- Never imply Codex or OpenCode have the Pi-specific `/ps` behavior; keep host claims
  aligned with the root support matrix.
- Do not ask for upvotes, do not use multiple accounts, and disclose maintainership.
