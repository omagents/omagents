import { CHECKPOINT_MANIFEST_KEY, checkpointShardKey, validateCheckpoint } from "@omagents/core"

const OWNED_CHECKPOINT_PREFIX = `${CHECKPOINT_MANIFEST_KEY}.`
const INSTRUCTION_METHODS = [
  "readInstructionEntries",
  "writeInstructionEntry",
  "deleteInstructionEntry",
]

function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0
}

function isOwnedEntry(entry) {
  return entry.key === CHECKPOINT_MANIFEST_KEY || entry.key.startsWith(OWNED_CHECKPOINT_PREFIX)
}

function manifestMetadata(manifestEntry, parentSessionId) {
  try {
    const manifest = JSON.parse(manifestEntry.value)
    if (
      manifest.parentSessionId !== parentSessionId ||
      !isNonEmptyString(manifest.checkpointId) ||
      !Number.isSafeInteger(manifest.shardCount) ||
      manifest.shardCount < 1
    ) {
      return null
    }
    return manifest
  } catch {
    return null
  }
}

function selectTree(manifestEntry, entries, parentSessionId) {
  const manifest = manifestMetadata(manifestEntry, parentSessionId)
  if (!manifest) return null

  try {
    const shardEntries = []
    for (let index = 0; index < manifest.shardCount; index += 1) {
      const key = checkpointShardKey(manifest.checkpointId, index)
      const selected = entries.filter((entry) => entry.key === key)
      if (selected.length !== 1) return null
      shardEntries.push(selected[0])
    }
    const validated = validateCheckpoint(manifestEntry, shardEntries)
    if (!validated.ok) return null
    return {
      checkpointId: manifest.checkpointId,
      manifestEntry,
      shardEntries,
      payload: validated.payload,
      referencedKeys: new Set([CHECKPOINT_MANIFEST_KEY, ...shardEntries.map((entry) => entry.key)]),
    }
  } catch {
    return null
  }
}

function selectCurrentTree(entries, parentSessionId) {
  const manifests = entries.filter((entry) => entry.key === CHECKPOINT_MANIFEST_KEY)
  if (manifests.length !== 1) return null
  return selectTree(manifests[0], entries, parentSessionId)
}

/**
 * Internal offline instruction-entry adapter. These host methods are test-port
 * capabilities, not assertions about a released OpenCode API.
 */
