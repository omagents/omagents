import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"

import { JsonJobStore } from "../src/index.js"
import { validateJobSnapshot } from "../src/storage/schema.js"

function createJob(overrides = {}) {
  return {
    id: "job-1",
    host: "host-a",
    hostTaskId: "host-task-1",
    parentSessionId: "parent-1",
    childName: "child-one",
    alias: "exp-1",
    agent: "explore",
    description: "Persist this job",
    executionState: "running",
    launchedAt: 1_000,
    updatedAt: 1_000,
    revision: 1,
    semanticRevision: 0,
    ...overrides,
  }
}

function createSnapshot(overrides = {}) {
  return {
    version: 2,
    revision: 1,
    jobs: [createJob()],
    parents: [
      {
        parentSessionId: "parent-1",
        mode: "legacy",
        nextSemanticRevision: 1,
        checkpointSequence: 0,
      },
    ],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
    ...overrides,
  }
}

function createEmptySnapshot() {
  return {
    version: 2,
    revision: 0,
    jobs: [],
    parents: [],
    deliveries: [],
    checkpoints: [],
    tombstones: [],
  }
}

function createCandidateSnapshot(overrides = {}) {
  return {
    version: 2,
    revision: 1,
    jobs: [
      createJob({
        executionState: "completed",
        notificationState: "pending",
        resultSummary: "done",
        terminalAt: 1_000,
        semanticRevision: 1,
        outcomeRevision: 1,
      }),
    ],
    parents: [
      {
        parentSessionId: "parent-1",
        mode: "candidate",
        nextSemanticRevision: 2,
        checkpointSequence: 0,
        activatedAt: 1_000,
      },
    ],
    deliveries: [
      {
        eventId: "job-1:1",
        parentSessionId: "parent-1",
        jobId: "job-1",
        semanticRevision: 1,
        kind: "terminal",
        payloadText: "{}",
        semanticHash: "a".repeat(64),
        state: "pending",
        generation: 0,
        segments: [{ index: 0, count: 1, state: "pending", attempts: [] }],
      },
    ],
    checkpoints: [],
    tombstones: [],
    ...overrides,
  }
}

async function createTempDirectory(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), "omagents-job-store-"))
  t.after(async () => {
    await fs.rm(directory, { recursive: true, force: true })
  })
  return directory
}

test("missing storage loads an empty versioned snapshot and round-trips nested portable paths", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "nested folder", "job board.json")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })

  assert.deepEqual(await store.load(), createEmptySnapshot())

  const snapshot = createSnapshot({
    revision: 4,
    jobs: [
      createJob({
        executionState: "failed",
        notificationState: "pending",
        error: { code: "FAILED", message: "boom" },
        terminalAt: 4_000,
        updatedAt: 4_000,
        revision: 4,
      }),
    ],
  })
  await store.save(snapshot)
  await store.close()

  const reopened = new JsonJobStore({ filePath, clock: { now: () => 2_000 } })
  assert.deepEqual(await reopened.load(), snapshot)
  await reopened.close()
})

test("version 2 is valid and versions 3 through 107 are unsupported", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })
  const snapshot = createCandidateSnapshot()
  await store.save(snapshot)

  for (let version = 3; version <= 107; version += 1) {
    await assert.rejects(store.save({ ...createEmptySnapshot(), version }), /unsupported version/)
  }

  assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), snapshot)
  await assert.rejects(store.close(), /unsupported version/)
})

