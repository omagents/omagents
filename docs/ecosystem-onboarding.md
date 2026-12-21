# Ecosystem onboarding evaluation

**Status:** evaluation infrastructure only. This framework does not enable MCP Tasks, register a host, change an adapter, or relax an existing `unsupported` capability. No claim is made here that MCP Tasks is standardized or that any current host has the required durable pre-start barrier or authorization semantics.

`evaluateEcosystemOnboarding()` in `@omagents/core` composes the existing scoped host-manifest registry, tri-state evidence evaluator, and host-capability resolver. It returns an evaluation; its `enabled` field is always `false`. Admission is not activation.

## When MCP Tasks may be evaluated

MCP Tasks, or another new upstream capability, may enter implementation evaluation only after both of these prerequisites have evidence:

1. **Upstream standardization:** a trusted, reviewed evidence provider identifies the exact standardized specification, its version, an HTTPS source, and the SHA-256 of the reviewed source bytes. A roadmap, issue, pull request, draft, experimental SDK, example server, schema fragment, or host release note is not standardization evidence.
2. **Provable durable pre-start barrier:** trusted runtime evidence proves durable admission before native execution starts, exact attempt binding, and crash-unknown reconciliation. A native task method, job ID, eventual result, process handle, or post-start notification is not a pre-start barrier.

Those prerequisites only permit evaluation. Admission additionally requires valid authorization semantics, a valid host manifest, and a complete evidence provider. Every applicable gate must be `supported`; `unknown` and `unsupported` both refuse admission. A candidate-level `standardization` field, a model assertion, an environment variable, or a configuration value is ignored as proof.

The evaluator validates the evidence record and its provenance shape; it does not fetch a specification or independently authenticate an upstream standards process. The adapter-owned provider must be separately reviewed and must bind the digest to the bytes it actually reviewed. Tests use reserved `.invalid` synthetic records and make no real-world standardization claim.

## Gate model

