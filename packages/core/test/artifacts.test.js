import assert from "node:assert/strict"
import fs from "node:fs"
import fsp from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import {
  ARTIFACT_CODES,
  ARTIFACT_LIMITS,
  ARTIFACT_READ_MAX_BYTES,
  ArtifactStoreError,
  artifactIdFor,
  createArtifactStore,
  createProfileMutationQueue,
} from "../src/artifacts.js"
import { acquireProfileOwnership } from "../src/profile-ownership.js"
import { createInvocationContext, createTrustedResultWriter } from "../src/authorization.js"
import { JobBoard } from "../src/job-board/job-board.js"

test("default artifact quotas leave room for a job's two stream reservations", () => {
  assert.ok(ARTIFACT_LIMITS.maxJobBytes >= ARTIFACT_LIMITS.maxBlobBytes * 2)
  assert.ok(ARTIFACT_LIMITS.maxParentBytes >= ARTIFACT_LIMITS.maxJobBytes * 4)
  assert.ok(ARTIFACT_LIMITS.maxRootBytes >= ARTIFACT_LIMITS.maxParentBytes * 4)
})

const HOST = "test-host"
const PROFILE = "profile-a"

class MemoryStore {
  constructor(
    snapshot = {
      version: 2,
      revision: 0,
      jobs: [],
      parents: [],
      deliveries: [],
      checkpoints: [],
      tombstones: [],
    }
  ) {
    this.snapshot = structuredClone(snapshot)
  }

  async load() {
    return structuredClone(this.snapshot)
  }

  save(snapshot) {
    this.snapshot = structuredClone(snapshot)
    return Promise.resolve()
  }

  async flush() {}

  async close() {}
}

function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const lockDirectory = path.join(root, "ownership")
  return { root, lockDirectory, ...options }
}

async function createOwnedSetup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const ownership = await acquireProfileOwnership({ lockDirectory: path.join(root, "ownership") })
  t.after(() => ownership.close().catch(() => {}))
  const mutationQueue = createProfileMutationQueue()
  const store = createArtifactStore({
    root: path.join(root, "artifacts"),
    ownership,
    mutationQueue,
    authorize: {
      job: (owner) => jobFor(owner),
    },
    ...options,
  })
  return { root, ownership, store, mutationQueue }
}

function invocation({ parent = "parent-1", sessionId = parent, kind = "local" } = {}) {
  return createInvocationContext({
    principal: { host: HOST, profileId: PROFILE, sessionId, kind },
    scope: { host: HOST, profileId: PROFILE, parentSessionId: parent },
  })
}

function jobOwner(jobId = "job-1", parentSessionId = "parent-1") {
  return { kind: "job", host: HOST, profileId: PROFILE, parentSessionId, jobId }
}

function emptyBoard(mutationQueue) {
  return new JobBoard({
    profileId: PROFILE,
    ...(mutationQueue === undefined ? {} : { mutationQueue }),
  })
}

function jobFor(owner) {
  return {
    id: owner.jobId,
    host: owner.host,
    profileId: owner.profileId,
    parentSessionId: owner.parentSessionId,
    hostTaskId: "child-1",
    executionState: "completed",
  }
}

async function artifactState(root) {
  return JSON.parse(await fsp.readFile(path.join(root, "artifacts", "artifacts.json"), "utf8"))
}

function failingFs({ failOn }) {
  let tripped = false
  return {
    ...fs.promises,
    async open(filePath, ...args) {
      if (!tripped && failOn(filePath, "open", args)) {
        tripped = true
        const error = new Error("injected open failure")
        error.code = "EIO"
        throw error
      }
      return fs.promises.open(filePath, ...args)
    },
    async rename(from, to) {
      if (!tripped && (failOn(from, "rename", [to]) || failOn(to, "rename", [from]))) {
        tripped = true
        const error = new Error("injected rename failure")
        error.code = "EIO"
        throw error
      }
      return fs.promises.rename(from, to)
    },
    async readFile(filePath, ...args) {
      if (!tripped && failOn(filePath, "readFile", args)) {
        tripped = true
        const error = new Error("injected read failure")
        error.code = "EIO"
        throw error
      }
      return fs.promises.readFile(filePath, ...args)
    },
  }
}

test("ArtifactRef identity is deterministic across retries, stores, and owners", async (t) => {
  const first = await createOwnedSetup(t)
  const ref = await first.store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    {
      mediaType: "text/plain",
      bytes: "hello",
    }
  )
  assert.equal(ref.id, artifactIdFor(jobOwner(), { jobId: "job-1", artifactKind: "stdout" }))
  assert.equal(ref.storedBytes, 5)
  assert.equal(ref.sourceBytes, 5)
  assert.equal(ref.complete, true)
  assert.match(ref.sha256, /^[0-9a-f]{64}$/)

  // An identical retry returns the same link_pending reference.
  const retry = await first.store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "hello" }
  )
  assert.equal(retry.id, ref.id)

  const second = await createOwnedSetup(t)
  const otherStoreRef = await second.store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "hello" }
  )
  assert.equal(otherStoreRef.id, ref.id)
  assert.notEqual(
    ref.id,
    artifactIdFor(jobOwner("job-2"), { jobId: "job-1", artifactKind: "stdout" })
  )
  assert.notEqual(ref.id, artifactIdFor(jobOwner(), { jobId: "job-1", artifactKind: "stderr" }))
})

