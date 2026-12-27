import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

import { ARTIFACT_READ_MAX_BYTES, createArtifactStore } from "../src/local-artifacts.js"

test("local artifact writers preserve identity, digest, and byte-ranged reads", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omagents-local-artifacts-"))
  t.after(async () => fs.rm(root, { recursive: true, force: true }))
  const store = createArtifactStore({ root })
  const writer = store.createArtifactWriter(
    { kind: "job", host: "pi", profileId: "p", parentSessionId: "s", jobId: "job-1" },
    { jobId: "job-1", artifactKind: "stdout" },
    { mediaType: "application/x-ndjson" }
  )
  await writer.start()
  await writer.write("one\n")
  await writer.write("two\n")
  const ref = await writer.finalize({ complete: true })
  assert.match(ref.id, /^[0-9a-f]{64}$/)
  assert.equal(ref.complete, true)
  const first = await store.readArtifact({ artifactId: ref.id, maxBytes: 4 })
  assert.equal(first.bytes.toString(), "one\n")
  assert.equal(first.eof, false)
  const second = await store.readArtifact({
    artifactId: ref.id,
    offsetBytes: first.nextOffsetBytes,
  })
  assert.equal(second.bytes.toString(), "two\n")
  assert.equal(second.eof, true)
  assert.equal(ARTIFACT_READ_MAX_BYTES, 64 * 1024)
  await store.close()
})

test("local imports validate evidence digests and never require profile ownership", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omagents-local-artifacts-"))
  t.after(async () => fs.rm(root, { recursive: true, force: true }))
  const store = createArtifactStore({ root })
  const ref = await store.importArtifact(
    { kind: "job", host: "pi", profileId: "p", parentSessionId: "s", jobId: "job-2" },
    { jobId: "job-2", taskId: "task-1", artifactKind: "evidence" },
    { mediaType: "application/json", bytes: JSON.stringify({ ok: true }) }
  )
  assert.equal((await store.readArtifact({ artifactId: ref.id })).bytes.toString(), '{"ok":true}')
  await assert.rejects(
    store.importArtifact(
      { kind: "job", host: "pi", profileId: "p", parentSessionId: "s", jobId: "job-2" },
      { jobId: "job-2", taskId: "task-2", artifactKind: "evidence" },
      { mediaType: "application/json", bytes: "bad", expectedSha256: "0".repeat(64) }
    ),
    /digest mismatch/
  )
  await store.close()
})
