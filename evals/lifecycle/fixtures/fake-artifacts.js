import { createHash } from "node:crypto"

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex")
}

function artifactRef(kind, { complete = true, sourceBytes = 0, storedBytes = 0 } = {}) {
  return {
    schemaVersion: 1,
    id: sha256(`artifact-id:${kind}`),
    mediaType: "text/plain",
    sha256: sha256(`artifact-bytes:${kind}`),
    sourceBytes,
    storedBytes,
    complete,
  }
}

/**
 * In-memory artifact-store stand-in for offline evaluations. It records every
 * binding-scoped writer so a case can assert real finalization outcomes without
 * creating a durable artifact root.
 */
export function createFakeArtifacts() {
  const writers = []
  return {
    writers,
    createArtifactWriter(owner, importKey, { mediaType } = {}) {
      const state = {
        owner,
        importKey,
        mediaType,
        chunks: [],
        started: false,
        finalized: undefined,
        aborted: false,
        phase: "idle",
      }
      writers.push(state)
      const id = sha256(JSON.stringify(importKey))
      const api = {
        get artifactId() {
          return id
        },
        get phase() {
          return state.phase
        },
        async start() {
          state.started = true
          state.phase = "reserved"
          return api
        },
        async write(chunk) {
          state.chunks.push(Buffer.from(typeof chunk === "string" ? Buffer.from(chunk) : chunk))
        },
        async finalize({ complete = true, sourceBytes } = {}) {
          state.phase = "finalized"
          state.finalized = { complete, sourceBytes }
          const storedBytes = state.chunks.reduce((total, chunk) => total + chunk.length, 0)
          return artifactRef(importKey?.artifactKind ?? "stream", {
            complete,
            sourceBytes: sourceBytes ?? storedBytes,
            storedBytes,
          })
        },
        async abort() {
          state.aborted = true
          state.phase = "aborted"
          return { state: "aborted" }
        },
      }
      return api
    },
  }
}
