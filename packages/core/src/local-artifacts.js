import { createHash } from "node:crypto"
import fs from "node:fs/promises"

import { platformPath } from "./platform-path.js"
import { createProfileMutationQueue } from "./serial-queue.js"

export const ARTIFACT_READ_MAX_BYTES = 64 * 1024
const SAFE_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

function idFor(jobId, kind, attemptId) {
  return createHash("sha256")
    .update(JSON.stringify({ jobId, kind, hostAttemptId: attemptId ?? null }))
    .digest("hex")
}

export function artifactIdFor(owner = {}, importKey = {}) {
  return idFor(importKey.jobId ?? owner.jobId, importKey.artifactKind, importKey.hostAttemptId)
}

function refFor(jobId, kind, mediaType, sourceBytes, storedBytes, sha256, complete, attemptId) {
  return {
    schemaVersion: 1,
    id: idFor(jobId, kind, attemptId),
    mediaType,
    sha256,
    sourceBytes,
    storedBytes,
    complete,
  }
}

function notFound() {
  const error = new Error("Artifact not found")
  error.code = "ERR_ARTIFACT_NOT_FOUND"
  return error
}

function bytesOf(value) {
  return Buffer.isBuffer(value) ? value : Buffer.from(value)
}

/**
 * A local, bounded artifact store. It has no profile writer, daemon, or global
 * garbage collector; its owner is the host/run that created the directory.
 */