test("future snapshot versions fail closed, preserve original bytes, and never quarantine or write", async (t) => {
  for (const version of [3, 99]) {
    await t.test(`version ${version}`, async (t) => {
      const directory = await createTempDirectory(t)
      const filePath = join(directory, "jobs.json")
      const original = `{\n  "version": ${version}, "revision": 7,\n  "jobs": [],\n  "futureOnlyField": { "nested": [1, 2, 3] }\n}`
      await fs.writeFile(filePath, original, "utf8")
      const warnings = []
      t.mock.method(console, "warn", (message) => warnings.push(String(message)))
      const store = new JsonJobStore({ filePath, clock: () => 1_700_000_000_000 })

      const failure = await store.load().then(
        () => undefined,
        (error) => error
      )
      assert.ok(failure instanceof Error)
      assert.ok(failure instanceof TypeError)
      assert.equal(failure.name, "UnsupportedJobSnapshotVersionError")
      assert.equal(failure.code, "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION")
      assert.equal(failure.version, version)
      assert.deepEqual(failure.supportedVersions, [1, 2])

      // No quarantine and no rewrite: the future-version file keeps its exact bytes.
      assert.equal(await fs.readFile(filePath, "utf8"), original)
      assert.deepEqual(await fs.readdir(directory), ["jobs.json"])
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /unsupported/i)
      assert.equal(store.diagnostics.length, 1)
      assert.equal(store.diagnostics[0].code, "ERR_JOB_STORE_UNSUPPORTED_VERSION")
      assert.equal(store.diagnostics[0].version, version)
      assert.deepEqual(store.diagnostics[0].supportedVersions, [1, 2])
      assert.equal(store.diagnostics[0].cause, failure)

      // The read failure is a permanent latch: every later durable operation refuses.
      const unsupported = { code: "ERR_JOB_SNAPSHOT_UNSUPPORTED_VERSION", version }
      await assert.rejects(store.load(), unsupported)
      await assert.rejects(store.save(createSnapshot()), unsupported)
      await assert.rejects(store.save(createEmptySnapshot()), unsupported)
      await assert.rejects(store.flush(), unsupported)
      await assert.rejects(store.close(), unsupported)
      await assert.rejects(store.close(), unsupported)

      assert.equal(await fs.readFile(filePath, "utf8"), original)
      assert.deepEqual(await fs.readdir(directory), ["jobs.json"])
      assert.equal(store.diagnostics.length, 1)
    })
  }
})

test("malformed known snapshot versions stay corrupt and are quarantined", async (t) => {
  const cases = [
    ["zero", 0],
    ["negative", -1],
    ["string", "3"],
    ["null", null],
    ["fractional", 1.5],
    ["missing", undefined],
  ]

  for (const [name, version] of cases) {
    await t.test(name, async (t) => {
      const directory = await createTempDirectory(t)
      const filePath = join(directory, "jobs.json")
      const backupPath = `${filePath}.corrupt-1700000000000`
      const snapshot = { revision: 0, jobs: [] }
      if (version !== undefined) snapshot.version = version
      const contents = JSON.stringify(snapshot, null, 2)
      await fs.writeFile(filePath, contents, "utf8")
      t.mock.method(console, "warn", () => {})
      const store = new JsonJobStore({ filePath, clock: () => 1_700_000_000_000 })

      assert.deepEqual(await store.load(), createEmptySnapshot())
      assert.equal(await fs.readFile(backupPath, "utf8"), contents)
      await assert.rejects(fs.access(filePath), { code: "ENOENT" })
      assert.equal(store.diagnostics.length, 1)
      assert.equal(store.diagnostics[0].code, "ERR_JOB_STORE_CORRUPT")
      assert.equal(store.diagnostics[0].backupPath, backupPath)
      assert.equal(store.diagnostics[0].cause?.code, undefined)

      // A malformed known version is recoverable: the quarantined store still writes.
      await store.save(createEmptySnapshot())
      await store.close()
      assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), createEmptySnapshot())
    })
  }
})

test("unknown root fields and v1 upgrades keep their existing behavior", async (t) => {
  const directory = await createTempDirectory(t)
  const futureCompatiblePath = join(directory, "v2.json")
  const v2Contents = JSON.stringify(
    { ...createSnapshot(), unknownRootField: { kept: true } },
    null,
    2
  )
  await fs.writeFile(futureCompatiblePath, v2Contents, "utf8")
  const v2Store = new JsonJobStore({ filePath: futureCompatiblePath, clock: () => 1_000 })

  const loadedV2 = await v2Store.load()
  assert.deepEqual(loadedV2, { ...createSnapshot(), unknownRootField: { kept: true } })
  assert.deepEqual(v2Store.diagnostics, [])
  assert.equal(await fs.readFile(futureCompatiblePath, "utf8"), v2Contents)
  await v2Store.close()
  assert.equal(await fs.readFile(futureCompatiblePath, "utf8"), v2Contents)

  const legacyPath = join(directory, "v1.json")
  const legacyJob = createJob()
  delete legacyJob.semanticRevision
  const v1Contents = JSON.stringify(
    { version: 1, revision: 1, jobs: [legacyJob], unknownRootField: "dropped by upgrade" },
    null,
    2
  )
  await fs.writeFile(legacyPath, v1Contents, "utf8")
  const v1Store = new JsonJobStore({ filePath: legacyPath, clock: () => 1_000 })

  assert.deepEqual(await v1Store.load(), createSnapshot())
  assert.deepEqual(v1Store.diagnostics, [])
  await v1Store.close()
  assert.equal(await fs.readFile(legacyPath, "utf8"), v1Contents)
})

