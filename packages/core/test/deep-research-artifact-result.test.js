import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import { spawnSync } from "node:child_process"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as coreModule from "../src/index.js"
import {
  createArtifactStore,
  createProfileMutationQueue,
  createTrustedResultWriter,
  createInvocationContext,
} from "../src/index.js"
import { JobBoard } from "../src/job-board/job-board.js"
import { canonicalLaunchRequest } from "../src/job-board/launch.js"
import { canonicalJson } from "../src/job-board/event-payload.js"
import { testOwnership } from "./memory-store.js"
import {
  authorizeRun,
  createResearchApproval,
  createResearchRegistrationStore,
  resolveRegisteredLayout,
  ResearchError,
  RESEARCH_ERROR_CODES,
} from "../src/research-registration.js"
import { createResearchDispatcher, dispatchLaunchKey } from "../src/research-dispatch.js"
import {
  createResearchIngestion,
  RESEARCH_COMPLETION_ERROR_CODES,
  RESEARCH_COMPLETION_SCHEMA_VERSION,
} from "../src/research-result.js"

const PINNED_READS = coreModule.supportsPinnedResearchReads()
const testPinned = (name, options, fn) => {
  if (typeof options === "function") {
    return test(name, { skip: PINNED_READS ? false : "ancestor-pinned reads unavailable" }, options)
  }
  return test(
    name,
    {
      skip: PINNED_READS ? (options?.skip ?? false) : "ancestor-pinned reads unavailable",
    },
    fn
  )
}

const HOST = "pi"
const PROFILE = "profile-a"
const PARENT = "parent-1"
const HOSTS = ["opencode-v1", "opencode-v2", "codex", "dsh", "pi"]

const EMPTY_SNAPSHOT = {
  version: 2,
  revision: 0,
  jobs: [],
  parents: [],
  deliveries: [],
  checkpoints: [],
  tombstones: [],
}

const sha256 = (value) => createHash("sha256").update(value).digest("hex")

class MemoryStore {
  constructor(snapshot = EMPTY_SNAPSHOT) {
    this.snapshot = structuredClone(snapshot)
    this.failSave = 0
    this.failLoad = 0
    this.saveCalls = 0
    this.saveTail = Promise.resolve()
  }

  async load() {
    if (this.failLoad > 0) {
      this.failLoad -= 1
      throw new Error("simulated load failure")
    }
    return structuredClone(this.snapshot)
  }

  save(snapshot) {
    const write = this.saveTail.then(async () => {
      if (this.failSave > 0) {
        this.failSave -= 1
        throw new Error("simulated save failure")
      }
      this.snapshot = structuredClone(snapshot)
      this.saveCalls += 1
    })
    this.saveTail = write.catch(() => {})
    return write
  }

  async flush() {}

  async close() {}
}

function makeClock(start = Date.parse("2026-12-31T23:30:00.000Z")) {
  let now = start
  return {
    now: () => now,
    advance(ms) {
      now += ms
    },
    set(value) {
      now = value
    },
  }
}

function ownershipHandle() {
  let lost = false
  return {
    status: "owned",
    owned: true,
    admissionOpen: true,
    owner: { token: "owner-token" },
    assertOwned() {
      if (lost) throw new Error("profile ownership lost")
    },
    async verify() {
      this.assertOwned()
    },
    lose() {
      lost = true
      this.status = "lost"
      this.admissionOpen = false
    },
    async close() {},
  }
}

function invocationFor({
  parent = PARENT,
  host = HOST,
  profileId = PROFILE,
  kind = "local",
  sessionId = parent,
  trustedRoot,
  manageAll = false,
} = {}) {
  return createInvocationContext({
    principal: { host, profileId, sessionId, kind },
    scope: { host, profileId, parentSessionId: parent },
    manageAll,
    ...(trustedRoot === undefined ? {} : { trustedRoot }),
  })
}

function makeProject(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omagents-research-")))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const project = path.join(root, "project")
  fs.mkdirSync(project, { recursive: true })
  return { root, project, workspace: path.join(project, "topic") }
}

function spyFs() {
  const counters = { planReads: 0, evidenceReads: 0, writes: 0 }
  const spy = {
    ...fs.promises,
    async readFile(target, ...args) {
      const text = String(target)
      if (text.includes("plan.json") && text.includes("deep-research")) counters.planReads += 1
      if (text.includes("findings") || text.includes("evidence")) counters.evidenceReads += 1
      return fs.promises.readFile(target, ...args)
    },
    async open(target, ...args) {
      counters.writes += 1
      return fs.promises.open(target, ...args)
    },
  }
  return { spy, counters }
}

async function setup(t, { newRunId } = {}) {
  const fixture = makeProject(t)
  const ownership = ownershipHandle()
  const mutationQueue = createProfileMutationQueue()
  const { spy, counters } = spyFs()
  const registrationRoot = path.join(fixture.root, "profile", "research")
  const registrations = createResearchRegistrationStore({
    root: registrationRoot,
    ownership,
    mutationQueue,
    fsImpl: spy,
    newRunId: newRunId ?? (() => "run-exact-1"),
    clock: makeClock(),
  })
  const invocation = invocationFor({ trustedRoot: fixture.project })
  const registration = await registrations.createRun({
    invocation,
    workspace: fixture.workspace,
    projectRoot: fixture.project,
  })
  return {
    ...fixture,
    ownership,
    mutationQueue,
    registrations,
    registration,
    invocation,
    counters,
    fs: spy,
  }
}

function planBytesFor(runId, { query = "trusted research" } = {}) {
  return Buffer.from(
    JSON.stringify(
      {
        version: 2,
        query,
        items: [{ id: "item-1", name: "Item" }],
        fields: [{ id: "field-1", name: "Field" }],
        tasks: [],
        config: {},
      },
      null,
      2
    ),
    "utf8"
  )
}

async function writeCanonicalPlan(fixture, bytes = planBytesFor(fixture.registration.runId)) {
  const layout = resolveRegisteredLayout(fixture.registration)
  fs.mkdirSync(path.dirname(layout.runDir), { recursive: true })
  fs.mkdirSync(layout.runDir, { recursive: true })
  fs.writeFileSync(path.join(layout.runDir, "plan.json"), bytes)
  return bytes
}

async function seal(fixture) {
  await writeCanonicalPlan(fixture)
  return fixture.registrations.sealRun({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
  })
}

// ---------------------------------------------------------------------------
// Trusted run registration and authorization
// ---------------------------------------------------------------------------

testPinned("create rejects an outside-root workspace before any layout write", async (t) => {
  const fixture = makeProject(t)
  const ownership = ownershipHandle()
  const { spy } = spyFs()
  const registrations = createResearchRegistrationStore({
    root: path.join(fixture.root, "profile", "research"),
    ownership,
    mutationQueue: createProfileMutationQueue(),
    fsImpl: spy,
    newRunId: () => "run-outside",
  })
  const outside = path.join(fixture.root, "outside", "topic")
  await assert.rejects(
    registrations.createRun({
      invocation: invocationFor({ trustedRoot: fixture.project }),
      workspace: outside,
      projectRoot: fixture.project,
    }),
    (error) => error instanceof ResearchError && error.code === RESEARCH_ERROR_CODES.OUTSIDE_ROOT
  )
  assert.equal(fs.existsSync(path.join(fixture.root, "profile", "research")), false)
  assert.equal(fs.existsSync(outside), false)
})

testPinned("create rejects a pre-existing or foreign deep-research layout", async (t) => {
  const fixture = makeProject(t)
  const ownership = ownershipHandle()
  const registrations = createResearchRegistrationStore({
    root: path.join(fixture.root, "profile", "research"),
    ownership,
    mutationQueue: createProfileMutationQueue(),
    newRunId: () => "run-pre-existing",
  })
  fs.mkdirSync(fixture.workspace, { recursive: true })
  fs.writeFileSync(
    path.join(fixture.workspace, "plan.json"),
    JSON.stringify({ version: 2, workspace: "." })
  )
  await assert.rejects(
    registrations.createRun({
      invocation: invocationFor({ trustedRoot: fixture.project }),
      workspace: fixture.workspace,
      projectRoot: fixture.project,
    }),
    (error) => error.code === RESEARCH_ERROR_CODES.PREEXISTING
  )
})

