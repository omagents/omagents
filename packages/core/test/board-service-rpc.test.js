import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

import {
  ARTIFACT_READ_MAX_BYTES,
  BOARD_SERVICE_JSONRPC_VERSION,
  BOARD_SERVICE_PROTOCOL,
  callBoardService,
  createBoardServiceClient,
  createInvocationContext,
  ensureBoardService,
  PUBLIC_JOB_DTO_FIELDS,
  resolveBoardServicePaths,
  stopBoardService,
} from "../src/index.js"

const clientFixture = fileURLToPath(
  new URL("./fixtures/board-service-rpc-client.js", import.meta.url)
)

function makeProfile(t) {
  const profileRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-board-rpc-test-"))
  t.after(async () => {
    await stopBoardService({ profileRoot }).catch(() => {})
    fs.rmSync(profileRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 })
  })
  return profileRoot
}

function invocation(profileId, parentSessionId = "parent-1", host = "pi") {
  return createInvocationContext({
    principal: { host, profileId, sessionId: parentSessionId, kind: "local" },
    scope: { host, profileId, parentSessionId },
  })
}

async function runClient(profileRoot, host, action) {
  const child = spawn(
    process.execPath,
    [clientFixture, profileRoot, host, JSON.stringify(action)],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  )
  let stdout = ""
  let stderr = ""
  child.stdout.setEncoding("utf8")
  child.stderr.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    stdout += chunk
  })
  child.stderr.on("data", (chunk) => {
    stderr += chunk
  })
  const exit = await new Promise((resolve, reject) => {
    child.once("error", reject)
    child.once("exit", (code, signal) => resolve({ code, signal }))
  })
  assert.deepEqual(exit, { code: 0, signal: null }, stderr)
  return JSON.parse(stdout)
}

test(
  "versioned JSON-RPC carries scoped JobDto status, cancellation, and notification transitions",
  { timeout: 20000 },
  async (t) => {
    const profileRoot = makeProfile(t)
    const paths = resolveBoardServicePaths(profileRoot)
    const client = await createBoardServiceClient({ profileRoot, host: "pi" })
    t.after(() => client.dispose())

    const job = await client.board.registerLaunch({
      hostTaskId: "native-1",
      parentSessionId: "parent-1",
      agent: "pi",
      description: "shared job",
    })
    const status = await client.parallelStatus(invocation(client.profileId))
    assert.equal(status.total, 1)
    assert.equal(status.running, 1)
    assert.equal(status.tasks[0].id, job.id)
    assert.deepEqual(
      Object.keys(status.tasks[0]).sort(),
      [...PUBLIC_JOB_DTO_FIELDS]
        .filter((field) =>
          [
            "schemaVersion",
            "id",
            "alias",
            "host",
            "parentSessionId",
            "agent",
            "description",
            "executionState",
            "launchedAt",
            "updatedAt",
            "elapsedSeconds",
            "resultPreview",
            "resultPreviewTruncated",
            "projectionConflict",
            "artifacts",
          ].includes(field)
        )
        .sort()
    )
    assert.equal("hostTaskId" in status.tasks[0], false)
    assert.equal("profileId" in status.tasks[0], false)

    const cancelling = await client.cancelTask(job.id, invocation(client.profileId))
    assert.equal(cancelling.executionState, "cancelling")
    await client.board.markTerminal(job.id, { state: "completed", resultSummary: "done" })
    let terminal = await client.parallelStatus(invocation(client.profileId))
    assert.equal(terminal.tasks[0].notificationState, "pending")
    await client.board.markInjected([job.id])
    terminal = await client.parallelStatus(invocation(client.profileId))
    assert.equal(terminal.tasks[0].notificationState, "injected")
    assert.notEqual(terminal.tasks[0].notificationState, "acknowledged")

    const raw = await callBoardService({
      profileRoot,
      method: "parallel_status",
      params: { invocation: invocation(client.profileId) },
    })
    assert.equal(raw.tasks[0].id, job.id)
    assert.equal(BOARD_SERVICE_JSONRPC_VERSION, "2.0")
    assert.equal(BOARD_SERVICE_PROTOCOL, "omagents-board-service-v1")
  }
)

