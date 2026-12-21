# Supply-chain provenance

OmAgents uses several small, checkable records rather than one claim of a fully reproducible or fully inventoried release. Together they bind fingerprinted source and locked resources to the five packed artifacts and then to the authorized publication path. Each record has a defined scope; in particular, the current evidence is **not** a transitive SBOM for tools launched later through `npx`.

## Source and lockfile fingerprints

`scripts/pack-all.js` computes `sourceSha256` over the declared package-content allowlist for all five workspaces, the release/evaluation evidence entry points, and `package-lock.json`. Paths and file bytes are traversed in sorted order. The evidence list includes the pack, offline-clean-room, release, browser, lifecycle, and reproducible-dist verifiers, so changing one of those gates invalidates the fingerprint.

The lockfile also has its own `lockfileSha256`. Derived DSH `dist` files are deliberately excluded from `sourceSha256`: they are rebuilt by the DSH `prepack` lifecycle, and TypeScript output has previously shown filesystem-enumeration-sensitive bytes across checkouts. Excluding `dist` prevents a rebuild from making the source seal depend on whoever built last; it does not leave packed build output unhashed because each resulting tarball is hashed separately.

A matching source fingerprint shows that the fingerprinted source and evidence inputs are the inputs recorded by the pack manifest. It is not a hash of every repository file: documentation, tests outside the declared evidence entries, workflow YAML, and derived `dist` are not implicitly covered unless named by the allowlist.

## Offline cache seal

`scripts/packed-harness.js` builds and verifies the version-2 offline seal in `.omagents/release-artifacts/offline-npm-cache/omagents-seed.json`. The seal records:

- the raw lockfile hash and the source, schema, and evaluation fingerprints;
- the locked production dependency closure needed by the packed hosts and the DSH host runtime;
- the separate locked test-fixture closure; and
- each dependency's exact `name@version`, resolved tarball URL, and integrity value when the lockfile supplies them.

Verification recomputes the expected fingerprints and dependency lists, then checks the npm cache index for the corresponding integrity or resolved URL. A stale seal or missing entry fails closed. `npm run cache:seal:offline` performs no network access and cannot accommodate a changed dependency closure; only the explicit `npm run cache:seed` preparation command may fetch new resources. Packed verification installs with `npm ci --offline --ignore-scripts` in isolated temporary homes instead of silently falling back to a registry.

This ties the offline installation to locked bytes. It does not assert that a dependency is safe, and it is not a general-purpose SBOM for every tool a user may invoke after installation.

## Pack manifest and tarball hashes

`npm run pack:all` packs the aligned Core, OpenCode, Codex, DSH, and Pi workspaces and writes `.omagents/release-artifacts/pack-manifest.json`. For each of the five tarballs, the manifest records its package identity, aligned version, filename, file list, npm integrity value, and SHA-256 of the actual `.tgz` bytes. `readPackManifest()` reads every tarball back and rejects a missing file or changed checksum. Release inspection additionally checks the manifest version, source fingerprint, lockfile fingerprint, package order, and package identities.

The DSH tarball SHA-256 therefore covers the Host declarations/JavaScript and Client bundle/source map that were actually packed, including any checkout-sensitive `dist` variation. The manifest's timestamp and the possibility of byte-unstable build output mean this is an integrity and provenance record for one inspected pack, not a promise that independently packed tarballs will always be identical.

## Exact runtime `npx` pins

The runtime MCP catalog pins all three direct npm-launched tools:

| Tool         | Authoritative location                     | Exact launch specification      |
| ------------ | ------------------------------------------ | ------------------------------- |
| Agent Memory | `packages/core/mcp-servers/base.json`      | `@agentmemory/mcp@0.9.38`       |
| Codegraph    | `packages/core/mcp-servers/base.json`      | `@colbymchenry/codegraph@1.6.7` |
| Context7     | `packages/core/src/mcp/resolve-servers.js` | `@upstash/context7-mcp@4.9.15`  |

These pins prevent the direct tool version from silently floating to `latest`. Updates remain explicit Core maintenance changes with handshake and offline-gate evidence. A direct exact pin does not freeze the tool's complete transitive dependency graph: npm still resolves that graph when `npx` installs the tool unless a separate lock/integrity mechanism is supplied.