test("reservations pre-charge a maximum allowance and reject over-allowance before commitment", async (t) => {
  const { store, root } = await createOwnedSetup(t, { limits: { maxBlobBytes: 8 } })
  const writer = store.createArtifactWriter(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain" }
  )
  await writer.start()
  const state = await artifactState(root)
  const record = Object.values(state.artifacts)[0]
  assert.equal(record.state, "reserved")
  assert.equal(record.reservedBytes, 8)

  await assert.rejects(writer.write("123456789"), (error) => error.code === ARTIFACT_CODES.QUOTA)
  const aborted = await artifactState(root)
  assert.equal(Object.values(aborted.artifacts)[0].state, "aborted")
  assert.equal(Object.values(aborted.artifacts)[0].reservedBytes, 0)

  // A valid retry with the same deterministic identity succeeds and releases the balance.
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "12345678" }
  )
  assert.equal(ref.complete, true)
})

test("in-flight and per-job quotas bound concurrent reservations", async (t) => {
  const { store } = await createOwnedSetup(t, {
    limits: { maxInFlightReservations: 1, maxJobArtifacts: 1 },
  })
  const first = store.createArtifactWriter(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain" }
  )
  await first.start()
  const second = store.createArtifactWriter(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stderr" },
    { mediaType: "text/plain" }
  )
  await assert.rejects(second.start(), (error) => error.code === ARTIFACT_CODES.QUOTA)
  await first.abort()
})

test("every pre-commit failure idempotently aborts and a valid retry succeeds with the same ID", async (t) => {
  const { root, lockDirectory } = setup(t)
  const sharedRoot = path.join(root, "artifacts")
  const ownership = await acquireProfileOwnership({ lockDirectory })
  t.after(() => ownership.close().catch(() => {}))
  const fsImpl = failingFs({
    failOn: (filePath, op) =>
      op === "open" && filePath.includes(`${path.sep}tmp${path.sep}`) && filePath.endsWith(".blob"),
  })
  const failingStore = createArtifactStore({ root: sharedRoot, ownership, fsImpl })
  const owner = jobOwner()
  const importKey = { jobId: "job-1", artifactKind: "stdout" }

  await assert.rejects(
    failingStore.writeArtifact(owner, importKey, { mediaType: "text/plain", bytes: "payload" }),
    /injected open failure/
  )
  const state = await artifactState(root)
  const record = Object.values(state.artifacts)[0]
  assert.equal(record.state, "aborted")
  assert.equal(record.reservedBytes, 0)
  const tempEntries = await fsp.readdir(path.join(sharedRoot, "tmp")).catch(() => [])
  assert.deepEqual(tempEntries, [])

  // Aborting an already-aborted reservation is idempotent.
  assert.deepEqual(await failingStore.abortReservation(record.artifactId), {
    artifactId: record.artifactId,
    state: "aborted",
    changed: false,
  })

  const healthy = createArtifactStore({ root: sharedRoot, ownership })
  const ref = await healthy.writeArtifact(owner, importKey, {
    mediaType: "text/plain",
    bytes: "payload",
  })
  assert.equal(ref.id, record.artifactId)
  assert.equal(ref.storedBytes, 7)
})

test("a crash-reserved charge is reclaimed only by maintenance and the same ID retries", async (t) => {
  const { store, root, mutationQueue } = await createOwnedSetup(t)
  const writer = store.createArtifactWriter(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain" }
  )
  await writer.start()
  // Simulate a crash: no abort and no finalize.
  const before = await artifactState(root)
  assert.equal(Object.values(before.artifacts)[0].state, "reserved")

  const summary = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board: emptyBoard(mutationQueue),
  })
  assert.equal(summary.abortedReservations, 1)
  assert.equal(
    Object.values((await artifactState(root)).artifacts)[0].state,
    "aborted",
    "the maintenance window marks the stale reservation aborted"
  )

  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "after-retry" }
  )
  assert.equal(ref.complete, true)
})

test("link_pending survives maintenance without a Board reference and is never GC'd", async (t) => {
  const { store, root, mutationQueue } = await createOwnedSetup(t)
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "durable" }
  )
  const summary = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board: emptyBoard(mutationQueue),
  })
  assert.equal(summary.abortedReservations, 0)
  const state = await artifactState(root)
  assert.equal(state.artifacts[ref.id].state, "link_pending")

  // The stable reference can still be retried after a Board write failure.
  const retry = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "durable" }
  )
  assert.equal(retry.id, ref.id)
  const read = await store.readArtifact(
    { artifactId: ref.id, offsetBytes: 0, maxBytes: 6 },
    invocation()
  )
  assert.equal(read.bytes.toString("utf8"), "durabl")
})

test("Board roll-forward marks a live link_pending blob referenced; tombstones collect only in a quiescent window", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const ownership = await acquireProfileOwnership({ lockDirectory: path.join(root, "ownership") })
  const mutationQueue = createProfileMutationQueue()
  const store = createArtifactStore({
    root: path.join(root, "artifacts"),
    ownership,
    mutationQueue,
    authorize: { job: (owner) => jobs.get(owner.jobId) },
  })
  const jobs = new Map()
  const board = await JobBoard.open({
    store: new MemoryStore(),
    profileId: PROFILE,
    mutationQueue,
  })
  const writer = createTrustedResultWriter({ host: HOST, profileId: PROFILE })

  const job = board.registerLaunch({
    host: HOST,
    hostTaskId: "child-1",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Produce an artifact",
  })
  jobs.set(job.id, job)
  const ref = await store.writeArtifact(
    jobOwner(job.id),
    { jobId: job.id, artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "artifact-bytes" }
  )
  board.recordResult(job.id, { summary: "done", artifacts: [ref] }, { writer })
  await board.flush()

  const rolled = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board,
  })
  assert.equal(rolled.rolledForward, 1)
  assert.equal((await artifactState(root)).artifacts[ref.id].state, "referenced")

  // A non-quiescent call is refused before any physical deletion.
  await assert.rejects(
    store.reconcileMaintenance({ board }),
    (error) => error.code === ARTIFACT_CODES.MAINTENANCE
  )
  // A caller-supplied scan object is never a verified Board.
  const unverified = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board: { status: "ok", liveArtifactIds: [], tombstones: [] },
  })
  assert.equal(unverified.status, "aborted")
  assert.equal(unverified.reason, "board-unverified")

  // A corrupt/future Board aborts GC without deleting the referenced object.
  const futureBoard = emptyBoard(mutationQueue)
  futureBoard.snapshot = () => ({ ...emptyBoard(mutationQueue).snapshot(), version: 3 })
  const aborted = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board: futureBoard,
  })
  assert.equal(aborted.status, "aborted")
  const objectNames = await fsp.readdir(path.join(root, "artifacts", "objects"))
  assert.equal(objectNames.length, 1)

  board.markTerminal(job.id, { state: "completed", resultSummary: "done" })
  board.markInjected([job.id])
  board.acknowledgeInjected("parent-1")
  const removed = await board.prune({ maxAcknowledged: 0 })
  assert.equal(removed.length, 1)
  const tombstones = board.snapshot().tombstones
  assert.deepEqual(tombstones[0].artifactIds, [ref.id])

  const collected = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board,
  })
  assert.equal(collected.collected, 1)
  assert.deepEqual(await fsp.readdir(path.join(root, "artifacts", "objects")), [])
  await ownership.close()
})