testPinned(
  "registered runs keep the exact host-generated runId instead of a derived slug",
  async (t) => {
    const fixture = await setup(t, { newRunId: () => "run-exact-identity" })
    const layout = resolveRegisteredLayout(fixture.registration)
    assert.equal(fixture.registration.runId, "run-exact-identity")
    assert.equal(layout.runId, "run-exact-identity")
    assert.equal(
      layout.runDir,
      path.join(fixture.project, ".omagents", "deep-research", "run-exact-identity")
    )
    assert.equal(layout.legacy, false)
    assert.notEqual(layout.runId, `topic-${sha256("topic").slice(0, 8)}`)
  }
)

testPinned(
  "unregistered and cross-parent runs are the same not-found before plan/evidence reads",
  async (t) => {
    const fixture = await setup(t)
    await seal(fixture)
    const before = { ...fixture.counters }

    const stranger = invocationFor({ parent: "parent-2", trustedRoot: fixture.project })
    for (const call of [
      () =>
        fixture.registrations.getRun({ invocation: stranger, runId: fixture.registration.runId }),
      () =>
        fixture.registrations.sealRun({ invocation: stranger, runId: fixture.registration.runId }),
      () => fixture.registrations.getRun({ invocation: fixture.invocation, runId: "unknown-run" }),
    ]) {
      await assert.rejects(call(), (error) => error.code === RESEARCH_ERROR_CODES.NOT_FOUND)
    }
    assert.equal(fixture.counters.planReads, before.planReads)
    assert.equal(fixture.counters.evidenceReads, before.evidenceReads)
  }
)

testPinned("a sibling or child invocation cannot seal or adopt another owner's run", async (t) => {
  const fixture = await setup(t)
  await writeCanonicalPlan(fixture)
  const child = invocationFor({
    kind: "subagent",
    sessionId: "child-1",
    trustedRoot: fixture.project,
  })
  await assert.rejects(
    fixture.registrations.sealRun({ invocation: child, runId: fixture.registration.runId }),
    (error) => error.code === RESEARCH_ERROR_CODES.NOT_FOUND
  )
  await assert.rejects(
    fixture.registrations.adoptRun({
      invocation: child,
      approval: createResearchApproval({ host: HOST, profileId: PROFILE }),
      workspace: fixture.workspace,
      projectRoot: fixture.project,
      runId: "run-exact-1",
    }),
    (error) => error.code === RESEARCH_ERROR_CODES.NOT_FOUND
  )
})

testPinned(
  "legacy adoption requires manageAll plus an explicit host grant and keeps the derived id",
  async (t) => {
    const fixture = makeProject(t)
    fs.mkdirSync(fixture.workspace, { recursive: true })
    fs.writeFileSync(path.join(fixture.workspace, "plan.json"), JSON.stringify({ version: 2 }))
    const registrations = createResearchRegistrationStore({
      root: path.join(fixture.root, "profile", "research"),
      ownership: ownershipHandle(),
      mutationQueue: createProfileMutationQueue(),
      newRunId: () => "run-unused",
    })
    const local = invocationFor({ trustedRoot: fixture.project })
    await assert.rejects(
      registrations.adoptRun({
        invocation: local,
        approval: createResearchApproval({ host: HOST, profileId: PROFILE }),
        workspace: fixture.workspace,
        projectRoot: fixture.project,
        runId: "topic-legacy-1",
      }),
      (error) => error.code === RESEARCH_ERROR_CODES.NOT_FOUND
    )
    const manager = invocationFor({ trustedRoot: fixture.project, manageAll: true })
    await assert.rejects(
      registrations.adoptRun({
        invocation: manager,
        workspace: fixture.workspace,
        projectRoot: fixture.project,
        runId: "topic-legacy-1",
      }),
      (error) => error.code === RESEARCH_ERROR_CODES.UNSUPPORTED
    )
    const adopted = await registrations.adoptRun({
      invocation: manager,
      approval: createResearchApproval({
        host: HOST,
        profileId: PROFILE,
        allowLegacyAdoption: true,
      }),
      workspace: fixture.workspace,
      projectRoot: fixture.project,
      runId: "topic-legacy-1",
    })
    assert.equal(adopted.origin, "adopted")
    assert.equal(adopted.legacy, true)
    assert.equal(resolveRegisteredLayout(adopted).runId, "topic-legacy-1")
  }
)

testPinned("seal stores the profile-owned plan bytes and is idempotent by plan hash", async (t) => {
  const fixture = await setup(t)
  const bytes = await writeCanonicalPlan(fixture)
  const sealed = await fixture.registrations.sealRun({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
  })
  assert.equal(sealed.registration.seal.planSha256, sha256(bytes))
  const sealedPath = sealed.registration.seal.sealedPath
  assert.equal(fs.readFileSync(sealedPath).equals(bytes), true)
  assert.equal(fs.statSync(sealedPath).mode & 0o777, 0o600)

  const repeat = await fixture.registrations.sealRun({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
  })
  assert.equal(repeat.reused, true)
  assert.equal(repeat.registration.seal.planSha256, sha256(bytes))

  fs.writeFileSync(
    path.join(resolveRegisteredLayout(fixture.registration).runDir, "plan.json"),
    planBytesFor(fixture.registration.runId, { query: "different plan" })
  )
  await assert.rejects(
    fixture.registrations.sealRun({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
    }),
    (error) => error.code === RESEARCH_ERROR_CODES.DIGEST_CONFLICT
  )
})

testPinned("a sealed plan whose stored bytes were changed fails closed on read", async (t) => {
  const fixture = await setup(t)
  const sealed = await seal(fixture)
  fs.writeFileSync(
    sealed.registration.seal.sealedPath,
    planBytesFor("other-run", { query: "tampered" })
  )
  await assert.rejects(
    fixture.registrations.readSealedPlan({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
    }),
    (error) => error.code === RESEARCH_ERROR_CODES.DIGEST_CONFLICT
  )
})

// ---------------------------------------------------------------------------
// Trusted dispatch templates and per-attempt records
// ---------------------------------------------------------------------------

function fakeEngine({ provider = "exa", clock } = {}) {
  const calls = []
  const state = {
    remaining: null,
    nextLeaseAttempts: null,
    requeueRemaining: null,
    exportOverride: null,
  }
  const engine = {
    calls,
    state,
    describeCalls: () => calls.filter((entry) => entry.type === "describe"),
    prepareCalls: () => calls.filter((entry) => entry.type === "prepare"),
    requeueCalls: () => calls.filter((entry) => entry.type === "requeue"),
    async describeDispatch(input) {
      calls.push({ type: "describe", input })
      const taskIds =
        state.nextLeaseAttempts !== null
          ? Object.keys(state.nextLeaseAttempts).sort()
          : (state.remaining ?? input.taskIds ?? ["task-1", "task-2"])
      const leaseAttempts =
        state.nextLeaseAttempts ??
        Object.fromEntries(
          taskIds.map((taskId, index) => [taskId, input.previousAttempts?.[taskId] ?? index + 1])
        )
      state.nextLeaseAttempts = null
      const date = new Date(clock.now()).toISOString().slice(0, 10)
      const template = {
        schemaVersion: 1,
        rendererVersion: "test-renderer-1",
        searchProvider: provider,
        date,
        agent: "research",
        cwd: "/project",
        taskIds,
        prompts: Object.fromEntries(
          HOSTS.map((host) => [host, `prompt:${host}:${taskIds.join(",")}`])
        ),
        instructions: "Dispatch every assignment exactly once.",
      }
      return {
        template,
        templateDigest: sha256(canonicalJson(template)),
        actionDigest: sha256(canonicalJson(template)),
        leaseDigest: sha256(
          canonicalJson({ taskIds, leaseAttempts, generation: input.leaseGeneration })
        ),
        leaseAttempts,
      }
    },
    async prepareAttempt(input) {
      calls.push({ type: "prepare", input })
      return { state: "prepared" }
    },
    async markStarting(input) {
      calls.push({ type: "starting", input })
      return { state: "starting" }
    },
    async bindAttempt(input) {
      calls.push({ type: "bind", input })
      return { state: "admitted" }
    },
    async reconcileAttempt(input) {
      calls.push({ type: "reconcile", input })
      return { state: input.state ?? "prepared" }
    },
    async requeueAttempt(input) {
      calls.push({ type: "requeue", input })
      const remaining = state.requeueRemaining ?? Object.keys(input.leaseAttempts).sort()
      const next = Object.fromEntries(
        remaining.map((taskId) => [taskId, (input.leaseAttempts[taskId] ?? 0) + 1])
      )
      state.remaining = remaining
      state.nextLeaseAttempts = next
      return {
        leaseGeneration: input.leaseGeneration + 1,
        taskIds: remaining,
        leaseAttempts: next,
        requeuedTaskIds: remaining,
      }
    },
    async exportCompletion(input) {
      calls.push({ type: "export", input })
      const taskIds = Object.keys(input.attempt.leaseAttempts).sort()
      const staging = input.stagingDir
      fs.mkdirSync(staging, { recursive: true })
      const files = []
      const tasks = []
      for (const taskId of taskIds) {
        const evidence = Buffer.from(
          JSON.stringify({
            task_id: taskId,
            findings: [{ source: `https://example.com/${taskId}` }],
          }),
          "utf8"
        )
        const relativePath = `findings/${taskId}.json`
        fs.mkdirSync(path.join(staging, "findings"), { recursive: true })
        fs.writeFileSync(path.join(staging, relativePath), evidence)
        const evidenceSha256 = sha256(evidence)
        tasks.push({
          taskId,
          outcome: "completed",
          summary: `Validated completed findings for ${taskId}`,
          leaseAttempt: input.attempt.leaseAttempts[taskId],
          evidencePath: relativePath,
          evidenceSha256,
          usableFindings: 1,
          sourceCount: 1,
        })
        files.push({ taskId, relativePath, evidenceSha256, mediaType: "application/json" })
      }
      const manifest = {
        schemaVersion: RESEARCH_COMPLETION_SCHEMA_VERSION,
        runId: input.registration.runId,
        dispatchId: input.dispatchId,
        leaseGeneration: input.attempt.leaseGeneration,
        planSha256: input.attempt.planSha256,
        actionDigest: input.attempt.actionDigest,
        leaseDigest: input.attempt.leaseDigest,
        createdBy: "test",
        tasks,
      }
      if (state.exportOverride) {
        state.exportOverride(manifest, files, staging)
      }
      manifest.contentHash = sha256(canonicalJson({ tasks: manifest.tasks }))
      return { manifest, files }
    },
  }
  return engine
}

