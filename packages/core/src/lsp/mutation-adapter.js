/**
 * Secure mutation capability resolution.
 *
 * A real WorkspaceEdit mutation is only permitted when the host can prove the
 * complete filesystem capability set. This module never invents that proof and
 * never falls back to a pathname check: an unproven host gets an explicit
 * `supported:false` adapter and every apply/rollback path reports `unsupported`
 * without touching the workspace.
 *
 * The capability set is:
 *   - securely opened parent-directory handles;
 *   - no-follow / descriptor-relative (beneath) resolution;
 *   - source file identity verification bound to the actual syscall;
 *   - conditional create / replace / unlink and no-overwrite rename;
 *   - staging and fsync evidence on the same filesystem;
 *   - content-generation CAS, or a writer-exclusion lease spanning
 *     validation → mutation (identity alone is not enough).
 *
 * The built-in Linux primitives supply the first five. They deliberately do not
 * claim CAS/writer exclusion on their own, so a host must additionally attest
 * that capability (for example through a platform integration or a trusted
 * test operation set) before a real apply is allowed.
 */

import fs from "node:fs"
import path from "node:path"

import { isSecureMutationSupported } from "./paths.js"

export const SECURE_MUTATION_SCHEMA_VERSION = 1

export const SECURE_MUTATION_CAPABILITIES = Object.freeze([
  "parent-handles",
  "no-follow-beneath",
  "source-identity",
  "conditional-create",
  "conditional-replace",
  "conditional-unlink",
  "no-overwrite-rename",
  "same-filesystem-staging",
  "fsync-evidence",
])

export const SECURE_MUTATION_EXCLUSION_CAPABILITIES = Object.freeze([
  "content-generation-cas",
  "writer-exclusion-lease",
])

export const SECURE_MUTATION_REASON = Object.freeze({
  NOT_PROVEN: "secure-mutation-capability",
  UNSUPPORTED_PLATFORM: "secure-mutation-platform",
  INVALID_EVIDENCE: "secure-mutation-evidence",
  NATIVE_UNPROVEN: "secure-mutation-native-unproven",
})

export class SecureMutationError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "SecureMutationError"
    this.code = code
    Object.assign(this, details)
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function unsupportedResult(host, root, reason, detail) {
  return Object.freeze({
    schemaVersion: SECURE_MUTATION_SCHEMA_VERSION,
    supported: false,
    unsupported: true,
    code: "ERR_LSP_MUTATION_UNSUPPORTED",
    host,
    root,
    reason,
    ...(detail === undefined ? {} : { detail }),
    capabilities: Object.freeze([]),
  })
}

function evidenceCapabilitySource(evidence) {
  if (!isObject(evidence)) return undefined
  if (isObject(evidence.secureMutation)) return evidence.secureMutation
  if (isObject(evidence.mutationAdapter)) return evidence.mutationAdapter
  if (isObject(evidence.capabilities?.secureMutation)) return evidence.capabilities.secureMutation
  // A direct capability proof is also accepted, but only when it actually
  // carries a capability list and a primitive operation set or a native flag.
  if (
    (Array.isArray(evidence.capabilities) || isObject(evidence.capabilities)) &&
    (evidence.operations !== undefined || evidence.native === true)
  ) {
    return evidence
  }
  return undefined
}

const CAPABILITY_ALIASES = Object.freeze({
  parentHandles: "parent-handles",
  noFollowBeneath: "no-follow-beneath",
  sourceIdentity: "source-identity",
  conditionalCreate: "conditional-create",
  conditionalReplace: "conditional-replace",
  conditionalUnlink: "conditional-unlink",
  noOverwriteRename: "no-overwrite-rename",
  sameFilesystemStaging: "same-filesystem-staging",
  fsyncEvidence: "fsync-evidence",
  contentGenerationCas: "content-generation-cas",
  contentGenerationCompareAndSwap: "content-generation-cas",
  writerExclusionLease: "writer-exclusion-lease",
})

function normalizeCapabilityList(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.filter((entry) => typeof entry === "string"))]
  }
  if (isObject(value)) {
    const output = []
    for (const [key, enabled] of Object.entries(value)) {
      if (enabled !== true) continue
      output.push(CAPABILITY_ALIASES[key] ?? key)
    }
    return [...new Set(output)]
  }
  return []
}