test("load upgrades v1 in memory without rewriting the store", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const legacyJob = createJob()
  delete legacyJob.semanticRevision
  const legacySnapshot = { version: 1, revision: 1, jobs: [legacyJob] }
  const contents = JSON.stringify(legacySnapshot, null, 2)
  await fs.writeFile(filePath, contents, "utf8")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })

  assert.deepEqual(await store.load(), createSnapshot())
  assert.equal(await fs.readFile(filePath, "utf8"), contents)
  await store.close()
  assert.equal(await fs.readFile(filePath, "utf8"), contents)
})

test("load strips v2-only outcome revisions from valid v1 jobs without quarantine or rewrite", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const legacyJob = createJob({
    executionState: "completed",
    notificationState: "injected",
    resultSummary: "legacy result",
    terminalAt: 2_000,
    updatedAt: 2_000,
    revision: 7,
    outcomeRevision: 7,
  })
  delete legacyJob.semanticRevision
  const legacySnapshot = { version: 1, revision: 9, jobs: [legacyJob] }
  const contents = JSON.stringify(legacySnapshot, null, 2)
  await fs.writeFile(filePath, contents, "utf8")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })

  const loaded = await store.load()
  const expectedJob = { ...legacyJob, semanticRevision: 0 }
  delete expectedJob.outcomeRevision
  assert.deepEqual(loaded, createSnapshot({ revision: 9, jobs: [expectedJob] }))
  assert.equal(loaded.jobs[0].executionState, "completed")
  assert.equal(loaded.jobs[0].resultSummary, "legacy result")
  assert.equal(loaded.jobs[0].notificationState, "injected")
  assert.equal(loaded.jobs[0].revision, 7)
  assert.doesNotThrow(() => validateJobSnapshot(loaded))
  assert.deepEqual(store.diagnostics, [])
  assert.equal(await fs.readFile(filePath, "utf8"), contents)
  await store.close()
  assert.equal(await fs.readFile(filePath, "utf8"), contents)
  assert.deepEqual(await fs.readdir(directory), ["jobs.json"])
})

test("every save uses a same-directory temporary file and atomic replacement", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })
  const originalRename = fs.rename
  const replacements = []

  t.mock.method(fs, "rename", async (from, to) => {
    let previous
    try {
      previous = JSON.parse(await fs.readFile(to, "utf8"))
    } catch (error) {
      assert.equal(error.code, "ENOENT")
    }
    replacements.push({
      from,
      to,
      previous,
      replacement: JSON.parse(await fs.readFile(from, "utf8")),
    })
    return originalRename(from, to)
  })

  await store.save(createSnapshot())
  await store.save(
    createSnapshot({ revision: 2, jobs: [createJob({ updatedAt: 2_000, revision: 2 })] })
  )
  await store.close()

  assert.equal(replacements.length, 2)
  for (const replacement of replacements) {
    assert.equal(dirname(replacement.from), dirname(filePath))
    assert.equal(replacement.to, filePath)
    assert.notEqual(replacement.from, filePath)
  }
  assert.equal(replacements[0].previous, undefined)
  assert.equal(replacements[1].previous.revision, 1)
  assert.equal(replacements[1].replacement.revision, 2)
  assert.deepEqual(
    (await fs.readdir(directory)).filter((name) => name.endsWith(".tmp")),
    []
  )
})

test("concurrent saves are serialized in invocation order without overlapping writes", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })
  const originalWriteFile = fs.writeFile
  const revisions = []
  let activeWrites = 0
  let maximumActiveWrites = 0

  t.mock.method(fs, "writeFile", async (path, data, ...rest) => {
    activeWrites += 1
    maximumActiveWrites = Math.max(maximumActiveWrites, activeWrites)
    await new Promise((resolve) => setImmediate(resolve))
    try {
      revisions.push(JSON.parse(String(data)).revision)
      return await originalWriteFile(path, data, ...rest)
    } finally {
      activeWrites -= 1
    }
  })

  const saves = []
  for (let revision = 1; revision <= 25; revision += 1) {
    saves.push(
      store.save(
        createSnapshot({
          revision,
          jobs: [createJob({ updatedAt: revision * 1_000, revision })],
        })
      )
    )
  }
  await Promise.all(saves)
  await store.close()

  assert.equal(maximumActiveWrites, 1)
  assert.deepEqual(
    revisions,
    Array.from({ length: 25 }, (_, index) => index + 1)
  )
  assert.equal(JSON.parse(await fs.readFile(filePath, "utf8")).revision, 25)
  assert.deepEqual(
    (await fs.readdir(directory)).filter((name) => name.endsWith(".tmp")),
    []
  )
})

