/**
 * Fail-closed ecosystem onboarding evaluation.
 *
 * The evaluator composes the existing host-manifest registry, capability
 * resolver, and evidence evaluator. It never registers a host, changes policy,
 * or enables a capability. Host onboarding needs a valid manifest and complete
 * evidence provider; new-capability admission additionally needs reviewed
 * upstream standardization, durable pre-start, and authorization evidence.
 */

import { resolveHostCapabilities } from "./capabilities.js"
import { evaluateEvidence } from "./evidence.js"
import { createHostManifestRegistry } from "./hosts/host-manifest.js"

export const ECOSYSTEM_ONBOARDING_SCHEMA_VERSION = 1
export const ECOSYSTEM_EVIDENCE_PROVIDER_SCHEMA_VERSION = 1

export const ECOSYSTEM_ONBOARDING_GATES = Object.freeze([
  "manifest",
  "evidence-provider",
  "upstream-standardization",
  "durable-pre-start-barrier",
  "authorization-semantics",
])

function allOf(descriptors) {
  return Object.freeze({ allOf: Object.freeze(descriptors) })
}

export const DURABLE_PRE_START_BARRIER_REQUIREMENTS = allOf([
  "barrier:durable-admission",
  "barrier:attempt-binding",
  "barrier:crash-reconciliation",
  "ownership:owned",
  "board:durable",
  "board:writable",
])

export const AUTHORIZATION_SEMANTICS_REQUIREMENTS = allOf([
  "authorization:principal-binding",
  "authorization:scope-enforcement",
  "authorization:action-binding",
  "authorization:denial-semantics",
])

const CAPABILITY_KINDS = new Set(["host", "capability"])
const IDENTIFIER = /^[a-z0-9][a-z0-9.-]{0,63}$/
const SHA256 = /^[0-9a-f]{64}$/
const UNSTANDARDIZED = new Set(["draft", "experimental", "unstandardized"])

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function gate(status, applicable, reason, details = {}) {
  return Object.freeze({ status, applicable, reason, ...details })
}

function unknown(reason, details) {
  return gate("unknown", true, reason, details)
}

function notApplicable() {
  return gate(
    "not-applicable",
    false,
    "host onboarding alone does not request admission of a new upstream capability"
  )
}

function normalizeCandidate(candidate) {
  const kind = candidate?.kind
  const id = candidate?.id
  const host = kind === "host" ? id : candidate?.host
  if (
    !CAPABILITY_KINDS.has(kind) ||
    typeof id !== "string" ||
    !IDENTIFIER.test(id) ||
    typeof host !== "string" ||
    !IDENTIFIER.test(host)
  ) {
    return undefined
  }
  return Object.freeze({ kind, id, host })
}

function manifestEvaluation(candidate, identity) {
  if (!identity) {
    return {
      gate: gate("unsupported", true, "the candidate identity is invalid"),
    }
  }
  try {
    const registry = createHostManifestRegistry([candidate.manifest])
    const manifest = registry.get(identity.host)
    if (!manifest || (identity.kind === "host" && manifest.host !== identity.id)) {
      throw new TypeError("candidate host does not match the manifest")
    }
    return {
      registry,
      manifest,
      gate: gate("supported", true, "the scoped host manifest is valid"),
    }
  } catch {
    return {
      gate: gate(
        "unsupported",
        true,
        "the host manifest is invalid or does not match the candidate"
      ),
    }
  }
}

function manifestDescriptors(manifest) {
  const descriptors = []
  for (const operation of Object.values(manifest.capabilities.operations)) {
    if (!operation.host) continue
    for (const group of ["allOf", "anyOf"]) {
      for (const descriptor of operation.requirements[group] ?? []) {
        if (!descriptors.includes(descriptor)) descriptors.push(descriptor)
      }
    }
  }
  return descriptors
}

function sameIdentity(left, right) {
  return (
    isRecord(left) && left.kind === right.kind && left.id === right.id && left.host === right.host
  )
}

function providerInterface(provider) {
  if (
    !isRecord(provider) ||
    provider.schemaVersion !== ECOSYSTEM_EVIDENCE_PROVIDER_SCHEMA_VERSION ||
    typeof provider.collect !== "function" ||
    !isRecord(provider.provides) ||
    typeof provider.provides.standardization !== "boolean" ||
    !Array.isArray(provider.provides.descriptors)
  ) {
    return { valid: false, missing: [] }
  }
  const descriptors = provider.provides.descriptors
  const validDescriptors =
    descriptors.length <= 128 &&
    new Set(descriptors).size === descriptors.length &&
    descriptors.every((descriptor) => typeof descriptor === "string" && descriptor.length <= 128)
  return {
    valid: validDescriptors,
    descriptors: validDescriptors ? descriptors : [],
    providesStandardization: provider.provides.standardization,
    missing: [],
  }
}