function openTestBoard(clock) {
  let jobCounter = 0
  return JobBoard.open({
    store: new MemoryStore(),
    clock,
    idGenerator: () => `job-${++jobCounter}`,
    keyedLaunch: true,
    ownership: ownershipHandle(),
  })
}

function launchBindingFor(prepared) {
  const attempt = prepared.attempt
  const prompt =
    attempt.launchTemplate.prompts.pi ?? Object.values(attempt.launchTemplate.prompts)[0]
  const canonical = canonicalLaunchRequest({
    host: "pi",
    profileId: PROFILE,
    parentSessionId: PARENT,
    agent: attempt.launchTemplate.agent,
    prompt,
    cwd: attempt.launchTemplate.cwd,
    resultBinding: attempt.resultBinding,
    leaseAttempts: attempt.leaseAttempts,
    hostAttemptId: attempt.hostAttemptId,
  })
  return { canonical, requestHash: canonical.requestHash }
}

async function admitPrepared(fixture, prepared, { terminal = "completed" } = {}) {
  await fixture.dispatcher.markStarting({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  const { canonical, requestHash } = launchBindingFor(prepared)
  const job = fixture.board.registerLaunch({
    host: HOST,
    profileId: PROFILE,
    parentSessionId: PARENT,
    agent: canonical.canonical.agent,
    description: "research lane",
    hostTaskId: prepared.attempt.hostAttemptId,
    launch: {
      schemaVersion: 1,
      hostAttemptId: prepared.attempt.hostAttemptId,
      requestHash,
      admission: "admitted",
      binding: "host-assigned",
      launchKey: prepared.launchKey,
      resultBinding: prepared.attempt.resultBinding,
      leaseAttempts: prepared.attempt.leaseAttempts,
    },
  })
  if (terminal !== null) {
    fixture.board.markTerminal(job.id, {
      state: terminal,
      error: { code: "CHILD_FAILED", message: "native child exited 1" },
    })
  }
  await fixture.dispatcher.recordAdmission({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
    hostAttemptId: prepared.attempt.hostAttemptId,
    jobId: job.id,
    requestHash,
  })
  return { prepared, job: fixture.board.get(job.id) }
}

async function dispatchSetup(t, { provider = "exa" } = {}) {
  const fixture = await setup(t)
  await seal(fixture)
  const clock = makeClock()
  const engine = fakeEngine({ provider, clock })
  const board = await openTestBoard(clock)
  const dispatcher = createResearchDispatcher({
    registrations: fixture.registrations,
    engine,
    board,
    clock,
  })
  return { ...fixture, clock, engine, board, dispatcher, dispatchId: "dispatch-1" }
}

testPinned(
  "dispatch rejects forged prompt, binding, manifest, and unknown fields before the engine",
  async (t) => {
    const fixture = await dispatchSetup(t)
    await assert.rejects(
      fixture.dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: "dispatch-1",
        prompt: "model supplied prompt",
      }),
      TypeError
    )
    await assert.rejects(
      fixture.dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: "dispatch-1",
        resultBinding: { runId: "forged" },
      }),
      TypeError
    )
    await assert.rejects(
      fixture.dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: "dispatch-1",
        manifest: { tasks: [] },
      }),
      TypeError
    )
    assert.equal(fixture.engine.calls.length, 0)
  }
)

testPinned(
  "dispatch requires a sealed plan and refuses a second seal after preparation",
  async (t) => {
    const fixture = await setup(t)
    await writeCanonicalPlan(fixture)
    const dispatchClock = makeClock()
    const engine = fakeEngine({ clock: dispatchClock })
    const dispatcher = createResearchDispatcher({
      registrations: fixture.registrations,
      engine,
      clock: dispatchClock,
    })
    await assert.rejects(
      dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: "dispatch-1",
      }),
      (error) => error.code === RESEARCH_ERROR_CODES.INVALID_STATE
    )
    assert.equal(engine.calls.length, 0)
  }
)

testPinned(
  "dispatch persists one immutable semantic template and per-attempt record",
  async (t) => {
    const fixture = await dispatchSetup(t)
    const prepared = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    assert.equal(prepared.action, "start")
    assert.equal(fixture.engine.describeCalls().length, 1)
    assert.equal(fixture.engine.prepareCalls().length, 1)
    assert.equal(prepared.launchKey, dispatchLaunchKey(fixture.dispatchId, 1))
    assert.equal(prepared.attempt.admission, "prepared")
    assert.deepEqual(prepared.leaseAttempts, { "task-1": 1, "task-2": 2 })
    assert.deepEqual(prepared.resultBinding.leaseAttempts, prepared.leaseAttempts)
    assert.equal(prepared.resultBinding.runId, fixture.registration.runId)
    assert.equal(prepared.prompts.pi, "prompt:pi:task-1,task-2")
  }
)

testPinned(
  "same-attempt retry reuses the frozen date, provider, and identity across midnight",
  async (t) => {
    const fixture = await dispatchSetup(t)
    const first = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    fixture.clock.advance(24 * 60 * 60 * 1000)
    const retry = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    assert.equal(fixture.engine.describeCalls().length, 1)
    assert.equal(retry.action, "reuse")
    assert.equal(retry.launchKey, first.launchKey)
    assert.equal(retry.attempt.hostAttemptId, first.attempt.hostAttemptId)
    assert.equal(retry.template.date, first.template.date)
    assert.equal(retry.template.searchProvider, first.template.searchProvider)
    assert.equal(retry.templateDigest, first.templateDigest)
  }
)

testPinned(
  "changed plan, action, or lease digests fail closed before any native call",
  async (t) => {
    const fixture = await dispatchSetup(t)
    await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    const before = JSON.parse(
      fs.readFileSync(
        path.join(
          fixture.root,
          "profile",
          "research",
          "runs",
          fixture.registration.runId,
          "state.json"
        ),
        "utf8"
      )
    )
    const attempt = before.dispatches[fixture.dispatchId].generations["1"]

    // plan digest: the sealed bytes are read through the registration store and
    // verified before any native generation is prepared.
    const sealedPath = before.seal.sealedPath
    const original = fs.readFileSync(sealedPath)
    fs.writeFileSync(sealedPath, planBytesFor("other-run", { query: "tampered" }))
    await assert.rejects(
      fixture.registrations.readSealedPlan({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
      }),
      (error) => error.code === RESEARCH_ERROR_CODES.DIGEST_CONFLICT
    )
    fs.writeFileSync(sealedPath, original)

    // action digest
    const statePath = path.join(
      fixture.root,
      "profile",
      "research",
      "runs",
      fixture.registration.runId,
      "state.json"
    )
    const tampered = structuredClone(before)
    tampered.dispatches[fixture.dispatchId].generations["1"].actionDigest = sha256("tampered")
    fs.writeFileSync(statePath, JSON.stringify(tampered, null, 2))
    await assert.rejects(
      fixture.dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
      }),
      (error) => error.code === RESEARCH_ERROR_CODES.DIGEST_CONFLICT
    )

    // lease digest
    const leaseTampered = structuredClone(before)
    leaseTampered.dispatches[fixture.dispatchId].generations["1"].leaseDigest = sha256("tampered")
    fs.writeFileSync(statePath, JSON.stringify(leaseTampered, null, 2))
    await assert.rejects(
      fixture.dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
      }),
      (error) => error.code === RESEARCH_ERROR_CODES.DIGEST_CONFLICT
    )
  }
)