test("pre-queue validation failures remain visible after later valid saves", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })
  await store.save(createSnapshot())

  await assert.rejects(
    store.save(createSnapshot({ jobs: [createJob({ executionState: "done" })] })),
    /executionState/
  )
  await assert.rejects(store.save({ version: 3, revision: 2, jobs: [] }), /version/)
  assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), createSnapshot())

  const recovered = createSnapshot({
    revision: 2,
    jobs: [createJob({ updatedAt: 2_000, revision: 2 })],
  })
  await store.save(recovered)
  await assert.rejects(store.flush(), /executionState/)
  await assert.rejects(store.close(), /executionState/)
  await assert.rejects(store.close(), /executionState/)

  assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), recovered)
  assert.equal(store.diagnostics.length, 2)
  for (const diagnostic of store.diagnostics) {
    assert.equal(diagnostic.code, "ERR_JOB_STORE_WRITE")
    assert.equal(diagnostic.phase, "validation")
    assert.equal(diagnostic.operation, "save")
  }
})

test("pre-queue serialization failures are retained with structured diagnostics", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })
  const unserializable = createSnapshot({
    jobs: [
      createJob({
        executionState: "failed",
        notificationState: "pending",
        error: { value: 1n },
        terminalAt: 1_000,
      }),
    ],
  })

  await assert.rejects(store.save(unserializable), /BigInt/)
  const recovered = createSnapshot({
    revision: 2,
    jobs: [createJob({ updatedAt: 2_000, revision: 2 })],
  })
  await store.save(recovered)

  await assert.rejects(store.flush(), /BigInt/)
  await assert.rejects(store.close(), /BigInt/)
  assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), recovered)
  assert.equal(store.diagnostics.length, 1)
  assert.equal(store.diagnostics[0].code, "ERR_JOB_STORE_WRITE")
  assert.equal(store.diagnostics[0].phase, "serialization")
  assert.match(store.diagnostics[0].message, /BigInt/)
})

test("queued I/O failures remain visible after the write queue recovers", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })
  const originalRename = fs.rename
  let failNextRename = true
  t.mock.method(fs, "rename", async (...args) => {
    if (failNextRename) {
      failNextRename = false
      throw new Error("injected atomic replacement failure")
    }
    return originalRename(...args)
  })

  await assert.rejects(store.save(createSnapshot()), /injected atomic replacement failure/)
  const recovered = createSnapshot({
    revision: 2,
    jobs: [createJob({ updatedAt: 2_000, revision: 2 })],
  })
  await store.save(recovered)

  await assert.rejects(store.flush(), /injected atomic replacement failure/)
  await assert.rejects(store.close(), /injected atomic replacement failure/)
  assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), recovered)
  assert.equal(store.diagnostics.length, 1)
  assert.equal(store.diagnostics[0].code, "ERR_JOB_STORE_WRITE")
  assert.equal(store.diagnostics[0].phase, "io")
  assert.match(store.diagnostics[0].message, /injected atomic replacement failure/)
  assert.deepEqual(
    (await fs.readdir(directory)).filter((name) => name.endsWith(".tmp")),
    []
  )
})

test("corrupt JSON and malformed schemas are preserved with visible diagnostics", async (t) => {
  const malformedCandidate = (mutate) => {
    const snapshot = createCandidateSnapshot()
    mutate(snapshot)
    return JSON.stringify(snapshot)
  }
  const cases = [
    ["invalid JSON", '{"version":1,"revision":'],
    ["malformed job record", JSON.stringify({ version: 1, revision: 1, jobs: [{}] })],
    ["malformed snapshot version", JSON.stringify({ version: "3", revision: 0, jobs: [] })],
    ["malformed parent record", JSON.stringify(createCandidateSnapshot({ parents: [{}] }))],
    ["malformed delivery record", JSON.stringify(createCandidateSnapshot({ deliveries: [{}] }))],
    [
      "malformed segment record",
      malformedCandidate((snapshot) => (snapshot.deliveries[0].segments = [{}])),
    ],
    [
      "malformed attempt record",
      malformedCandidate((snapshot) => {
        snapshot.deliveries[0].segments[0].currentAttemptId = "attempt-1"
        snapshot.deliveries[0].segments[0].attempts = [{}]
      }),
    ],
    ["malformed checkpoint record", JSON.stringify(createCandidateSnapshot({ checkpoints: [{}] }))],
    ["malformed tombstone record", JSON.stringify(createCandidateSnapshot({ tombstones: [{}] }))],
  ]

  for (const [name, contents] of cases) {
    await t.test(name, async (t) => {
      const directory = await createTempDirectory(t)
      const filePath = join(directory, "jobs.json")
      const backupPath = `${filePath}.corrupt-1700000000000`
      const warnings = []
      t.mock.method(console, "warn", (message) => warnings.push(String(message)))
      const store = new JsonJobStore({ filePath, clock: () => 1_700_000_000_000 })
      await store.save(createEmptySnapshot())
      await fs.writeFile(filePath, contents, "utf8")

      assert.deepEqual(await store.load(), createEmptySnapshot())
      assert.equal(await fs.readFile(backupPath, "utf8"), contents)
      await assert.rejects(fs.access(filePath), { code: "ENOENT" })
      assert.equal(store.diagnostics.length, 1)
      assert.equal(store.diagnostics[0].code, "ERR_JOB_STORE_CORRUPT")
      assert.equal(store.diagnostics[0].backupPath, backupPath)
      assert.match(store.diagnostics[0].message, /job store/i)
      assert.equal(warnings.length, 1)
      assert.match(warnings[0], /corrupt/i)
      assert.match(warnings[0], /jobs\.json\.corrupt-1700000000000/)

      await store.save(createEmptySnapshot())
      await store.close()
      assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), createEmptySnapshot())
    })
  }
})

