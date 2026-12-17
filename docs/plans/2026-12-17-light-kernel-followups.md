# Light-Kernel Follow-Ups Implementation Plan

Date: 2026-12-17

Source: `docs/specs/2026-12-17-light-kernel-followups-design.md`

## Task 1 — Search Proxy content validation

- [ ] Add failure-first remote-client tests for valid text/image/audio/resource/resource_link
      blocks and malformed variants.
- [ ] Add a router test proving a malformed non-text result falls back to the next provider.
- [ ] Implement a shared `hasValidContentBlocks()` validator in `remote-client.mjs` and use it in
      `validateToolResult()` and `validateBackendResult()`.
- [ ] Run the focused Core Search Proxy suites.
- [ ] Update the Search Proxy spec's deferred Minor to resolved with the test evidence.
- [ ] Add the CHANGELOG entry and commit the slice.

## Task 2 — Resident DSH routing contract

- [ ] Update the deterministic acceptance test to pin the short contract and the absence of the
      full body's verbose sections.
- [ ] Assert that the full `using-superpowers` body is still available through the skill tool.
- [ ] Replace the rendered bootstrap with a static routing contract in `prompt.ts`.
- [ ] Rebuild DSH Host output and run the DSH suite.
- [ ] Update `AGENTS.md`, `packages/dsh/AGENTS.md`, the doctor skill contract, and the CHANGELOG.
- [ ] Commit the slice.

## Task 3 — First-use Python provisioning

- [ ] Rewrite Python tests for startup silence, first-use triggering, single-flight, retry,
      disposal, and fallback behavior.
- [ ] Add a skill-provider test for Python-dependent versus non-Python skill bodies.
- [ ] Implement the `ensure()` controller in `register-python.ts`.
- [ ] Add the `ensurePython` seam to `registerDshSkills()` and wire it in the Host entry.
- [ ] Update Loader lifecycle tests for the lazy contract.
- [ ] Rebuild, run the DSH suite, and update docs/CHANGELOG.
- [ ] Commit the slice.

## Task 4 — Release candidate

- [ ] Fast-forward `main`, push the three slices, and verify a clean worktree.
- [ ] Align all four packages at `0.20.0` with `scripts/set-release-version.js`.
- [ ] Move the `[Unreleased]` changelog entries under `[0.20.0]` with the cumulative summary.
- [ ] Run `npm run release:check` from the clean release commit.
- [ ] Tag `v0.20.0`, push the tag, and verify the OIDC publish workflow and GitHub Release.
- [ ] Report the published versions and any remaining environment cleanup.