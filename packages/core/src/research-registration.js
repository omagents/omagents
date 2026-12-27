import { createHash, randomBytes, randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"

import { isInvocationContext } from "./authorization.js"
import { replaceWithRetry } from "./atomic-fs.js"
import { canonicalJson } from "./job-board/event-payload.js"
import { createSecureIoBackend, SECURE_IO_ERROR_CODES, SecureIoError } from "./secure-io.js"

/**
 * Trusted Deep Research run registration.
 *
 * The profile-owned registration store is the only authority for a research
 * run's exact identity. A registered run never re-derives its run id from a
 * workspace slug; legacy derived ids exist only through an explicitly approved
 * adoption, and every operation authorizes before any plan or evidence read.
 */
export const RESEARCH_REGISTRATION_SCHEMA_VERSION = 1
export const RESEARCH_RUN_ORIGINS = Object.freeze(["created", "adopted"])
export const RESEARCH_PLAN_MAX_BYTES = 1024 * 1024

export const RESEARCH_ERROR_CODES = Object.freeze({
  NOT_FOUND: "ERR_RESEARCH_NOT_FOUND",
  OUTSIDE_ROOT: "ERR_RESEARCH_OUTSIDE_ROOT",
  PREEXISTING: "ERR_RESEARCH_PREEXISTING_LAYOUT",
  NOT_OWNER: "ERR_RESEARCH_NOT_OWNER",
  INVALID_STATE: "ERR_RESEARCH_INVALID_STATE",
  DIGEST_CONFLICT: "ERR_RESEARCH_DIGEST_CONFLICT",
  UNSUPPORTED: "ERR_RESEARCH_UNSUPPORTED",
  INVALID_INPUT: "ERR_RESEARCH_INVALID_INPUT",
})

export class ResearchError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "ResearchError"
    this.code = code
    Object.assign(this, details)
  }
}

const APPROVAL_BRAND = Symbol.for("omagents.researchApproval")
const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function normalizeClock(clock) {
  if (clock === undefined) return Date.now
  if (typeof clock === "function") return clock
  if (typeof clock?.now === "function") return () => clock.now()
  throw new TypeError("clock must be a function or an object with now()")
}

function notFound() {
  return new ResearchError(
    RESEARCH_ERROR_CODES.NOT_FOUND,
    "No authorized research run exists for this identity"
  )
}

function invalidState(message, details = {}) {
  return new ResearchError(RESEARCH_ERROR_CODES.INVALID_STATE, message, details)
}

function digestConflict(message, details = {}) {
  return new ResearchError(RESEARCH_ERROR_CODES.DIGEST_CONFLICT, message, details)
}

function unsupported(message) {
  return new ResearchError(RESEARCH_ERROR_CODES.UNSUPPORTED, message)
}

function invalidInput(message) {
  return new ResearchError(RESEARCH_ERROR_CODES.INVALID_INPUT, message)
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex")
}

function assertAllowedFields(options, allowed, operation) {
  if (!isObject(options)) throw new TypeError(`${operation} requires an options object`)
  const unknown = Object.keys(options).filter((key) => !allowed.includes(key))
  if (unknown.length > 0) {
    throw new TypeError(`${operation} does not accept ${unknown.sort().join(", ")}`)
  }
}

export function validateResearchRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw invalidInput("A research run id must be a short path-safe identity")
  }
  return runId
}

/**
 * Explicit host grant. Only trusted host code constructs one; model arguments,
 * prompts, and Remote bodies cannot claim `manageAll` or a trusted root.
 */
export function createResearchApproval({
  host,
  profileId,
  allowOutsideRoot = false,
  allowLegacyAdoption = false,
  reason,
} = {}) {
  if (!isNonEmptyString(host) || !isNonEmptyString(profileId)) {
    throw new TypeError("a research approval requires host and profileId")
  }
  if (typeof allowOutsideRoot !== "boolean" || typeof allowLegacyAdoption !== "boolean") {
    throw new TypeError("research approval flags must be booleans")
  }
  const approval = {
    schemaVersion: 1,
    host,
    profileId,
    allowOutsideRoot,
    allowLegacyAdoption,
    ...(reason === undefined ? {} : { reason }),
  }
  Object.defineProperty(approval, APPROVAL_BRAND, { value: true, enumerable: false })
  return Object.freeze(approval)
}

