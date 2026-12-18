#!/usr/bin/env node

import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { pathToFileURL } from "node:url"

import {
  diffArtifactSnapshots,
  hashFile,
  parseArgv,
  runVerification,
  snapshotArtifacts,
} from "./verification-runner.js"

export const FINDINGS_SCHEMA_VERSION = 1
export const CAMPAIGN_FINDING_THRESHOLD = 8
export const CAMPAIGN_TARGET_THRESHOLD = 3

export const MAINTENANCE_MODES = Object.freeze([
  "refactor",
  "remove-ai-slops",
  "remove-deadcode",
  "tech-debt-audit",
])

const ACTIONS = new Set(["edit", "remove-code", "delete-file", "external-write", "review"])
const CHANGE_CLASSES = new Set(["deterministic-autofix", "model-proposed", "manual-only"])
const RISK_LEVELS = new Set(["low", "medium", "high", "critical"])
const BEHAVIOR_RISKS = new Set(["preserved", "may-change", "unknown"])
const TRI_STATE = new Set(["yes", "no", "unknown"])
const DEADCODE_EVIDENCE = [
  "static-reachability",
  "dynamic-reachability",
  "public-api",
  "entry-point",
]
const AUTHORSHIP_ONLY_EVIDENCE = new Set(["ai-generated", "authorship", "model-origin"])
const SHA256 = /^[a-f0-9]{64}$/

