# Architecture governance

The architecture-governance fitness functions are a standing regression gate for
the forward architecture. They preserve the contracts and evidence introduced in
Phases 0–2; they are not a one-time migration checklist.

## Running the gate

```sh
node --test tests/architecture-governance.test.js
npm test
npm run format:check
```

`tests/architecture-governance.test.js` is the discoverable entry point and is
included by the root `tests/*.test.js` glob in `npm test`. `npm test` also runs
the workspace suites listed below. `scripts/check-release.js` runs `npm test`
after `format:check` and the DSH build, so `npm run release:check` exercises the
same fitness functions before lifecycle evaluation, packing, packed installs,
and browser verification. A release cannot bypass this suite without failing
the release-integrity evidence check.

Each fitness function has a current-tree assertion and a violation meta-test.
The meta-test supplies a violated fixture and requires the same audit to report
the violation.

## 1. Contract differential

- **Invariant:** the shipped schema and runtime validator agree on valid and
  invalid samples, including error codes and validation precedence.
- **Enforcing tests:** `tests/architecture-governance.test.js` compiles the LSP
  schema with AJV and compares representative samples with
  `validateLspRequest`. `packages/core/test/lsp-request-schema.test.js` supplies
  the complete per-action corpus. `packages/core/test/lsp-request-contract.test.js`
  pins schema derivation, runtime hardening, and error precedence.
- **Violation proof:** the governance meta-test opens a closed schema branch
  while leaving the runtime validator unchanged; the differential reports the
  drift.
- **Gate:** root and Core `npm test`; release gate.

## 2. Engineering coverage

- **Invariant:** every workspace's authored sources and gated configuration are
  inside matching format/static-check globs; a new host cannot escape by
  omitting a source-root declaration.
- **Enforcing tests:** `tests/format-coverage.test.js` and the governance suite
  use the shared collectors in `tests/architecture-governance-helpers.js`.
  Coverage includes DSH source/test/bin/config and excludes generated `dist`.
- **Violation proof:** the meta-test places a future host source outside the
  covered set and requires `missingFromGate` to return it.
- **Gate:** `npm test`; `format:check` checks the resulting globs; the release
  gate runs both.

## 3. Surface budget

- **Invariant:** public exports, publish allowlists, package surface manifests,
  and the locked production dependency closure do not change without review.
- **Enforcing test:** the governance suite compares
  `tests/architecture-governance-baseline.js` with a TypeScript-AST inventory of
  Core/OpenCode/Codex/DSH/Pi entry-point exports, package
  `main`/`types`/`exports`/`bin`/`files`/dependency declarations, and the locked
  production closure. Existing package-asset tests continue to check shipped
  content.
- **Violation proof:** the meta-test adds a Core export, a Pi publish-allowlist
  entry, and a production-closure package; all three are reported.
- **Gate:** root `npm test`; release gate. The governance files are
  source-fingerprinted by `scripts/pack-all.js`.

## 4. Complexity budget

- **Invariant:** named security-sensitive hotspots do not exceed their reviewed
  cyclomatic-complexity ceilings. Decreases are allowed; increases require
  simplification or an explicit architecture review. New named hotspots need a
  measurement and a validation-table or state-machine design.
- **Enforcing test:** the governance suite measures `validateLspRequest`,
  OpenCode `routeV2Event`, and JobBoard `#prepareLaunch` with the TypeScript AST.
  Their initial ceilings in `tests/architecture-governance-baseline.js` are
  respectively **6**, **13**, and **15**. The metric starts at 1 and counts
  conditionals, ternaries, loops, `case`, `catch`, logical AND/OR, and nullish
  coalescing. Nested functions are measured separately rather than charging
  their decisions to the parent.
- **Violation proof:** a fixture with a known decision count pins the metric;
  the meta-test then increments one measured hotspot and requires an
  `increased` ratchet violation.
- **Gate:** root `npm test`; release gate. The baseline and measurement are
  source-fingerprinted.

## 5. Cache invariants

- **Invariant:** Board notes stay at the request tail, earlier provider-visible
  bytes remain stable, and resident text is marker-idempotent.
- **Enforcing tests:** the governance suite exercises the real Pi `insertNote`,
  `injectContract`, and `appendPolicyToSystemPrompt`.
  `packages/pi/test/contract.test.js`, `packages/pi/test/extension.test.js`,
  `tests/opencode-recovery.test.js`, `tests/plugin-v2.test.js`, and
  `packages/dsh/test/context.test.ts` pin host-specific placement and prefix
  evidence.