function isResearchApproval(value) {
  return isObject(value) && value[APPROVAL_BRAND] === true
}

async function lstatOrUndefined(fsImpl, target) {
  try {
    return await fsImpl.lstat(target)
  } catch (error) {
    if (error.code === "ENOENT") return undefined
    throw error
  }
}

/**
 * Reject symlinked path components before any file is opened. A workspace that
 * escapes through a link is not the canonical workspace it claims to be.
 */
async function assertNoSymlinkComponents(target, fsImpl) {
  const absolute = resolve(target)
  const parsed = absolute.split(sep)
  let current = parsed[0] === "" ? sep : parsed[0]
  for (const part of parsed.slice(1)) {
    if (part === "") continue
    current = join(current, part)
    const stat = await lstatOrUndefined(fsImpl, current)
    if (stat === undefined) return
    if (stat.isSymbolicLink()) {
      throw new ResearchError(
        RESEARCH_ERROR_CODES.OUTSIDE_ROOT,
        "The research workspace path contains a symbolic link"
      )
    }
  }
}

async function physicalPath(target, fsImpl) {
  try {
    return await fsImpl.realpath(target)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
    const parent = dirname(resolve(target))
    if (parent === resolve(target)) return resolve(target)
    return join(await physicalPath(parent, fsImpl), basename(target))
  }
}

function isContained(candidate, root) {
  const relation = relative(root, candidate)
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation))
}

/**
 * Canonicalize a workspace and project root, rejecting link components. The
 * trusted-root containment check is the caller's create/adopt policy.
 */
async function canonicalWorkspace({
  workspace,
  projectRoot,
  trustedRoot,
  allowOutsideRoot = false,
  fsImpl = fs,
}) {
  if (!isNonEmptyString(workspace)) throw invalidInput("workspace is required")
  if (!isNonEmptyString(projectRoot) && !isNonEmptyString(trustedRoot)) {
    throw invalidInput("a project root or trusted root is required")
  }
  await assertNoSymlinkComponents(workspace, fsImpl)
  const rootSpelling = projectRoot ?? trustedRoot
  await assertNoSymlinkComponents(rootSpelling, fsImpl)
  const physicalRoot = await physicalPath(rootSpelling, fsImpl)
  const physicalWorkspace = await physicalPath(workspace, fsImpl)
  if (!allowOutsideRoot) {
    if (!isNonEmptyString(trustedRoot)) {
      throw new ResearchError(
        RESEARCH_ERROR_CODES.OUTSIDE_ROOT,
        "A research workspace requires a host trusted root"
      )
    }
    await assertNoSymlinkComponents(trustedRoot, fsImpl)
    const trustedPhysical = await physicalPath(trustedRoot, fsImpl)
    if (!isContained(physicalWorkspace, trustedPhysical)) {
      throw new ResearchError(
        RESEARCH_ERROR_CODES.OUTSIDE_ROOT,
        "The research workspace is outside the host trusted root"
      )
    }
    if (!isContained(physicalRoot, trustedPhysical)) {
      throw new ResearchError(
        RESEARCH_ERROR_CODES.OUTSIDE_ROOT,
        "The research project root is outside the host trusted root"
      )
    }
  }
  return { workspace: physicalWorkspace, projectRoot: physicalRoot }
}

/**
 * Every native entry point (create continuation, seal, adopt, dispatch, export,
 * ingestion) authorizes a run before reading a plan or evidence payload.
 */
export function authorizeRun(registration, invocation) {
  if (!isInvocationContext(invocation)) {
    throw new TypeError("authorizeRun requires a host-created invocation")
  }
  if (!isObject(registration)) throw notFound()
  if (invocation.principal.kind !== "local") throw notFound()
  const scope = invocation.scope
  if (
    registration.host !== scope.host ||
    registration.profileId !== scope.profileId ||
    registration.parentSessionId !== scope.parentSessionId
  ) {
    throw notFound()
  }
  if (registration.approvedOutsideRoot !== true) {
    if (!isNonEmptyString(invocation.trustedRoot)) throw notFound()
    if (!isContained(registration.workspace, invocation.trustedRoot)) throw notFound()
  }
  return true
}

/**
 * The exact registered layout. Registered runs never recompute the derived
 * slug; legacy adoption keeps the adopted derived id and public workspace.
 */