export function createArtifactStore({
  root,
  mutationQueue,
  platform = process.platform,
  fsImpl = fs,
  authorize,
} = {}) {
  if (typeof root !== "string" || root.length === 0) {
    throw new TypeError("createArtifactStore requires root")
  }
  const path = platformPath(platform)
  const directory = path.resolve(root, "artifacts")
  const queue = mutationQueue ?? createProfileMutationQueue()
  const index = new Map()
  const metadata = new Map()
  const metadataFile = path.join(directory, "artifacts.json")
  const io = fsImpl

  function fileFor(jobId, kind, attemptId) {
    if (typeof jobId !== "string" || !SAFE_PART.test(jobId)) {
      throw new TypeError("artifact jobId must be a safe bounded identifier")
    }
    if (typeof kind !== "string" || !SAFE_PART.test(kind)) {
      throw new TypeError("artifact kind must be a safe bounded identifier")
    }
    const suffix = attemptId
      ? `.${createHash("sha256").update(String(attemptId)).digest("hex").slice(0, 16)}`
      : ""
    return path.join(directory, `${jobId}.${kind}${suffix}.jsonl`)
  }

  function register(file, jobId, kind, attemptId) {
    index.set(idFor(jobId, kind, attemptId), file)
    return file
  }

  async function find(artifactId) {
    if (index.has(artifactId)) return index.get(artifactId)
    if (metadata.has(artifactId)) {
      return path.join(directory, metadata.get(artifactId).fileName)
    }
    try {
      const saved = JSON.parse(await io.readFile(metadataFile, "utf8"))
      const record = saved.artifacts?.[artifactId]
      if (record?.fileName) {
        metadata.set(artifactId, record)
        return path.join(directory, record.fileName)
      }
    } catch (error) {
      if (error?.code !== "ENOENT") throw error
    }
    throw notFound()
  }

  async function writeMetadata() {
    const temporary = `${metadataFile}.tmp`
    await io.mkdir(directory, { recursive: true, mode: 0o700 })
    await io.writeFile(
      temporary,
      `${JSON.stringify({ schemaVersion: 1, artifacts: Object.fromEntries(metadata) }, null, 2)}\n`,
      { mode: 0o600 }
    )
    await io.rename(temporary, metadataFile)
  }

  async function readArtifact(
    { artifactId, offsetBytes = 0, maxBytes = ARTIFACT_READ_MAX_BYTES } = {},
    invocation
  ) {
    if (!Number.isSafeInteger(offsetBytes) || offsetBytes < 0) {
      throw new TypeError("artifact offsetBytes must be a non-negative integer")
    }
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > ARTIFACT_READ_MAX_BYTES) {
      throw new TypeError(`artifact maxBytes must be between 1 and ${ARTIFACT_READ_MAX_BYTES}`)
    }
    const file = await find(artifactId)
    const record = metadata.get(artifactId)
    if (authorize && record?.owner) {
      const job = authorize.job?.(record.owner)
      const scope = invocation?.scope
      if (
        !job ||
        !scope ||
        scope.parentSessionId !== record.owner.parentSessionId ||
        scope.profileId !== record.owner.profileId ||
        scope.host !== record.owner.host
      ) {
        throw notFound()
      }
    }
    const stat = await io.stat(file)
    const length = Math.max(0, Math.min(maxBytes, stat.size - offsetBytes))
    const bytes = Buffer.alloc(length)
    const handle = await io.open(file, "r")
    try {
      if (length > 0) await handle.read(bytes, 0, length, offsetBytes)
    } finally {
      await handle.close()
    }
    const artifact = {
      schemaVersion: 1,
      id: artifactId,
      mediaType: record?.mediaType ?? "application/octet-stream",
      sha256:
        record?.sha256 ??
        createHash("sha256")
          .update(await io.readFile(file))
          .digest("hex"),
      sourceBytes: record && Object.hasOwn(record, "sourceBytes") ? record.sourceBytes : stat.size,
      storedBytes: record?.storedBytes ?? stat.size,
      complete: record?.complete !== false,
    }
    return {
      artifact,
      complete: artifact.complete,
      bytes,
      offsetBytes,
      nextOffsetBytes: offsetBytes + bytes.length,
      eof: offsetBytes + bytes.length >= stat.size,
    }
  }

  function createArtifactWriter(owner, { jobId, hostAttemptId, artifactKind }, { mediaType }) {
    const actualJobId = jobId ?? owner?.jobId
    let bytesWritten = 0
    let hash = createHash("sha256")
    let finished = false
    const file = fileFor(actualJobId, artifactKind, hostAttemptId)
    register(file, actualJobId, artifactKind, hostAttemptId)
    return {
      async start() {
        await queue.run(async () => {
          await io.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
          try {
            await io.writeFile(file, "", { flag: "wx", mode: 0o600 })
          } catch (error) {
            if (error?.code !== "EEXIST") throw error
            await io.truncate(file, 0)
          }
          metadata.set(idFor(actualJobId, artifactKind, hostAttemptId), {
            state: "reserved",
            owner,
            fileName: path.basename(file),
            mediaType,
          })
          await writeMetadata()
        })
      },
      async write(chunk) {
        if (finished) throw new Error("artifact writer is closed")
        const bytes = bytesOf(chunk)
        bytesWritten += bytes.length
        hash.update(bytes)
        await queue.run(() => io.appendFile(file, bytes, { mode: 0o600 }))
      },
      async finalize({ complete = true, sourceBytes } = {}) {
        if (finished) throw new Error("artifact writer is closed")
        finished = true
        const actualSourceBytes = sourceBytes === undefined ? bytesWritten : sourceBytes
        await queue.run(async () => {
          metadata.set(idFor(actualJobId, artifactKind, hostAttemptId), {
            state: "referenced",
            owner,
            fileName: path.basename(file),
            mediaType,
            sha256: hash.copy().digest("hex"),
            sourceBytes: actualSourceBytes,
            storedBytes: bytesWritten,
            complete: complete === true,
          })
          await writeMetadata()
        })
        return refFor(
          actualJobId,
          artifactKind,
          mediaType,
          actualSourceBytes,
          bytesWritten,
          hash.digest("hex"),
          complete,
          hostAttemptId
        )
      },
      async abort() {
        finished = true
        await queue.run(async () => {
          await io.rm(file, { force: true })
          metadata.delete(idFor(actualJobId, artifactKind, hostAttemptId))
          await writeMetadata()
        })
        return { state: "unreferenced" }
      },
    }
  }

  async function importArtifact(owner, { jobId, artifactKind, taskId, hostAttemptId }, input = {}) {
    const actualJobId = jobId ?? owner?.jobId
    const kind = artifactKind?.startsWith("research-")
      ? artifactKind
      : `research-${taskId ?? "evidence"}`
    const bytes = input.stagingPath
      ? await io.readFile(input.stagingPath)
      : bytesOf(input.bytes ?? "")
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    if (input.expectedSha256 && input.expectedSha256 !== sha256) {
      throw new Error("artifact digest mismatch")
    }
    const file = path.join(directory, "objects", sha256)
    register(file, actualJobId, kind, hostAttemptId)
    try {
      await queue.run(async () => {
        await io.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
        const temporary = `${file}.tmp`
        await io.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 })
        await io.rename(temporary, file)
        metadata.set(idFor(actualJobId, kind, hostAttemptId), {
          state: "referenced",
          fileName: path.join("objects", sha256),
          mediaType: input.mediaType ?? "application/json",
          owner,
          sha256,
          sourceBytes: bytes.length,
          storedBytes: bytes.length,
          complete: true,
        })
        await writeMetadata()
      })
    } catch (error) {
      await io.rm(file, { force: true }).catch(() => {})
      await io.rm(`${file}.tmp`, { force: true }).catch(() => {})
      await io.rm(`${metadataFile}.tmp`, { force: true }).catch(() => {})
      metadata.delete(idFor(actualJobId, kind, hostAttemptId))
      throw error
    }
    return refFor(
      actualJobId,
      kind,
      input.mediaType ?? "application/json",
      bytes.length,
      bytes.length,
      sha256,
      true,
      hostAttemptId
    )
  }

  async function writeArtifact(owner, { jobId, artifactKind, hostAttemptId }, input = {}) {
    const actualJobId = jobId ?? owner?.jobId
    const bytes = bytesOf(input.bytes ?? "")
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    const file = fileFor(actualJobId, artifactKind, hostAttemptId)
    register(file, actualJobId, artifactKind, hostAttemptId)
    const sourceBytes = input.sourceBytes === undefined ? bytes.length : input.sourceBytes
    const complete = input.complete === undefined ? true : input.complete === true
    try {
      await queue.run(async () => {
        await io.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
        const temporary = `${file}.tmp`
        await io.writeFile(temporary, bytes, { flag: "wx", mode: 0o600 })
        await io.rename(temporary, file)
        metadata.set(idFor(actualJobId, artifactKind, hostAttemptId), {
          state: "referenced",
          fileName: path.basename(file),
          mediaType: input.mediaType ?? "application/octet-stream",
          owner,
          sha256,
          sourceBytes,
          storedBytes: bytes.length,
          complete,
        })
        await writeMetadata()
      })
    } catch (error) {
      await io.rm(file, { force: true }).catch(() => {})
      await io.rm(`${file}.tmp`, { force: true }).catch(() => {})
      await io.rm(`${metadataFile}.tmp`, { force: true }).catch(() => {})
      metadata.delete(idFor(actualJobId, artifactKind, hostAttemptId))
      throw error
    }
    return refFor(
      actualJobId,
      artifactKind,
      input.mediaType ?? "application/octet-stream",
      sourceBytes,
      bytes.length,
      sha256,
      complete,
      hostAttemptId
    )
  }

  return {
    createArtifactWriter,
    writeArtifact,
    importArtifact,
    async readArtifact(input, invocation) {
      return readArtifact(input, invocation)
    },
    async markReferenced() {
      return []
    },
    async abandonArtifact(owner, { artifactId, jobId, artifactKind, taskId, hostAttemptId }) {
      let file
      let id = artifactId
      if (id) {
        file = await find(id)
      } else {
        const actualJobId = jobId ?? owner?.jobId
        const kind = artifactKind?.startsWith("research-")
          ? artifactKind
          : `research-${taskId ?? "evidence"}`
        id = idFor(actualJobId, kind, hostAttemptId)
        file = index.get(id) ?? fileFor(actualJobId, kind, hostAttemptId)
      }
      await queue.run(async () => {
        await io.rm(file, { force: true })
        metadata.delete(id)
        index.delete(id)
        await writeMetadata()
      })
      return { state: "unreferenced" }
    },
    async close() {
      await queue.run(() => {})
    },
  }
}