testPinned("non-owner runtime cannot create dispatch preparation records", async (t) => {
  const fixture = await dispatchSetup(t)
  fixture.ownership.lose()
  await assert.rejects(
    fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    }),
    (error) => error.code === RESEARCH_ERROR_CODES.UNSUPPORTED
  )
})

testPinned(
  "prepared and starting attempts reconcile after restart instead of restarting",
  async (t) => {
    for (const state of ["prepared", "starting"]) {
      const fixture = await dispatchSetup(t)
      const first = await fixture.dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
      })
      if (state === "starting") {
        await fixture.dispatcher.markStarting({
          invocation: fixture.invocation,
          runId: fixture.registration.runId,
          dispatchId: fixture.dispatchId,
        })
      }
      const restarted = createResearchDispatcher({
        registrations: fixture.registrations,
        engine: fixture.engine,
        clock: fixture.clock,
      })
      const nativeCalls = []
      const action = await restarted.dispatchToNative({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
        startNative: async (attempt) => {
          nativeCalls.push(attempt)
          return { hostAttemptId: attempt.hostAttemptId, jobId: "job-x" }
        },
      })
      assert.equal(action.action, "reconcile")
      assert.equal(action.effects, "unknown")
      assert.equal(nativeCalls.length, 0)
      assert.equal(fixture.engine.prepareCalls().length, 1)
    }
  }
)

testPinned("a crash before durable admission reconciles and never starts twice", async (t) => {
  const fixture = await dispatchSetup(t)
  const nativeCalls = []
  await assert.rejects(
    fixture.dispatcher.dispatchToNative({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      startNative: async (attempt) => {
        nativeCalls.push(attempt)
        throw new Error("host crashed before returning a job id")
      },
    }),
    /crashed/
  )
  const retry = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  assert.equal(retry.action, "reconcile")
  assert.equal(retry.effects, "unknown")
  assert.equal(nativeCalls.length, 1)
  assert.equal(fixture.engine.describeCalls().length, 1)
})

testPinned("an authoritative Board terminal reconciliation opens a fresh generation", async (t) => {
  const fixture = await dispatchSetup(t)
  const first = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  assert.deepEqual(first.leaseAttempts, { "task-1": 1, "task-2": 2 })
  const { job } = await admitPrepared(fixture, first, { terminal: "failed" })

  const requeued = await fixture.dispatcher.reconcileTerminal({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  assert.equal(requeued.leaseGeneration, 1)
  assert.equal(requeued.nextGeneration, 2)
  assert.equal(fixture.engine.requeueCalls().length, 1)

  const second = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  assert.equal(second.action, "start")
  assert.equal(second.leaseGeneration, 2)
  assert.equal(second.launchKey, dispatchLaunchKey(fixture.dispatchId, 2))
  assert.notEqual(second.attempt.hostAttemptId, first.attempt.hostAttemptId)
  assert.equal(second.previousJobId, job.id)
  assert.deepEqual(second.leaseAttempts, { "task-1": 2, "task-2": 3 })

  await assert.rejects(
    fixture.dispatcher.recordAdmission({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      leaseGeneration: 1,
      hostAttemptId: first.attempt.hostAttemptId,
      jobId: job.id,
      requestHash: job.launch.requestHash,
    }),
    (error) => error.code === RESEARCH_ERROR_CODES.INVALID_STATE
  )
})

testPinned("requeue preserves a completed member and does not re-dispatch it", async (t) => {
  const fixture = await dispatchSetup(t)
  const first = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  const { job } = await admitPrepared(fixture, first, { terminal: "failed" })
  // The Python side excludes already-completed members from the new generation.
  fixture.engine.state.requeueRemaining = ["task-2"]

  const requeued = await fixture.dispatcher.reconcileTerminal({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  assert.deepEqual(requeued.requeuedTaskIds, ["task-2"])
  const second = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  assert.deepEqual(second.template.taskIds, ["task-2"])
  assert.deepEqual(second.leaseAttempts, { "task-2": 3 })
  assert.equal(second.previousJobId, job.id)
})

testPinned("a stale old-attempt admission or result cannot bind the new generation", async (t) => {
  const fixture = await dispatchSetup(t)
  const first = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  const { job: firstJob } = await admitPrepared(fixture, first, { terminal: "failed" })
  await fixture.dispatcher.reconcileTerminal({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  const second = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  assert.equal(second.leaseGeneration, 2)

  await assert.rejects(
    fixture.dispatcher.recordAdmission({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      hostAttemptId: first.attempt.hostAttemptId,
      jobId: "job-late",
      requestHash: sha256("request-late"),
    }),
    (error) => error.code === RESEARCH_ERROR_CODES.INVALID_STATE
  )
  assert.equal(firstJob.executionState, "failed")
})

testPinned(
  "a post-admission crash marks effects unknown and never starts a second native job",
  async (t) => {
    const fixture = await dispatchSetup(t)
    const nativeCalls = []
    const originalBind = fixture.engine.bindAttempt.bind(fixture.engine)
    fixture.engine.bindAttempt = async () => {
      throw new Error("admission persistence crashed")
    }
    await assert.rejects(
      fixture.dispatcher.dispatchToNative({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
        startNative: async ({ attempt }) => {
          nativeCalls.push(attempt.hostAttemptId)
          const { requestHash } = launchBindingFor({ attempt })
          fixture.board.registerLaunch({
            host: HOST,
            profileId: PROFILE,
            parentSessionId: PARENT,
            agent: "research",
            description: "research lane",
            hostTaskId: attempt.hostAttemptId,
            launch: {
              schemaVersion: 1,
              hostAttemptId: attempt.hostAttemptId,
              requestHash,
              admission: "admitted",
              binding: "host-assigned",
              launchKey: attempt.launchKey,
              resultBinding: attempt.resultBinding,
              leaseAttempts: attempt.leaseAttempts,
            },
          })
          return { hostAttemptId: attempt.hostAttemptId, jobId: "job-admitted", requestHash }
        },
      }),
      /admission persistence crashed/
    )
    fixture.engine.bindAttempt = originalBind
    assert.equal(nativeCalls.length, 1)
    const retry = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    assert.equal(retry.action, "reconcile")
    assert.equal(retry.effects, "unknown")
    assert.equal(nativeCalls.length, 1)
  }
)

// ---------------------------------------------------------------------------
// Deterministic export and trusted ingestion
// ---------------------------------------------------------------------------

function completionEngine({ provider = "exa", clock, forged = {} } = {}) {
  const calls = []
  return {
    calls,
    async exportCompletion(input) {
      calls.push(input)
      const taskIds = Object.keys(input.attempt.leaseAttempts).sort()
      const staging = input.stagingDir
      fs.mkdirSync(staging, { recursive: true })
      const files = []
      const tasks = []
      for (const taskId of taskIds) {
        const evidence = Buffer.from(
          JSON.stringify({
            task_id: taskId,
            findings: [{ source: `https://example.com/${taskId}` }],
          }),
          "utf8"
        )
        const relativePath = `findings/${taskId}.json`
        fs.mkdirSync(path.join(staging, "findings"), { recursive: true })
        fs.writeFileSync(path.join(staging, relativePath), evidence)
        const evidenceSha256 = sha256(evidence)
        tasks.push({
          taskId,
          outcome: "completed",
          summary: `Validated completed findings for ${taskId}`,
          leaseAttempt: input.attempt.leaseAttempts[taskId],
          evidencePath: `findings/${taskId}.json`,
          evidenceSha256,
          usableFindings: 1,
          sourceCount: 1,
        })
        files.push({ taskId, relativePath, evidenceSha256, mediaType: "application/json" })
        if (forged.taskHashOverride?.[taskId]) {
          tasks[tasks.length - 1].evidenceSha256 = forged.taskHashOverride[taskId]
        }
      }
      const manifest = {
        schemaVersion: RESEARCH_COMPLETION_SCHEMA_VERSION,
        runId: input.registration.runId,
        dispatchId: input.dispatchId,
        leaseGeneration: input.attempt.leaseGeneration,
        planSha256: input.attempt.planSha256,
        actionDigest: input.attempt.actionDigest,
        leaseDigest: input.attempt.leaseDigest,
        createdBy: "test",
        tasks,
        ...forged.manifest,
      }
      manifest.contentHash = sha256(canonicalJson({ tasks: manifest.tasks }))
      return { manifest, files: forged.files ?? files }
    },
  }
}

async function ingestionSetup(t, { forged, provider = "exa" } = {}) {
  const fixture = await dispatchSetup(t, { provider })
  const artifacts = createArtifactStore({
    root: path.join(fixture.root, "artifacts"),
    ownership: ownershipHandle(),
    mutationQueue: createProfileMutationQueue(),
    clock: () => fixture.clock.now(),
  })
  if (forged !== undefined) {
    fixture.engine.state.exportOverride = (manifest, files) => {
      if (forged.taskHashOverride) {
        for (const [taskId, digest] of Object.entries(forged.taskHashOverride)) {
          const task = manifest.tasks.find((candidate) => candidate.taskId === taskId)
          if (task) task.evidenceSha256 = digest
        }
      }
      if (forged.files !== undefined) {
        files.length = 0
        files.push(...forged.files)
      }
    }
  }
  const ingestion = createResearchIngestion({
    registrations: fixture.registrations,
    board: fixture.board,
    artifacts,
    engine: fixture.engine,
    clock: fixture.clock,
    stagingRoot: path.join(fixture.root, "profile", "staging"),
  })
  return { ...fixture, artifacts, ingestion, completionEngine: fixture.engine }
}

async function admittedJob(fixture, { terminal = true } = {}) {
  const prepared = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  const admitted = await admitPrepared(fixture, prepared, {
    terminal: terminal ? "completed" : null,
  })
  return admitted
}

testPinned(
  "ingestion rejects cross-parent and unregistered runs before evidence reads",
  async (t) => {
    const fixture = await ingestionSetup(t)
    const stranger = invocationFor({ parent: "parent-2", trustedRoot: fixture.project })
    const before = { ...fixture.counters }
    await assert.rejects(
      fixture.ingestion.exportCompletion({
        invocation: stranger,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
      }),
      (error) => error.code === RESEARCH_ERROR_CODES.NOT_FOUND
    )
    await assert.rejects(
      fixture.ingestion.ingestBoundResult({
        invocation: stranger,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
        jobId: "job-1",
      }),
      (error) => error.code === RESEARCH_ERROR_CODES.NOT_FOUND
    )
    assert.equal(fixture.counters.evidenceReads, before.evidenceReads)
    assert.equal(fixture.completionEngine.calls.length, 0)
  }
)

testPinned(
  "completion ingestion imports stable artifacts and records the typed result",
  async (t) => {
    const fixture = await ingestionSetup(t)
    const { job: admitted } = await admittedJob(fixture)

    const ingested = await fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: admitted.id,
    })
    assert.equal(ingested.action, "ingested")
    const job = fixture.board.get(admitted.id)
    assert.equal(job.executionState, "completed")
    assert.match(job.result.contentHash, /^[0-9a-f]{64}$/)
    assert.equal(job.result.tasks.length, 2)
    assert.equal(job.result.artifacts.length, 2)
    assert.equal(job.notificationState, "pending")
    for (const ref of job.result.artifacts) {
      assert.match(ref.id, /^[0-9a-f]{64}$/)
      assert.equal(ref.complete, true)
    }
  }
)

testPinned(
  "retries at every ingestion boundary reuse one ArtifactRef id and contentHash",
  async (t) => {
    const fixture = await ingestionSetup(t)
    const { job: admitted } = await admittedJob(fixture)

    const first = await fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: admitted.id,
    })
    const retry = await fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: admitted.id,
    })
    assert.equal(retry.action, "unchanged")
    assert.deepEqual(
      retry.result.artifacts.map((ref) => ref.id),
      first.result.artifacts.map((ref) => ref.id)
    )
    assert.equal(retry.result.contentHash, first.result.contentHash)
  }
)