## Reproducible-dist verification

Run:

```sh
npm run test:reproducible-dist
```

`scripts/reproducible-dist.js` creates two independent temporary source copies, excluding existing DSH `dist`. Each copy receives the DSH build configuration and source plus the Core workspace source; the copied workspace resolves `@omagents/core` to its own copy. The already-installed dependency directories are linked into the copies rather than downloaded or reinstalled. Each copy runs the official `npm run build --workspace @omagents/omagents-dsh`, which executes both `tsc` for the Host/Client modules and declarations and `tsdown` for the browser Client bundle and source map.

The verifier recursively hashes every regular file beneath each temporary `dist` with SHA-256 and reports every relative artifact path as `stable`, `unstable`, `only-in-first`, or `only-in-second`, with both hashes whenever present. It also emits deterministic path/hash tree digests, deletes both temporary copies, and checks that the checkout's DSH source and tracked `dist` hashes are unchanged. Build failures or checkout mutation fail the command. Different build bytes are reported as `reproducible: false`; they are never normalized away or described as stable.

Recorded run on Linux x64 with Node `v26.15.0` at `2026-12-21T01:45:31.317Z`:

- source fingerprint: `7d3b956f14e57e10fb86cdd0f1f52b2bcaed0867c060e5c6290fa6fa14f40d24`;
- each build emitted 56 artifacts;
- **56 stable, 0 unstable, 0 only in either build**;
- first and second artifact-tree SHA-256: `075d96d998658f5712ed134f25bb97d7e16efc935cccc870d61bf84da3632661`;
- DSH source input tree before/after: `3c59d4542661f9ca5b489afb2fab2272e6faaade6c6d488e09619479c9e1ebfe`;
- tracked `dist` tree before/after: `cef822e04b2701356fc9904bbab931e6e2c7dc0be5c75fb71f5bef4afca4e6eb`.

Thus this measured pair was byte-identical. This is evidence for those two builds on that host, not a universal cross-checkout, cross-filesystem, or cross-platform reproducibility guarantee. Previously observed TypeScript ordering variation remains possible, so release provenance continues to rely on the pack manifest's hash of the tarball bytes that were actually inspected rather than forcing a broader reproducibility claim.

## OIDC tag publication is the default path

`.github/workflows/publish.yml` is the default release path. Pushing an explicitly authorized `v*` tag starts the Ubuntu workflow, which uses Node `24.22.3`, prepares the offline resources and pinned browser, and runs `node scripts/publish-all.js --execute`. That command reruns the complete clean release gate before any registry access, publishes Core followed by the four hosts, and confirms each exact registry version. The workflow then creates the GitHub Release idempotently.

npm authentication uses GitHub OIDC Trusted Publishing through `id-token: write`; the workflow has no placeholder `NODE_AUTH_TOKEN` and no long-lived npm token configuration. Its concurrency group is tag-specific and does not cancel an in-flight publication.

Local `node scripts/publish-all.js` remains a side-effect-free plan: it prints the aligned release version and publication order without running checks, contacting the registry, or publishing. `--execute` enables the real clean gate and publication path only after explicit human authorization. The flag is a mechanism, not evidence of that authorization; ordinary releases use the authorized tag workflow above.

## Out of scope and non-claims

The current supply-chain evidence does not provide:

- a transitive SBOM, complete version/integrity inventory, or advisory closure for the dependencies that `npx` may later resolve beneath Agent Memory, Codegraph, or Context7;
- a hermetic build-environment attestation or a guarantee that DSH output is reproducible on every OS, filesystem, Node/TypeScript version, or checkout;
- proof that source was reviewed, that dependencies are non-malicious, or that runtime behavior is correct; or
- a deterministic pack-manifest timestamp or a claim that two independently produced `.tgz` files must have the same SHA-256.

Closing the transitive `npx` gap requires a separately designed lock/integrity inventory and verification lifecycle for each tool closure; the repository `package-lock.json` and the current offline packed-host seal must not be represented as that SBOM.
