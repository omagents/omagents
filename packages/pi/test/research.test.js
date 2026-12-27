import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import * as core from "@omagents/core"

import { createPiBoard } from "../src/board.js"
import { createPiResearch } from "../src/research.js"
import { registerPiTools } from "../src/tools.js"
import { removePiTempProfile } from "./remove-temp-profile.js"

const PARENT = "parent-research"
const PINNED_READS = core.supportsPinnedResearchReads?.() !== false
const pinnedTest = (name, fn) =>
  test(name, { skip: PINNED_READS ? false : "ancestor-pinned reads unavailable" }, fn)
const sha256 = (value) => createHash("sha256").update(value).digest("hex")

function makeConfigDir(t) {
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-research-"))
  t.after(async () => {
    fs.rmSync(configDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })
  return configDir
}

function createFakeRunner() {
  const started = []
  return {
    started,
    get last() {
      return started[started.length - 1]
    },
    start(options) {
      const entry = {
        options,
        exited: false,
        emitExit(event) {
          if (entry.exited) throw new Error("onExit called twice")
          entry.exited = true
          return options.onExit(event)
        },
        cancel() {},
      }
      started.push(entry)
      return { cancel: () => entry.cancel() }
    },
  }
}

function fakePiApi() {
  const tools = new Map()
  return {
    tools,
    registerTool(definition) {
      tools.set(definition.name, definition)
    },
    registerCommand() {},
    on() {},
  }
}

function fakeResearchEngine() {
  const calls = []
  return {
    calls,
    async describeDispatch({ dispatchId, leaseGeneration, planSha256 }) {
      calls.push({ type: "describe", dispatchId, leaseGeneration })
      const taskIds = ["task-1", "task-2"]
      const template = {
        schemaVersion: 1,
        rendererVersion: "fake-renderer",
        searchProvider: "auto",
        date: "2026-12-31",
        agent: "research",
        cwd: "/project",
        taskIds,
        prompts: { pi: `research ${dispatchId}` },
        instructions: "dispatch once",
      }
      return {
        template,
        templateDigest: sha256(core.canonicalJson(template)),
        actionDigest: sha256(`action:${dispatchId}:${leaseGeneration}`),
        leaseDigest: sha256(`lease:${dispatchId}:${leaseGeneration}`),
        leaseAttempts: { "task-1": leaseGeneration, "task-2": leaseGeneration },
        planSha256,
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
    async reconcileAttempt() {
      return { state: "reconcile" }
    },
    async requeueAttempt(input) {
      calls.push({ type: "requeue", input })
      const remaining = Object.keys(input.leaseAttempts).sort()
      const next = Object.fromEntries(
        remaining.map((taskId) => [taskId, input.leaseAttempts[taskId] + 1])
      )
      return {
        leaseGeneration: input.leaseGeneration + 1,
        taskIds: remaining,
        leaseAttempts: next,
        requeuedTaskIds: remaining,
      }
    },
    async exportCompletion({ attempt, dispatchId, registration, stagingDir }) {
      const tasks = []
      const files = []
      fs.mkdirSync(path.join(stagingDir, "findings"), { recursive: true })
      for (const taskId of Object.keys(attempt.leaseAttempts).sort()) {
        const bytes = Buffer.from(JSON.stringify({ taskId }), "utf8")
        const relativePath = `findings/${taskId}.json`
        fs.writeFileSync(path.join(stagingDir, relativePath), bytes)
        tasks.push({
          taskId,
          outcome: "completed",
          summary: `Validated ${taskId}`,
          leaseAttempt: attempt.leaseAttempts[taskId],
          evidencePath: relativePath,
          evidenceSha256: sha256(bytes),
        })
        files.push({
          taskId,
          relativePath,
          evidenceSha256: sha256(bytes),
          mediaType: "application/json",
        })
      }
      return {
        manifest: {
          schemaVersion: 1,
          runId: registration.runId,
          dispatchId,
          leaseGeneration: attempt.leaseGeneration,
          planSha256: attempt.planSha256,
          actionDigest: attempt.actionDigest,
          leaseDigest: attempt.leaseDigest,
          tasks,
        },
        files,
      }
    },
  }
}

function planBytes() {
  return Buffer.from(
    JSON.stringify({
      version: 2,
      query: "trusted research",
      items: [{ id: "item-1", name: "Item" }],
      fields: [{ id: "field-1", name: "Field" }],
      tasks: [
        { id: "task-1", item_id: "item-1", field_ids: ["field-1"], type: "web" },
        { id: "task-2", item_id: "item-1", field_ids: ["field-1"], type: "web" },
      ],
      config: {},
    }),
    null,
    2
  )
}

function invocation(profileId, trustedRoot) {
  return core.createInvocationContext({
    principal: { host: "pi", profileId, sessionId: PARENT, kind: "local" },
    scope: { host: "pi", profileId, parentSessionId: PARENT },
    trustedRoot,
  })
}

async function tool(api, name, params, ctx) {
  const definition = api.tools.get(name)
  assert.ok(definition, `${name} must be registered`)
  return definition.execute("call-1", params, undefined, undefined, ctx)
}

pinnedTest(
  "Pi research dispatch reuses one job per attempt and opens a fresh generation",
  async (t) => {
    const configDir = makeConfigDir(t)
    const project = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-project-"))
    )
    t.after(() => removePiTempProfile(project))
    const runner = createFakeRunner()
    const piBoard = await createPiBoard({ core, configDir, parentSessionId: PARENT, runner })
    const engine = fakeResearchEngine()
    const research = createPiResearch({
      core,
      ensureBoard: async () => piBoard,
      getSessionId: () => PARENT,
      configDir,
      engine,
      env: {},
    })
    const api = fakePiApi()
    assert.deepEqual(research.registerTools(api).sort(), [
      "research_create_run",
      "research_dispatch",
      "research_seal_run",
      "research_status",
    ])
    const ctx = { cwd: project, sessionManager: { getSessionId: () => PARENT } }

    const created = await tool(api, "research_create_run", { workspace: "topic" }, ctx)
    assert.equal(created.isError, false, created.content?.[0]?.text)
    const runId = created.details.runId
    const runDir = path.join(project, ".omagents", "deep-research", runId)
    fs.mkdirSync(runDir, { recursive: true })
    fs.writeFileSync(path.join(runDir, "plan.json"), planBytes())

    const sealed = await tool(api, "research_seal_run", { runId }, ctx)
    assert.equal(sealed.isError, false, sealed.content?.[0]?.text)
    assert.equal(sealed.details.planSha256, sha256(planBytes()))

    const first = await tool(api, "research_dispatch", { runId, dispatchId: "dispatch-1" }, ctx)
    assert.equal(first.isError, false, first.content?.[0]?.text)
    assert.equal(first.details.launchKey, "dispatch-1:1")
    assert.equal(runner.started.length, 1)
    const firstJobId = first.details.jobId
    assert.equal(piBoard.board.get(firstJobId).launch.launchKey, "dispatch-1:1")

    // A same-attempt transport retry joins the original Board job: no second spawn
    // and no duplicate job identity.
    const retry = await tool(api, "research_dispatch", { runId, dispatchId: "dispatch-1" }, ctx)
    assert.equal(retry.isError, false, retry.content?.[0]?.text)
    assert.equal(retry.details.jobId, firstJobId)
    assert.equal(runner.started.length, 1)

    // Authoritative terminal failure observed by the real Pi terminal hook opens
    // the next generation through the engine's lease reconciliation.
    // A transient reconciliation failure must not strand the admitted attempt on
    // reuse: the next dispatch reconciles the authoritative Board failure. The
    // fault is installed before settlement because the terminal hook runs from
    // the settlement promise, not from the emit call itself.
    const originalRequeue = engine.requeueAttempt.bind(engine)
    let transientFailures = 1
    engine.requeueAttempt = async (input) => {
      if (transientFailures > 0) {
        transientFailures -= 1
        throw new Error("transient requeue failure")
      }
      return originalRequeue(input)
    }
    await await runner.last.emitExit({
      state: "failed",
      hostAttemptId: piBoard.board.get(firstJobId).launch.hostAttemptId,
      error: { code: "CHILD_FAILED", message: "native child exited 1" },
    })
    await research.terminal(piBoard.board.get(firstJobId))
    assert.equal(runner.started.length, 1, "a failed terminal reconcile must not start work")
    const second = await tool(api, "research_dispatch", { runId, dispatchId: "dispatch-1" }, ctx)
    engine.requeueAttempt = originalRequeue
    assert.equal(
      engine.calls.filter((call) => call.type === "requeue").length,
      1,
      "the next dispatch must retry the authoritative requeue"
    )
    assert.equal(second.isError, false, second.content?.[0]?.text)
    assert.equal(second.details.launchKey, "dispatch-1:2")
    assert.equal(runner.started.length, 2)
    assert.notEqual(second.details.jobId, firstJobId)

    // A late result from the old attempt can never bind the fresh generation.
    const researchState = await research.getRuntime()
    const ingestion = researchState.ingestion
    await assert.rejects(
      ingestion.ingestBoundResult({
        invocation: invocation(piBoard.profileId, project),
        runId,
        dispatchId: "dispatch-1",
        jobId: firstJobId,
      }),
      (error) => error.code === core.RESEARCH_COMPLETION_ERROR_CODES.NOT_FOUND
    )

    // Terminal settlement drives trusted ingestion into the typed result writer.
    const newJob = piBoard.board.get(second.details.jobId)
    await await runner.last.emitExit({
      state: "completed",
      hostAttemptId: newJob.launch.hostAttemptId,
      resultSummary: "native completed",
    })
    await research.terminal(piBoard.board.get(second.details.jobId))
    const ingested = piBoard.board.get(second.details.jobId)
    assert.equal(ingested.executionState, "completed")
    assert.ok(ingested.result, "a typed result must be recorded")
    assert.match(ingested.result.contentHash, /^[0-9a-f]{64}$/)
    assert.equal(ingested.result.artifacts.length, 2)
    assert.equal(ingested.resultSummary, "native completed")

    const artifactId = ingested.result.artifacts[0].id
    const artifactRead = await researchState.board.researchArtifacts.readArtifact(
      { artifactId, maxBytes: 4 },
      invocation(piBoard.profileId, project)
    )
    assert.equal(artifactRead.bytes.length, 4)
    assert.equal(artifactRead.eof, false)
    const otherInvocation = core.createInvocationContext({
      principal: { host: "pi", profileId: piBoard.profileId, sessionId: "other", kind: "local" },
      scope: { host: "pi", profileId: piBoard.profileId, parentSessionId: "other" },
      trustedRoot: project,
    })
    await assert.rejects(
      researchState.board.researchArtifacts.readArtifact({ artifactId }, otherInvocation),
      { code: "ERR_ARTIFACT_NOT_FOUND" }
    )
    await assert.rejects(
      researchState.board.researchArtifacts.readArtifact(
        { artifactId, maxBytes: 65537 },
        invocation(piBoard.profileId, project)
      ),
      /maxBytes/
    )
    await assert.rejects(
      researchState.board.researchArtifacts.readArtifact(
        { artifactId, offsetBytes: -1 },
        invocation(piBoard.profileId, project)
      ),
      /offsetBytes/
    )

    const coldResearch = createPiResearch({
      core,
      ensureBoard: async () => piBoard,
      getSessionId: () => PARENT,
      configDir,
      engine,
      env: {},
    })
    const coldState = await coldResearch.getRuntime()
    const coldRead = await coldState.board.researchArtifacts.readArtifact(
      { artifactId, maxBytes: 4 },
      invocation(piBoard.profileId, project)
    )
    assert.equal(coldRead.bytes.toString(), artifactRead.bytes.toString())

    registerPiTools(api, {
      core,
      ensureBoard: async () => piBoard,
      getSessionId: () => PARENT,
    })
    const wrappedRead = await piBoard.artifacts.readArtifact(
      { artifactId, maxBytes: 4 },
      invocation(piBoard.profileId, project)
    )
    assert.equal(wrappedRead.bytes.toString(), artifactRead.bytes.toString())
    const unrootedInvocation = core.createInvocationContext({
      principal: { host: "pi", profileId: piBoard.profileId, sessionId: PARENT, kind: "local" },
      scope: { host: "pi", profileId: piBoard.profileId, parentSessionId: PARENT },
    })
    const unrootedRead = await piBoard.artifacts.readArtifact(
      { artifactId, maxBytes: 4 },
      unrootedInvocation
    )
    assert.equal(unrootedRead.bytes.toString(), artifactRead.bytes.toString())
    await assert.rejects(
      piBoard.artifacts.readArtifact(
        { artifactId, maxBytes: 4 },
        {
          principal: { host: "pi", profileId: piBoard.profileId, sessionId: PARENT, kind: "local" },
          scope: { host: "pi", profileId: piBoard.profileId, parentSessionId: PARENT },
        }
      ),
      TypeError
    )
    const noCwdToolRead = await tool(
      api,
      "read_artifact",
      { artifactId, maxBytes: 4 },
      { sessionManager: { getSessionId: () => PARENT } }
    )
    assert.equal(noCwdToolRead.isError, false, noCwdToolRead.content?.[0]?.text)
    const toolRead = await tool(api, "read_artifact", { artifactId, maxBytes: 4 }, ctx)
    assert.equal(toolRead.isError, false, toolRead.content?.[0]?.text)
    assert.equal(toolRead.content[0].text, artifactRead.bytes.toString())
    const otherToolRead = await tool(
      api,
      "read_artifact",
      { artifactId, maxBytes: 4 },
      { cwd: project, sessionManager: { getSessionId: () => "other" } }
    )
    assert.equal(otherToolRead.isError, true)

    await piBoard.dispose?.()
    const restarted = await createPiBoard({
      core,
      configDir,
      parentSessionId: PARENT,
      runner: createFakeRunner(),
    })
    const restartedResearch = createPiResearch({
      core,
      ensureBoard: async () => restarted,
      getSessionId: () => PARENT,
      configDir,
      engine,
      env: {},
    })
    restartedResearch.registerTools(fakePiApi())
    restartedResearch.attachBoard(restarted)
    const restartedRead = await restarted.artifacts.readArtifact(
      { artifactId, maxBytes: 4 },
      invocation(restarted.profileId, project)
    )
    assert.equal(restartedRead.bytes.toString(), artifactRead.bytes.toString())
    await restarted.dispose()
  }
)

pinnedTest("Pi rejects a default or project-root research workspace", async (t) => {
  const configDir = makeConfigDir(t)
  const project = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-project-"))
  )
  t.after(() => removePiTempProfile(project))
  const piBoard = await createPiBoard({
    core,
    configDir,
    parentSessionId: PARENT,
    runner: createFakeRunner(),
  })
  const research = createPiResearch({
    core,
    ensureBoard: async () => piBoard,
    getSessionId: () => PARENT,
    configDir,
    engine: fakeResearchEngine(),
    env: {},
  })
  const api = fakePiApi()
  research.registerTools(api)
  const ctx = { cwd: project, sessionManager: { getSessionId: () => PARENT } }

  const omitted = await tool(api, "research_create_run", {}, ctx)
  assert.equal(omitted.isError, true)
  assert.equal(omitted.details.code, "ERR_RESEARCH_WORKSPACE_REQUIRED")

  const root = await tool(api, "research_create_run", { workspace: "." }, ctx)
  assert.equal(root.isError, true)
  assert.match(root.content[0].text, /separate child directory|child workspace/i)

  const created = await tool(api, "research_create_run", { workspace: "topic" }, ctx)
  assert.equal(created.isError, false, created.content?.[0]?.text)
  assert.match(created.details.planCommand, /--registration/)
  assert.match(created.details.planCommand, /plan/)
  await piBoard.dispose?.()
})

pinnedTest("a real Python run reconciles a Pi terminal failure into generation 2", async (t) => {
  if (process.platform === "win32") {
    t.skip("Trusted ancestor-pinned research reads are explicitly unsupported on Windows")
    return
  }
  const { spawnSync } = await import("node:child_process")
  const python = process.env.OMAGENTS_TEST_PYTHON || "python3"
  const scriptsDir = path.join(
    path.resolve(import.meta.dirname, "..", "..", "core", "skills", "deep-research", "scripts")
  )
  const configDir = makeConfigDir(t)
  const project = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "omagents-pi-project-"))
  )
  t.after(() => removePiTempProfile(project))
  const runner = createFakeRunner()
  const piBoard = await createPiBoard({ core, configDir, parentSessionId: PARENT, runner })
  const engine = core.createPythonResearchEngine({
    python,
    scriptPath: path.join(scriptsDir, "deep_research.py"),
    registrationDir: path.join(configDir, "omagents", "research", "engine"),
  })
  const research = createPiResearch({
    core,
    ensureBoard: async () => piBoard,
    getSessionId: () => PARENT,
    configDir,
    engine,
    scriptsDir,
    env: {},
  })
  const api = fakePiApi()
  research.registerTools(api)
  const ctx = { cwd: project, sessionManager: { getSessionId: () => PARENT } }
  const runScript = (args) => {
    const result = spawnSync(python, [path.join(scriptsDir, "deep_research.py"), ...args], {
      cwd: project,
      encoding: "utf-8",
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    return result.stdout
  }

  const created = await tool(api, "research_create_run", { workspace: "topic" }, ctx)
  assert.equal(created.isError, false, created.content?.[0]?.text)
  const runId = created.details.runId
  const registrationPath = created.details.registrationPath
  runScript([
    "plan",
    "--query",
    "compare frameworks",
    "--workspace",
    path.join(project, "topic"),
    "--registration",
    registrationPath,
    "--mode",
    "standard",
    "--template",
    "survey",
  ])
  runScript([
    "add-items",
    "--items-json",
    JSON.stringify([{ id: "item-2", name: "Second" }]),
    "--workspace",
    path.join(project, "topic"),
    "--registration",
    registrationPath,
  ])
  const sealed = await tool(api, "research_seal_run", { runId }, ctx)
  assert.equal(sealed.isError, false, sealed.content?.[0]?.text)

  const dispatchOutput = runScript([
    "dispatch",
    "--workspace",
    path.join(project, "topic"),
    "--registration",
    registrationPath,
    "--plan-input",
    sealed.details.sealedPath,
  ])
  const start = dispatchOutput.replace(/\r\n/g, "\n").lastIndexOf('{\n  "action"')
  const action = JSON.parse(dispatchOutput.replace(/\r\n/g, "\n").slice(start))
  assert.match(action.action, /^dispatch_subagent/)
  assert.equal(action.tasks.length, 2)
  const group = action.action === "dispatch_subagents_batch" ? action.dispatches[0] : action
  const dispatchId = group.dispatch_id

  const first = await tool(api, "research_dispatch", { runId, dispatchId }, ctx)
  assert.equal(first.isError, false, first.content?.[0]?.text)
  assert.equal(first.details.launchKey, `${dispatchId}:1`)
  assert.equal(runner.started.length, 1)

  // The real Pi terminal hook reconciles the authoritative failure and opens
  // generation 2 with a fresh host/job identity, preserving the lease attempts
  // the real Python engine assigned per remaining task.
  await runner.last.emitExit({
    state: "failed",
    hostAttemptId: piBoard.board.get(first.details.jobId).launch.hostAttemptId,
    error: { code: "CHILD_FAILED", message: "native child exited 1" },
  })
  await research.terminal(piBoard.board.get(first.details.jobId))
  const second = await tool(api, "research_dispatch", { runId, dispatchId }, ctx)
  assert.equal(second.isError, false, second.content?.[0]?.text)
  assert.equal(second.details.launchKey, `${dispatchId}:2`)
  assert.equal(runner.started.length, 2)
  assert.notEqual(second.details.jobId, first.details.jobId)
  await piBoard.dispose?.()
})

pinnedTest("research runtime and artifact authorization follow the current Board", async (t) => {
  const configDir = makeConfigDir(t)
  const first = await createPiBoard({
    core,
    configDir,
    parentSessionId: "research-a",
    runner: createFakeRunner(),
  })
  const second = await createPiBoard({
    core,
    configDir,
    parentSessionId: "research-b",
    runner: createFakeRunner(),
  })
  let current = first
  const research = createPiResearch({
    core,
    ensureBoard: async () => current,
    getSessionId: () =>
      current.board.list()[0]?.parentSessionId ?? (current === first ? "research-a" : "research-b"),
    configDir,
    engine: fakeResearchEngine(),
    env: {},
  })
  const firstRuntime = await research.getRuntime()
  assert.equal(firstRuntime.board, first)
  current = second
  const secondRuntime = await research.getRuntime()
  assert.equal(secondRuntime.board, second)
  assert.equal(second.researchArtifacts, secondRuntime.board.researchArtifacts)
  await first.dispose()
  await second.dispose()
})