test("content-addressed refcounts keep a shared object until every reference is collected", async (t) => {
  const { store, root, mutationQueue } = await createOwnedSetup(t)
  const first = await store.writeArtifact(
    jobOwner("job-1"),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "same-bytes" }
  )
  const second = await store.writeArtifact(
    jobOwner("job-2", "parent-2"),
    { jobId: "job-2", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "same-bytes" }
  )
  assert.equal(first.sha256, second.sha256)
  await store.markReferenced([first.id, second.id])

  const { createTrustedResultWriter } = await import("../src/authorization.js")
  const writer = createTrustedResultWriter({ host: HOST, profileId: PROFILE })
  const board = emptyBoard(mutationQueue)
  const firstJob = board.registerLaunch({
    host: HOST,
    hostTaskId: "child-1",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "First",
  })
  const secondJob = board.registerLaunch({
    host: HOST,
    hostTaskId: "child-2",
    parentSessionId: "parent-2",
    agent: "explore",
    description: "Second",
  })
  await board.recordResult(firstJob.id, { summary: "one", artifacts: [first] }, { writer })
  await board.recordResult(secondJob.id, { summary: "two", artifacts: [second] }, { writer })
  board.markTerminal(secondJob.id, { state: "completed" })
  board.markInjected([secondJob.id])
  board.acknowledgeInjected("parent-2")
  await board.prune({ maxAcknowledged: 0 })

  const oneLive = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board,
  })
  assert.equal(oneLive.collected, 0)
  const objectsAfterFirst = await fsp.readdir(path.join(root, "artifacts", "objects"))
  assert.equal(objectsAfterFirst.length, 1)

  board.markTerminal(firstJob.id, { state: "completed" })
  board.markInjected([firstJob.id])
  board.acknowledgeInjected("parent-1")
  await board.prune({ maxAcknowledged: 0 })
  const bothGone = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board,
  })
  assert.equal(bothGone.collected, 1)
  assert.deepEqual(await fsp.readdir(path.join(root, "artifacts", "objects")), [])
})

test("an ambiguous reference aborts GC and deletes nothing", async (t) => {
  const { store, root, mutationQueue } = await createOwnedSetup(t)
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "ambiguous" }
  )
  await store.markReferenced([ref.id])
  const summary = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board: emptyBoard(mutationQueue),
  })
  assert.equal(summary.status, "aborted")
  assert.equal(summary.reason, "ambiguous-reference")
  assert.deepEqual((await fsp.readdir(path.join(root, "artifacts", "objects"))).length, 1)
})

test("readArtifact authorizes every call, bounds chunks to 64 KiB, and shares not-found", async (t) => {
  const { store } = await createOwnedSetup(t)
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "0123456789" }
  )
  await store.markReferenced([ref.id])

  const first = await store.readArtifact(
    { artifactId: ref.id, offsetBytes: 2, maxBytes: 3 },
    invocation()
  )
  assert.equal(first.bytes.toString("utf8"), "234")
  assert.equal(first.offsetBytes, 2)
  assert.equal(first.nextOffsetBytes, 5)
  assert.equal(first.eof, false)

  const tail = await store.readArtifact(
    { artifactId: ref.id, offsetBytes: 8, maxBytes: ARTIFACT_READ_MAX_BYTES },
    invocation()
  )
  assert.equal(tail.bytes.toString("utf8"), "89")
  assert.equal(tail.eof, true)
  assert.equal(tail.complete, true)

  await assert.rejects(
    store.readArtifact({ artifactId: ref.id, maxBytes: ARTIFACT_READ_MAX_BYTES + 1 }, invocation()),
    (error) => error.code === ARTIFACT_CODES.INVALID_INPUT
  )
  await assert.rejects(
    store.readArtifact({ artifactId: ref.id, offsetBytes: -1 }, invocation()),
    (error) => error.code === ARTIFACT_CODES.INVALID_INPUT
  )

  // A different parent and a job-bound child outside this job share one
  // not-found outcome with a genuinely unknown ID.
  for (const [artifactId, inv] of [
    [ref.id, invocation({ parent: "parent-2" })],
    [ref.id, invocation({ sessionId: "other-child", kind: "subagent" })],
    ["f".repeat(64), invocation()],
  ]) {
    await assert.rejects(
      store.readArtifact({ artifactId, maxBytes: 1 }, inv),
      (error) => error.code === ARTIFACT_CODES.NOT_FOUND
    )
  }
})

