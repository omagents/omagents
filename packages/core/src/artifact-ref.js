export const ARTIFACT_REF_SCHEMA_VERSION = 1

const SHA256_PATTERN = /^[0-9a-f]{64}$/
const ARTIFACT_ID_PATTERN = /^[0-9a-f]{64}$/

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0
}

export function validateArtifactRef(artifact, path = "artifact") {
  const reject = (message) => {
    throw new TypeError(`Invalid artifact reference: ${path} ${message}`)
  }
  if (!isObject(artifact)) reject("must be an object")
  const allowed = new Set([
    "schemaVersion",
    "id",
    "mediaType",
    "sha256",
    "sourceBytes",
    "storedBytes",
    "complete",
  ])
  for (const key of Object.keys(artifact)) {
    if (!allowed.has(key)) reject(`contains an unsupported field: ${key}`)
  }
  if (artifact.schemaVersion !== ARTIFACT_REF_SCHEMA_VERSION) {
    reject(`schemaVersion must be ${ARTIFACT_REF_SCHEMA_VERSION}`)
  }
  if (typeof artifact.id !== "string" || !ARTIFACT_ID_PATTERN.test(artifact.id)) {
    reject("id must be a lowercase SHA-256 identifier")
  }
  if (!isNonEmptyString(artifact.mediaType)) reject("mediaType must be a non-empty string")
  if (typeof artifact.sha256 !== "string" || !SHA256_PATTERN.test(artifact.sha256)) {
    reject("sha256 must be a lowercase SHA-256 hash")
  }
  if (artifact.sourceBytes !== null && !isNonNegativeInteger(artifact.sourceBytes)) {
    reject("sourceBytes must be null or a non-negative safe integer")
  }
  if (!isNonNegativeInteger(artifact.storedBytes)) {
    reject("storedBytes must be a non-negative safe integer")
  }
  if (typeof artifact.complete !== "boolean") reject("complete must be a boolean")
  return artifact
}

const ABANDONMENT_BRAND = Symbol.for("omagents.artifactAbandonmentGrant")

/**
 * Only a trusted host ingestion path may decide that a link_pending artifact
 * will never receive its Board reference. The grant is opaque and profile-bound;
 * model arguments cannot create one.
 */
export function createArtifactAbandonmentGrant({ host, profileId, reason } = {}) {
  if (!isNonEmptyString(host) || !isNonEmptyString(profileId)) {
    throw new TypeError("abandonment grant requires host and profileId")
  }
  if (!isNonEmptyString(reason)) {
    throw new TypeError("abandonment grant requires a reason")
  }
  const grant = { host, profileId, reason }
  Object.defineProperty(grant, ABANDONMENT_BRAND, { value: true, enumerable: false })
  return Object.freeze(grant)
}

function assertAbandonmentGrant(grant, owner) {
  if (!isObject(grant) || grant[ABANDONMENT_BRAND] !== true) {
    throw new ArtifactStoreError(
      ARTIFACT_CODES.STATE,
      "Artifact abandonment requires a trusted host grant"
    )
  }
  if (grant.host !== owner.host || grant.profileId !== owner.profileId) {
    throw new ArtifactStoreError(
      ARTIFACT_CODES.STATE,
      "The abandonment grant is not bound to this artifact owner"
    )
  }
  return true
}

export function toPublicArtifactRef(record) {
  return validateArtifactRef({
    schemaVersion: ARTIFACT_REF_SCHEMA_VERSION,
    id: record.artifactId,
    mediaType: record.mediaType,
    sha256: record.sha256,
    sourceBytes: record.sourceBytes ?? null,
    storedBytes: record.storedBytes ?? 0,
    complete: record.complete === true,
  })
}