function hasExclusionCapability(capabilities) {
  return SECURE_MUTATION_EXCLUSION_CAPABILITIES.some((entry) => capabilities.includes(entry))
}

/**
 * Resolve the secure mutation adapter for one canonical root.
 *
 * Returns `{supported:true, ...methods}` only when the complete capability set
 * (including CAS or a writer-exclusion lease) is attested. Every other case
 * returns `{supported:false, reason}`; callers must report `unsupported` and
 * perform no filesystem mutation.
 */
export function resolveSecureMutationAdapter(host, root, evidence = {}) {
  if (typeof host !== "string" || host.length === 0) {
    throw new TypeError("a secure mutation adapter requires a host")
  }
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new TypeError("a secure mutation adapter requires an absolute root")
  }
  const canonicalRoot = path.resolve(root)
  const source = evidenceCapabilitySource(evidence)
  if (source === undefined) {
    return unsupportedResult(host, canonicalRoot, SECURE_MUTATION_REASON.NOT_PROVEN)
  }
  const capabilities = normalizeCapabilityList(source.capabilities)
  const missing = SECURE_MUTATION_CAPABILITIES.filter((entry) => !capabilities.includes(entry))
  if (missing.length > 0) {
    return unsupportedResult(host, canonicalRoot, SECURE_MUTATION_REASON.NOT_PROVEN, {
      missing,
    })
  }
  if (!hasExclusionCapability(capabilities)) {
    return unsupportedResult(host, canonicalRoot, SECURE_MUTATION_REASON.NOT_PROVEN, {
      missing: [...SECURE_MUTATION_EXCLUSION_CAPABILITIES],
    })
  }

  const injected = source.operations
  if (injected !== undefined) {
    if (!isObject(injected)) {
      return unsupportedResult(host, canonicalRoot, SECURE_MUTATION_REASON.INVALID_EVIDENCE)
    }
    for (const method of [
      "beginTenure",
      "endTenure",
      "stat",
      "stage",
      "applyReplace",
      "applyCreate",
      "applyUnlink",
      "applyRename",
    ]) {
      if (typeof injected[method] !== "function") {
        return unsupportedResult(host, canonicalRoot, SECURE_MUTATION_REASON.INVALID_EVIDENCE, {
          missing: [method],
        })
      }
    }
    let activeTenure = null
    const requireTenure = () => {
      if (activeTenure === null) {
        throw new SecureMutationError(
          "ERR_LSP_MUTATION_UNSUPPORTED",
          "a secure mutation requires an active root tenure",
          { unsupported: true, reason: "secure-mutation-tenure" }
        )
      }
      if (typeof activeTenure.verify === "function") activeTenure.verify()
      return activeTenure
    }
    const bindWitness = (tenure, result, kind) => {
      if (!isObject(result) || result.tenureWitness !== tenure.id) {
        throw new SecureMutationError(
          "ERR_LSP_MUTATION_UNSUPPORTED",
          `the injected ${kind} operation did not provide the active tenure witness`,
          { unsupported: true, reason: "secure-mutation-witness" }
        )
      }
      return result
    }
    const wrap = (kind, method, needsTenure) => (operation) => {
      const tenure = needsTenure ? requireTenure() : undefined
      try {
        const result =
          tenure === undefined
            ? injected[method](operation)
            : injected[method]({ ...operation, tenure })
        return tenure === undefined ? result : bindWitness(tenure, result, kind)
      } catch (error) {
        if (error?.code === "ERR_FAKE_MUTATION_RACE") {
          throw new SecureMutationError(
            "ERR_LSP_MUTATION_RACE",
            "the injected operation observed a post-validation race",
            { reason: "content-generation-cas", cause: error }
          )
        }
        if (error?.code === "ERR_FAKE_MUTATION_TENURE") {
          throw new SecureMutationError(
            "ERR_LSP_MUTATION_UNSUPPORTED",
            "the injected operation lost its mutation tenure",
            { reason: "writer-exclusion-lease", cause: error }
          )
        }
        throw error
      }
    }
    return Object.freeze({
      schemaVersion: SECURE_MUTATION_SCHEMA_VERSION,
      supported: true,
      unsupported: false,
      host,
      root: canonicalRoot,
      capabilities: Object.freeze(capabilities.sort()),
      describe() {
        return Object.freeze({
          schemaVersion: SECURE_MUTATION_SCHEMA_VERSION,
          host,
          root: canonicalRoot,
          capabilities: Object.freeze([...capabilities].sort()),
        })
      },
      beginTenure({ transactionId, paths }) {
        if (activeTenure !== null) {
          throw new SecureMutationError(
            "ERR_LSP_MUTATION_UNSUPPORTED",
            "a secure mutation tenure is already active"
          )
        }
        activeTenure = injected.beginTenure({
          transactionId,
          paths,
          capability: capabilities.find((entry) =>
            SECURE_MUTATION_EXCLUSION_CAPABILITIES.includes(entry)
          ),
        })
        if (!isObject(activeTenure) || typeof activeTenure.id !== "string") {
          throw new SecureMutationError(
            "ERR_LSP_MUTATION_UNSUPPORTED",
            "the injected tenure has no durable identity",
            { unsupported: true, reason: "secure-mutation-tenure" }
          )
        }
        if (typeof activeTenure.verify !== "function") {
          throw new SecureMutationError(
            "ERR_LSP_MUTATION_UNSUPPORTED",
            "the injected tenure cannot prove it is still held",
            { unsupported: true, reason: "secure-mutation-tenure" }
          )
        }
        return activeTenure
      },
      endTenure() {
        if (activeTenure === null) return
        const tenure = activeTenure
        activeTenure = null
        return injected.endTenure(tenure)
      },
      stat(targetPath, options) {
        return injected.stat(targetPath, options)
      },
      stage: wrap("stage", "stage", true),
      applyReplace: wrap("replace", "applyReplace", true),
      applyCreate: wrap("create", "applyCreate", true),
      applyUnlink: wrap("unlink", "applyUnlink", true),
      applyRename: wrap("rename", "applyRename", true),
      cleanup(transactionId) {
        if (typeof injected.cleanup === "function") return injected.cleanup(transactionId)
        return undefined
      },
    })
  }

  // The built-in Linux primitives intentionally do not claim content-generation
  // CAS or a world-excluding writer lease. Returning them as "supported" would
  // reintroduce the external-writer check-then-act window, so native evidence is
  // always unsupported for real mutation. Injected operations must carry their
  // own tenure and destructive-call witness.
  if (source.native === true) {
    return unsupportedResult(host, canonicalRoot, SECURE_MUTATION_REASON.NATIVE_UNPROVEN)
  }
  return unsupportedResult(
    host,
    canonicalRoot,
    isSecureMutationSupported()
      ? SECURE_MUTATION_REASON.NOT_PROVEN
      : SECURE_MUTATION_REASON.UNSUPPORTED_PLATFORM
  )
}