test("job artifacts authorize through an injected job resolver", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const ownership = await acquireProfileOwnership({ lockDirectory: path.join(root, "ownership") })
  const jobs = new Map()
  const store = createArtifactStore({
    root: path.join(root, "artifacts"),
    ownership,
    authorize: {
      job: (owner) => jobs.get(owner.jobId),
    },
  })
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "authorized" }
  )
  await store.markReferenced([ref.id])
  await assert.rejects(
    store.readArtifact({ artifactId: ref.id, maxBytes: 10 }, invocation()),
    (error) => error.code === ARTIFACT_CODES.NOT_FOUND
  )
  jobs.set("job-1", jobFor(jobOwner()))
  const read = await store.readArtifact({ artifactId: ref.id, maxBytes: 10 }, invocation())
  assert.equal(read.bytes.toString("utf8"), "authorized")

  const other = createInvocationContext({
    principal: { host: HOST, profileId: PROFILE, sessionId: "parent-2", kind: "subagent" },
    scope: { host: HOST, profileId: PROFILE, parentSessionId: "parent-1" },
  })
  await assert.rejects(
    store.readArtifact({ artifactId: ref.id, maxBytes: 10 }, other),
    (error) => error.code === ARTIFACT_CODES.NOT_FOUND,
    "a subagent may only read its own job's artifacts"
  )
  await ownership.close()
})

test("a non-owner runtime cannot write, read, or run GC", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const lockDirectory = path.join(root, "ownership")
  const owner = await acquireProfileOwnership({ lockDirectory })
  const storeRoot = path.join(root, "artifacts")
  const mutationQueue = createProfileMutationQueue()
  const store = createArtifactStore({
    root: storeRoot,
    ownership: owner,
    mutationQueue,
    authorize: { job: (ownerRecord) => jobFor(ownerRecord) },
  })
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "owned" }
  )
  await owner.close()

  const nonOwnerHandle = {
    status: "not_owner",
    admissionOpen: false,
    assertOwned() {
      throw new ArtifactStoreError(ARTIFACT_CODES.UNSUPPORTED, "not owner")
    },
  }
  const contender = createArtifactStore({
    root: storeRoot,
    ownership: nonOwnerHandle,
    mutationQueue,
  })
  for (const operation of [
    () =>
      contender.writeArtifact(jobOwner(), { jobId: "x" }, { mediaType: "text/plain", bytes: "x" }),
    () => contender.readArtifact({ artifactId: ref.id, maxBytes: 1 }, invocation()),
    () =>
      contender.reconcileMaintenance({
        confirmQuiescent: true,
        board: emptyBoard(mutationQueue),
      }),
  ]) {
    await assert.rejects(operation(), (error) => error.code === ARTIFACT_CODES.UNSUPPORTED)
  }

  // A later owner can read the same profile state and continue refcounting.
  const nextOwner = await acquireProfileOwnership({ lockDirectory })
  t.after(() => nextOwner.close().catch(() => {}))
  const resumed = createArtifactStore({
    root: storeRoot,
    ownership: nextOwner,
    mutationQueue,
    authorize: { job: (ownerRecord) => jobFor(ownerRecord) },
  })
  const read = await resumed.readArtifact({ artifactId: ref.id, maxBytes: 5 }, invocation())
  assert.equal(read.bytes.toString("utf8"), "owned")
})

test("streamed output reports storedBytes, sourceBytes, and complete honestly", async (t) => {
  const { store } = await createOwnedSetup(t)
  const writer = store.createArtifactWriter(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", sourceBytes: null }
  )
  await writer.start()
  await writer.write("partial")
  const ref = await writer.finalize({ complete: false, sourceBytes: null })
  assert.equal(ref.storedBytes, 7)
  assert.equal(ref.sourceBytes, null)
  assert.equal(ref.complete, false)

  const second = store.createArtifactWriter(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stderr" },
    { mediaType: "text/plain", sourceBytes: 9 }
  )
  await second.start()
  await second.write("12345")
  const truncated = await second.finalize({ complete: false, sourceBytes: 9 })
  assert.equal(truncated.storedBytes, 5)
  assert.equal(truncated.sourceBytes, 9)
  assert.equal(truncated.complete, false)
})

test("a second process cannot write the same profile artifact store", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const lockDirectory = path.join(root, "ownership")
  const owner = await acquireProfileOwnership({ lockDirectory })
  t.after(() => owner.close().catch(() => {}))

  const script = `
    import { acquireProfileOwnership } from ${JSON.stringify(
      new URL("../src/profile-ownership.js", import.meta.url).href
    )}
    import { createArtifactStore, ARTIFACT_CODES } from ${JSON.stringify(
      new URL("../src/artifacts.js", import.meta.url).href
    )}
    const ownership = await acquireProfileOwnership({ lockDirectory: ${JSON.stringify(lockDirectory)} })
    if (ownership.status !== "owned") {
      process.stdout.write(JSON.stringify({ status: ownership.status }))
      process.exit(0)
    }
    const store = createArtifactStore({ root: ${JSON.stringify(path.join(root, "artifacts"))}, ownership })
    try {
      await store.writeArtifact(
        { kind: "job", host: ${JSON.stringify(HOST)}, profileId: ${JSON.stringify(PROFILE)}, parentSessionId: "parent-1", jobId: "job-1" },
        { jobId: "job-1" },
        { mediaType: "text/plain", bytes: "child" }
      )
      process.stdout.write(JSON.stringify({ status: "wrote" }))
    } catch (error) {
      process.stdout.write(JSON.stringify({ status: "refused", code: error.code }))
    }
    await ownership.close()
  `
  const { spawn } = await import("node:child_process")
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  })
  let stdout = ""
  child.stdout.setEncoding("utf8")
  child.stdout.on("data", (chunk) => {
    stdout += chunk
  })
  const code = await new Promise((resolve, reject) => {
    child.on("error", reject)
    child.on("exit", resolve)
  })
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(stdout), { status: "not_owner" })
})