test(
  "authorization hides other scopes and artifact reads retain the 64 KiB boundary",
  { timeout: 20000 },
  async (t) => {
    const profileRoot = makeProfile(t)
    const client = await createBoardServiceClient({ profileRoot, host: "pi" })
    t.after(() => client.dispose())
    const own = invocation(client.profileId)
    const other = invocation(client.profileId, "parent-2")

    const job = await client.board.registerLaunch({
      hostTaskId: "artifact-native",
      parentSessionId: "parent-1",
      agent: "pi",
      description: "artifact owner",
    })
    const ref = await client.artifacts.writeArtifact(
      {
        kind: "job",
        host: "pi",
        profileId: client.profileId,
        parentSessionId: "parent-1",
        jobId: job.id,
      },
      { jobId: job.id, artifactKind: "stdout" },
      { mediaType: "text/plain", bytes: "x".repeat(ARTIFACT_READ_MAX_BYTES + 10) }
    )
    const read = await client.readArtifact(
      { artifactId: ref.id, offsetBytes: 1, maxBytes: ARTIFACT_READ_MAX_BYTES },
      own
    )
    assert.equal(read.bytes.length, ARTIFACT_READ_MAX_BYTES)
    assert.equal(read.offsetBytes, 1)
    assert.equal(read.nextOffsetBytes, 1 + ARTIFACT_READ_MAX_BYTES)
    assert.equal(read.eof, false)
    await assert.rejects(
      client.readArtifact({ artifactId: ref.id, maxBytes: ARTIFACT_READ_MAX_BYTES + 1 }, own),
      (error) => error.code === "ERR_ARTIFACT_INVALID_INPUT"
    )
    await assert.rejects(
      client.readArtifact({ artifactId: ref.id }, other),
      (error) => error.code === "ERR_ARTIFACT_NOT_FOUND"
    )
    assert.equal((await client.parallelStatus(other)).total, 0)
    await assert.rejects(
      client.cancelTask(job.id, other),
      (error) => error.code === "ERR_JOB_NOT_AUTHORIZED"
    )
  }
)

test(
  "four independent Pi DSH OpenCode and Codex clients write one durable Board",
  { timeout: 30000 },
  async (t) => {
    const profileRoot = makeProfile(t)
    const hosts = ["pi", "dsh", "opencode-v2", "codex"]
    const results = await Promise.all(
      hosts.map((host, index) =>
        runClient(profileRoot, host, {
          hostTaskId: `native-${index}`,
          parentSessionId: `parent-${host}`,
          description: `job from ${host}`,
        })
      )
    )
    assert.equal(new Set(results.map((result) => result.serviceId)).size, 1)
    assert.equal(new Set(results.map((result) => result.jobId)).size, 4)
    for (const result of results) {
      assert.equal(result.status.total, 1)
      assert.equal(result.status.tasks[0].description, `job from ${result.host}`)
      assert.equal(result.persistence, "durable")
    }

    const stored = JSON.parse(
      fs.readFileSync(path.join(profileRoot, "omagents", "job-board.json"), "utf8")
    )
    assert.equal(stored.jobs.length, 4)
    assert.deepEqual(
      new Set(stored.jobs.map((job) => job.id)),
      new Set(results.map((result) => result.jobId))
    )
    const service = await ensureBoardService({ profileRoot })
    assert.equal(service.reused, true)
  }
)

test("a Board mutation acknowledgement is already durable on disk", async (t) => {
  const profileRoot = makeProfile(t)
  const client = await createBoardServiceClient({ profileRoot, host: "pi" })
  t.after(async () => {
    await client.dispose()
    await stopBoardService({ profileRoot }).catch(() => {})
  })

  const first = await client.board.registerLaunch({
    host: "pi",
    hostTaskId: "durable-1",
    parentSessionId: "durable-parent",
    agent: "pi",
    description: "durable first",
  })
  const second = await client.board.registerLaunch({
    host: "pi",
    hostTaskId: "durable-2",
    parentSessionId: "durable-parent",
    agent: "pi",
    description: "durable second",
  })

  // No flush and no wait: the service must have committed before it answered,
  // otherwise overlapping RPC mutations can leave the file behind the hosts.
  const stored = JSON.parse(
    fs.readFileSync(path.join(profileRoot, "omagents", "job-board.json"), "utf8")
  )
  assert.deepEqual(new Set(stored.jobs.map((job) => job.id)), new Set([first.id, second.id]))
})

