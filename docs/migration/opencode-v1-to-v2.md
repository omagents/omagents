# Migrating from OpenCode 1.x to OpenCode 2.x

## Status and timeline

- **OpenCode 1.x is frozen upstream.** The last V1 release is `v1.19.6`
  (2026-11-17), and the upstream installer now offers an in-app upgrade to
  OpenCode 2. OpenCode 2 cannot load V1 plugin implementations.
- **OmAgents keeps a dual `{ id, server, setup }` entry point only as a
  compatibility bridge** so existing 1.x installations keep working. No new
  V1-only behavior or tests are added.
- **Removal:** V1 support is removed in the first OmAgents release published on
  or after **2027-05-01**, following the checklist in
  `packages/opencode/src/host-support.js`. This guide is published ahead of that
  release so you can migrate before the bridge disappears.

## Who needs to migrate

You need to migrate if you run OmAgents on OpenCode 1.x. On OpenCode 2.x no
action is required: the same package and Job Board continue to work.

## Migration steps

1. **Upgrade OpenCode to 2.x** using the official OpenCode upgrade path, then
   confirm with `opencode --version`.
2. **Update OmAgents** to the latest release (`npx @omagents/omagents`). The
   installer is the same for both generations; V2 wiring is selected
   automatically by the host.
3. **Move background execution to native `subagent(...)`.** V1 used
   `task(background: true)`; V2 uses the native `subagent` tool, which is always
   background. There is no `background` argument or environment variable on V2.
4. **Review configuration differences:**
   - Skills: V1 materialized a catalog through `config.skills.paths`; V2 renders
     skills through Core with per-skill `ctx.skill.transform`. No manual skill
     directory migration is needed.
   - MCP: V1 entries carried an `enabled` flag; V2 registers through
     `ctx.mcp.transform` with that flag stripped. Your own `mcp.json` entries
     keep precedence.
   - Tool names: V1 flat spellings such as `websearch_search` become Code Mode
     forms such as `tools.websearch.search` on V2. Native tools and
     plugin-registered tools keep their direct names.
5. **Keep your Job Board.** Durable state stays at
   `~/.local/share/opencode/storage/omagents/job-board.json` for both
   generations; it is not migrated or deleted.
6. **Verify after upgrading:** `/ps` and `parallel_status` should list your
   jobs, and a background `subagent` should appear on the Job Board.

## What the removal will delete (on/after 2027-05-01)

- the `server` half of the dual plugin entry point;
- V1 hook wiring in `packages/opencode/src/index.js`;
- the V1 skill materialization cache and its tests;
- V1-only Job Board parts and presenters;
- the OpenCode 1.x row in the support matrix and all five READMEs.

The removal is recorded in `CHANGELOG.md`. V2 features, the durable Board,
scoped artifacts, LSP, and research dispatch are unaffected.

## FAQ

- **Will my running jobs or history be lost?** No. The durable Job Board file
  and profile data are preserved; only V1 plugin code is removed.
- **Can I stay on 1.x after 2027-05-01?** Only by pinning an older OmAgents
  release. New releases after that date will not load on OpenCode 1.x.
- **Do I need to edit my project skills or docs?** No. Rendered skill content
  and the flattened `docs/` paths are produced by Core on both generations;
  existing documents are never migrated or deleted.