test("stream start, finalize, write, and close failures all release the reservation", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const lockDirectory = path.join(root, "ownership")
  const ownership = await acquireProfileOwnership({ lockDirectory })
  t.after(() => ownership.close().catch(() => {}))
  const storeRoot = path.join(root, "artifacts")
  const owner = jobOwner()
  const importKey = { jobId: "job-1", artifactKind: "stdout" }

  // start(): a temp-stream open failure aborts the reservation and retry works.
  const startFail = createArtifactStore({
    root: storeRoot,
    ownership,
    authorize: { job: (record) => jobFor(record) },
    fsImpl: failingFs({
      failOn: (filePath, op) =>
        op === "open" &&
        filePath.includes(`${path.sep}tmp${path.sep}`) &&
        filePath.endsWith(".stream"),
    }),
  })
  await assert.rejects(
    startFail.createArtifactWriter(owner, importKey, { mediaType: "text/plain" }).start(),
    /injected open failure/
  )
  assert.equal(Object.values((await artifactState(root)).artifacts)[0].state, "aborted")
  assert.deepEqual(await fsp.readdir(path.join(storeRoot, "tmp")).catch(() => []), [])

  // finalize(): a temp read failure aborts and leaves the same ID retryable.
  const finalizeFail = createArtifactStore({
    root: storeRoot,
    ownership,
    authorize: { job: (record) => jobFor(record) },
    fsImpl: failingFs({
      failOn: (filePath, op) =>
        op === "readFile" &&
        filePath.includes(`${path.sep}tmp${path.sep}`) &&
        filePath.endsWith(".stream"),
    }),
  })
  const finalWriter = finalizeFail.createArtifactWriter(owner, importKey, {
    mediaType: "text/plain",
  })
  await finalWriter.start()
  await finalWriter.write("payload")
  await assert.rejects(finalWriter.finalize(), /injected read failure/)
  assert.equal(Object.values((await artifactState(root)).artifacts)[0].state, "aborted")

  // close(): an unfinished writer releases its reservation during shutdown.
  const healthy = createArtifactStore({
    root: storeRoot,
    ownership,
    authorize: { job: (record) => jobFor(record) },
  })
  const closingWriter = healthy.createArtifactWriter(owner, importKey, {
    mediaType: "text/plain",
  })
  await closingWriter.start()
  await healthy.close()
  await ownership.verify()
  const afterClose = Object.values((await artifactState(root)).artifacts)[0]
  assert.equal(afterClose.state, "aborted")
  assert.equal(afterClose.reservedBytes, 0)
})

test("a retry re-entering reserved re-checks every quota", async (t) => {
  const { store } = await createOwnedSetup(t, { limits: { maxJobArtifacts: 1 } })
  const firstKey = { jobId: "job-1", artifactKind: "stdout" }
  const first = store.createArtifactWriter(jobOwner(), firstKey, { mediaType: "text/plain" })
  await first.start()
  await first.abort()
  await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stderr" },
    {
      mediaType: "text/plain",
      bytes: "other",
    }
  )
  await assert.rejects(
    store.writeArtifact(jobOwner(), firstKey, { mediaType: "text/plain", bytes: "retry" }),
    (error) => error.code === ARTIFACT_CODES.QUOTA
  )
})

test("link_pending abandonment requires a trusted grant and enables later GC", async (t) => {
  const { store, root, mutationQueue } = await createOwnedSetup(t)
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "abandon-me" }
  )
  await assert.rejects(
    store.abandonArtifact(ref.id, { confirmAbandonment: true }),
    (error) => error.code === ARTIFACT_CODES.STATE
  )
  await assert.rejects(
    store.abandonArtifact(ref.id, {
      confirmAbandonment: true,
      grant: {
        host: HOST,
        profileId: PROFILE,
        reason: "forged",
      },
    }),
    (error) => error.code === ARTIFACT_CODES.STATE
  )
  const result = await store.abandonArtifact(ref.id, {
    confirmAbandonment: true,
    grant: (await import("../src/artifacts.js")).createArtifactAbandonmentGrant({
      host: HOST,
      profileId: PROFILE,
      reason: "ingestion rejected",
    }),
  })
  assert.equal(result.state, "unreferenced")
  const collected = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board: emptyBoard(mutationQueue),
  })
  assert.equal(collected.collected, 1)
  assert.deepEqual(await fsp.readdir(path.join(root, "artifacts", "objects")), [])
})

test("maintenance stops admission and drains every queued mutation before GC", async (t) => {
  const { store, mutationQueue } = await createOwnedSetup(t)
  const board = emptyBoard(mutationQueue)
  let releaseFlush
  const flushGate = new Promise((resolve) => {
    releaseFlush = resolve
  })
  board.flush = () => flushGate
  const maintenance = store.reconcileMaintenance({ confirmQuiescent: true, board })
  await new Promise((resolve) => setImmediate(resolve))
  // A concurrent writer from another async context is refused once the
  // maintenance window has stopped admission.
  await assert.rejects(
    store.writeArtifact(
      jobOwner(),
      { jobId: "job-1", artifactKind: "stdout" },
      { mediaType: "text/plain", bytes: "blocked" }
    ),
    (error) => error.code === ARTIFACT_CODES.MAINTENANCE
  )
  releaseFlush()
  const summary = await maintenance
  assert.equal(summary.status, "ok")
})