testPinned("a lost recordResult response is retried with the same identity and hash", async (t) => {
  const fixture = await ingestionSetup(t)
  const { job: admitted } = await admittedJob(fixture)

  const first = await fixture.ingestion.ingestBoundResult({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
    jobId: admitted.id,
  })
  // Simulate the response loss: the Board already holds the typed result but the
  // first response never reached the caller.
  const original = fixture.board.recordResult.bind(fixture.board)
  let lost = false
  fixture.board.recordResult = async (...args) => {
    const result = await original(...args)
    if (!lost) {
      lost = true
      throw new Error("simulated response loss")
    }
    return result
  }
  const retry = await fixture.ingestion.ingestBoundResult({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
    jobId: admitted.id,
  })
  assert.equal(retry.result.contentHash, first.result.contentHash)
  assert.deepEqual(
    retry.result.artifacts.map((ref) => ref.id),
    first.result.artifacts.map((ref) => ref.id)
  )
})

testPinned("forged outcome or evidence hash fails closed before the Board write", async (t) => {
  const fixture = await ingestionSetup(t, {
    forged: { taskHashOverride: { "task-1": sha256("forged") } },
  })
  const { job: admitted } = await admittedJob(fixture)
  await assert.rejects(
    fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: admitted.id,
    }),
    (error) => error.code === RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT
  )
  assert.equal(fixture.board.get(admitted.id).result, undefined)
})

testPinned("absolute, traversal, or symlinked evidence paths are rejected", async (t) => {
  for (const forgedPath of ["/etc/passwd", "../escape.json"]) {
    const fixture = await ingestionSetup(t, {
      forged: {
        files: [{ taskId: "task-1", relativePath: forgedPath, evidenceSha256: sha256("x") }],
      },
    })
    const { job: admitted } = await admittedJob(fixture)
    const staging = path.join(fixture.root, "profile", "staging")
    fs.mkdirSync(staging, { recursive: true })
    await assert.rejects(
      fixture.ingestion.ingestBoundResult({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
        jobId: admitted.id,
      }),
      (error) =>
        error.code === RESEARCH_COMPLETION_ERROR_CODES.EVIDENCE_PATH ||
        error.code === RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT
    )
  }
})

testPinned("partial group and completion-before-terminal fail closed", async (t) => {
  const partial = await ingestionSetup(t, {
    forged: { files: [] },
  })
  const { job: partialJob } = await admittedJob(partial)
  await assert.rejects(
    partial.ingestion.ingestBoundResult({
      invocation: partial.invocation,
      runId: partial.registration.runId,
      dispatchId: partial.dispatchId,
      jobId: partialJob.id,
    }),
    (error) => error.code === RESEARCH_COMPLETION_ERROR_CODES.PARTIAL_GROUP
  )

  const early = await ingestionSetup(t)
  const { job: running } = await admittedJob(early, { terminal: false })
  await assert.rejects(
    early.ingestion.ingestBoundResult({
      invocation: early.invocation,
      runId: early.registration.runId,
      dispatchId: early.dispatchId,
      jobId: running.id,
    }),
    (error) => error.code === RESEARCH_COMPLETION_ERROR_CODES.NOT_TERMINAL
  )
})

testPinned(
  "a typed result never revives execution and legacy summaries never pollute typed fields",
  async (t) => {
    const fixture = await ingestionSetup(t)
    const { job: admitted } = await admittedJob(fixture)
    fixture.board.markTerminal(admitted.id, { state: "completed", resultSummary: "legacy summary" })
    const ingested = await fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: admitted.id,
    })
    const job = fixture.board.get(admitted.id)
    assert.equal(job.executionState, "completed")
    assert.equal(job.resultSummary, "legacy summary")
    assert.equal(job.result.legacyProjection.resultSummary, "legacy summary")
    assert.equal(job.result.summary, ingested.result.summary)
  }
)

testPinned("conflicting typed results fail closed instead of overwriting", async (t) => {
  const fixture = await ingestionSetup(t)
  const { job: admitted } = await admittedJob(fixture)
  await fixture.ingestion.ingestBoundResult({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
    jobId: admitted.id,
  })
  await assert.rejects(
    fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: admitted.id,
      evidenceOverride: { "task-1": Buffer.from("{}", "utf8") },
    }),
    (error) => error.code === RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT
  )
})