test("a mutation's mirror refresh never joins a pre-mutation in-flight snapshot", async (t) => {
  const profileRoot = makeProfile(t)
  const client = await createBoardServiceClient({ profileRoot, host: "pi" })
  t.after(async () => {
    await client.dispose()
    await stopBoardService({ profileRoot }).catch(() => {})
  })

  const job = await client.board.registerLaunch({
    host: "pi",
    hostTaskId: "refresh-race-1",
    parentSessionId: "refresh-race-parent",
    agent: "pi",
    description: "refresh race job",
  })

  let releaseStale
  const staleGate = new Promise((resolve) => {
    releaseStale = resolve
  })
  let resolveStaleCaptured
  const staleCaptured = new Promise((resolve) => {
    resolveStaleCaptured = resolve
  })
  let resolveMarkDone
  const markDone = new Promise((resolve) => {
    resolveMarkDone = resolve
  })
  let snapshotRequests = 0
  const originalRequest = client.request
  client.request = async (method, params, options) => {
    if (method === "board.snapshot" && snapshotRequests++ === 0) {
      // Capture a snapshot that still shows the job running, then hold it in
      // flight while the mutation commits and refreshes.
      const stale = await originalRequest(method, params, options)
      resolveStaleCaptured()
      await staleGate
      return stale
    }
    const result = await originalRequest(method, params, options)
    if (method === "board.markTerminal") resolveMarkDone()
    return result
  }

  const staleRefresh = client.board.refresh()
  await staleCaptured
  const mutation = client.board.markTerminal(job.id, {
    state: "failed",
    error: { message: "refresh race failure" },
  })
  await markDone
  releaseStale()
  await staleRefresh
  const settled = await mutation
  assert.equal(settled.executionState, "failed")
  assert.equal(
    client.board.get(job.id).executionState,
    "failed",
    "the mirror must reflect the mutation, not the pre-mutation in-flight snapshot"
  )
  client.request = originalRequest
})

test(
  "artifact.abandon is trusted, owner-bound, and cleans unreferenced link_pending records",
  { timeout: 20000 },
  async (t) => {
    const profileRoot = makeProfile(t)
    const client = await createBoardServiceClient({ profileRoot, host: "pi" })
    t.after(() => client.dispose())
    const own = invocation(client.profileId)
    const job = await client.board.registerLaunch({
      hostTaskId: "abandon-native",
      parentSessionId: "parent-1",
      agent: "pi",
      description: "abandonable owner",
    })
    const owner = {
      kind: "job",
      host: "pi",
      profileId: client.profileId,
      parentSessionId: "parent-1",
      jobId: job.id,
    }
    const importKey = { jobId: job.id, artifactKind: "transcript" }
    const ref = await client.artifacts.writeArtifact(owner, importKey, {
      mediaType: "text/plain",
      bytes: "orphan",
    })
    await assert.rejects(
      callBoardService({
        profileRoot,
        method: "artifact.abandon",
        params: {
          invocation: invocation(client.profileId, "parent-2"),
          owner,
          importKey,
          reason: "not my job",
        },
      }),
      (error) => /ERR_JOB_NOT_AUTHORIZED/.test(error.code ?? error.message)
    )
    await assert.rejects(
      client.artifacts.abandonArtifact(owner, importKey, { reason: "" }),
      (error) => error.code === "ERR_BOARD_SERVICE_ABANDON" || /reason/.test(error.message)
    )
    const abandoned = await client.artifacts.abandonArtifact(owner, importKey, {
      reason: "settlement failed",
    })
    assert.equal(abandoned.state, "unreferenced")
    await assert.rejects(
      client.readArtifact({ artifactId: ref.id }, own),
      (error) => error.code === "ERR_ARTIFACT_NOT_FOUND"
    )
  }
)
