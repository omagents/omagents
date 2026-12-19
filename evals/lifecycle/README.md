# Lifecycle evaluation

Offline, deterministic evidence for OmAgents lifecycle behavior. The runner
executes versioned samples against the real Core Job Board, the real Pi Board
adapter, and the real bounded Pi child runner with a deterministic supervisor
stand-in. It never calls a model, spawns a provider request, downloads a
package, or otherwise touches the network.

## Usage

```bash
# Default: the core suite (the only suite that is active before its owning
# LSP implementation exists).
npm run test:eval

# Equivalent direct invocation.
node evals/lifecycle/runner.js --suite core --output .omagents/lifecycle-eval/run

# Focus one sample (repeatable / comma separated).
node evals/lifecycle/runner.js --case runner-output-overflow

# Run only samples applicable to one host. Non-applicable samples are reported
# as `skipped` and are never counted as passes.
node evals/lifecycle/runner.js --host pi

# Final release gate: every suite must be proven.
npm run test:eval -- --suite all
```

`--suite` accepts `core`, `lsp-navigation`, `lsp-recovery`, or `all`. Exit code
`0` means every selected sample passed, `1` means the overall outcome is
`failed`, `unproven`, or `not-proven` (zero executed samples), and `2` means the
invocation itself is invalid.

An explicitly requested case must belong to the selected suite; an out-of-suite
`--case` is rejected. A selection that contains no cases is rejected. A host
filter can only skip samples whose suite is implemented, so it can never turn an
unavailable suite into a successful all-skipped run.

## Suite activation

A suite runs only when its owning implementation is present:

| Suite            | Owning implementation                                                            |
| ---------------- | -------------------------------------------------------------------------------- |
| `core`           | Core Board, Pi Board adapter, bounded Pi child runner                            |
| `lsp-navigation` | `packages/core/src/lsp/{engine,documents}.js` and the LSP request/result schemas |
| `lsp-recovery`   | `packages/core/src/lsp/{edits,transactions}.js` and the LSP transaction schema   |

Until that code exists, every sample in the suite is `unproven` with
`OWNING_IMPLEMENTATION_MISSING`. An implemented suite whose sample scenario has
no handler is also `unproven` with `SCENARIO_NOT_IMPLEMENTED`. Neither ever
passes or implies a gain.

## Outputs

Each run writes `summary.json` plus, for every sample:

```
<output>/<host>/<case-id>/trace.jsonl    ordered semantic trace events
<output>/<host>/<case-id>/metrics.json   wall/model/tool-union time, tokens,
                                         cost, RSS, storage bytes, recovery and
                                         failure classes
<output>/<host>/<case-id>/validity.json  pass/fail/unproven/skipped, passAt1,
                                         output equivalence, reasons
```

`passAt1` is the first-attempt verdict (the runner never retries a sample), and
`outputEquivalent` compares the sample output with the declared canonical
expectation. The output documents are validated against `schema.json` before
they are written.

`summary.json` carries an explicit `outcome` (`passed`/`failed`/`unproven`/
`not-proven`). `executed` counts samples that ran a scenario (pass + fail), and
`applicable` adds unproven samples; skipped samples are excluded. `not-proven`
means zero samples executed and can never be read as a pass.

RSS metrics keep the case-local `before` and `after` values and expose the Node
process-lifetime high-water mark as `processLifetimePeak`. That field is not a
per-case peak and must not be compared across cases. Skipped and unproven
records report the same real process high-water mark; only their before/after
values stay case-local.

## Corpus

`cases.json` is versioned and validated against `schema.json`. The core suite
covers startup, settlement, cancellation, reaping, restart, watch projection,
bounded output overflow, future-snapshot schema rejection, authorization
violations, and recorded cache evidence. `lsp-navigation` and `lsp-recovery`
carry their own samples so activation is suite-scoped.

## Cache evidence

`cache-evidence.json` is a **recording**, not a provider run. The validator
requires a pinned model id and version, verified token equivalence, an
interleaved control order, real cache read and write counters on every measured
run, and recorded TTFT, total latency, and cost. Validation never claims a
measured improvement; the provider harness owns that claim. The real provider
cache command stays outside this runner.

## Offline seal and preparation

`npm run test:packed` and `npm run test:browser` verify existing local resources;
they never seed or install. Preparation is explicit:

```bash
npm run cache:seed           # only command allowed to fetch registry packages
npm run cache:seal:offline   # recompute evidence fingerprints and verify (no network)
npm run browser:install      # only command allowed to install Chromium
```

The seal covers the lockfile, the source fingerprint (all release/verification
gate entry points plus schemas and evals), the schema fingerprint, the eval
fingerprint, and the **union** of the production and test-only dependency
closures with resolved URLs and integrity. Verification reports separate
production/test counts and checks every entry in both classes. Seeding
explicitly fetches both classes. `cache:seal:offline` rewrites only the evidence
fingerprints when the lockfile and both closures are unchanged; a changed
closure or lockfile requires `cache:seed`. A missing seal, a changed
fingerprint/closure, or a missing/integrity-mismatched cache entry fails fast
with the exact remediation command.