- **Violation proof:** the meta-test inserts a Board note at the head and
  duplicates the contract and policy markers; placement, prefix, and both
  idempotence checks fail.
- **Gate:** root, Pi, and DSH `npm test`; release gate.

## 6. Release integrity

- **Invariant:** release lease, concurrency, staged writes and rollback,
  fingerprints, tarball hashes, sequential registry confirmation, and resume
  behavior all have behavioral and fault-injection evidence.
- **Enforcing tests:** `tests/release-workflow.test.js` fault-injects held and
  concurrent leases, staged-replacement failure, stale/missing offline-seal
  evidence, registry delay/failure, sequential Core confirmation, resume skips,
  and tag concurrency. It also checks source fingerprints, reproducible-dist
  hashes, and pack-manifest tarball readback. The governance suite requires
  this evidence and executes the complete release-workflow suite.
- **Violation proof:** existing tests demonstrate refusal and rollback on
  injected failures. The added pack-manifest test accepts intact bytes, then
  rejects tampered bytes and a missing tarball. The governance meta-test removes
  tarball evidence and enables unsafe concurrency; both omissions fail.
- **Gate:** root `npm test`; `npm run test:reproducible-dist`, offline seal,
  pack, and packed-install gates retain their separate roles; full release gate.

## 7. Supply-chain visibility

- **Invariant:** every direct workspace production dependency and
  host-provided peer dependency resolves to a lockfile version and explicit
  advisory state. Every runtime `npx` launch has an exact direct version or an
  owner-and-rationale risk-acceptance record.
- **Enforcing tests:** the governance suite resolves the inventory and compares
  it with `tests/architecture-governance-baseline.js`.
  `packages/core/test/mcp.test.js` pins the three direct MCP versions.
  `scripts/packed-harness.js`, `scripts/reproducible-dist.js`, and
  `docs/supply-chain.md` retain offline, hash, reproducibility, and non-claim
  evidence.
- **Violation proof:** the meta-test removes the Superpowers advisory record
  and makes an `npx` package float without risk acceptance; both are reported.
- **Gate:** root `npm test`; release gate. Offline seal and packed verification
  remain separate offline gates.

## 8. Evidence completeness

- **Invariant:** every enabled capability declaration has runtime evidence
  requirements, and `unknown`/`unproven` never enters a usable path.
- **Enforcing tests:** the governance suite checks every enabled host-manifest
  operation for nonempty requirements and proves a reference-host `cancel`
  remains `unknown` and is refused without evidence.
  `packages/core/test/host-manifest.test.js`,
  `packages/core/test/capabilities.test.js`, and
  `packages/core/test/host-evidence-probe.test.js` cover the complete tri-state
  evaluator, manifest registry, and host evidence channels.
- **Violation proof:** the meta-test deletes a manifest operation's requirements
  and requires `ERR_HOST_MANIFEST_INVALID`; the current-tree assertion also
  proves `assertCapability` throws for `unknown`.
- **Gate:** root and Core `npm test`; release gate.

## Reviewed baselines and advisory scope

`tests/architecture-governance-baseline.js` is deliberately explicit data, not a
self-updating snapshot. A surface or dependency change must be reviewed and the
baseline edited in the same change. Complexity ceilings may move down as part of
normal cleanup; moving one upward requires an explicit architecture rationale.
The three governance files are included in `EVIDENCE_FINGERPRINT_ENTRIES`, so a
release seal cannot silently retain an older governance definition.

Advisory records have four scoped states:

- `internal`: the dependency is this workspace and is governed by source and
  release fingerprints, not presented as an external advisory result;
- `no-direct-advisory`: the recorded `npm audit --omit=dev --json` observation
  reported no advisory for that direct locked package;
- `affected`: the record lists the observed advisory identifiers;
- `not-inventoried`: the record explicitly says why the package/closure is
  outside the repository lockfile audit. This is visibility, not a safety claim.

The current record marks `@deepseek-ai/dsh-mcp-client@0.3.0-rc.3` as affected by
`GHSA-6prh-2h8m-c8cw` through its locked MCP client dependency. It also marks
the host-provided `@earendil-works/pi-coding-agent@1.10.0` peer as affected by
`GHSA-3924-r96c-gp9w` and `GHSA-rfgr-cjwv-66j6` through its locked minimatch
and semver dependencies. The three exact `npx` tools are `not-inventoried`:
their direct versions are pinned, but their transitive closures are outside the
repository lockfile audit. There are
currently no unpinned runtime `npx` entries and no risk-acceptance records.
These limitations are gate-visible and must not be paraphrased as an SBOM, an
advisory-free release, or a transitive vulnerability clearance.
