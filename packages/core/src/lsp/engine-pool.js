import path from "node:path"

import { LspEngineError } from "./engine.js"

export const LSP_ENGINE_POOL_LIMITS = Object.freeze({
  maxEngines: 8,
  idleMs: 5 * 60 * 1000,
})

function disposedError() {
  return new LspEngineError("server_error", "the LSP engine pool is disposed")
}

function capacityError(limit) {
  return new LspEngineError("capacity", "every bounded LSP engine slot is active", {
    retryable: true,
    details: { limit },
  })
}

/**
 * Bound long-lived host engine registries by canonical root and configuration
 * generation. Acquisition returns a lease: active engines are never evicted,
 * while idle entries are disposed in LRU order or after the idle deadline.
 * Per-root replacement is serialized and disposal wins every creation race.
 */
export function createLspEnginePool({
  maxEngines = LSP_ENGINE_POOL_LIMITS.maxEngines,
  idleMs = LSP_ENGINE_POOL_LIMITS.idleMs,
  clock = Date.now,
} = {}) {
  if (!Number.isSafeInteger(maxEngines) || maxEngines < 1) {
    throw new TypeError("maxEngines must be a positive integer")
  }
  if (!Number.isSafeInteger(idleMs) || idleMs < 0) {
    throw new TypeError("idleMs must be a non-negative integer")
  }
  if (typeof clock !== "function") throw new TypeError("clock must be a function")

  const entries = new Map()
  const retiring = new Set()
  const replacements = new Map()
  const counters = {
    created: 0,
    disposed: 0,
    evictions: 0,
    idleDisposals: 0,
    capacityRefusals: 0,
    peakEngines: 0,
  }
  let usageSequence = 0
  let disposed = false
  let disposal

  function notePeak() {
    counters.peakEngines = Math.max(counters.peakEngines, entries.size + retiring.size)
  }

  function clearIdle(entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    entry.idleTimer = null
  }

  function scheduleIdle(entry) {
    clearIdle(entry)
    if (disposed || entry.retired || entry.creating || entry.active !== 0 || idleMs === 0) return
    const remaining = Math.max(0, idleMs - Math.max(0, clock() - entry.lastUsed))
    entry.idleTimer = setTimeout(() => {
      void retire(entry, "idle").catch(() => {})
    }, remaining)
    entry.idleTimer.unref?.()
  }

  function whenIdle(entry) {
    if (entry.active === 0) return Promise.resolve()
    return new Promise((resolve) => entry.idleWaiters.add(resolve))
  }

  function shutdown(entry) {
    if (entry.shutdown) return entry.shutdown
    entry.shutdown = (async () => {
      let engine
      try {
        engine = await entry.ready
      } catch {
        return
      }
      try {
        await engine.dispose()
      } catch {
        // Host engine disposal is fail-safe and idempotent; retirement still
        // releases the pool slot and never recreates the disposed engine.
      } finally {
        counters.disposed += 1
      }
    })()
    return entry.shutdown
  }

  function retire(entry, reason) {
    if (entry.retired) return entry.disposal ?? Promise.resolve()
    entry.retired = true
    clearIdle(entry)
    if (entries.get(entry.root) === entry) entries.delete(entry.root)
    retiring.add(entry)
    notePeak()
    entry.disposal = (async () => {
      try {
        await whenIdle(entry)
        await shutdown(entry)
      } finally {
        retiring.delete(entry)
        if (reason === "lru") counters.evictions += 1
        if (reason === "idle") counters.idleDisposals += 1
      }
    })()
    return entry.disposal
  }

  function leastRecentlyUsedIdle() {
    return [...entries.values()]
      .filter((entry) => !entry.creating && !entry.retired && entry.active === 0)
      .sort((left, right) => left.lru - right.lru || left.root.localeCompare(right.root))[0]
  }

  async function resolveEntry(root, generation, createEngine) {
    if (disposed) throw disposedError()
    const existing = entries.get(root)
    if (existing && existing.generation === generation && !existing.retired) return existing
    if (existing) await retire(existing, "replacement")
    if (disposed) throw disposedError()

    while (entries.size + retiring.size >= maxEngines) {
      const candidate = leastRecentlyUsedIdle()
      if (!candidate) {
        counters.capacityRefusals += 1
        throw capacityError(maxEngines)
      }
      await retire(candidate, "lru")
      if (disposed) throw disposedError()
    }

    const entry = {
      root,
      generation,
      engine: undefined,
      ready: undefined,
      creating: true,
      active: 0,
      lastUsed: clock(),
      lru: ++usageSequence,
      idleTimer: null,
      idleWaiters: new Set(),
      retired: false,
      shutdown: undefined,
      disposal: undefined,
    }
    entries.set(root, entry)
    notePeak()
    entry.ready = (async () => {
      const engine = await createEngine()
      if (!engine || typeof engine.dispose !== "function") {
        throw new TypeError("createEngine must return a disposable LSP engine")
      }
      entry.engine = engine
      counters.created += 1
      return engine
    })()
    try {
      await entry.ready
    } catch (error) {
      await retire(entry, "failed")
      throw error
    }
    entry.creating = false
    if (disposed || entry.retired) {
      await retire(entry, "dispose")
      throw disposedError()
    }
    return entry
  }

  async function resolveLease(root, generation, createEngine) {
    const entry = await resolveEntry(root, generation, createEngine)
    if (disposed) {
      await retire(entry, "dispose")
      throw disposedError()
    }
    clearIdle(entry)
    entry.active += 1
    entry.lastUsed = clock()
    entry.lru = ++usageSequence
    let released = false
    let releasePromise
    return Object.freeze({
      engine: entry.engine,
      release() {
        if (released) return releasePromise ?? Promise.resolve()
        released = true
        entry.active -= 1
        entry.lastUsed = clock()
        entry.lru = ++usageSequence
        if (entry.active === 0) {
          for (const resolve of entry.idleWaiters) resolve()
          entry.idleWaiters.clear()
        }
        if (entry.retired) releasePromise = entry.disposal
        else scheduleIdle(entry)
        return releasePromise ?? Promise.resolve()
      },
    })
  }

  function acquire({ root, generation, createEngine } = {}) {
    if (typeof root !== "string" || !path.isAbsolute(root)) {
      throw new TypeError("an LSP engine pool lease requires an absolute canonical root")
    }
    if (typeof generation !== "string" || generation.length === 0) {
      throw new TypeError("an LSP engine pool lease requires a configuration generation")
    }
    if (typeof createEngine !== "function") {
      throw new TypeError("createEngine must be a function")
    }
    const canonicalRoot = path.resolve(root)
    const previous = replacements.get(canonicalRoot) ?? Promise.resolve()
    const attempt = previous.then(
      () => resolveLease(canonicalRoot, generation, createEngine),
      () => resolveLease(canonicalRoot, generation, createEngine)
    )
    const settled = attempt.then(
      () => {},
      () => {}
    )
    replacements.set(canonicalRoot, settled)
    return attempt.finally(() => {
      if (replacements.get(canonicalRoot) === settled) replacements.delete(canonicalRoot)
    })
  }

  function dispose() {
    if (disposal) return disposal
    disposed = true
    const pending = [...entries.values(), ...retiring]
    disposal = (async () => {
      await Promise.all(pending.map((entry) => retire(entry, "dispose")))
      await Promise.all([...replacements.values()])
    })()
    return disposal
  }

  function statistics() {
    return Object.freeze({
      size: entries.size,
      retiring: retiring.size,
      maxEngines,
      created: counters.created,
      disposed: counters.disposed,
      evictions: counters.evictions,
      idleDisposals: counters.idleDisposals,
      capacityRefusals: counters.capacityRefusals,
      peakEngines: counters.peakEngines,
    })
  }

  return Object.freeze({ acquire, dispose, statistics })
}