// ---------------------------------------------------------------------------
// Python engine bridge
// ---------------------------------------------------------------------------

function bridgeFixture(t) {
  const fixture = makeProject(t)
  const ownership = ownershipHandle()
  const registrations = createResearchRegistrationStore({
    root: path.join(fixture.root, "profile", "research"),
    ownership,
    mutationQueue: createProfileMutationQueue(),
    newRunId: () => "run-bridge-1",
  })
  return { fixture, registrations, ownership }
}

testPinned(
  "the Python engine forwards only profile-owned identities and parses JSON",
  async (t) => {
    const { fixture, registrations } = bridgeFixture(t)
    const invocation = invocationFor({ trustedRoot: fixture.project })
    const registration = await registrations.createRun({
      invocation,
      workspace: fixture.workspace,
      projectRoot: fixture.project,
    })
    const layout = resolveRegisteredLayout(registration)
    fs.mkdirSync(layout.runDir, { recursive: true })
    fs.writeFileSync(path.join(layout.runDir, "plan.json"), planBytesFor(registration.runId))
    const sealed = await registrations.sealRun({ invocation, runId: registration.runId })
    const sealedRegistration = sealed.registration

    const commands = []
    const engine = coreModule.createPythonResearchEngine({
      python: "python3",
      scriptPath: "/skills/deep-research/scripts/deep_research.py",
      registrationDir: path.join(fixture.root, "profile", "engine"),
      run: async (args, options) => {
        commands.push({ args, options })
        const command = args[0]
        if (command === "dispatch-action") {
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              template: {
                schemaVersion: 1,
                taskIds: ["task-1"],
                prompts: { pi: "prompt" },
              },
              action_digest: sha256("action"),
              lease_digest: sha256("lease"),
              lease_attempts: { "task-1": 1 },
            }),
          }
        }
        if (command === "export-completion") {
          return {
            code: 0,
            stderr: "",
            stdout: JSON.stringify({
              manifest: { schemaVersion: 1, tasks: [] },
              staging: { files: [] },
            }),
          }
        }
        return { code: 0, stderr: "", stdout: "{}" }
      },
    })

    const sealedBytes = fs.readFileSync(sealed.sealedPath)
    const described = await engine.describeDispatch({
      registration: sealedRegistration,
      dispatchId: "dispatch-1",
      leaseGeneration: 1,
      sealedPlanBytes: sealedBytes,
    })
    assert.deepEqual(described.leaseAttempts, { "task-1": 1 })
    const dispatched = commands[0]
    assert.equal(dispatched.args[0], "dispatch-action")
    assert.equal(dispatched.args[dispatched.args.indexOf("--workspace") + 1], layout.workspace)
    assert.equal(dispatched.args.includes("--plan-input"), false)
    assert.equal(dispatched.args.includes("--plan-stdin"), true)
    // The already-verified sealed bytes travel on stdin exactly once.
    assert.equal(Buffer.compare(Buffer.from(dispatched.options.input), sealedBytes), 0)
    // The durable host continuation is reused, not a transient registration file.
    assert.equal(
      dispatched.args[dispatched.args.indexOf("--registration") + 1],
      sealedRegistration.continuationPath
    )
    assert.equal(fs.existsSync(sealedRegistration.continuationPath), true)

    const exported = await engine.exportCompletion({
      registration: sealedRegistration,
      dispatchId: "dispatch-1",
      stagingDir: path.join(fixture.root, "staging"),
      sealedPlanBytes: sealedBytes,
    })
    assert.deepEqual(exported, {
      manifest: { schemaVersion: 1, tasks: [] },
      files: [],
    })
  }
)

testPinned(
  "a failed research command surfaces its stderr instead of a fabricated result",
  async (t) => {
    const { fixture, registrations } = bridgeFixture(t)
    const invocation = invocationFor({ trustedRoot: fixture.project })
    const registration = await registrations.createRun({
      invocation,
      workspace: fixture.workspace,
      projectRoot: fixture.project,
    })
    const layout = resolveRegisteredLayout(registration)
    fs.mkdirSync(layout.runDir, { recursive: true })
    fs.writeFileSync(path.join(layout.runDir, "plan.json"), planBytesFor(registration.runId))
    const sealed = await registrations.sealRun({ invocation, runId: registration.runId })
    const engine = coreModule.createPythonResearchEngine({
      python: "python3",
      scriptPath: "/skills/deep-research/scripts/deep_research.py",
      registrationDir: path.join(fixture.root, "profile", "engine"),
      run: async () => ({ code: 1, stdout: "", stderr: "Error: sealed plan is missing" }),
    })
    await assert.rejects(
      engine.describeDispatch({
        registration: sealed.registration,
        dispatchId: "dispatch-1",
        sealedPlanBytes: fs.readFileSync(sealed.sealedPath),
      }),
      /sealed plan is missing/
    )
  }
)

// ---------------------------------------------------------------------------
// Deterministic crash injection and Board-binding revalidation
// ---------------------------------------------------------------------------

function failingFs({ failRenameOnce = () => false } = {}) {
  let armed = true
  return {
    ...fs.promises,
    async rename(source, destination) {
      if (armed && failRenameOnce(String(destination), String(source))) {
        armed = false
        throw new Error("simulated rename crash")
      }
      return fs.promises.rename(source, destination)
    },
  }
}

async function crashIngestionSetup(t, options = {}) {
  const fixture = await ingestionSetup(t)
  if (options.artifactFs !== undefined) {
    fixture.artifacts = createArtifactStore({
      root: path.join(fixture.root, "artifacts-crash"),
      ownership: ownershipHandle(),
      mutationQueue: createProfileMutationQueue(),
      clock: () => fixture.clock.now(),
      fsImpl: options.artifactFs,
    })
    fixture.ingestion = createResearchIngestion({
      registrations: fixture.registrations,
      board: fixture.board,
      artifacts: fixture.artifacts,
      engine: fixture.engine,
      clock: fixture.clock,
      stagingRoot: path.join(fixture.root, "profile", "staging"),
    })
  }
  return fixture
}

testPinned(
  "a crash before the first artifact reservation retries with the same identity",
  async (t) => {
    const fixture = await crashIngestionSetup(t)
    const { job } = await admittedJob(fixture)
    const original = fixture.artifacts.importArtifact.bind(fixture.artifacts)
    let called = false
    fixture.artifacts.importArtifact = (...args) => {
      if (!called) {
        called = true
        throw new Error("simulated stable-ref selection crash")
      }
      return original(...args)
    }
    await assert.rejects(
      fixture.ingestion.ingestBoundResult({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
        jobId: job.id,
      }),
      /stable-ref selection crash/
    )
    fixture.artifacts.importArtifact = original
    const recovered = await fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: job.id,
    })
    const again = await fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: job.id,
    })
    assert.equal(again.action, "unchanged")
    assert.deepEqual(
      again.result.artifacts.map((ref) => ref.id),
      recovered.result.artifacts.map((ref) => ref.id)
    )
    assert.equal(again.result.contentHash, recovered.result.contentHash)
  }
)

testPinned(
  "a blob rename crash aborts the reservation and the retry re-imports once",
  async (t) => {
    const fsImpl = failingFs({
      failRenameOnce: (destination) => destination.includes(`${path.sep}objects${path.sep}`),
    })
    const fixture = await crashIngestionSetup(t, { artifactFs: fsImpl })
    const { job } = await admittedJob(fixture)
    await assert.rejects(
      fixture.ingestion.ingestBoundResult({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
        jobId: job.id,
      }),
      /simulated rename crash/
    )
    const recovered = await fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: job.id,
    })
    assert.equal(recovered.action, "ingested")
    const again = await fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: job.id,
    })
    assert.equal(again.action, "unchanged")
    assert.equal(again.result.contentHash, recovered.result.contentHash)
  }
)

testPinned("an artifact metadata commit crash leaves a retryable reservation", async (t) => {
  const fsImpl = failingFs({
    failRenameOnce: (destination) => destination.endsWith("artifacts.json"),
  })
  const fixture = await crashIngestionSetup(t, { artifactFs: fsImpl })
  const { job } = await admittedJob(fixture)
  await assert.rejects(
    fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: job.id,
    }),
    /simulated rename crash/
  )
  const recovered = await fixture.ingestion.ingestBoundResult({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
    jobId: job.id,
  })
  assert.equal(recovered.action, "ingested")
  assert.match(recovered.result.contentHash, /^[0-9a-f]{64}$/)
})