| Gate                        | Host onboarding                                    | New-capability onboarding | Evidence required for `supported`                                                                                                                                                                                                                                                             |
| --------------------------- | -------------------------------------------------- | ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest`                  | Required                                           | Required                  | A schema-valid manifest in an isolated `createHostManifestRegistry([manifest])`, matching the candidate host. Supported operations declare runtime requirements; unsupported operations and unavailable base tools state reasons.                                                             |
| `evidence-provider`         | Required                                           | Required                  | A versioned provider declares every descriptor required by the manifest and applicable gates, then returns a versioned report with the exact candidate identity and an evidence object. Provider exceptions, malformed reports, identity mismatches, and missing declarations stay `unknown`. |
| `upstream-standardization`  | Not applicable when no new capability is requested | Required                  | A trusted provider supplies `status: "standardized"`, specification name and version, HTTPS source, and lowercase SHA-256 source digest. Draft, experimental, and explicitly unstandardized inputs are `unsupported`; absent or incomplete proof is `unknown`.                                |
| `durable-pre-start-barrier` | Not applicable when no new capability is requested | Required                  | All barrier descriptors below are satisfied by concrete runtime evidence. Missing evidence is `unknown`; explicit refutation is `unsupported`.                                                                                                                                                |
| `authorization-semantics`   | Not applicable when no new capability is requested | Required                  | All authorization descriptors below are satisfied by concrete runtime evidence. Missing evidence is `unknown`; explicit refutation is `unsupported`.                                                                                                                                          |

For a host-only candidate, `not-applicable` does not assert standardization, barrier, or authorization proof. It records only that the candidate did not request a new capability. Host admission therefore cannot enable an operation whose own manifest requirements remain unproven.

### Durable pre-start barrier evidence

The fixed requirement set is exported as `DURABLE_PRE_START_BARRIER_REQUIREMENTS`:

| Descriptor                     | Required proof                                                                                                                                                                           |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `barrier:durable-admission`    | Admission is durably recorded before native start. A later observation cannot substitute for the barrier.                                                                                |
| `barrier:attempt-binding`      | The admission is bound to the exact immutable action, attempt generation, host identity, and request identity. Replay returns the recorded attempt; conflicts are rejected before start. |
| `barrier:crash-reconciliation` | A crash with unknown native effects stays `unknown` and requires reconciliation. No exactly-once or successful-start claim is inferred.                                                  |
| `ownership:owned`              | This runtime is the proven profile writer.                                                                                                                                               |
| `board:durable`                | The scoped Board is durable, not inline or unsupported.                                                                                                                                  |
| `board:writable`               | The durable Board is writable by this owner.                                                                                                                                             |

The evidence comes from the existing composable evidence fabric. The new `barrier` scope is host-neutral and may also be referenced by manifest operation requirements; it is not a second admission state machine.

### Authorization semantics evidence

The fixed requirement set is exported as `AUTHORIZATION_SEMANTICS_REQUIREMENTS`:

| Descriptor                        | Required proof                                                                                                                                            |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `authorization:principal-binding` | The principal is derived from the real host invocation or session, never from request text, a model assertion, or a caller-selected environment value.    |
| `authorization:scope-enforcement` | Every operation is authorized against its exact profile/session/job scope; missing and out-of-scope resources cannot become visible through the new path. |
| `authorization:action-binding`    | Permission is bound to the exact action and attempt rather than to a generic task name or an eventual result.                                             |
| `authorization:denial-semantics`  | Denied, unknown, malformed, and unproven authorization fails closed without a pathname, self-attestation, or compatibility fallback.                      |

The host-neutral `authorization` evidence scope uses the same `evaluateEvidence()` path as trust, ownership, Board, OS, hook, activation, and LSP evidence. It does not replace `InvocationContext`, `authorizeJob`, trusted result writers, or host-specific authorization adapters.

## Onboard a host or platform without a Core logic change

A host adapter supplies two reviewed artifacts: a manifest and an evidence provider. The evaluator needs no host-named branch and does not mutate `DEFAULT_HOST_MANIFEST_REGISTRY`.

### 1. Supply a complete manifest

Follow `packages/core/test/fixtures/reference-host/manifest.js`:

- Declare identity, host-version support, Board metadata, lifecycle events, base-tool ownership, naming, policy, and literal skill mappings.
- For every operation with `host: true`, declare `requirements` using manifest-compatible descriptors. For every `host: false` operation and every unavailable base tool, state the limitation.
- Use `createHostManifestRegistry([manifest])` to create a scoped registry. Do not add the host to Core's default tables.
- Keep the adapter thin: transport, lifecycle wiring, and trusted observation only. Manifest data does not itself prove runtime support.

### 2. Supply an evidence provider

The provider contract is versioned independently with `ECOSYSTEM_EVIDENCE_PROVIDER_SCHEMA_VERSION`:

```js
const evidenceProvider = {
  schemaVersion: 1,
  provides: {
    standardization: false,
    descriptors: [
      "hook:reference.interrupt",
      "activation:tools",
      "lsp:engine",
      "ownership:owned",
      "board:durable",
      "board:artifacts",
    ],
  },
  async collect(candidate) {
    // Adapter-owned observation of the real host. This schematic function is
    // not an evidence shortcut and must never trust candidate/model claims.
    const observed = await observeRealHost(candidate)
    return {
      schemaVersion: 1,
      candidate,
      hostVersion: observed.version,
      evidence: observed.evidence,
    }
  },
}
```

`provides.descriptors` is a completeness declaration, not a claim that every value is `true`. A provider can completely implement an evidence channel and still observe it as missing (`unknown`) or refuted (`false`/`unsupported`). For a capability candidate, the provider must also declare `standardization: true` and return the reviewed standardization record.

A new platform follows the same path. It supplies manifest requirements and observations for its real OS or secure-I/O primitives. If equivalent proof is unavailable, the corresponding value remains absent or false and the operation remains `unknown` or `unsupported`; no Core fallback is added.

### 3. Evaluate, then preserve fail-closed activation

```js
const evaluation = await evaluateEcosystemOnboarding({
  kind: "host",
  id: manifest.host,
  manifest,
  evidenceProvider,
})
```

- `evaluation.admitted === true` means the applicable evaluation gates passed. It does not register the host or activate tools.
- `evaluation.hostCapabilities` is the ordinary resolved capability projection. Existing callers still use `assertCapability()` before relying on an operation; it refuses both `unknown` and `unsupported`.
- `evaluation.enabled` is always `false`. Adapter registration, tool exposure, secure mutation, trusted dispatch, and all other activation remain separate existing host decisions.
- The evaluator returns static reasons and the normal sanitized capability projection, not raw provider errors, source URLs, environment values, or private evidence.

If a genuinely new evidence semantic cannot be represented honestly by the existing scopes, leave it unproven and review a contract extension separately. Do not rename a weaker observation to fit a descriptor.

## Demonstrated refusal and acceptance

`packages/core/test/ecosystem-onboarding.test.js` pins the boundary:

- **MCP Tasks refused:** without provider-backed standardization evidence, `upstream-standardization` is `unknown`, `admitted` is `false`, and candidate-level claims do not change the result.
- **No durable barrier:** with the other capability evidence present, missing barrier evidence leaves `durable-pre-start-barrier` `unknown` and refuses admission.
- **No authorization:** missing authorization evidence leaves `authorization-semantics` `unknown`; explicit refutation makes it `unsupported`. Both refuse admission even when barrier evidence is present.
- **Incomplete provider:** omitting one required descriptor makes `evidence-provider` `unknown` and refuses admission even if a runtime value happens to be present.
- **Synthetic host accepted without activation:** the existing reference-host manifest plus its provider passes the manifest/provider gates. The three capability-only gates are `not-applicable`; cancellation is supported by its own evidence, LSP remains `unknown` when activation/engine evidence is absent, `assertCapability()` still refuses LSP, the default registry is unchanged, and `enabled` remains `false`.
- **Malformed input refused:** an invalid manifest is rejected before provider invocation; provider exceptions and identity mismatches stay `unknown` without leaking raw error details.

These are synthetic unit-test observations, not proof about MCP Tasks, a shipping host, or a real upstream specification. No capability is enabled by the tests or this guide.