function sha256(content) {
  return crypto.createHash("sha256").update(content).digest("hex")
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function requireString(value, label, errors) {
  if (typeof value !== "string" || !value.trim()) errors.push(`${label} must be a non-empty string`)
}

function requireEnum(value, allowed, label, errors) {
  if (!allowed.has(value)) errors.push(`${label} must be one of: ${[...allowed].join(", ")}`)
}

function validateEvidence(evidence, label, errors) {
  if (!Array.isArray(evidence) || evidence.length === 0) {
    errors.push(`${label} must contain at least one evidence item`)
    return
  }
  evidence.forEach((item, index) => {
    const prefix = `${label}[${index}]`
    if (!isObject(item)) {
      errors.push(`${prefix} must be an object`)
      return
    }
    requireString(item.type, `${prefix}.type`, errors)
    requireString(item.detail, `${prefix}.detail`, errors)
    if (typeof item.supportsFinding !== "boolean") {
      errors.push(`${prefix}.supportsFinding must be a boolean`)
    }
  })
}

function validateCollectorLogs(logs, label, errors) {
  if (!isObject(logs)) {
    errors.push(`${label} must retain stdout/stderr paths and SHA-256 evidence`)
    return
  }
  for (const stream of ["stdout", "stderr"]) {
    const hashField = `${stream}Sha256`
    if (!validArtifactPath(logs[stream]) || logs[stream] === "." || !SHA256.test(logs[hashField])) {
      errors.push(`${label}.${stream} must include a relative log path and ${hashField}`)
    }
  }
  if (logs.stdout === logs.stderr) errors.push(`${label} stdout and stderr destinations must be unique`)
}

function validateCollectors(collectors, errors) {
  if (collectors === undefined) return
  if (!Array.isArray(collectors) || collectors.length === 0) {
    errors.push("collectors must be a non-empty array when present")
    return
  }
  const ids = new Set()
  const logDestinations = new Set()
  collectors.forEach((collector, index) => {
    const prefix = `collectors[${index}]`
    if (!isObject(collector)) {
      errors.push(`${prefix} must be an object`)
      return
    }
    requireString(collector.id, `${prefix}.id`, errors)
    if (ids.has(collector.id)) errors.push(`${prefix}.id must be unique: ${collector.id}`)
    ids.add(collector.id)
    if (collector.required !== undefined && typeof collector.required !== "boolean") {
      errors.push(`${prefix}.required must be a boolean when present`)
    }
    requireEnum(
      collector.status,
      new Set(["completed", "failed", "not-available"]),
      `${prefix}.status`,
      errors
    )
    try {
      parseArgv(collector.argv)
    } catch {
      errors.push(`${prefix}.argv must be a non-empty exact string array`)
    }
    if (collector.status === "completed") validateCollectorLogs(collector.logs, `${prefix}.logs`, errors)
    else {
      requireString(collector.detail, `${prefix}.detail`, errors)
      if (collector.logs !== undefined) validateCollectorLogs(collector.logs, `${prefix}.logs`, errors)
    }
    for (const stream of ["stdout", "stderr"]) {
      const destination = collector.logs?.[stream]
      if (typeof destination !== "string") continue
      if (logDestinations.has(destination)) {
        errors.push(`${prefix}.logs.${stream} shares a collector log destination: ${destination}`)
      }
      logDestinations.add(destination)
    }
  })
}

export function inspectFindingsDocument(document) {
  const errors = []
  if (!isObject(document)) return ["findings document must be an object"]
  if (document.schemaVersion !== FINDINGS_SCHEMA_VERSION) {
    errors.push(`schemaVersion must be ${FINDINGS_SCHEMA_VERSION}`)
  }
  if (document.kind !== "code-maintenance-findings") {
    errors.push('kind must be "code-maintenance-findings"')
  }
  requireEnum(document.mode, new Set(MAINTENANCE_MODES), "mode", errors)
  if (!Array.isArray(document.findings)) {
    errors.push("findings must be an array")
    return errors
  }
  validateCollectors(document.collectors, errors)
  if (document.mode === "tech-debt-audit" && document.collectors === undefined) {
    errors.push("tech-debt-audit requires a non-empty collectors array")
  }

  const ids = new Set()
  document.findings.forEach((finding, index) => {
    const prefix = `findings[${index}]`
    if (!isObject(finding)) {
      errors.push(`${prefix} must be an object`)
      return
    }
    requireString(finding.id, `${prefix}.id`, errors)
    if (typeof finding.id === "string" && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(finding.id)) {
      errors.push(`${prefix}.id contains unsupported characters`)
    }
    if (ids.has(finding.id)) errors.push(`${prefix}.id must be unique: ${finding.id}`)
    ids.add(finding.id)
    requireString(finding.type, `${prefix}.type`, errors)
    requireString(finding.path, `${prefix}.path`, errors)
    requireString(finding.summary, `${prefix}.summary`, errors)
    if (typeof finding.path === "string" && finding.path.includes("\0")) {
      errors.push(`${prefix}.path contains NUL`)
    }
    if (finding.line !== undefined && (!Number.isInteger(finding.line) || finding.line < 1)) {
      errors.push(`${prefix}.line must be a positive integer`)
    }
    validateEvidence(finding.evidence, `${prefix}.evidence`, errors)

    if (!isObject(finding.action)) {
      errors.push(`${prefix}.action must be an object`)
    } else {
      requireEnum(finding.action.type, ACTIONS, `${prefix}.action.type`, errors)
      requireString(finding.action.description, `${prefix}.action.description`, errors)
    }
    requireEnum(finding.changeClass, CHANGE_CLASSES, `${prefix}.changeClass`, errors)

    if (!isObject(finding.risk)) {
      errors.push(`${prefix}.risk must be an object`)
    } else {
      requireEnum(finding.risk.level, RISK_LEVELS, `${prefix}.risk.level`, errors)
      requireEnum(finding.risk.behavior, BEHAVIOR_RISKS, `${prefix}.risk.behavior`, errors)
      for (const field of ["publicApi", "dynamicReferences", "entryPoint", "externalWrite"]) {
        requireEnum(finding.risk[field], TRI_STATE, `${prefix}.risk.${field}`, errors)
      }
    }

    if (document.mode === "remove-deadcode" && Array.isArray(finding.evidence)) {
      const evidenceTypes = new Set(finding.evidence.map((item) => item?.type))
      for (const type of DEADCODE_EVIDENCE) {
        if (!evidenceTypes.has(type)) errors.push(`${prefix}.evidence is missing ${type}`)
      }
    }
    if (
      document.mode === "remove-ai-slops" &&
      Array.isArray(finding.evidence) &&
      finding.evidence.length > 0 &&
      finding.evidence.every((item) => AUTHORSHIP_ONLY_EVIDENCE.has(item?.type))
    ) {
      errors.push(`${prefix} cannot be based only on AI authorship`)
    }
  })
  return errors
}

export function validateFindingsDocument(document) {
  const errors = inspectFindingsDocument(document)
  if (errors.length) {
    const error = new Error(`Invalid code-maintenance findings:\n- ${errors.join("\n- ")}`)
    error.errors = errors
    throw error
  }
  return document
}

function hasWindowsPathSyntax(value) {
  return (
    typeof value === "string" &&
    (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") || value.includes("\\"))
  )
}

function isAbsolutePortable(value) {
  return typeof value === "string" && (path.posix.isAbsolute(value) || path.win32.isAbsolute(value))
}

function normalizeProjectRoot(projectRoot) {
  if (typeof projectRoot !== "string" || !projectRoot.trim()) {
    throw new TypeError("projectRoot must be a non-empty absolute path")
  }
  if (hasWindowsPathSyntax(projectRoot)) {
    if (!path.win32.isAbsolute(projectRoot)) throw new Error("projectRoot must be absolute")
    return path.win32.normalize(projectRoot)
  }
  return path.resolve(projectRoot)
}

function resolvePortable(root, candidate) {
  const api = hasWindowsPathSyntax(root) || hasWindowsPathSyntax(candidate) ? path.win32 : path.posix
  if (!api.isAbsolute(root)) return { api, absolute: null, relative: null, inside: false }
  const absolute = api.isAbsolute(candidate) ? api.normalize(candidate) : api.resolve(root, candidate)
  const relative = api.relative(root, absolute)
  const inside =
    relative === "" ||
    (!relative.startsWith(`..${api.sep}`) && relative !== ".." && !api.isAbsolute(relative))
  return { api, absolute, relative, inside }
}

function nearestExisting(absolute) {
  let current = absolute
  for (;;) {
    try {
      fs.lstatSync(current)
      return current
    } catch (error) {
      if (error.code !== "ENOENT") throw error
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

function assertActualContainment(root, findingPath, approvedExternal) {
  if (process.platform !== "win32" && hasWindowsPathSyntax(root)) return
  if (!path.isAbsolute(root) || !fs.existsSync(root)) return
  const absolute = path.isAbsolute(findingPath) ? findingPath : path.resolve(root, findingPath)
  const realRoot = fs.realpathSync(root)
  const existing = nearestExisting(absolute)
  if (!existing) throw new Error(`Cannot validate finding path: ${findingPath}`)
  let real
  try {
    real = fs.realpathSync(existing)
  } catch (error) {
    throw new Error(`Cannot resolve finding path containment for ${findingPath}: ${error.message}`)
  }
  const relative = path.relative(realRoot, real)
  const inside =
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  if (!inside && !approvedExternal) {
    throw new Error(
      `Finding path resolves outside the project through a symlink or absolute path: ${findingPath}`
    )
  }
}

function validateFindingLocation(finding, projectRoot, approvedIds) {
  const resolved = resolvePortable(projectRoot, finding.path)
  const approvedExternal =
    approvedIds.has(finding.id) &&
    finding.action?.type === "external-write" &&
    finding.risk?.externalWrite === "yes"
  if (!resolved.inside && !approvedExternal) {
    throw new Error(
      `Finding ${finding.id} path must stay inside the project root without explicit external-write approval: ${finding.path}`
    )
  }
  if (resolved.inside || approvedExternal) {
    assertActualContainment(projectRoot, finding.path, approvedExternal)
  }
}

function deadcodeEvidenceRefuted(finding) {
  return finding.evidence.some(
    (item) => DEADCODE_EVIDENCE.includes(item.type) && !item.supportsFinding
  )
}

export function classifyFinding(finding, mode, approvedIds = new Set()) {
  const reasons = []
  let execution = "review-required"
  let approvalRequired = false

  if (mode === "tech-debt-audit") {
    return {
      execution: "report-only",
      approvalRequired: false,
      approvalSatisfied: false,
      autoExecutable: false,
      reasons: ["Audits never execute source changes"],
    }
  }
  if (finding.action.type === "external-write" || finding.risk.externalWrite !== "no") {
    const approvalSatisfied = approvedIds.has(finding.id)
    return {
      execution: approvalSatisfied ? "manual-only" : "approval-required",
      approvalRequired: true,
      approvalSatisfied,
      autoExecutable: false,
      externalEvidenceRequired: true,
      reasons: [
        "Approved external writes are manual-only and require separate external evidence",
        ...(approvalSatisfied ? [] : ["External writes require explicit approval"]),
      ],
    }
  }
  if (finding.changeClass === "manual-only" || finding.action.type === "review") {
    return {
      execution: "manual-only",
      approvalRequired: false,
      approvalSatisfied: false,
      autoExecutable: false,
      reasons: ["The finding requires human analysis rather than an edit"],
    }
  }
  if (mode === "refactor" && finding.risk.behavior !== "preserved") {
    return {
      execution: "manual-only",
      approvalRequired: false,
      approvalSatisfied: false,
      autoExecutable: false,
      reasons: ["Behavior-changing work is not a behavior-preserving refactor"],
    }
  }
  if (mode === "remove-ai-slops" && finding.risk.behavior !== "preserved") {
    return {
      execution: "manual-only",
      approvalRequired: false,
      approvalSatisfied: false,
      autoExecutable: false,
      reasons: ["Behavior-risk cleanup is manual-only"],
    }
  }
  const contradictory = finding.evidence.some((item) => !item.supportsFinding)
  const supported = finding.evidence.some((item) => item.supportsFinding)
  if (!supported || contradictory || (mode === "remove-deadcode" && deadcodeEvidenceRefuted(finding))) {
    return {
      execution: "rejected",
      approvalRequired: false,
      approvalSatisfied: false,
      autoExecutable: false,
      reasons: [
        contradictory
          ? "Evidence contradicts the actionable finding"
          : "Actionable findings require supporting non-refuted evidence",
      ],
    }
  }

  if (finding.risk.level !== "low") reasons.push(`Risk is ${finding.risk.level}`)
  if (finding.risk.behavior !== "preserved") reasons.push("Behavior is not proven preserved")
  for (const [field, label] of [
    ["publicApi", "Public API risk"],
    ["dynamicReferences", "Dynamic reachability risk"],
    ["entryPoint", "Entry-point risk"],
    ["externalWrite", "External-write risk"],
  ]) {
    if (finding.risk[field] !== "no") reasons.push(`${label} is ${finding.risk[field]}`)
  }
  if (finding.action.type === "delete-file") reasons.push("File deletion requires explicit approval")
  if (finding.action.type === "external-write") reasons.push("External writes require explicit approval")
  approvalRequired = reasons.length > 0

  const approvalSatisfied = approvalRequired && approvedIds.has(finding.id)
  if (approvalRequired && !approvalSatisfied) execution = "approval-required"
  else if (finding.changeClass === "deterministic-autofix") {
    execution = approvalRequired ? "approved" : "ready"
  }

  return {
    execution,
    approvalRequired,
    approvalSatisfied,
    // Approval never turns an external or risky operation into an automatic one.
    autoExecutable:
      execution === "ready" && finding.changeClass === "deterministic-autofix" && !approvalRequired,
    reasons,
  }
}

function campaignMetrics(planOrFindings) {
  const entries = Array.isArray(planOrFindings.entries)
    ? planOrFindings.entries.filter((entry) =>
        ["ready", "review-required", "approval-required", "approved"].includes(entry.execution)
      )
    : Array.isArray(planOrFindings.findings)
      ? planOrFindings.findings.filter(
          (finding) => finding.changeClass !== "manual-only" && finding.action?.type !== "review"
        )
      : []
  const targets = new Set(entries.map((entry) => entry.path).filter(Boolean))
  return { actionable: entries.length, targets: targets.size }
}

export function shouldUseDurableCampaign(planOrFindings) {
  const metrics = campaignMetrics(planOrFindings)
  return (
    metrics.actionable > CAMPAIGN_FINDING_THRESHOLD && metrics.targets >= CAMPAIGN_TARGET_THRESHOLD
  )
}

function normalizePlanCommand(command, index, prefix) {
  if (Array.isArray(command)) return { name: `${prefix}-${index + 1}`, argv: parseArgv(command) }
  if (!isObject(command)) throw new TypeError(`${prefix} ${index + 1} must be an exact command object`)
  return {
    name: typeof command.name === "string" && command.name ? command.name : `${prefix}-${index + 1}`,
    argv: parseArgv(command.argv),
  }
}

function normalizePlanCommands(document) {
  if (document.executionCommands !== undefined && !Array.isArray(document.executionCommands)) {
    throw new TypeError("executionCommands must be an ordered array")
  }
  if (document.commands !== undefined && !Array.isArray(document.commands)) {
    throw new TypeError("commands must be an ordered array")
  }
  if (document.noOp !== undefined && typeof document.noOp !== "boolean") {
    throw new TypeError("noOp must be a boolean")
  }
  const executionCommands = (document.executionCommands || []).map((execution, index) => {
    if (!isObject(execution)) throw new TypeError(`execution ${index + 1} must be an object`)
    if (typeof execution.findingId !== "string" || !execution.findingId.trim()) {
      throw new TypeError(`executionCommands[${index}].findingId must be a non-empty string`)
    }
    return {
      findingId: execution.findingId,
      ...normalizePlanCommand(execution, index, "execution"),
    }
  })
  const commands = (document.commands || []).map((command, index) =>
    normalizePlanCommand(command, index, "command")
  )
  return { executionCommands, commands, noOp: document.noOp === true }
}

function normalizePlanCollectors(document) {
  return (document.collectors || []).map((collector) => ({
    ...JSON.parse(JSON.stringify(collector)),
    required: collector.required !== false,
    argv: parseArgv(collector.argv),
  }))
}

export function buildPlan(
  document,
  { findingsPath = null, approvedIds = [], projectRoot = process.cwd() } = {}
) {
  validateFindingsDocument(document)
  const root = normalizeProjectRoot(projectRoot)
  const runSpecification = normalizePlanCommands(document)
  const collectors = normalizePlanCollectors(document)
  const approvals = [...new Set(approvedIds)].sort()
  const knownIds = new Set(document.findings.map((finding) => finding.id))
  for (const execution of runSpecification.executionCommands) {
    if (!knownIds.has(execution.findingId)) {
      throw new Error(`Execution references unknown finding: ${execution.findingId}`)
    }
  }
  for (const id of approvals) {
    if (!knownIds.has(id)) throw new Error(`Cannot approve unknown finding: ${id}`)
  }
  const approved = new Set(approvals)
  for (const finding of document.findings) validateFindingLocation(finding, root, approved)
  const entries = document.findings.map((finding) => ({
    id: finding.id,
    path: finding.path,
    action: finding.action.type,
    changeClass: finding.changeClass,
    ...classifyFinding(finding, document.mode, approved),
  }))
  const plan = {
    schemaVersion: 1,
    kind: "code-maintenance-plan",
    mode: document.mode,
    projectRoot: root,
    findingsPath: findingsPath ? path.resolve(findingsPath) : null,
    findingsSha256: findingsPath ? hashFile(findingsPath) : sha256(JSON.stringify(document)),
    approvals,
    findings: JSON.parse(JSON.stringify(document.findings)),
    entries,
    collectors,
    executionCommands: runSpecification.executionCommands,
    commands: runSpecification.commands,
    noOp: runSpecification.noOp,
    campaign: {
      required: false,
      threshold: CAMPAIGN_FINDING_THRESHOLD,
      targetThreshold: CAMPAIGN_TARGET_THRESHOLD,
      state: "not-initialized",
    },
  }
  plan.campaign.required = shouldUseDurableCampaign(plan)
  return plan
}

function validArtifactPath(value) {
  if (typeof value !== "string" || !value || value.includes("\0") || value.includes("\\")) {
    return false
  }
  if (path.posix.isAbsolute(value) || path.win32.isAbsolute(value)) return false
  if (value === ".") return true
  return value.split("/").every((segment) => segment && segment !== "." && segment !== "..")
}

function validateArtifactEntries(entries, label, errors) {
  if (!Array.isArray(entries)) {
    errors.push(`${label} must be an artifact array`)
    return false
  }
  const paths = new Set()
  let valid = true
  entries.forEach((entry, index) => {
    const prefix = `${label}[${index}]`
    if (!isObject(entry) || !validArtifactPath(entry.path)) {
      errors.push(`${prefix} has an invalid artifact path or structure`)
      valid = false
      return
    }
    if (paths.has(entry.path)) {
      errors.push(`${prefix}.path must be unique`)
      valid = false
    }
    paths.add(entry.path)
    for (const field of ["dev", "ino", "mode", "uid", "gid"]) {
      if (entry[field] !== undefined && (typeof entry[field] !== "string" || !entry[field])) {
        errors.push(`${prefix}.${field} has an invalid file identity`)
        valid = false
      }
    }
    if (entry.nlink !== undefined && (!Number.isInteger(entry.nlink) || entry.nlink < 0)) {
      errors.push(`${prefix}.nlink has an invalid hardlink count`)
      valid = false
    }
    for (const field of ["mtimeMs", "ctimeMs"]) {
      if (entry[field] !== undefined && !Number.isFinite(entry[field])) {
        errors.push(`${prefix}.${field} has an invalid timestamp`)
        valid = false
      }
    }
    if (entry.type === "file") {
      if (!Number.isInteger(entry.size) || entry.size < 0 || !SHA256.test(entry.sha256)) {
        errors.push(`${prefix} has an invalid file size or hash`)
        valid = false
      }
    } else if (entry.type === "symlink") {
      if (typeof entry.target !== "string" || !entry.target) {
        errors.push(`${prefix} has an invalid symlink target`)
        valid = false
      }
      if (entry.resolvedTarget !== null && typeof entry.resolvedTarget !== "string") {
        errors.push(`${prefix}.resolvedTarget must be a string or null`)
        valid = false
      }
      if (entry.targetInsideProject !== null && typeof entry.targetInsideProject !== "boolean") {
        errors.push(`${prefix}.targetInsideProject must be a boolean or null`)
        valid = false
      }
    } else if (entry.type === "special") {
      if (typeof entry.mode !== "string" || typeof entry.rdev !== "string") {
        errors.push(`${prefix} has invalid special-file identity metadata`)
        valid = false
      }
    } else if (entry.type !== "directory") {
      errors.push(`${prefix}.type must be file, symlink, directory, or special`)
      valid = false
    }
  })
  return valid
}

function validateArtifactDiff(before, after, diff, label, errors) {
  const beforeValid = validateArtifactEntries(before, `${label}.before`, errors)
  const afterValid = validateArtifactEntries(after, `${label}.after`, errors)
  if (!Array.isArray(diff)) {
    errors.push(`${label} diff must be an array`)
    return
  }
  if (beforeValid && afterValid) {
    const expected = diffArtifactSnapshots(before, after)
    if (!isDeepStrictEqual(diff, expected)) {
      errors.push(`${label} diff is not consistent with its before/after artifacts`)
    }
  }
}

function validateError(value, label, errors, nullable = true) {
  if (value === null && nullable) return
  if (!isObject(value) || typeof value.name !== "string" || typeof value.message !== "string") {
    errors.push(`${label} must be ${nullable ? "null or " : ""}a complete error object`)
  }
}

function validateLogReference(reportDirectory, reference, hash, label, errors) {
  if (!validArtifactPath(reference) || !SHA256.test(hash)) {
    errors.push(`${label} must contain a relative log path and SHA-256`)
    return
  }
  if (!reportDirectory) return
  const absolute = path.resolve(reportDirectory, reference)
  const relative = path.relative(reportDirectory, absolute)
  if (relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    errors.push(`${label} escapes the report directory`)
    return
  }
  try {
    if (hashFile(absolute) !== hash) errors.push(`${label} does not match the retained log bytes`)
  } catch (error) {
    errors.push(`${label} cannot be read: ${error.message}`)
  }
}

function validateCommand(command, label, errors, reportDirectory, execution = false, collector = false) {
  if (!isObject(command)) {
    errors.push(`${label} must be a complete command object`)
    return
  }
  requireString(command.name, `${label}.name`, errors)
  if (execution) requireString(command.findingId, `${label}.findingId`, errors)
  if (collector) {
    requireString(command.collectorId, `${label}.collectorId`, errors)
    if (typeof command.required !== "boolean") errors.push(`${label}.required must be boolean`)
    requireEnum(
      command.declaredStatus,
      new Set(["completed", "failed", "not-available"]),
      `${label}.declaredStatus`,
      errors
    )
    if (command.evidenceError !== null && typeof command.evidenceError !== "string") {
      errors.push(`${label}.evidenceError must be a string or null`)
    }
  }
  try {
    if (!Array.isArray(command.argv)) throw new Error("missing")
    for (const argument of command.argv) {
      if (typeof argument !== "string" || argument.includes("\0")) throw new Error("invalid")
    }
    if (!command.argv.length || !command.argv[0]) throw new Error("empty")
  } catch {
    errors.push(`${label}.argv must be a non-empty exact string array`)
  }
  if (!["completed", "failed", "not-run"].includes(command.status)) {
    errors.push(`${label}.status is invalid`)
  }
  if (command.status === "not-run") {
    if (command.startedAt !== null || command.durationMs !== 0 || command.logs !== null) {
      errors.push(`${label} has inconsistent not-run fields`)
    }
  } else {
    if (typeof command.startedAt !== "string" || !Number.isFinite(Date.parse(command.startedAt))) {
      errors.push(`${label}.startedAt is invalid`)
    }
    if (typeof command.durationMs !== "number" || command.durationMs < 0) {
      errors.push(`${label}.durationMs is invalid`)
    }
    if (!isObject(command.logs)) errors.push(`${label}.logs must retain stdout and stderr`)
    else {
      validateLogReference(
        reportDirectory,
        command.logs.stdout,
        command.logs.stdoutSha256,
        `${label}.logs.stdout`,
        errors
      )
      validateLogReference(
        reportDirectory,
        command.logs.stderr,
        command.logs.stderrSha256,
        `${label}.logs.stderr`,
        errors
      )
    }
  }
  if (command.exitCode !== null && !Number.isInteger(command.exitCode)) {
    errors.push(`${label}.exitCode must be an integer or null`)
  }
  if (command.signal !== null && typeof command.signal !== "string") {
    errors.push(`${label}.signal must be a string or null`)
  }
  if (typeof command.timedOut !== "boolean") errors.push(`${label}.timedOut must be boolean`)
  validateError(command.spawnError, `${label}.spawnError`, errors)
  validateError(command.logError, `${label}.logError`, errors)
  if (command.terminationError !== null && typeof command.terminationError !== "string") {
    errors.push(`${label}.terminationError must be a string or null`)
  }
  if (
    command.status === "completed" &&
    (command.exitCode !== 0 ||
      command.signal !== null ||
      command.timedOut !== false ||
      command.spawnError !== null ||
      command.terminationError !== null ||
      command.logError !== null ||
      (collector && command.evidenceError !== null))
  ) {
    errors.push(`${label} did not complete successfully`)
  }
  if (execution) {
    if (!isObject(command.artifacts)) errors.push(`${label}.artifacts is missing`)
    else {
      validateArtifactDiff(
        command.artifacts.before,
        command.artifacts.after,
        command.changedArtifacts,
        `${label}.artifacts`,
        errors
      )
    }
  }
}

function orderedCommandSpec(command, kind) {
  if (kind === "execution") {
    return { findingId: command?.findingId, name: command?.name, argv: command?.argv }
  }
  if (kind === "collector") {
    return {
      collectorId: command?.collectorId,
      required: command?.required,
      declaredStatus: command?.declaredStatus,
      argv: command?.argv,
    }
  }
  return { name: command?.name, argv: command?.argv }
}

function plannedCommandSpec(command, kind) {
  if (kind === "execution") return orderedCommandSpec(command, kind)
  if (kind === "collector") {
    return {
      collectorId: command?.id,
      required: command?.required !== false,
      declaredStatus: command?.status,
      argv: command?.argv,
    }
  }
  return orderedCommandSpec(command, kind)
}

function validateOrderedCommands(actual, planned, kind, errors) {
  if (!Array.isArray(actual) || !Array.isArray(planned)) return
  const actualSpecs = actual.map((command) => orderedCommandSpec(command, kind))
  const plannedSpecs = planned.map((command) => plannedCommandSpec(command, kind))
  if (!isDeepStrictEqual(actualSpecs, plannedSpecs)) {
    errors.push(`Verification ${kind} commands do not match the exact ordered plan specifications`)
  }
}

function validateUniquePredeterminedLogs(report, verificationPath, errors) {
  const seen = new Map()
  for (const [field, prefix] of [
    ["collectorCommands", "collector"], ["executionCommands", "execution"], ["commands", "command"],
  ]) {
    if (!Array.isArray(report[field])) continue
    report[field].forEach((command, index) => {
      if (!isObject(command?.logs)) return
      for (const stream of ["stdout", "stderr"]) {
        const reference = command.logs[stream]
        if (typeof reference !== "string") continue
        if (seen.has(reference)) {
          errors.push(`Verification log destination is shared, not unique: ${reference} (${seen.get(reference)} and ${prefix} ${index + 1} ${stream})`)
        }
        seen.set(reference, `${prefix} ${index + 1} ${stream}`)
        if (verificationPath) {
          const absoluteReport = path.resolve(verificationPath)
          const stem = `${prefix}-${String(index + 1).padStart(2, "0")}`
          const expectedAbsolute = path.join(`${absoluteReport}.logs`, `${stem}.${stream}.log`)
          const expected = path.relative(path.dirname(absoluteReport), expectedAbsolute).split(path.sep).join("/")
          if (reference !== expected) {
            errors.push(`Verification ${prefix} ${index + 1} ${stream} log is not at its predetermined destination: expected ${expected}`)
          }
        }
      }
    })
  }
}

export function assessVerificationReport(
  report,
  expectedPlanSha256,
  { planPath = null, verificationPath = null, projectRoot = null, expectedPlan = null } = {}
) {
  const errors = []
  if (!isObject(report)) return ["Verification report must be an object"]
  if (report.schemaVersion !== 1 || report.kind !== "verification-report") {
    errors.push("Verification report has an unsupported schema or kind")
  }
  if (!isObject(report.plan) || report.plan.sha256 !== expectedPlanSha256) {
    errors.push("Verification report is not bound to this exact plan")
  } else {
    if (!SHA256.test(report.plan.sha256) || !isAbsolutePortable(report.plan.path)) {
      errors.push("Verification report plan path or hash is malformed")
    }
    if (planPath && report.plan.path !== path.resolve(planPath)) {
      errors.push("Verification report is bound to a different plan path")
    }
  }
  if (projectRoot && report.cwd !== projectRoot) {
    errors.push("Verification report project root does not match the plan")
  }
  if (!isAbsolutePortable(report.cwd)) errors.push("Verification report cwd must be absolute")
  validateError(report.discoveryError, "Verification discoveryError", errors)
  if (report.discoveryError) errors.push("Verification command discovery failed")
  if (!Array.isArray(report.lifecycleErrors)) errors.push("Verification lifecycleErrors must be an array")
  else {
    report.lifecycleErrors.forEach((error, index) =>
      validateError(error, `Verification lifecycleErrors[${index}]`, errors, false)
    )
    if (report.lifecycleErrors.length) errors.push("Verification lifecycle failed")
  }
  for (const field of ["startedAt", "finishedAt"]) {
    if (typeof report[field] !== "string" || !Number.isFinite(Date.parse(report[field]))) {
      errors.push(`Verification report ${field} is invalid`)
    }
  }
  if (!Number.isInteger(report.exitCode)) errors.push("Verification report exitCode must be an integer")
  if (typeof report.ok !== "boolean" || !["passed", "failed"].includes(report.status)) {
    errors.push("Verification report status fields are malformed")
  }
  if (report.ok !== (report.status === "passed")) {
    errors.push("Verification report ok and status are inconsistent")
  }
  if (report.status === "passed" && report.exitCode !== 0) {
    errors.push("A passing verification report must have exit code zero")
  }
  if (report.status === "failed" && report.exitCode === 0) {
    errors.push("A failed verification report must have a non-zero exit code")
  }

  const reportDirectory = verificationPath ? path.dirname(path.resolve(verificationPath)) : null
  if (!Array.isArray(report.commands) || report.commands.length === 0) {
    errors.push("Verification report contains no executed checks")
  } else {
    report.commands.forEach((command, index) => {
      validateCommand(command, `Verification command ${index + 1}`, errors, reportDirectory)
      if (report.status === "passed" && command?.status !== "completed") {
        errors.push(`Verification command ${index + 1} did not complete successfully`)
      }
    })
  }
  if (!Array.isArray(report.executionCommands)) errors.push("Verification executionCommands must be an array")
  else {
    report.executionCommands.forEach((command, index) =>
      validateCommand(command, `Execution command ${index + 1}`, errors, reportDirectory, true)
    )
    if (report.status === "passed" && report.executionCommands.some((command) => command?.status !== "completed")) {
      errors.push("A passing report cannot contain failed or unrun executions")
    }
    if (!Array.isArray(report.executedFindingIds)) errors.push("Verification executedFindingIds must be an array")
    else {
      const actual = [
        ...new Set(
          report.executionCommands
            .filter((command) => command?.status !== "not-run")
            .map((command) => command?.findingId)
        ),
      ].sort()
      const declared = [...report.executedFindingIds].sort()
      if (!isDeepStrictEqual(declared, actual) || new Set(declared).size !== declared.length) {
        errors.push("Verification executedFindingIds do not match execution command evidence")
      }
    }
  }
  if (!Array.isArray(report.collectorCommands)) errors.push("Verification collectorCommands must be an array")
  else {
    report.collectorCommands.forEach((command, index) =>
      validateCommand(command, `Collector command ${index + 1}`, errors, reportDirectory, false, true)
    )
    if (report.status === "passed" && report.collectorCommands.some((command) =>
      command?.required && (command?.status !== "completed" || command?.declaredStatus !== "completed" || command?.evidenceError !== null)
    )) {
      errors.push("A passing report cannot contain failed, partial, or mismatched required collectors")
    }
  }
  if (expectedPlan) {
    validateOrderedCommands(report.commands, expectedPlan.commands, "command", errors)
    validateOrderedCommands(report.executionCommands, expectedPlan.executionCommands, "execution", errors)
    validateOrderedCommands(report.collectorCommands, expectedPlan.collectors, "collector", errors)
    const required = (expectedPlan.collectors || []).filter((collector) => collector.required !== false).map((collector) => collector.id)
    if (!isDeepStrictEqual(report.requiredCollectorIds, required)) {
      errors.push("Verification required collector IDs do not match the validated plan")
    }
  }
  validateUniquePredeterminedLogs(report, verificationPath, errors)

  if (!isObject(report.artifacts)) errors.push("Verification execution artifacts are missing")
  else {
    validateArtifactDiff(
      report.artifacts.before,
      report.artifacts.after,
      report.changedArtifacts,
      "Execution artifacts",
      errors
    )
  }
  if (
    Array.isArray(report.executionCommands) &&
    report.executionCommands.length > 0 &&
    isObject(report.artifacts)
  ) {
    const first = report.executionCommands[0]
    const last = report.executionCommands.at(-1)
    if (!isDeepStrictEqual(report.artifacts.before, first?.artifacts?.before)) {
      errors.push("Execution snapshot chain does not start at the aggregate baseline")
    }
    if (!isDeepStrictEqual(report.artifacts.after, last?.artifacts?.after)) {
      errors.push("Execution snapshot chain does not end at the aggregate post-execution snapshot")
    }
    for (let index = 1; index < report.executionCommands.length; index += 1) {
      if (
        !isDeepStrictEqual(
          report.executionCommands[index - 1]?.artifacts?.after,
          report.executionCommands[index]?.artifacts?.before
        )
      ) {
        errors.push(`Execution snapshot chain is broken before command ${index + 1}`)
      }
    }
  }
  if (!isObject(report.verificationArtifacts)) errors.push("Verification-phase artifacts are missing")
  else {
    validateArtifactDiff(
      report.verificationArtifacts.before,
      report.verificationArtifacts.after,
      report.verificationChangedArtifacts,
      "Verification artifacts",
      errors
    )
    if (
      Array.isArray(report.commands) &&
      report.commands.some((command) => command?.status !== "not-run") &&
      isObject(report.artifacts) &&
      !isDeepStrictEqual(report.verificationArtifacts.before, report.artifacts.after)
    ) {
      errors.push("Verification did not start from the post-execution snapshot")
    }
  }
  if (report.ok !== true || report.status !== "passed" || report.exitCode !== 0) {
    errors.push("Verification report is not successful")
  }
  return errors
}

function writeJsonAtomic(filePath, value, { noClobber = false } = {}) {
  const absolute = path.resolve(filePath)
  fs.mkdirSync(path.dirname(absolute), { recursive: true })
  if (noClobber && fs.existsSync(absolute)) {
    throw new Error(`Evidence destination already exists: ${absolute}`)
  }
  const temporary = `${absolute}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" })
    if (noClobber) fs.linkSync(temporary, absolute)
    else fs.renameSync(temporary, absolute)
  } finally {
    fs.rmSync(temporary, { force: true })
  }
}

function validateAndRebuildPlan(plan) {
  const errors = []
  let rebuilt = null
  if (!isObject(plan)) return { errors: ["Code-maintenance plan must be an object"], rebuilt }
  if (plan.schemaVersion !== 1 || plan.kind !== "code-maintenance-plan") {
    errors.push("Code-maintenance plan has an unsupported schema or kind")
  }
  if (!MAINTENANCE_MODES.includes(plan.mode)) errors.push("Code-maintenance plan mode is invalid")
  if (!isAbsolutePortable(plan.projectRoot)) errors.push("Code-maintenance plan projectRoot must be absolute")
  if (typeof plan.findingsPath !== "string" || !path.isAbsolute(plan.findingsPath)) {
    errors.push("Code-maintenance plan must retain an absolute original findings path")
  }
  if (!SHA256.test(plan.findingsSha256)) errors.push("Code-maintenance plan findingsSha256 is invalid")
  if (!Array.isArray(plan.approvals)) errors.push("Code-maintenance plan approvals must be an array")
  if (!Array.isArray(plan.findings)) errors.push("Code-maintenance plan findings must be an array")
  if (!Array.isArray(plan.entries)) errors.push("Code-maintenance plan entries must be an array")
  if (!Array.isArray(plan.collectors)) errors.push("Code-maintenance plan collectors must be an array")
  if (!Array.isArray(plan.executionCommands)) errors.push("Code-maintenance plan executionCommands must be an ordered array")
  if (!Array.isArray(plan.commands)) errors.push("Code-maintenance plan commands must be an ordered array")
  if (typeof plan.noOp !== "boolean") errors.push("Code-maintenance plan noOp must be boolean")
  if (!isObject(plan.campaign)) errors.push("Code-maintenance plan campaign data is missing")
  if (errors.length) return { errors, rebuilt }

  try {
    const findingsBytes = fs.readFileSync(plan.findingsPath)
    if (sha256(findingsBytes) !== plan.findingsSha256) {
      errors.push("Original findings bytes do not match findingsSha256")
    }
    const original = JSON.parse(findingsBytes.toString("utf8"))
    validateFindingsDocument(original)
    if (original.mode !== plan.mode) errors.push("Original findings mode does not match the plan")
    if (!isDeepStrictEqual(plan.findings, original.findings)) {
      errors.push("Embedded plan findings do not match the original findings bytes")
    }
    rebuilt = buildPlan(original, {
      findingsPath: plan.findingsPath,
      projectRoot: plan.projectRoot,
      approvedIds: plan.approvals,
    })
    for (const field of [
      "approvals", "entries", "campaign", "collectors", "executionCommands", "commands", "noOp",
    ]) {
      if (!isDeepStrictEqual(plan[field], rebuilt[field])) {
        errors.push(`Code-maintenance plan ${field} were not rebuilt from validated findings and approvals`)
      }
    }
    for (const collector of rebuilt.collectors) {
      if (collector.status !== "completed" && !collector.logs) continue
      for (const stream of ["stdout", "stderr"]) {
        validateLogReference(
          path.dirname(plan.findingsPath),
          collector.logs?.[stream],
          collector.logs?.[`${stream}Sha256`],
          `Collector ${collector.id} ${stream}`,
          errors
        )
      }
    }
    if (plan.projectRoot !== rebuilt.projectRoot || plan.findingsPath !== rebuilt.findingsPath) {
      errors.push("Code-maintenance plan source paths are inconsistent")
    }
  } catch (error) {
    errors.push(`Cannot validate original findings and rebuild plan: ${error.message}`)
  }
  return { errors, rebuilt }
}

function findingOwnsArtifact(projectRoot, finding, artifactPath) {
  const resolved = resolvePortable(projectRoot, finding.path)
  if (!resolved.inside) return false
  const findingPath = resolved.relative.replaceAll(resolved.api.sep, "/")
  return (
    findingPath === "" ||
    findingPath === "." ||
    artifactPath === findingPath ||
    artifactPath.startsWith(`${findingPath}/`)
  )
}

function hardlinkMembershipChange(change) {
  return Number.isInteger(change?.before?.nlink) && Number.isInteger(change?.after?.nlink) &&
    change.before.nlink !== change.after.nlink
}

function substantiveChange(change) {
  if (!isObject(change)) return false
  if (change.change === "added" || change.change === "removed") return true
  if (change.before?.type !== change.after?.type) return true
  if (change.after?.type === "file") return change.before?.sha256 !== change.after?.sha256
  if (change.after?.type === "symlink") return change.before?.target !== change.after?.target
  return false
}

/** Internal recorder; only runAndRecord supplies same-operation trusted context. */
function recordOutcome({
  planPath,
  verificationPath,
  outputPath,
  executedFindingIds = [],
  noOp = false,
  trustedContext = null,
}) {
  const absolutePlanPath = path.resolve(planPath)
  const absoluteVerificationPath = path.resolve(verificationPath)
  const absoluteOutputPath = path.resolve(outputPath)
  if (fs.existsSync(absoluteOutputPath)) {
    throw new Error(`Evidence destination already exists: ${absoluteOutputPath}`)
  }
  let planBytes = null
  let plan = null
  let planLoadError = null
  try {
    planBytes = fs.readFileSync(absolutePlanPath)
    plan = JSON.parse(planBytes.toString("utf8"))
  } catch (error) {
    planLoadError = `Cannot read or parse code-maintenance plan: ${error.message}`
  }
  const currentPlanSha256 = planBytes === null ? null : sha256(planBytes)
  const planSha256 = trustedContext?.initialPlanSha256 || currentPlanSha256
  const rebuiltOutcome = planLoadError
    ? { errors: [planLoadError], rebuilt: null }
    : validateAndRebuildPlan(plan)
  const safetyErrors = [...rebuiltOutcome.errors]
  if (trustedContext?.initialPlanSha256 && currentPlanSha256 !== trustedContext.initialPlanSha256) {
    safetyErrors.push("Plan bytes were deleted or replaced during the trusted operation")
  }
  const effectivePlan = trustedContext?.initialPlan || rebuiltOutcome.rebuilt
  const entries = new Map((effectivePlan?.entries || []).map((entry) => [entry.id, entry]))
  const findings = new Map((effectivePlan?.findings || []).map((finding) => [finding.id, finding]))

  let report = null
  let reportBytes = null
  let reportLoadError = null
  try {
    reportBytes = fs.readFileSync(absoluteVerificationPath)
    report = JSON.parse(reportBytes.toString("utf8"))
  } catch (error) {
    reportLoadError = `Cannot read verification report: ${error.message}`
  }
  const verificationErrors = reportLoadError
    ? [reportLoadError]
    : assessVerificationReport(report, planSha256, {
        planPath: absolutePlanPath,
        verificationPath: absoluteVerificationPath,
        projectRoot: effectivePlan?.projectRoot || plan?.projectRoot || null,
        expectedPlan: trustedContext ? effectivePlan : null,
      })
  if (trustedContext && report && !isDeepStrictEqual(report, trustedContext.report)) {
    verificationErrors.push("Retained verification bytes differ from the same-operation report")
  }

  if (trustedContext) {
    executedFindingIds = (effectivePlan?.executionCommands || []).map((command) => command.findingId)
    noOp = effectivePlan?.noOp === true
  } else {
    if (!Array.isArray(executedFindingIds) || executedFindingIds.some((id) => typeof id !== "string")) {
      throw new TypeError("executedFindingIds must be an array of finding ID strings")
    }
    if (typeof noOp !== "boolean") throw new TypeError("noOp must be a boolean")
  }
  const executed = [...new Set(executedFindingIds)].sort()
  const mode = effectivePlan?.mode || plan?.mode || null
  const reportExecuted = Array.isArray(report?.executedFindingIds)
    ? [...new Set(report.executedFindingIds)].sort()
    : []
  if (!isDeepStrictEqual(executed, reportExecuted)) {
    safetyErrors.push("Executed finding IDs do not match the verification execution evidence")
  }
  for (const id of executed) {
    const entry = entries.get(id)
    if (!entry) safetyErrors.push(`Executed finding is absent from the validated plan: ${id}`)
    else if (!["ready", "review-required", "approved"].includes(entry.execution)) {
      safetyErrors.push(`Finding ${id} was not eligible for execution: ${entry.execution}`)
    }
  }

  const executionCommands = Array.isArray(report?.executionCommands)
    ? report.executionCommands.filter(isObject)
    : []
  for (const id of executed) {
    const completed = executionCommands.filter((command) => command.findingId === id && command.status === "completed")
    if (!completed.length) safetyErrors.push(`Executed finding ${id} has no completed execution-backed changed artifacts`)
  }
  for (const command of executionCommands) {
    const finding = findings.get(command.findingId)
    if (!finding || !Array.isArray(command.changedArtifacts)) continue
    const substantiveOwnedChanges = command.changedArtifacts.filter((change) =>
      isObject(change) && typeof change.path === "string" &&
      findingOwnsArtifact(effectivePlan?.projectRoot || "", finding, change.path) &&
      substantiveChange(change)
    )
    if (command.status === "completed" && substantiveOwnedChanges.length === 0) {
      safetyErrors.push(`Execution for ${command.findingId} is a no-op or has no substantive target byte change`)
    }
    for (const change of command.changedArtifacts) {
      if (
        !isObject(change) || typeof change.path !== "string" ||
        !findingOwnsArtifact(effectivePlan?.projectRoot || "", finding, change.path)
      ) {
        safetyErrors.push(`Execution for ${command.findingId} changed ${change?.path || "an artifact"} outside its declared scope`)
      }
      if (change?.before?.type === "special" || change?.after?.type === "special") {
        safetyErrors.push(`Execution for ${command.findingId} changed unsupported special-file artifact ${change.path}`)
      }
      if (hardlinkMembershipChange(change)) {
        safetyErrors.push(`Execution for ${command.findingId} changed hardlink membership or link count at ${change.path}`)
      }
      if (change?.after?.type === "symlink" && change.after.targetInsideProject === false) {
        safetyErrors.push(`Execution for ${command.findingId} retargeted ${change.path} to an unapproved external target`)
      }
    }
  }
  if (effectivePlan && Array.isArray(report?.changedArtifacts)) {
    for (const change of report.changedArtifacts) {
      if (!isObject(change) || typeof change.path !== "string") continue
      const owned = executed.some((id) => {
        const finding = findings.get(id)
        return finding && findingOwnsArtifact(effectivePlan.projectRoot, finding, change.path)
      })
      if (!owned) safetyErrors.push(`Unexpected changed artifact is outside every executed finding scope: ${change.path}`)
      if (change.after?.type === "symlink" && change.after.targetInsideProject === false) {
        safetyErrors.push(`Changed symlink ${change.path} has an unapproved external target`)
      }
    }
  }
  if (mode === "tech-debt-audit" && Array.isArray(report?.changedArtifacts) && report.changedArtifacts.length > 0) {
    safetyErrors.push("Read-only audit collectors changed project artifacts")
  }

  if (
    Array.isArray(report?.verificationChangedArtifacts) &&
    report.verificationChangedArtifacts.length > 0
  ) {
    safetyErrors.push(
      "Verification-phase changed artifacts are unbound; capture every mutation in the execution phase"
    )
  }
  if (mode && mode !== "tech-debt-audit" && executed.length === 0 && !noOp) {
    safetyErrors.push("Mutating modes require executed finding IDs or an explicit no-op")
  }
  if (mode === "tech-debt-audit" && (executed.length > 0 || executionCommands.length > 0)) {
    safetyErrors.push("Read-only audits cannot claim executed findings")
  }
  if (noOp) {
    if (executed.length > 0 || executionCommands.length > 0) {
      safetyErrors.push("An explicit no-op cannot include executed findings")
    }
    if (
      (Array.isArray(report?.changedArtifacts) && report.changedArtifacts.length > 0) ||
      (Array.isArray(report?.verificationChangedArtifacts) && report.verificationChangedArtifacts.length > 0)
    ) {
      safetyErrors.push("An explicit no-op cannot hide changed execution or verification artifacts")
    }
  }

  const collectorEvidence = Array.isArray(report?.collectorCommands) ? report.collectorCommands : []
  const requiredCollectors = (effectivePlan?.collectors || []).filter((collector) => collector.required !== false)
  const collectorIncomplete = requiredCollectors.some((collector) => {
    const evidence = collectorEvidence.find((command) => command.collectorId === collector.id)
    return collector.status !== "completed" || !evidence || evidence.status !== "completed" ||
      evidence.declaredStatus !== "completed" || evidence.evidenceError !== null
  })

  let finalArtifacts = null
  if (trustedContext) {
    try {
      finalArtifacts = snapshotArtifacts({
        cwd: trustedContext.cwd || effectivePlan?.projectRoot || plan?.projectRoot,
        artifacts: trustedContext.artifacts,
        excludedPaths: trustedContext.excludedPaths,
      })
      const expectedFinal = Array.isArray(report?.commands) && report.commands.some((command) => command?.status !== "not-run")
        ? report.verificationArtifacts?.after
        : report.artifacts?.after
      if (!Array.isArray(expectedFinal) || !isDeepStrictEqual(finalArtifacts, expectedFinal)) {
        safetyErrors.push("Final disk revalidation differs from the retained verification snapshot")
      }
    } catch (error) {
      safetyErrors.push(`Final disk revalidation failed: ${error.message}`)
    }
  }

  const status = safetyErrors.length
    ? "rejected"
    : collectorIncomplete
      ? "partial"
      : verificationErrors.length
        ? "failed"
        : trustedContext
          ? "verified"
          : "self-reported"
  const exitCode = status === "verified"
    ? 0
    : Number.isInteger(report?.exitCode) && report.exitCode !== 0
      ? report.exitCode
      : 1
  const externalManualOnlyFindingIds = (effectivePlan?.entries || [])
    .filter((entry) => entry.externalEvidenceRequired && entry.execution === "manual-only")
    .map((entry) => entry.id)
  const result = {
    schemaVersion: 1,
    kind: "code-maintenance-result",
    status,
    verified: status === "verified",
    exitCode,
    recordedAt: new Date().toISOString(),
    mode,
    noOp,
    trust: {
      execution: trustedContext ? "same-operation" : "offline-intake",
      observedArtifactsOnly: true,
      osConfinement: false,
      semanticBehaviorPreservationProof: false,
      approvalAuthentication: "not-established",
    },
    planSha256,
    finalPlanSha256: currentPlanSha256,
    verificationSha256: reportBytes === null ? null : sha256(reportBytes),
    executedFindingIds: executed,
    externalManualOnlyFindingIds,
    externalEvidenceScope: externalManualOnlyFindingIds.length ? "separate-required" : "not-applicable",
    collectorEvidence,
    finalArtifacts,
    finalArtifactsSha256: finalArtifacts === null ? null : sha256(JSON.stringify(finalArtifacts)),
    safetyErrors,
    verificationErrors,
    commands: Array.isArray(report?.commands) ? report.commands : [],
    executionCommands: Array.isArray(report?.executionCommands) ? report.executionCommands : [],
    changedArtifacts: Array.isArray(report?.changedArtifacts) ? report.changedArtifacts : [],
    verificationChangedArtifacts: Array.isArray(report?.verificationChangedArtifacts)
      ? report.verificationChangedArtifacts
      : [],
  }
  writeJsonAtomic(absoluteOutputPath, result, { noClobber: true })
  return { result, exitCode, outputPath: absoluteOutputPath }
}

/** Offline intake is schema-checked/self-reported and can never become verified. */
export function recordResult(options) {
  return recordOutcome({ ...options, trustedContext: null })
}

export async function runAndRecord({
  planPath,
  verificationPath,
  outputPath,
  env = process.env,
  timeoutMs = 0,
  killGraceMs = 250,
  treeSettleMs = 1000,
  echo = true,
  artifacts = [],
}) {
  const absolutePlanPath = path.resolve(planPath)
  const absoluteVerificationPath = path.resolve(verificationPath)
  const absoluteOutputPath = path.resolve(outputPath)
  let plan = null
  let planBytes = null
  let initialPlanSha256 = null
  let planLoadError = null
  try {
    planBytes = fs.readFileSync(absolutePlanPath)
    initialPlanSha256 = sha256(planBytes)
    plan = JSON.parse(planBytes.toString("utf8"))
  } catch (error) {
    planLoadError = `Cannot read code-maintenance plan: ${error.message}`
  }
  const rebuiltOutcome = planLoadError ? { errors: [planLoadError], rebuilt: null } : validateAndRebuildPlan(plan)
  const setupErrors = [...rebuiltOutcome.errors]
  const rebuilt = rebuiltOutcome.rebuilt
  const root = rebuilt?.projectRoot ||
    (isAbsolutePortable(plan?.projectRoot) ? plan.projectRoot : path.dirname(absolutePlanPath))
  const claimedExecutions = Array.isArray(rebuilt?.executionCommands)
    ? rebuilt.executionCommands
    : Array.isArray(plan?.executionCommands) ? plan.executionCommands : []
  const claimedCommands = Array.isArray(rebuilt?.commands)
    ? rebuilt.commands
    : Array.isArray(plan?.commands) ? plan.commands : []
  const claimedCollectors = Array.isArray(rebuilt?.collectors)
    ? rebuilt.collectors
    : Array.isArray(plan?.collectors) ? plan.collectors : []
  const noOp = rebuilt?.noOp === true

  if (claimedCommands.length === 0) setupErrors.push("Trusted execution requires exact ordered verification commands in the plan")
  const evidenceDestinationErrors = []
  for (const destination of [absoluteVerificationPath, absoluteOutputPath]) {
    if (!resolvePortable(root, destination).inside) {
      evidenceDestinationErrors.push(`Evidence destination must stay inside the project root: ${destination}`)
      continue
    }
    try {
      assertActualContainment(root, destination, false)
    } catch (error) {
      evidenceDestinationErrors.push(`Evidence destination resolves outside the project: ${destination}: ${error.message}`)
    }
  }
  if (evidenceDestinationErrors.length) {
    throw new Error(evidenceDestinationErrors.join("; "))
  }
  if (rebuilt?.mode === "tech-debt-audit") {
    if (claimedExecutions.length > 0) setupErrors.push("Read-only audits cannot retain execution commands")
    if (!rebuilt.collectors.some((collector) => collector.required !== false)) {
      setupErrors.push("Audits require at least one required collector")
    }
  } else {
    if (claimedExecutions.length === 0 && !noOp) setupErrors.push("A mutation-free trusted batch must declare noOp in its source findings")
    if (claimedExecutions.length > 0 && noOp) setupErrors.push("A no-op plan cannot retain execution commands")
  }
  const entries = new Map((rebuilt?.entries || []).map((entry) => [entry.id, entry]))
  for (const execution of claimedExecutions) {
    const entry = entries.get(execution.findingId)
    if (!entry) setupErrors.push(`Execution finding is absent from the validated plan: ${execution.findingId}`)
    else if (!["ready", "review-required", "approved"].includes(entry.execution)) {
      setupErrors.push(`Finding ${execution.findingId} is not eligible for trusted project execution: ${entry.execution}`)
    }
  }

  const findings = new Map((rebuilt?.findings || []).map((finding) => [finding.id, finding.path]))
  const mandatoryTargets = claimedExecutions.map((execution) => findings.get(execution.findingId)).filter((findingPath) => {
    return typeof findingPath === "string" && resolvePortable(root, findingPath).inside
  })
  const observedArtifacts = [...new Set([".", ...mandatoryTargets, ...artifacts])]
  const run = await runVerification({
    cwd: root,
    output: absoluteVerificationPath,
    planPath: absolutePlanPath,
    commands: claimedCommands,
    executions: claimedExecutions,
    collectors: claimedCollectors,
    artifacts: observedArtifacts,
    reservedPaths: [absoluteOutputPath],
    setupError: setupErrors.length ? setupErrors.join("; ") : null,
    env,
    timeoutMs,
    killGraceMs,
    treeSettleMs,
    echo,
  })
  const outcome = recordOutcome({
    planPath: absolutePlanPath,
    verificationPath: absoluteVerificationPath,
    outputPath: absoluteOutputPath,
    trustedContext: {
      report: run.report,
      initialPlanSha256,
      initialPlan: rebuilt,
      cwd: root,
      artifacts: observedArtifacts,
      excludedPaths: run.excludedPaths,
    },
  })
  return {
    ...outcome,
    report: run.report,
    reportPath: run.reportPath,
    plan: rebuilt,
    observedArtifacts,
  }
}

const HELP = `Usage:
  node code_maintenance_runner.js validate <findings.json>
  node code_maintenance_runner.js plan <findings.json> <plan.json> [--approve <finding-id> ...] [--cwd <project-root>]
  node code_maintenance_runner.js run-and-record <plan.json> <verification.json> <result.json> [--timeout-ms <n>] [--kill-grace-ms <n>] [--tree-settle-ms <n>]
  node code_maintenance_runner.js record-result <plan.json> <verification.json> <result.json> [--executed <finding-id> ... | --no-op]

Findings retain ordered executionCommands and commands as exact argv arrays.
run-and-record rebuilds the plan, preallocates unique logs, executes those exact
specs, revalidates final disk bytes, and is the only operation that can return
verified. record-result is offline JSON intake and returns self-reported at best.
Approvals are declarative labels, not authenticated approvals. Evidence covers
observed artifacts only; it is not OS confinement or semantic behavior proof.
Every report, log, and result uses a no-clobber, new destination per attempt.
`

function parsePositionalAndIds(args, idOption) {
  const positional = []
  const ids = []
  let noOp = false
  let projectRoot = null
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === idOption) {
      if (index + 1 >= args.length) throw new Error(`${idOption} requires a finding ID`)
      ids.push(args[index + 1])
      index += 1
    } else if (args[index] === "--no-op" && idOption === "--executed") {
      noOp = true
    } else if (args[index] === "--cwd" && idOption === "--approve") {
      if (index + 1 >= args.length) throw new Error("--cwd requires a project root")
      projectRoot = args[index + 1]
      index += 1
    } else if (args[index].startsWith("--")) {
      throw new Error(`Unknown option: ${args[index]}`)
    } else positional.push(args[index])
  }
  return { positional, ids, noOp, projectRoot }
}

export async function main(args = process.argv.slice(2)) {
  if (args.includes("--help") || args.includes("-h") || args.length === 0) {
    process.stdout.write(HELP)
    return 0
  }
  const [command, ...rest] = args
  if (command === "validate" && rest.length === 1) {
    const document = JSON.parse(fs.readFileSync(path.resolve(rest[0]), "utf8"))
    validateFindingsDocument(document)
    process.stdout.write(`${JSON.stringify({ valid: true, findings: document.findings.length })}\n`)
    return 0
  }
  if (command === "plan") {
    const { positional, ids, projectRoot } = parsePositionalAndIds(rest, "--approve")
    if (positional.length !== 2) throw new Error(HELP)
    const findingsPath = path.resolve(positional[0])
    const document = JSON.parse(fs.readFileSync(findingsPath, "utf8"))
    const plan = buildPlan(document, {
      findingsPath,
      approvedIds: ids,
      ...(projectRoot ? { projectRoot } : {}),
    })
    writeJsonAtomic(positional[1], plan)
    process.stdout.write(`${JSON.stringify({ plan: path.resolve(positional[1]), campaign: plan.campaign })}\n`)
    return 0
  }
  if (command === "run-and-record") {
    const positional = []
    const options = { echo: true }
    for (let index = 0; index < rest.length; index += 1) {
      const argument = rest[index]
      if (["--timeout-ms", "--kill-grace-ms", "--tree-settle-ms"].includes(argument)) {
        if (index + 1 >= rest.length) throw new Error(`${argument} requires a number`)
        const number = Number(rest[index + 1])
        if (!Number.isFinite(number) || number < 0 || (argument === "--tree-settle-ms" && number === 0)) {
          throw new Error(`${argument} has an invalid bounded duration`)
        }
        if (argument === "--timeout-ms") options.timeoutMs = number
        else if (argument === "--kill-grace-ms") options.killGraceMs = number
        else options.treeSettleMs = number
        index += 1
      } else if (argument.startsWith("--")) throw new Error(`Unknown option: ${argument}`)
      else positional.push(argument)
    }
    if (positional.length !== 3) throw new Error(HELP)
    const outcome = await runAndRecord({
      planPath: positional[0], verificationPath: positional[1], outputPath: positional[2], ...options,
    })
    process.stdout.write(`${JSON.stringify({ result: outcome.outputPath, status: outcome.result.status, exitCode: outcome.exitCode })}\n`)
    return outcome.exitCode
  }
  if (command === "record-result") {
    const { positional, ids, noOp } = parsePositionalAndIds(rest, "--executed")
    if (positional.length !== 3) throw new Error(HELP)
    const outcome = recordResult({
      planPath: positional[0],
      verificationPath: positional[1],
      outputPath: positional[2],
      executedFindingIds: ids,
      noOp,
    })
    process.stdout.write(`${JSON.stringify({ result: outcome.outputPath, status: outcome.result.status, exitCode: outcome.exitCode })}\n`)
    return outcome.exitCode
  }
  throw new Error(HELP)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().then(
    (exitCode) => {
      process.exitCode = exitCode
    },
    (error) => {
      process.stderr.write(`[code-maintenance] ${error.message}\n`)
      process.exitCode = 1
    }
  )
}