test("corrupt backup timestamps and directories are cross-platform-safe", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "profile with spaces", "jobs.json")
  await fs.mkdir(dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, "not json", "utf8")
  t.mock.method(console, "warn", () => {})
  const store = new JsonJobStore({
    filePath,
    clock: () => "2026-11-13T10:20:30.000Z",
  })

  await store.load()
  const backupName = basename(store.diagnostics[0].backupPath)
  assert.match(backupName, /^jobs\.json\.corrupt-2026-11-13T10-20-30-000Z$/)
  assert.doesNotMatch(backupName, /[<>:"/\\|?*]/)
  assert.equal(dirname(store.diagnostics[0].backupPath), dirname(filePath))
  await store.close()
})

test("close drains every queued write and rejects later saves", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new JsonJobStore({ filePath, clock: () => 1_000 })

  const pendingSave = store.save(createSnapshot())
  await store.close()
  await pendingSave
  await store.flush()
  await store.close()

  assert.deepEqual(JSON.parse(await fs.readFile(filePath, "utf8")), createSnapshot())
  await assert.rejects(store.save(createSnapshot({ revision: 2 })), /closed/i)
})

test("equivalent write failures coalesce into one bounded diagnostic", async (t) => {
  const directory = await createTempDirectory(t)
  const blocker = join(directory, "blocker")
  await fs.writeFile(blocker, "not a directory")
  let now = 1_000
  const store = new JsonJobStore({
    filePath: join(blocker, "jobs.json"),
    clock: () => now,
  })

  let firstCause
  for (let revision = 1; revision <= 5; revision += 1) {
    now = 1_000 + revision
    const failure = await store.save(createSnapshot({ revision })).then(
      () => undefined,
      (error) => error
    )
    assert.ok(failure)
    firstCause ??= failure
  }

  assert.equal(store.diagnostics.length, 1)
  assert.equal(store.diagnostics[0].code, "ERR_JOB_STORE_WRITE")
  assert.equal(store.diagnostics[0].occurrences, 5)
  assert.equal(store.diagnostics[0].lastAt, 1_005)
  assert.equal(store.diagnostics[0].cause, firstCause)
})

test("store diagnostics cap write failures but retain corrupt-store diagnostics", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  await fs.writeFile(filePath, "{invalid")
  const store = new JsonJobStore({ filePath, clock: () => 2_000 })
  await store.load()

  for (let version = 3; version <= 107; version += 1) {
    await assert.rejects(store.save({ version, revision: version, jobs: [] }))
  }

  assert.equal(store.diagnostics.length, 100)
  assert.ok(store.diagnostics.some((entry) => entry.code === "ERR_JOB_STORE_CORRUPT"))
  assert.ok(store.diagnostics.every((entry) => entry.occurrences >= 1))
})

test("store diagnostics stay bounded when every diagnostic is corrupt-store", async (t) => {
  const directory = await createTempDirectory(t)
  const filePath = join(directory, "jobs.json")
  const store = new JsonJobStore({ filePath, clock: () => 3_000 })
  t.mock.method(console, "warn", () => {})

  for (let index = 0; index < 105; index += 1) {
    await fs.writeFile(filePath, "{invalid", "utf8")
    await store.load()
  }

  assert.equal(store.diagnostics.length, 100)
  assert.ok(store.diagnostics.every((entry) => entry.code === "ERR_JOB_STORE_CORRUPT"))
  assert.ok(store.diagnostics.every((entry) => entry.occurrences === 1))
})