async function collectProvider(provider, identity, requiredDescriptors) {
  const contract = providerInterface(provider)
  if (!contract.valid) {
    return {
      gate: unknown("the evidence provider interface is invalid"),
      evidence: {},
      hostVersion: undefined,
      standardization: undefined,
    }
  }

  const required = identity.kind === "capability" && !contract.providesStandardization
  const missing = requiredDescriptors.filter(
    (descriptor) => !contract.descriptors.includes(descriptor)
  )
  let report
  try {
    report = await provider.collect(identity)
  } catch {
    return {
      gate: unknown("the evidence provider did not return a report", { missing }),
      evidence: {},
      hostVersion: undefined,
      standardization: undefined,
    }
  }

  if (
    !isRecord(report) ||
    report.schemaVersion !== ECOSYSTEM_EVIDENCE_PROVIDER_SCHEMA_VERSION ||
    !sameIdentity(report.candidate, identity) ||
    !isRecord(report.evidence)
  ) {
    return {
      gate: unknown("the evidence provider report is incomplete or mismatched", { missing }),
      evidence: {},
      hostVersion: undefined,
      standardization: undefined,
    }
  }

  const complete = !required && missing.length === 0
  return {
    gate: complete
      ? gate("supported", true, "the provider covers every required evidence channel", {
          missing: [],
        })
      : unknown("the evidence provider does not cover every required channel", { missing }),
    evidence: report.evidence,
    hostVersion: typeof report.hostVersion === "string" ? report.hostVersion : undefined,
    standardization: contract.providesStandardization ? report.standardization : undefined,
  }
}

function boundedString(value, maximum) {
  return typeof value === "string" && value.length > 0 && value.length <= maximum
}

function validStandardSource(value) {
  if (!boundedString(value, 2048)) return false
  try {
    const source = new URL(value)
    return source.protocol === "https:" && !source.username && !source.password
  } catch {
    return false
  }
}

function standardizationEvaluation(record) {
  if (UNSTANDARDIZED.has(record?.status)) {
    return gate("unsupported", true, "the upstream capability is not standardized")
  }
  if (record?.status !== "standardized") {
    return unknown("reviewed upstream standardization evidence is missing")
  }
  if (
    !boundedString(record.specification, 256) ||
    !boundedString(record.version, 64) ||
    !validStandardSource(record.source) ||
    typeof record.sourceSha256 !== "string" ||
    !SHA256.test(record.sourceSha256)
  ) {
    return unknown("the upstream standardization evidence is incomplete")
  }
  return gate(
    "supported",
    true,
    "the trusted provider supplied reviewed, source-bound standardization evidence"
  )
}

function evidenceGate(requirements, evidence) {
  const evaluation = evaluateEvidence(requirements, evidence)
  return gate(evaluation.status, true, evaluation.reason, {
    ...(evaluation.descriptor === undefined ? {} : { descriptor: evaluation.descriptor }),
  })
}

function emptyHostCapabilities(manifestState, identity) {
  if (!manifestState.registry || !identity) return null
  return resolveHostCapabilities({
    host: identity.host,
    registry: manifestState.registry,
    evidence: {},
  })
}

/** Evaluate one host or capability without mutating any live host surface. */
export async function evaluateEcosystemOnboarding(candidate = {}) {
  const identity = normalizeCandidate(candidate)
  const manifestState = manifestEvaluation(candidate, identity)
  if (!manifestState.registry || !identity) {
    const gates = {
      manifest: manifestState.gate,
      "evidence-provider": unknown("a valid manifest and candidate identity are required"),
      "upstream-standardization":
        identity?.kind === "host"
          ? notApplicable()
          : unknown("upstream standardization is unproven"),
      "durable-pre-start-barrier":
        identity?.kind === "host"
          ? notApplicable()
          : unknown("a durable pre-start barrier is unproven"),
      "authorization-semantics":
        identity?.kind === "host"
          ? notApplicable()
          : unknown("authorization semantics are unproven"),
    }
    return Object.freeze({
      schemaVersion: ECOSYSTEM_ONBOARDING_SCHEMA_VERSION,
      candidate: identity ?? null,
      status: "unsupported",
      admitted: false,
      enabled: false,
      gates: Object.freeze(gates),
      hostCapabilities: emptyHostCapabilities(manifestState, identity),
    })
  }

  const requiredDescriptors = manifestDescriptors(manifestState.manifest)
  if (identity.kind === "capability") {
    for (const requirements of [
      DURABLE_PRE_START_BARRIER_REQUIREMENTS,
      AUTHORIZATION_SEMANTICS_REQUIREMENTS,
    ]) {
      for (const descriptor of requirements.allOf) {
        if (!requiredDescriptors.includes(descriptor)) requiredDescriptors.push(descriptor)
      }
    }
  }

  const provider = await collectProvider(candidate.evidenceProvider, identity, requiredDescriptors)
  const gates = {
    manifest: manifestState.gate,
    "evidence-provider": provider.gate,
    "upstream-standardization":
      identity.kind === "host"
        ? notApplicable()
        : standardizationEvaluation(provider.standardization),
    "durable-pre-start-barrier":
      identity.kind === "host"
        ? notApplicable()
        : evidenceGate(DURABLE_PRE_START_BARRIER_REQUIREMENTS, provider.evidence),
    "authorization-semantics":
      identity.kind === "host"
        ? notApplicable()
        : evidenceGate(AUTHORIZATION_SEMANTICS_REQUIREMENTS, provider.evidence),
  }
  const applicable = Object.values(gates).filter((entry) => entry.applicable)
  const admitted = applicable.every((entry) => entry.status === "supported")
  const status = admitted
    ? "supported"
    : applicable.some((entry) => entry.status === "unsupported")
      ? "unsupported"
      : "unknown"
  const hostCapabilities = resolveHostCapabilities({
    host: identity.host,
    hostVersion: provider.hostVersion,
    registry: manifestState.registry,
    evidence: provider.evidence,
  })

  return Object.freeze({
    schemaVersion: ECOSYSTEM_ONBOARDING_SCHEMA_VERSION,
    candidate: identity,
    status,
    admitted,
    enabled: false,
    gates: Object.freeze(gates),
    hostCapabilities,
  })
}