export function createCheckpointAdapter({ board, host, trackOperation } = {}) {
  if (!board || typeof board.prepareCheckpoint !== "function") {
    throw new TypeError("checkpoint adapter requires a candidate Board")
  }
  const track = typeof trackOperation === "function" ? trackOperation : (operation) => operation
  const tails = new Map()
  let disposed = false
  let disposal

  function available() {
    return (
      !disposed &&
      INSTRUCTION_METHODS.every((method) => typeof host?.[method] === "function") &&
      (typeof host?.supportsInstructionEntries !== "function" ||
        host.supportsInstructionEntries() === true)
    )
  }

  function requireParent(parentSessionId) {
    if (!isNonEmptyString(parentSessionId)) {
      throw new TypeError("parentSessionId must be a non-empty string")
    }
  }

  async function readEntries(parentSessionId) {
    if (!available()) throw new TypeError("checkpoint instruction-entry port is unavailable")
    const entries = await host.readInstructionEntries(parentSessionId)
    if (disposed) return null
    if (
      !Array.isArray(entries) ||
      entries.some(
        (entry) =>
          entry === null ||
          typeof entry !== "object" ||
          Array.isArray(entry) ||
          typeof entry.key !== "string" ||
          typeof entry.value !== "string"
      )
    ) {
      throw new TypeError("checkpoint instruction entries must be key/value objects")
    }
    return entries
  }

  function enqueue(parentSessionId, work) {
    requireParent(parentSessionId)
    if (disposed) return Promise.resolve({ status: "disposed" })
    const previous = tails.get(parentSessionId) || Promise.resolve()
    const result = previous
      .catch(() => {})
      .then(() => {
        if (disposed) return { status: "disposed" }
        return work()
      })
    const tail = result.catch(() => {})
    tails.set(parentSessionId, tail)
    void tail.finally(() => {
      if (tails.get(parentSessionId) === tail) tails.delete(parentSessionId)
    })
    return result
  }

  async function deleteOwnedEntries(parentSessionId, entries, referencedKeys = new Set()) {
    const keys = new Set(
      entries
        .filter((entry) => isOwnedEntry(entry) && !referencedKeys.has(entry.key))
        .map((entry) => entry.key)
    )
    for (const key of keys) {
      if (disposed) return
      await host.deleteInstructionEntry(parentSessionId, key)
    }
  }

  async function publishInternal(parentSessionId) {
    if (disposed) return { status: "disposed" }
    const prepared = await track(board.prepareCheckpoint(parentSessionId))
    const checkpointId = prepared.record.checkpointId
    if (disposed) return { checkpointId, status: "disposed" }

    for (const entry of prepared.shardEntries) {
      if (disposed) return { checkpointId, status: "disposed" }
      await host.writeInstructionEntry(parentSessionId, entry.key, entry.value)
    }

    const readback = await readEntries(parentSessionId)
    if (disposed || readback === null) return { checkpointId, status: "disposed" }
    const verified = selectTree(prepared.manifestEntry, readback, parentSessionId)
    if (!verified || verified.checkpointId !== checkpointId) {
      throw new Error("checkpoint shard read-back validation failed")
    }
    if (disposed) return { checkpointId, status: "disposed" }

    // The fixed manifest is the atomic logical selector and is always last.
    await host.writeInstructionEntry(
      parentSessionId,
      prepared.manifestEntry.key,
      prepared.manifestEntry.value
    )
    if (disposed) return { checkpointId, status: "disposed" }

    const publishedEntries = await readEntries(parentSessionId)
    if (disposed || publishedEntries === null) return { checkpointId, status: "disposed" }
    const current = selectCurrentTree(publishedEntries, parentSessionId)
    if (!current || current.checkpointId !== checkpointId) {
      throw new Error("checkpoint manifest publication validation failed")
    }
    await deleteOwnedEntries(parentSessionId, publishedEntries, current.referencedKeys)
    if (disposed) return { checkpointId, status: "disposed" }
    return { checkpointId, status: "published" }
  }

  async function publishCheckpoint(parentSessionId) {
    return enqueue(parentSessionId, () => publishInternal(parentSessionId))
  }

  async function reconcileCheckpoint(parentSessionId) {
    return enqueue(parentSessionId, async () => {
      const entries = await readEntries(parentSessionId)
      if (disposed || entries === null) return { status: "disposed" }
      const current = selectCurrentTree(entries, parentSessionId)
      if (current) {
        await deleteOwnedEntries(parentSessionId, entries, current.referencedKeys)
        if (disposed) return { checkpointId: current.checkpointId, status: "disposed" }
        return { checkpointId: current.checkpointId, status: "valid" }
      }

      const published = await publishInternal(parentSessionId)
      if (published.status === "disposed") return published
      return { checkpointId: published.checkpointId, status: "rebuilt" }
    })
  }

  async function needsReconciliation(parentSessionId) {
    return enqueue(parentSessionId, async () => {
      if (
        board.snapshot().checkpoints?.some((entry) => entry.parentSessionId === parentSessionId)
      ) {
        return true
      }
      const entries = await readEntries(parentSessionId)
      if (disposed || entries === null) return false
      return entries.some(isOwnedEntry)
    })
  }

  function hasBoardCheckpoint(parentSessionId, checkpointId) {
    return (
      board.getParentProtocol(parentSessionId)?.mode === "candidate" &&
      board
        .snapshot()
        .checkpoints?.some(
          (entry) =>
            entry.parentSessionId === parentSessionId && entry.checkpointId === checkpointId
        )
    )
  }

  function copiedSource(entries, parentSessionId, sourceParentId) {
    const manifests = entries.filter((entry) => entry.key === CHECKPOINT_MANIFEST_KEY)
    if (manifests.length !== 1) return null
    let copiedParent
    try {
      copiedParent = JSON.parse(manifests[0].value).parentSessionId
    } catch {
      return null
    }
    if (
      copiedParent === parentSessionId ||
      (sourceParentId !== undefined && copiedParent !== sourceParentId) ||
      board.getParentProtocol(copiedParent)?.mode !== "candidate"
    ) {
      return null
    }
    return copiedParent
  }

  async function cleanupFork(parentSessionId, sourceParentId) {
    return enqueue(parentSessionId, async () => {
      const entries = await readEntries(parentSessionId)
      if (disposed || entries === null) return { status: "disposed" }
      if (!entries.some(isOwnedEntry)) return { status: "cleaned" }

      const current = selectCurrentTree(entries, parentSessionId)
      if (current) {
        if (!hasBoardCheckpoint(parentSessionId, current.checkpointId)) {
          return { status: "untrusted" }
        }
        await deleteOwnedEntries(parentSessionId, entries, current.referencedKeys)
        return { status: disposed ? "disposed" : "preserved" }
      }

      if (!copiedSource(entries, parentSessionId, sourceParentId)) {
        return { status: "untrusted" }
      }
      await deleteOwnedEntries(parentSessionId, entries)
      return { status: disposed ? "disposed" : "cleaned" }
    })
  }

  function dispose() {
    disposed = true
    disposal ??= (async () => {
      while (tails.size > 0) {
        await Promise.allSettled([...tails.values()])
      }
    })()
    return disposal
  }

  return {
    available,
    publishCheckpoint,
    reconcileCheckpoint,
    needsReconciliation,
    cleanupFork,
    dispose,
  }
}