function stagingDirectory(root) {
  return path.join(root, ".omagents", "lsp", "transactions")
}

/**
 * Build an adapter from an explicit host capability proof. This is the same
 * gate as `resolveSecureMutationAdapter`, exposed for hosts and focused tests
 * that already hold the capability evidence.
 */
export function createSecureMutationAdapter({
  host,
  root,
  capabilities,
  operations,
  native = false,
} = {}) {
  return resolveSecureMutationAdapter(host, root, {
    secureMutation: { capabilities, operations, native },
  })
}

/** Throw `unsupported` unless the resolved adapter can perform real mutations. */
export function assertSecureMutationAdapter(adapter) {
  if (!isSecureMutationAdapter(adapter)) {
    const error = new SecureMutationError(
      "ERR_LSP_MUTATION_UNSUPPORTED",
      "this host cannot prove a secure file mutation capability",
      {
        reason: adapter?.reason ?? SECURE_MUTATION_REASON.NOT_PROVEN,
        unsupported: true,
      }
    )
    throw error
  }
  return adapter
}

export function isSecureMutationAdapter(value) {
  return Boolean(
    isObject(value) &&
    value.supported === true &&
    value.schemaVersion === SECURE_MUTATION_SCHEMA_VERSION &&
    typeof value.applyReplace === "function" &&
    typeof value.applyRename === "function"
  )
}

export { stagingDirectory }