export function resolveRegisteredLayout(registration) {
  if (!isObject(registration)) throw notFound()
  const runId = validateResearchRunId(registration.runId)
  const runDir = join(registration.projectRoot, ".omagents", "deep-research", runId)
  return Object.freeze({
    runId,
    workspace: registration.workspace,
    projectRoot: registration.projectRoot,
    runDir,
    storageDir: registration.legacy === true ? registration.workspace : runDir,
    legacy: registration.legacy === true,
    planPath:
      registration.legacy === true
        ? join(registration.workspace, "plan.json")
        : join(runDir, "plan.json"),
  })
}

export function derivedResearchRunId(workspace, projectRoot) {
  const absoluteWorkspace = resolve(workspace)
  const absoluteRoot = resolve(projectRoot)
  const relation = relative(absoluteRoot, absoluteWorkspace)
  // Mirror layout.py exactly: Path.relative_to() yields "." for the same root
  // and POSIX separators for nested identities; an outside workspace hashes its
  // native absolute path.
  const identity =
    relation === ""
      ? "."
      : relation.startsWith("..") || isAbsolute(relation)
        ? absoluteWorkspace
        : relation.split(sep).join("/")
  const slugSource = basename(absoluteWorkspace)
    .normalize("NFKD")
    .replace(/[^\u0000-\u007f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return `${slugSource || "research"}-${sha256(identity).slice(0, 8)}`
}

async function defaultRunId(workspace) {
  const slugSource = basename(workspace)
    .normalize("NFKD")
    .replace(/[^\u0000-\u007f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
  return `${slugSource || "research"}-${randomBytes(16).toString("hex")}`
}

const secureIo = createSecureIoBackend()
const PINNED_READS_SUPPORTED = secureIo.pinnedReadsSupported

/** True when this platform can pin every path component with descriptor-relative opens. */
export function supportsPinnedResearchReads() {
  return PINNED_READS_SUPPORTED
}

function pinnedReadUnsupported(label) {
  return unsupported(
    `${label} requires descriptor-relative ancestor-pinned reads, which this platform cannot provide`
  )
}

function assertPinnedReads(label) {
  if (!PINNED_READS_SUPPORTED) throw pinnedReadUnsupported(label)
}

function pinnedDirectoryError(error, label) {
  if (!(error instanceof SecureIoError)) return error
  if (error.code === SECURE_IO_ERROR_CODES.UNSUPPORTED) return pinnedReadUnsupported(label)
  if (error.reason === "root-open") {
    return invalidState(`${label} could not pin the filesystem root: ${error.cause.message}`)
  }
  if (error.reason === "chain-open") {
    return invalidState(`${label} is not a secure directory chain: ${error.cause.message}`)
  }
  return error
}

function pinnedFileError(error, label) {
  if (!(error instanceof SecureIoError)) return error
  if (error.code === SECURE_IO_ERROR_CODES.UNSUPPORTED) return pinnedReadUnsupported(label)
  if (error.reason !== "file-open") return error
  if (error.cause.code === "ENOENT") return invalidState(`${label} is missing`)
  return invalidState(`${label} is not a secure regular file: ${error.cause.message}`)
}

/**
 * Read one file with every path component (including the allowed root's own
 * ancestors) pinned through descriptor-relative opens. A pathname swap after
 * the directory fd is held cannot redirect the read. Platforms without this
 * guarantee return an explicit unsupported result.
 */
export async function readPinnedFile(filePath, { fsImpl = fs, maxBytes, label = "File" } = {}) {
  assertPinnedReads(label)
  const absolute = resolve(filePath)
  const parent = dirname(absolute)
  const name = basename(absolute)
  if (!isNonEmptyString(name) || name === "." || name === "..") {
    throw invalidState(`${label} must name a file`)
  }
  let directory
  try {
    directory = await secureIo.openPinnedDirectory(parent, { fsImpl })
  } catch (error) {
    throw pinnedDirectoryError(error, label)
  }
  let handle
  try {
    handle = await secureIo.openPinnedFile(directory.fd, name, { fsImpl })
  } catch (error) {
    throw pinnedFileError(error, label)
  } finally {
    await directory.close().catch(() => {})
  }
  try {
    const opened = await handle.stat()
    if (!opened.isFile()) throw invalidState(`${label} must be a regular file`)
    if (opened.size > maxBytes) throw invalidState(`${label} exceeds its bounded size`)
    return await handle.readFile()
  } finally {
    await handle.close()
  }
}

async function readSecureFile(filePath, { fsImpl, maxBytes, label }) {
  return readPinnedFile(filePath, { fsImpl, maxBytes, label })
}

function assertChildWorkspace(workspace, projectRoot) {
  if (workspace === projectRoot) {
    throw invalidInput(
      "A research workspace must be a separate child directory of the project root"
    )
  }
  const relation = relative(projectRoot, workspace)
  if (relation === "" || relation.startsWith("..") || isAbsolute(relation)) {
    throw invalidInput("A research workspace must live inside the project root")
  }
  const segments = relation.split(sep)
  if (segments[0] === ".omagents") {
    throw invalidInput("A research workspace cannot be the internal run or loop storage")
  }
}

function emptyState() {
  return { schemaVersion: RESEARCH_REGISTRATION_SCHEMA_VERSION, runs: {} }
}

function validateState(state) {
  if (!isObject(state) || !Number.isInteger(state.schemaVersion)) {
    throw new ResearchError(
      RESEARCH_ERROR_CODES.INVALID_STATE,
      "Research registration metadata is corrupt"
    )
  }
  if (state.schemaVersion > RESEARCH_REGISTRATION_SCHEMA_VERSION) {
    throw unsupported("Research registration metadata was written by a newer version")
  }
  if (state.schemaVersion !== RESEARCH_REGISTRATION_SCHEMA_VERSION || !isObject(state.runs)) {
    throw new ResearchError(
      RESEARCH_ERROR_CODES.INVALID_STATE,
      "Research registration metadata is not supported"
    )
  }
  for (const [runId, registration] of Object.entries(state.runs)) {
    if (
      !isObject(registration) ||
      registration.runId !== runId ||
      !isNonEmptyString(registration.host) ||
      !isNonEmptyString(registration.profileId) ||
      !isNonEmptyString(registration.parentSessionId) ||
      !isNonEmptyString(registration.workspace) ||
      !isNonEmptyString(registration.projectRoot) ||
      !RESEARCH_RUN_ORIGINS.includes(registration.origin)
    ) {
      throw new ResearchError(
        RESEARCH_ERROR_CODES.INVALID_STATE,
        "Research registration record is corrupt"
      )
    }
  }
  return state
}

async function writeAtomically(filePath, contents, fsImpl) {
  await fsImpl.mkdir(dirname(filePath), { recursive: true })
  const temporary = join(dirname(filePath), `.${process.pid}.${randomBytes(8).toString("hex")}.tmp`)
  const handle = await fsImpl.open(temporary, "wx", 0o600)
  try {
    await handle.writeFile(contents, "utf8")
    await handle.sync()
  } finally {
    await handle.close()
  }
  try {
    await replaceWithRetry(temporary, filePath, { fsImpl })
  } catch (error) {
    await fsImpl.rm(temporary, { force: true }).catch(() => {})
    throw error
  }
  const directory = await fsImpl.open(dirname(filePath), "r")
  try {
    await directory.sync()
  } catch {
    // Directory fsync is unsupported on some platforms.
  } finally {
    await directory.close()
  }
}

function serializeRegistration(registration) {
  return structuredClone(registration)
}

/**
 * Profile-owned registration store. Every write runs on the single profile
 * mutation queue and requires a live ownership tenure; reads fail closed on
 * corrupt or future metadata.
 */
export function createResearchRegistrationStore({
  root,
  ownership,
  mutationQueue,
  clock,
  fsImpl = fs,
  newRunId,
  maxPlanBytes = RESEARCH_PLAN_MAX_BYTES,
} = {}) {
  if (!isNonEmptyString(root)) throw new TypeError("createResearchRegistrationStore requires root")
  if (!ownership || typeof ownership.assertOwned !== "function") {
    throw new TypeError("createResearchRegistrationStore requires a profile ownership handle")
  }
  const directory = resolve(root)
  const runsDirectory = join(directory, "runs")
  const statePath = join(directory, "registrations.json")
  const now = normalizeClock(clock)
  let tail = Promise.resolve()

  const enqueue = (operation) =>
    mutationQueue && typeof mutationQueue.run === "function"
      ? mutationQueue.run(operation)
      : (tail = tail.then(operation, operation))

  async function assertWritable() {
    if (ownership.status !== "owned" || ownership.admissionOpen !== true) {
      throw unsupported("This runtime is not the durable profile owner")
    }
    ownership.assertOwned()
    if (typeof ownership.verify === "function") await ownership.verify()
  }

  async function loadState() {
    const state = emptyState()
    let names
    try {
      names = await fsImpl.readdir(runsDirectory, { withFileTypes: true })
    } catch (error) {
      if (error.code === "ENOENT") return state
      throw new ResearchError(
        RESEARCH_ERROR_CODES.INVALID_STATE,
        `Research registration metadata could not be read: ${error.message}`,
        { cause: error }
      )
    }
    for (const entry of names) {
      if (!entry.isDirectory()) continue
      const file = join(runsDirectory, entry.name, "state.json")
      let parsed
      try {
        parsed = JSON.parse(await fsImpl.readFile(file, "utf8"))
      } catch (error) {
        if (error.code === "ENOENT") continue
        throw new ResearchError(
          RESEARCH_ERROR_CODES.INVALID_STATE,
          "Research registration metadata is corrupt",
          { cause: error }
        )
      }
      state.runs[parsed.runId] = parsed
    }
    return validateState(state)
  }

  async function persist(state) {
    for (const registration of Object.values(state.runs)) {
      const file = join(runsDirectory, registration.runId, "state.json")
      await writeAtomically(file, `${JSON.stringify(registration, null, 2)}\n`, fsImpl)
    }
  }

  async function findAuthorized({ invocation, runId }) {
    validateResearchRunId(runId)
    const state = await loadState()
    const registration = state.runs[runId]
    if (!registration) throw notFound()
    authorizeRun(registration, invocation)
    return registration
  }

  async function assertNoExistingLayout({ workspace, projectRoot }) {
    for (const marker of ["plan.json", "orchestration_state.json", "pre_research_state.json"]) {
      const stat = await lstatOrUndefined(fsImpl, join(workspace, marker))
      if (stat !== undefined) {
        throw new ResearchError(
          RESEARCH_ERROR_CODES.PREEXISTING,
          "A pre-existing deep-research layout must be adopted explicitly"
        )
      }
    }
    const derived = derivedResearchRunId(workspace, projectRoot)
    const derivedDir = join(projectRoot, ".omagents", "deep-research", derived)
    for (const marker of [
      join(derivedDir, "plan.json"),
      join(derivedDir, "state", "orchestration_state.json"),
      join(derivedDir, "state", "pre_research_state.json"),
    ]) {
      const stat = await lstatOrUndefined(fsImpl, marker)
      if (stat !== undefined) {
        throw new ResearchError(
          RESEARCH_ERROR_CODES.PREEXISTING,
          "A pre-existing deep-research layout must be adopted explicitly"
        )
      }
    }
  }

  const readSealed = async (registration) => {
    const bytes = await readSecureFile(registration.seal.sealedPath, {
      fsImpl,
      maxBytes: maxPlanBytes,
      label: "The sealed plan bytes",
    })
    if (sha256(bytes) !== registration.seal.planSha256) {
      throw digestConflict("The sealed plan bytes do not match the recorded plan hash")
    }
    return { bytes, planSha256: registration.seal.planSha256, registration }
  }

  async function writeContinuation(registration) {
    const continuationPath = join(directory, "runs", registration.runId, "registration.json")
    const continuation = {
      schemaVersion: 1,
      runId: registration.runId,
      workspace: registration.workspace,
      projectRoot: registration.projectRoot,
      legacy: registration.legacy === true,
      host: registration.host,
      profileId: registration.profileId,
      parentSessionId: registration.parentSessionId,
      continuationId: randomUUID(),
    }
    await writeAtomically(continuationPath, `${JSON.stringify(continuation, null, 2)}\n`, fsImpl)
    registration.continuationPath = continuationPath
    return continuationPath
  }

  const api = {
    root: directory,
    statePath,

    async createRun(options) {
      assertAllowedFields(options, ["invocation", "workspace", "projectRoot"], "createRun")
      const { invocation } = options
      if (!isInvocationContext(invocation)) {
        throw new TypeError("createRun requires a host-created invocation")
      }
      return enqueue(async () => {
        await assertWritable()
        if (!isNonEmptyString(invocation.trustedRoot)) {
          throw new ResearchError(
            RESEARCH_ERROR_CODES.OUTSIDE_ROOT,
            "A new research run requires a host trusted root"
          )
        }
        const canonical = await canonicalWorkspace({
          workspace: options.workspace,
          projectRoot: options.projectRoot,
          trustedRoot: invocation.trustedRoot,
          fsImpl,
        })
        const state = await loadState()
        for (const existing of Object.values(state.runs)) {
          if (
            existing.workspace === canonical.workspace &&
            existing.projectRoot === canonical.projectRoot
          ) {
            throw new ResearchError(
              RESEARCH_ERROR_CODES.PREEXISTING,
              "This workspace already has a registered research run"
            )
          }
        }
        assertChildWorkspace(canonical.workspace, canonical.projectRoot)
        await assertNoExistingLayout(canonical)
        const runId = newRunId ? newRunId() : await defaultRunId(canonical.workspace)
        validateResearchRunId(runId)
        if (state.runs[runId]) throw invalidState("The research run id already exists")
        const timestamp = new Date(now()).toISOString()
        const registration = {
          schemaVersion: RESEARCH_REGISTRATION_SCHEMA_VERSION,
          runId,
          host: invocation.scope.host,
          profileId: invocation.scope.profileId,
          parentSessionId: invocation.scope.parentSessionId,
          workspace: canonical.workspace,
          projectRoot: canonical.projectRoot,
          origin: "created",
          legacy: false,
          approvedOutsideRoot: false,
          createdAt: timestamp,
          updatedAt: timestamp,
          dispatches: {},
        }
        await writeContinuation(registration)
        state.runs[runId] = registration
        await persist(state)
        return serializeRegistration(registration)
      })
    },

    async adoptRun(options) {
      assertAllowedFields(
        options,
        ["invocation", "approval", "workspace", "projectRoot", "runId"],
        "adoptRun"
      )
      const { invocation, approval } = options
      if (!isInvocationContext(invocation)) {
        throw new TypeError("adoptRun requires a host-created invocation")
      }
      if (invocation.manageAll !== true) throw notFound()
      if (!isResearchApproval(approval)) {
        throw unsupported("Legacy research adoption requires an explicit host grant")
      }
      if (
        approval.host !== invocation.scope.host ||
        approval.profileId !== invocation.scope.profileId
      ) {
        throw notFound()
      }
      if (approval.allowLegacyAdoption !== true) {
        throw unsupported("Legacy research adoption requires an explicit host grant")
      }
      return enqueue(async () => {
        await assertWritable()
        const runId = validateResearchRunId(options.runId)
        const canonical = await canonicalWorkspace({
          workspace: options.workspace,
          projectRoot: options.projectRoot,
          trustedRoot: invocation.trustedRoot,
          allowOutsideRoot: approval.allowOutsideRoot === true,
          fsImpl,
        })
        const state = await loadState()
        if (state.runs[runId]) {
          authorizeRun(state.runs[runId], invocation)
          return serializeRegistration(state.runs[runId])
        }
        const legacyStat = await lstatOrUndefined(fsImpl, join(canonical.workspace, "plan.json"))
        const legacy = legacyStat !== undefined
        const timestamp = new Date(now()).toISOString()
        const registration = {
          schemaVersion: RESEARCH_REGISTRATION_SCHEMA_VERSION,
          runId,
          host: invocation.scope.host,
          profileId: invocation.scope.profileId,
          parentSessionId: invocation.scope.parentSessionId,
          workspace: canonical.workspace,
          projectRoot: canonical.projectRoot,
          origin: "adopted",
          legacy,
          approvedOutsideRoot: approval.allowOutsideRoot === true,
          adoptedBy: {
            host: invocation.principal.host,
            profileId: invocation.principal.profileId,
            sessionId: invocation.principal.sessionId,
            reason: approval.reason ?? "explicit host adoption",
          },
          createdAt: timestamp,
          updatedAt: timestamp,
          dispatches: {},
        }
        await writeContinuation(registration)
        state.runs[runId] = registration
        await persist(state)
        return serializeRegistration(registration)
      })
    },

    /**
     * Live durable eligibility for dispatch/ingestion. Checked before sealed
     * plan reads and every engine invocation, and re-checked by every durable
     * mutation (the mutation queue revalidates ownership).
     */
    async assertDispatchEligible({ invocation, runId } = {}) {
      if (!isInvocationContext(invocation)) {
        throw new TypeError("assertDispatchEligible requires a host-created invocation")
      }
      await assertWritable()
      return findAuthorized({ invocation, runId })
    },

    async getRun({ invocation, runId } = {}) {
      return findAuthorized({ invocation, runId })
    },

    /**
     * Durable reverse lookup used by host trackers after a restart: the native
     * job carries no research identity, so the registration store is the only
     * authority. The caller still authorizes through the returned run.
     */
    async findByJob({ invocation, jobId } = {}) {
      if (!isInvocationContext(invocation)) {
        throw new TypeError("findByJob requires a host-created invocation")
      }
      if (!isNonEmptyString(jobId)) throw notFound()
      const state = await loadState()
      for (const registration of Object.values(state.runs)) {
        if (
          registration.host !== invocation.scope.host ||
          registration.profileId !== invocation.scope.profileId
        ) {
          continue
        }
        for (const [dispatchId, dispatch] of Object.entries(registration.dispatches ?? {})) {
          for (const attempt of Object.values(dispatch.generations ?? {})) {
            if (attempt?.jobId !== jobId) continue
            authorizeRun(registration, invocation)
            return { registration, dispatchId, attempt }
          }
        }
      }
      throw notFound()
    },

    async readSealedPlan({ invocation, runId } = {}) {
      const registration = await findAuthorized({ invocation, runId })
      if (!isObject(registration.seal)) {
        throw invalidState("The research run is not sealed")
      }
      return readSealed(registration)
    },

    async sealRun({ invocation, runId } = {}) {
      const authorized = await findAuthorized({ invocation, runId })
      return enqueue(async () => {
        await assertWritable()
        const state = await loadState()
        const registration = state.runs[runId]
        if (!registration) throw notFound()
        authorizeRun(registration, invocation)
        if (registration.dispatchPreparedAt !== undefined) {
          throw invalidState("A sealed run cannot be re-sealed after dispatch preparation")
        }
        const layout = resolveRegisteredLayout(registration)
        const planPath = layout.planPath
        const bytes = await readSecureFile(planPath, {
          fsImpl,
          maxBytes: maxPlanBytes,
          label: "The canonical plan",
        })
        let parsed
        try {
          parsed = JSON.parse(bytes.toString("utf8"))
        } catch {
          throw invalidState("The canonical plan is not valid JSON")
        }
        if (!isObject(parsed) || parsed.version !== 2) {
          throw invalidState("The canonical plan must be a v2 object")
        }
        const planSha256 = sha256(bytes)
        if (isObject(registration.seal)) {
          if (registration.seal.planSha256 !== planSha256) {
            throw digestConflict("A research run cannot be re-sealed with different plan bytes")
          }
          return {
            registration: serializeRegistration(registration),
            planSha256,
            sealedPath: registration.seal.sealedPath,
            reused: true,
          }
        }
        const sealedPath = join(directory, "runs", runId, "plan.json")
        await writeAtomically(sealedPath, bytes.toString("utf8"), fsImpl)
        const timestamp = new Date(now()).toISOString()
        registration.seal = {
          planSha256,
          sealedPath,
          sealedAt: timestamp,
          bytes: bytes.length,
        }
        registration.updatedAt = timestamp
        await persist(state)
        return {
          registration: serializeRegistration(registration),
          planSha256,
          sealedPath,
          reused: false,
        }
      })
    },

    async updateRun({ invocation, runId, mutate } = {}) {
      if (typeof mutate !== "function") throw new TypeError("updateRun requires mutate")
      return enqueue(async () => {
        await assertWritable()
        const state = await loadState()
        const registration = state.runs[runId]
        if (!registration) throw notFound()
        authorizeRun(registration, invocation)
        const draft = structuredClone(registration)
        const result = await mutate(draft, { registration: structuredClone(registration) })
        if (!isObject(draft) || draft.runId !== runId) {
          throw invalidState("A research update cannot change the registered run identity")
        }
        draft.updatedAt = new Date(now()).toISOString()
        state.runs[runId] = draft
        await persist(state)
        return { registration: serializeRegistration(draft), result }
      })
    },
  }

  return api
}
