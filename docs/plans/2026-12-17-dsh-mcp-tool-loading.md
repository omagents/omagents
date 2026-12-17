# DSH MCP On-Demand Tool Loading Implementation Plan

**Spec:** `docs/specs/2026-12-17-dsh-mcp-tool-loading-design.md`

## Task 1: Red tests

1. Add a `toDshMcpConfig` test showing `toolLoading: "on-demand"` is preserved for stdio and remote configs and that omission defaults to `eager`.
2. Extend the fake-manager and native-manager registration assertions with the `agentmemory`/`github` on-demand policy and eager policy for small servers.
3. Add a real local stdio handshake test registering with `toolLoading: "on-demand"` that asserts `mcp__<server>__load_tools` registers and the server's `echo` tool does not, then asserts teardown clears the registry.

Run `npm run build --workspace @omagents/omagents-dsh && node packages/dsh/test/run.js mcp` and confirm the new assertions fail.

## Task 2: Implementation

1. In `packages/dsh/src/host/register-mcp.ts`:
   - add the DSH-side `ON_DEMAND_MCP_SERVERS` policy with `agentmemory` and `github`;
   - add optional `toolLoading` to `toDshMcpConfig()` and pass it into both transport configs;
   - preserve `toolLoading` in `toDshMcpEntry()` and the structural `NativeMcpRegistration` type;
   - pass the per-server policy from `registerDshMcp()`.
2. Rebuild DSH artifacts (`dist/host/register-mcp.js` and declarations are committed).

## Task 3: Documentation

1. Update root `AGENTS.md` and `packages/dsh/AGENTS.md` with the DSH `toolLoading` policy and forwarding contract.
2. Update `packages/dsh/README.md` capabilities/integration notes.
3. Update `CHANGELOG.md` under `[Unreleased]`.
4. Check README language-sync tests; no root README wording is expected to change.

## Task 4: Verification and integration

1. `npm run typecheck --workspace @omagents/omagents-dsh`
2. `npm run build --workspace @omagents/omagents-dsh && npm test --workspace @omagents/omagents-dsh`
3. `node --test tests/documentation.test.js`
4. `npm run release:check -- --allow-dirty`
5. Commit on `feat/dsh-mcp-tool-loading`, fast-forward `main`, push, and delete the feature branch.