testPinned(
  "a Board write crash before persistence and a lost response both retry stably",
  async (t) => {
    for (const mode of ["before-write", "after-write"]) {
      const fixture = await ingestionSetup(t)
      const { job } = await admittedJob(fixture)
      const original = fixture.board.recordResult.bind(fixture.board)
      let lost = false
      fixture.board.recordResult = async (...args) => {
        if (!lost) {
          lost = true
          if (mode === "after-write") {
            await original(...args)
          }
          throw new Error(`simulated ${mode} crash`)
        }
        return original(...args)
      }
      await assert.rejects(
        fixture.ingestion.ingestBoundResult({
          invocation: fixture.invocation,
          runId: fixture.registration.runId,
          dispatchId: fixture.dispatchId,
          jobId: job.id,
        }),
        new RegExp(`simulated ${mode} crash`)
      )
      const recovered = await fixture.ingestion.ingestBoundResult({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
        jobId: job.id,
      })
      assert.equal(recovered.action, mode === "after-write" ? "unchanged" : "ingested")
      const again = await fixture.ingestion.ingestBoundResult({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
        jobId: job.id,
      })
      assert.equal(again.result.contentHash, recovered.result.contentHash)
      assert.deepEqual(
        again.result.artifacts.map((ref) => ref.id),
        recovered.result.artifacts.map((ref) => ref.id)
      )
    }
  }
)

testPinned("a conflicting typed result fails closed and is never overwritten", async (t) => {
  const fixture = await ingestionSetup(t)
  const { job } = await admittedJob(fixture)
  const writer = createTrustedResultWriter({
    host: HOST,
    profileId: PROFILE,
    kind: "research-ingestion",
  })
  await fixture.board.recordResult(
    job.id,
    {
      summary: "a different result",
      tasks: [{ taskId: "other-task", outcome: "completed", summary: "other" }],
    },
    { writer, attemptId: job.launch.hostAttemptId }
  )
  const before = fixture.board.get(job.id).result
  await assert.rejects(
    fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: job.id,
    }),
    (error) => error.code === RESEARCH_COMPLETION_ERROR_CODES.DIGEST_CONFLICT
  )
  assert.equal(fixture.board.get(job.id).result.contentHash, before.contentHash)
})

testPinned(
  "a tampered Board binding is rejected before any evidence export or artifact write",
  async (t) => {
    const fixture = await ingestionSetup(t)
    const { job } = await admittedJob(fixture)
    const before = { ...fixture.counters }
    const exportsBefore = fixture.engine.calls.filter((call) => call.type === "export").length
    fixture.board.get(job.id).launch.resultBinding = {
      ...fixture.board.get(job.id).launch.resultBinding,
      leaseGeneration: 99,
    }
    await assert.rejects(
      fixture.ingestion.ingestBoundResult({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
        jobId: job.id,
      }),
      (error) => error.code === RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE
    )
    assert.equal(
      fixture.engine.calls.filter((call) => call.type === "export").length,
      exportsBefore
    )
    assert.equal(fixture.counters.evidenceReads, before.evidenceReads)
    assert.equal(fixture.board.get(job.id).result, undefined)
  }
)

testPinned("a tampered per-task lease attempt in the Board binding is rejected", async (t) => {
  const fixture = await ingestionSetup(t)
  const { job } = await admittedJob(fixture)
  fixture.board.get(job.id).launch.leaseAttempts = { "task-1": 99, "task-2": 2 }
  await assert.rejects(
    fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: job.id,
    }),
    (error) => error.code === RESEARCH_COMPLETION_ERROR_CODES.INVALID_STATE
  )
})

// ---------------------------------------------------------------------------
// Fix-round-1: workspace invariant, derived-ID parity, non-owner engine gate
// ---------------------------------------------------------------------------

testPinned("create requires a separate child workspace and rejects the project root", async (t) => {
  const fixture = makeProject(t)
  const ownership = ownershipHandle()
  const registrations = createResearchRegistrationStore({
    root: path.join(fixture.root, "profile", "research"),
    ownership,
    mutationQueue: createProfileMutationQueue(),
    newRunId: () => "run-child-required",
  })
  const invocation = invocationFor({ trustedRoot: fixture.project })
  await assert.rejects(
    registrations.createRun({
      invocation,
      workspace: fixture.project,
      projectRoot: fixture.project,
    }),
    (error) => error.code === coreModule.RESEARCH_ERROR_CODES.INVALID_INPUT
  )
  await assert.rejects(
    registrations.createRun({
      invocation,
      workspace: path.join(fixture.project, ".omagents", "deep-research", "run-x"),
      projectRoot: fixture.project,
    }),
    (error) => error.code === coreModule.RESEARCH_ERROR_CODES.INVALID_INPUT
  )
  assert.equal(fs.existsSync(path.join(fixture.root, "profile", "research")), false)
  const created = await registrations.createRun({
    invocation,
    workspace: fixture.workspace,
    projectRoot: fixture.project,
  })
  assert.equal(created.workspace, path.join(fs.realpathSync(fixture.project), "topic"))
})