test("task-level artifact references reach the DTO, tombstones, and GC", async (t) => {
  const { createTrustedResultWriter } = await import("../src/authorization.js")
  const { createArtifactStore: createStore } = await import("../src/artifacts.js")
  const { toPublicJobDto } = await import("../src/job-dto.js")
  const { createInvocationContext } = await import("../src/authorization.js")
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const ownership = await acquireProfileOwnership({ lockDirectory: path.join(root, "ownership") })
  const mutationQueue = createProfileMutationQueue()
  const store = createStore({
    root: path.join(root, "artifacts"),
    ownership,
    mutationQueue,
    authorize: { job: (record) => jobs.get(record.jobId) },
  })
  const jobs = new Map()
  const board = emptyBoard(mutationQueue)
  const job = board.registerLaunch({
    host: HOST,
    hostTaskId: "child-1",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Task artifact",
  })
  jobs.set(job.id, job)
  const ref = await store.writeArtifact(
    jobOwner(job.id),
    { jobId: job.id, artifactKind: "task-evidence" },
    { mediaType: "text/plain", bytes: "task-bytes" }
  )
  const writer = createTrustedResultWriter({ host: HOST, profileId: PROFILE })
  await board.recordResult(
    job.id,
    { summary: "done", tasks: [{ taskId: "task-1", outcome: "completed", artifacts: [ref] }] },
    { writer }
  )
  await store.markReferenced([ref.id])
  assert.deepEqual(
    toPublicJobDto(board.get(job.id), invocation()).artifacts.map((entry) => entry.id),
    [ref.id]
  )
  board.markTerminal(job.id, { state: "completed" })
  board.markInjected([job.id])
  board.acknowledgeInjected("parent-1")
  await board.prune({ maxAcknowledged: 0 })
  assert.deepEqual(board.snapshot().tombstones[0].artifactIds, [ref.id])
  const collected = await store.reconcileMaintenance({ confirmQuiescent: true, board })
  assert.equal(collected.collected, 1)
  await ownership.close()
})

test("a streamed fsync failure aborts the reservation and releases the charge", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const ownership = await acquireProfileOwnership({ lockDirectory: path.join(root, "ownership") })
  t.after(() => ownership.close().catch(() => {}))
  const storeRoot = path.join(root, "artifacts")
  let tripped = false
  const fsImpl = {
    ...fs.promises,
    async open(filePath, ...args) {
      const handle = await fs.promises.open(filePath, ...args)
      if (
        !tripped &&
        filePath.includes(`${path.sep}tmp${path.sep}`) &&
        filePath.endsWith(".stream")
      ) {
        const originalSync = handle.sync.bind(handle)
        handle.sync = async () => {
          tripped = true
          await originalSync().catch(() => {})
          const error = new Error("injected fsync failure")
          error.code = "EIO"
          throw error
        }
      }
      return handle
    },
  }
  const store = createArtifactStore({
    root: storeRoot,
    ownership,
    fsImpl,
    authorize: { job: (record) => jobFor(record) },
  })
  const writer = store.createArtifactWriter(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain" }
  )
  await writer.start()
  await writer.write("payload")
  await assert.rejects(writer.finalize(), /injected fsync failure/)
  const record = Object.values((await artifactState(root)).artifacts)[0]
  assert.equal(record.state, "aborted")
  assert.equal(record.reservedBytes, 0)
  assert.deepEqual(await fsp.readdir(path.join(storeRoot, "tmp")).catch(() => []), [])
})

test("an injected stream write I/O failure aborts the reservation and permits a clean retry", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omagents-artifacts-"))
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }))
  const ownership = await acquireProfileOwnership({ lockDirectory: path.join(root, "ownership") })
  t.after(() => ownership.close().catch(() => {}))
  const storeRoot = path.join(root, "artifacts")
  let tripped = false
  const fsImpl = {
    ...fs.promises,
    async open(filePath, ...args) {
      const handle = await fs.promises.open(filePath, ...args)
      if (
        !tripped &&
        filePath.includes(`${path.sep}tmp${path.sep}`) &&
        filePath.endsWith(".stream")
      ) {
        const originalWrite = handle.write.bind(handle)
        handle.write = async (...writeArgs) => {
          tripped = true
          const error = new Error("injected write failure")
          error.code = "EIO"
          throw error
        }
        handle.originalWrite = originalWrite
      }
      return handle
    },
  }
  const store = createArtifactStore({
    root: storeRoot,
    ownership,
    fsImpl,
    authorize: { job: (record) => jobFor(record) },
  })
  const importKey = { jobId: "job-1", artifactKind: "stdout" }
  const writer = store.createArtifactWriter(jobOwner(), importKey, { mediaType: "text/plain" })
  await writer.start()
  await assert.rejects(writer.write("payload"), /injected write failure/)
  const aborted = Object.values((await artifactState(root)).artifacts)[0]
  assert.equal(aborted.state, "aborted")
  assert.equal(aborted.reservedBytes, 0)
  assert.deepEqual(await fsp.readdir(path.join(storeRoot, "tmp")).catch(() => []), [])

  const healthy = createArtifactStore({
    root: storeRoot,
    ownership,
    authorize: { job: (record) => jobFor(record) },
  })
  const ref = await healthy.writeArtifact(jobOwner(), importKey, {
    mediaType: "text/plain",
    bytes: "payload",
  })
  assert.equal(ref.storedBytes, 7)
})

test("maintenance rejects synthetic scans, queue mismatches, and missing freeze/flush", async (t) => {
  const { createArtifactAbandonmentGrant } = await import("../src/artifacts.js")
  const { store, root, mutationQueue } = await createOwnedSetup(t)
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "protected" }
  )
  await store.markReferenced([ref.id])

  const synthetic = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board: { snapshot: () => emptyBoard(mutationQueue).snapshot() },
  })
  assert.equal(synthetic.status, "aborted")
  assert.equal(synthetic.reason, "board-unverified")
  assert.equal((await fsp.readdir(path.join(root, "artifacts", "objects"))).length, 1)

  const mismatched = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board: emptyBoard(createProfileMutationQueue()),
  })
  assert.equal(mismatched.status, "aborted")
  assert.equal(mismatched.reason, "board-queue-mismatch")
  assert.equal((await fsp.readdir(path.join(root, "artifacts", "objects"))).length, 1)

  const missingFlush = emptyBoard(mutationQueue)
  missingFlush.flush = undefined
  const unflushed = await store.reconcileMaintenance({
    confirmQuiescent: true,
    board: missingFlush,
  })
  assert.equal(unflushed.status, "aborted")
  assert.equal(unflushed.reason, "board-unverified")
  assert.equal((await fsp.readdir(path.join(root, "artifacts", "objects"))).length, 1)
})