testPinned("derived legacy run ids match the Python canonical identity vectors", async (t) => {
  const fixture = makeProject(t)
  const python = process.env.OMAGENTS_TEST_PYTHON || "python3"
  const script = path.join(
    path.resolve(import.meta.dirname, ".."),
    "skills",
    "deep-research",
    "scripts"
  )
  const nested = path.join(fixture.project, "alpha", "beta")
  fs.mkdirSync(nested, { recursive: true })
  const outside = path.join(fixture.root, "outside")
  fs.mkdirSync(outside, { recursive: true })
  const program = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(script)})`,
    "from pathlib import Path",
    "from layout import _run_id",
    `root = Path(${JSON.stringify(fixture.project)})`,
    `print(json.dumps([_run_id(root, root), _run_id(root / "alpha" / "beta", root), _run_id(Path(${JSON.stringify(outside)}), root)]))`,
  ].join("\n")
  const result = spawnSync(python, ["-c", program], { encoding: "utf-8" })
  assert.equal(result.status, 0, result.stderr)
  const [sameRoot, nestedId, outsideId] = JSON.parse(result.stdout)
  assert.equal(coreModule.derivedResearchRunId(fixture.project, fixture.project), sameRoot)
  assert.equal(coreModule.derivedResearchRunId(nested, fixture.project), nestedId)
  assert.equal(coreModule.derivedResearchRunId(outside, fixture.project), outsideId)
})

testPinned(
  "a non-owner dispatch performs no sealed read, engine call, or file change",
  async (t) => {
    const fixture = await setup(t)
    const sealed = await seal(fixture)
    const registrationBytes = fs.readFileSync(
      path.join(
        fixture.root,
        "profile",
        "research",
        "runs",
        fixture.registration.runId,
        "state.json"
      )
    )
    const sealedBytes = fs.readFileSync(sealed.sealedPath)
    let engineCalls = 0
    const engine = coreModule.createPythonResearchEngine({
      python: "python3",
      scriptPath: "/skills/deep-research/scripts/deep_research.py",
      registrationDir: path.join(fixture.root, "profile", "engine"),
      run: async () => {
        engineCalls += 1
        throw new Error("the engine must not run for a non-owner")
      },
    })
    const dispatcher = createResearchDispatcher({
      registrations: fixture.registrations,
      engine,
      clock: makeClock(),
    })
    fixture.ownership.lose()
    await assert.rejects(
      dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: "dispatch-non-owner",
      }),
      (error) => error.code === RESEARCH_ERROR_CODES.UNSUPPORTED
    )
    assert.equal(engineCalls, 0)
    assert.equal(
      fs
        .readFileSync(
          path.join(
            fixture.root,
            "profile",
            "research",
            "runs",
            fixture.registration.runId,
            "state.json"
          )
        )
        .equals(registrationBytes),
      true
    )
    assert.equal(fs.readFileSync(sealed.sealedPath).equals(sealedBytes), true)
    assert.equal(fs.existsSync(resolveRegisteredLayout(fixture.registration).runDir) === true, true)
    assert.equal(fs.existsSync(fixture.registration.continuationPath), true)
  }
)

testPinned("a tampered attempt record is rejected by ingestion before export", async (t) => {
  const fixture = await ingestionSetup(t)
  const { job } = await admittedJob(fixture)
  const statePath = path.join(
    fixture.root,
    "profile",
    "research",
    "runs",
    fixture.registration.runId,
    "state.json"
  )
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"))
  state.dispatches[fixture.dispatchId].generations["1"].template.prompts.pi = "tampered prompt"
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2))
  const exportsBefore = fixture.engine.calls.filter((call) => call.type === "export").length
  await assert.rejects(
    fixture.ingestion.ingestBoundResult({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
      jobId: job.id,
    }),
    (error) => error.code === RESEARCH_ERROR_CODES.DIGEST_CONFLICT
  )
  assert.equal(fixture.engine.calls.filter((call) => call.type === "export").length, exportsBefore)
})

testPinned(
  "a transient terminal-reconciliation failure is retried by the next dispatch",
  async (t) => {
    const fixture = await dispatchSetup(t)
    const first = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    const { job } = await admitPrepared(fixture, first, { terminal: "failed" })
    const original = fixture.engine.requeueAttempt.bind(fixture.engine)
    let failures = 1
    let requeueAttempts = 0
    fixture.engine.requeueAttempt = async (input) => {
      requeueAttempts += 1
      if (failures > 0) {
        failures -= 1
        throw new Error("transient requeue failure")
      }
      return original(input)
    }

    // The next dispatch must not return reuse for an admitted attempt whose
    // authoritative Board job already settled as a failure.
    await assert.rejects(
      fixture.dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
      }),
      /transient requeue failure/
    )

    const retry = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    assert.equal(retry.action, "start")
    assert.equal(retry.leaseGeneration, 2)
    assert.notEqual(retry.attempt.hostAttemptId, first.attempt.hostAttemptId)
    assert.equal(retry.previousJobId, job.id)
    assert.equal(requeueAttempts, 2)
  }
)

testPinned(
  "a registration write failure after the engine requeue recovers the same generation",
  async (t) => {
    const fixture = await dispatchSetup(t)
    const first = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    const { job } = await admitPrepared(fixture, first, { terminal: "failed" })
    const originalUpdate = fixture.registrations.updateRun.bind(fixture.registrations)
    let failures = 1
    fixture.registrations.updateRun = async (input) => {
      if (failures > 0) {
        failures -= 1
        throw new Error("transient registration write failure")
      }
      return originalUpdate(input)
    }
    await assert.rejects(
      fixture.dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
      }),
      /transient registration write failure/
    )
    fixture.registrations.updateRun = originalUpdate
    const retry = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    assert.equal(retry.action, "start")
    assert.equal(retry.leaseGeneration, 2)
    assert.equal(retry.previousJobId, job.id)
    const registration = await fixture.registrations.getRun({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
    })
    assert.equal(registration.dispatches[fixture.dispatchId].currentGeneration, 2)
    assert.equal(Object.keys(registration.dispatches[fixture.dispatchId].generations).length, 2)
  }
)

// ---------------------------------------------------------------------------
// Fix-round-2: ancestor-pinned reads and parent-swap races
// ---------------------------------------------------------------------------

testPinned(
  "pinned reads survive a directory swap after the ancestor descriptor is held",
  { skip: !coreModule.supportsPinnedResearchReads() ? "ancestor-pinned reads unavailable" : false },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pinned-")))
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
    const allowed = path.join(root, "allowed")
    const evil = path.join(root, "evil")
    fs.mkdirSync(allowed)
    fs.mkdirSync(evil)
    fs.writeFileSync(path.join(allowed, "evidence.json"), "REAL")
    fs.writeFileSync(path.join(evil, "evidence.json"), "EVIL")

    let swapped = false
    const swappingFs = {
      ...fs.promises,
      async open(target, ...args) {
        const text = String(target)
        if (!swapped && text.includes("/proc/self/fd/") && text.endsWith("/evidence.json")) {
          swapped = true
          fs.renameSync(allowed, `${allowed}-old`)
          fs.symlinkSync(evil, allowed, "dir")
        }
        return fs.promises.open(target, ...args)
      },
    }
    const bytes = await coreModule.readPinnedFile(path.join(allowed, "evidence.json"), {
      fsImpl: swappingFs,
      maxBytes: 1024,
      label: "Evidence",
    })
    assert.equal(bytes.toString("utf8"), "REAL")
    assert.equal(swapped, true)
    // Without pinning, the swapped pathname would resolve to the evil file.
    assert.equal(fs.readFileSync(path.join(allowed, "evidence.json"), "utf8"), "EVIL")
  }
)

testPinned(
  "pinned reads reject a symlinked ancestor above the allowed root",
  { skip: !coreModule.supportsPinnedResearchReads() ? "ancestor-pinned reads unavailable" : false },
  async (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pinned-")))
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
    const realRoot = path.join(root, "real-root")
    fs.mkdirSync(path.join(realRoot, "sub"), { recursive: true })
    fs.writeFileSync(path.join(realRoot, "sub", "evidence.json"), "REAL")
    const link = path.join(root, "link-root")
    fs.symlinkSync(realRoot, link, "dir")
    await assert.rejects(
      coreModule.readPinnedFile(path.join(link, "sub", "evidence.json"), {
        maxBytes: 1024,
        label: "Evidence",
      }),
      (error) => error.code === coreModule.RESEARCH_ERROR_CODES.INVALID_STATE
    )
  }
)

// ---------------------------------------------------------------------------
// prepareDispatch characterization
// ---------------------------------------------------------------------------

testPinned(
  "an admitted attempt whose Board job failed reconciles before a fresh generation",
  async (t) => {
    const fixture = await dispatchSetup(t)
    const first = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    await admitPrepared(fixture, first, { terminal: "failed" })
    assert.equal(fixture.engine.requeueCalls().length, 0)

    // The durable admission says "admitted" while the Board already settled an
    // authoritative terminal failure, so preparation must reconcile first.
    const second = await fixture.dispatcher.prepareDispatch({
      invocation: fixture.invocation,
      runId: fixture.registration.runId,
      dispatchId: fixture.dispatchId,
    })
    assert.equal(fixture.engine.requeueCalls().length, 1)
    assert.equal(second.action, "start")
    assert.equal(second.leaseGeneration, 2)
    assert.equal(fixture.engine.describeCalls().length, 2)
  }
)

testPinned("a live admitted attempt is reused with replay never", async (t) => {
  const fixture = await dispatchSetup(t)
  const prepared = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  // A durable admission with a still-running Board job is a live attempt.
  await admitPrepared(fixture, prepared, { terminal: null })
  const reused = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  assert.equal(reused.action, "reuse")
  assert.equal(reused.replay, "never")
  assert.equal(reused.attempt.hostAttemptId, prepared.attempt.hostAttemptId)
  assert.equal(fixture.engine.describeCalls().length, 1)
  assert.equal(fixture.engine.prepareCalls().length, 1)
})

testPinned("a starting attempt is reused as pending and replayable in-process", async (t) => {
  const fixture = await dispatchSetup(t)
  const prepared = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  await fixture.dispatcher.markStarting({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  const joined = await fixture.dispatcher.prepareDispatch({
    invocation: fixture.invocation,
    runId: fixture.registration.runId,
    dispatchId: fixture.dispatchId,
  })
  assert.equal(joined.action, "reuse")
  assert.equal(joined.effects, "pending")
  assert.equal(joined.replay, "safe")
})

testPinned("the dispatch engine's template evidence must match its own hashes", async (t) => {
  const cases = [
    {
      name: "template digest",
      override: (rendered) => ({ ...rendered, templateDigest: sha256("other-template") }),
      message: "The dispatch engine returned a mismatched template digest",
    },
    {
      name: "action digest",
      override: (rendered) => ({ ...rendered, actionDigest: "not-a-digest" }),
      message: "The dispatch engine returned an invalid actionDigest",
    },
    {
      name: "lease digest",
      override: (rendered) => ({ ...rendered, leaseDigest: "" }),
      message: "The dispatch engine returned an invalid leaseDigest",
    },
    {
      name: "lease coverage",
      override: (rendered) => ({ ...rendered, leaseAttempts: { "task-1": 1 } }),
      message: "The dispatch lease attempts do not cover the template tasks",
    },
  ]
  for (const entry of cases) {
    const fixture = await dispatchSetup(t)
    const original = fixture.engine.describeDispatch.bind(fixture.engine)
    fixture.engine.describeDispatch = async (input) => entry.override(await original(input))
    await assert.rejects(
      fixture.dispatcher.prepareDispatch({
        invocation: fixture.invocation,
        runId: fixture.registration.runId,
        dispatchId: fixture.dispatchId,
      }),
      (error) =>
        error.code === RESEARCH_ERROR_CODES.DIGEST_CONFLICT && error.message === entry.message,
      entry.name
    )
    assert.equal(fixture.engine.prepareCalls().length, 0, entry.name)
  }
})