test("maintenance freezes and flushes the real Board and validates a final scan before unlink", async (t) => {
  const { createArtifactAbandonmentGrant } = await import("../src/artifacts.js")
  const { store, root, mutationQueue } = await createOwnedSetup(t)
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "final-scan" }
  )
  const grant = createArtifactAbandonmentGrant({
    host: HOST,
    profileId: PROFILE,
    reason: "final scan test",
  })
  await store.abandonArtifact(ref.id, { confirmAbandonment: true, grant })

  const board = emptyBoard(mutationQueue)
  let freezes = 0
  let flushes = 0
  const originalFreeze = board.beginMaintenance.bind(board)
  const originalFlush = board.flush.bind(board)
  board.beginMaintenance = () => {
    freezes += 1
    return originalFreeze()
  }
  board.flush = async () => {
    flushes += 1
    return originalFlush()
  }
  let scans = 0
  const originalSnapshot = board.snapshot.bind(board)
  board.snapshot = () => {
    scans += 1
    // Final scan fails closed after the initial scan approved the state.
    if (scans >= 2) return { ...originalSnapshot(), version: 3 }
    return originalSnapshot()
  }

  const aborted = await store.reconcileMaintenance({ confirmQuiescent: true, board })
  assert.equal(aborted.status, "aborted")
  assert.equal(aborted.reason, "board-unreadable")
  assert.equal(freezes, 1)
  assert.equal(flushes, 1)
  assert.ok(scans >= 2)
  assert.equal((await fsp.readdir(path.join(root, "artifacts", "objects"))).length, 1)
})

test("legacy retention and artifact writes serialize on the one profile mutation queue", async (t) => {
  let releaseRename
  let markRenameStarted
  const renameStarted = new Promise((resolve) => {
    markRenameStarted = resolve
  })
  const renameGate = new Promise((resolve) => {
    releaseRename = resolve
  })
  let blockFirstMetadataRename = true
  const fsImpl = {
    ...fs.promises,
    async rename(from, to) {
      if (
        blockFirstMetadataRename &&
        to.endsWith(`${path.sep}artifacts${path.sep}artifacts.json`)
      ) {
        blockFirstMetadataRename = false
        markRenameStarted()
        await renameGate
      }
      return fs.promises.rename(from, to)
    },
  }
  const { store, root, mutationQueue } = await createOwnedSetup(t, { fsImpl })
  const board = await JobBoard.open({
    store: new MemoryStore(),
    profileId: PROFILE,
    mutationQueue,
  })
  const job = board.registerLaunch({
    host: HOST,
    hostTaskId: "child-retention",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Retention queue proof",
  })
  board.markTerminal(job.id, { state: "completed" })
  board.markInjected([job.id])
  board.acknowledgeInjected("parent-1")

  const writing = store.writeArtifact(
    jobOwner(job.id),
    { jobId: job.id, artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "queued-artifact" }
  )
  await renameStarted
  assert.strictEqual(board.mutationQueue, store.mutationQueue)

  let pruneSettled = false
  const pruning = Promise.resolve(board.prune({ maxAcknowledged: 0 })).then((removed) => {
    pruneSettled = true
    return removed
  })
  await new Promise((resolve) => setImmediate(resolve))
  try {
    assert.equal(pruneSettled, false, "prune must wait for the admitted artifact write")
    assert.ok(board.get(job.id), "the Board cannot expose a torn pre-prune/post-prune state")
    assert.equal(board.snapshot().tombstones.length, 0)
  } finally {
    releaseRename()
  }

  const [ref, removed] = await Promise.all([writing, pruning])
  assert.equal(removed.length, 1)
  assert.equal(board.get(job.id), undefined)
  assert.equal(board.snapshot().tombstones.length, 1)
  assert.equal((await artifactState(root)).artifacts[ref.id].state, "link_pending")
})

test("artifact GC refuses active jobs without aborting reservations or deleting objects", async (t) => {
  const { createArtifactAbandonmentGrant } = await import("../src/artifacts.js")
  const { store, root, ownership, mutationQueue } = await createOwnedSetup(t)
  const board = emptyBoard(mutationQueue)
  const job = board.registerLaunch({
    host: HOST,
    hostTaskId: "active-child",
    parentSessionId: "parent-1",
    agent: "explore",
    description: "Active GC gate",
  })
  const ref = await store.writeArtifact(
    jobOwner(job.id),
    { jobId: job.id, artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "active-artifact" }
  )
  await store.abandonArtifact(ref.id, {
    confirmAbandonment: true,
    grant: createArtifactAbandonmentGrant({
      host: HOST,
      profileId: PROFILE,
      reason: "GC active-job fixture",
    }),
  })
  const reservedWriter = store.createArtifactWriter(
    jobOwner(job.id),
    { jobId: job.id, artifactKind: "stderr" },
    { mediaType: "text/plain" }
  )
  await reservedWriter.start()

  const active = await store.reconcileMaintenance({ confirmQuiescent: true, board })
  assert.equal(active.status, "aborted")
  assert.equal(active.reason, "active-jobs")
  assert.equal(active.activeJobs, 1)
  assert.equal(active.abortedReservations, 0)
  assert.equal(active.collected, 0)
  assert.equal(fs.existsSync(path.join(root, "artifacts", "objects", ref.sha256)), true)
  const duringActive = await artifactState(root)
  assert.equal(duringActive.artifacts[reservedWriter.artifactId].state, "reserved")
  await reservedWriter.abort()

  board.markTerminal(job.id, { state: "completed" })
  const quiescent = await store.reconcileMaintenance({ confirmQuiescent: true, board })
  assert.equal(quiescent.status, "ok")
  assert.equal(quiescent.collected, 1)
  await ownership.close()
})

test("a runtime torn down during maintenance never reaches physical collection", async (t) => {
  const { createArtifactAbandonmentGrant } = await import("../src/artifacts.js")
  const { store, root, ownership, mutationQueue } = await createOwnedSetup(t)
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "close-race" }
  )
  await store.abandonArtifact(ref.id, {
    confirmAbandonment: true,
    grant: createArtifactAbandonmentGrant({
      host: HOST,
      profileId: PROFILE,
      reason: "GC close-race fixture",
    }),
  })
  const board = emptyBoard(mutationQueue)
  let releaseFlush
  let markFlushStarted
  const flushStarted = new Promise((resolve) => {
    markFlushStarted = resolve
  })
  const flushGate = new Promise((resolve) => {
    releaseFlush = resolve
  })
  board.flush = () => {
    markFlushStarted()
    return flushGate
  }

  const maintenance = store.reconcileMaintenance({ confirmQuiescent: true, board })
  await flushStarted
  const closing = store.close()
  releaseFlush()
  const outcome = await maintenance.then(
    () => ({ status: "resolved" }),
    (error) => error
  )
  await closing
  assert.equal(outcome.code, ARTIFACT_CODES.UNSUPPORTED)
  assert.equal(fs.existsSync(path.join(root, "artifacts", "objects", ref.sha256)), true)
  await ownership.close()
})

test("a non-owner cannot collect even when an object is physically reclaimable", async (t) => {
  const { createArtifactAbandonmentGrant } = await import("../src/artifacts.js")
  const { store, root, ownership, mutationQueue } = await createOwnedSetup(t)
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "non-owner-gc" }
  )
  await store.abandonArtifact(ref.id, {
    confirmAbandonment: true,
    grant: createArtifactAbandonmentGrant({
      host: HOST,
      profileId: PROFILE,
      reason: "GC non-owner fixture",
    }),
  })
  await ownership.close()
  const contender = createArtifactStore({
    root: path.join(root, "artifacts"),
    ownership: {
      status: "not_owner",
      admissionOpen: false,
      assertOwned() {
        throw new ArtifactStoreError(ARTIFACT_CODES.UNSUPPORTED, "not owner")
      },
    },
    mutationQueue,
  })
  await assert.rejects(
    contender.reconcileMaintenance({
      confirmQuiescent: true,
      board: emptyBoard(mutationQueue),
    }),
    (error) => error.code === ARTIFACT_CODES.UNSUPPORTED
  )
  assert.equal(fs.existsSync(path.join(root, "artifacts", "objects", ref.sha256)), true)
  await contender.close()
})

test("close during the final ownership verification still prevents physical GC", async (t) => {
  const { createArtifactAbandonmentGrant } = await import("../src/artifacts.js")
  const { store, root, ownership, mutationQueue } = await createOwnedSetup(t)
  const ref = await store.writeArtifact(
    jobOwner(),
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "text/plain", bytes: "verify-close-race" }
  )
  await store.abandonArtifact(ref.id, {
    confirmAbandonment: true,
    grant: createArtifactAbandonmentGrant({
      host: HOST,
      profileId: PROFILE,
      reason: "GC verify-close race fixture",
    }),
  })

  const originalVerify = ownership.verify.bind(ownership)
  let verificationCalls = 0
  let releaseFinalVerification
  let markFinalVerification
  const finalVerificationStarted = new Promise((resolve) => {
    markFinalVerification = resolve
  })
  const finalVerificationGate = new Promise((resolve) => {
    releaseFinalVerification = resolve
  })
  ownership.verify = async () => {
    verificationCalls += 1
    if (verificationCalls === 4) {
      markFinalVerification()
      await finalVerificationGate
    }
    return originalVerify()
  }

  const maintenance = store.reconcileMaintenance({
    confirmQuiescent: true,
    board: emptyBoard(mutationQueue),
  })
  await finalVerificationStarted
  const closing = store.close()
  releaseFinalVerification()
  const outcome = await maintenance.then(
    () => ({ status: "resolved" }),
    (error) => error
  )
  await closing
  assert.equal(verificationCalls, 4)
  assert.equal(outcome.code, ARTIFACT_CODES.UNSUPPORTED)
  assert.equal(fs.existsSync(path.join(root, "artifacts", "objects", ref.sha256)), true)
  await ownership.close()
})

test("in-memory writeArtifact reserves its actual payload size instead of maxBlobBytes", async (t) => {
  const { store } = await createOwnedSetup(t)
  const owner = jobOwner("job-exact")
  const stdout = store.createArtifactWriter(
    owner,
    { jobId: "job-exact", artifactKind: "stdout" },
    { mediaType: "application/x-ndjson" }
  )
  const stderr = store.createArtifactWriter(
    owner,
    { jobId: "job-exact", artifactKind: "stderr" },
    { mediaType: "text/plain" }
  )
  await stdout.start()
  await stderr.start()
  // Both 128 MiB reservations are outstanding; a small transcript write must
  // still fit inside the 384 MiB per-job allowance.
  const ref = await store.writeArtifact(
    owner,
    { jobId: "job-exact", artifactKind: "transcript" },
    { mediaType: "application/x-omagents-transcript+ndjson", bytes: '{"v":1}\n' }
  )
  assert.ok(ref.id)
  await stdout.abort()
  await stderr.abort()
})
