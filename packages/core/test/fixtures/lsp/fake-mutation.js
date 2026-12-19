/**
 * Deterministic, capability-faithful secure-mutation operations for tests/eval.
 *
 * This is an in-memory writer-exclusion + content-generation CAS stand-in. Every
 * destructive path:
 *
 *   1. validates the expected identity/hash/mode;
 *   2. calls the deterministic `afterFinalValidation` interposition;
 *   3. re-checks the target generation *inside the commit itself*;
 *   4. verifies the exclusive tenure is still held; and only then
 *   5. performs the destructive syscall and bumps the generation.
 *
 * `externalWrite` cannot bypass this: it requires an explicit expected
 * generation and fails while another tenure is active (or when its generation
 * is stale). It therefore cannot replace/delete an entry with no conditional
 * check. Rename uses link + verified unlink, never a plain overwrite rename.
 * This fake never claims to be the production adapter.
 */

import { createHash, randomBytes } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

function identity(stats) {
  return { dev: Number(stats.dev), ino: Number(stats.ino) }
}

function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex")
}

export function createFakeSecureMutationOperations(
  root,
  { hooks = {}, dir = ".omagents/lsp/transactions" } = {}
) {
  if (typeof root !== "string" || !path.isAbsolute(root)) {
    throw new TypeError("the fake mutation operations require an absolute root")
  }
  const canonicalRoot = path.resolve(root)
  const generations = new Map()
  const leases = new Map()
  let exclusiveTenure = null
  const calls = []

  function generationOf(target) {
    return generations.get(path.resolve(target)) ?? 0
  }

  function bump(target) {
    const key = path.resolve(target)
    generations.set(key, (generations.get(key) ?? 0) + 1)
  }

  function snapshot(target) {
    try {
      const stats = fs.statSync(target)
      const bytes = fs.readFileSync(target)
      if (!stats.isFile()) return { exists: false, identity: null, mode: null }
      return {
        exists: true,
        identity: identity(stats),
        mode: stats.mode & 0o7777,
        contentHash: hash(bytes),
        size: bytes.length,
        generation: generationOf(target),
      }
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        return { exists: false, identity: null, mode: null, generation: generationOf(target) }
      }
      throw error
    }
  }

  function validateSnapshot(current, { expectedIdentity, expectedHash, expectedMode }) {
    if (!current.exists) {
      const error = new Error("the expected file is absent")
      error.code = "ERR_FAKE_MUTATION_NOT_FOUND"
      throw error
    }
    if (
      expectedIdentity !== undefined &&
      expectedIdentity !== null &&
      (current.identity?.dev !== expectedIdentity.dev ||
        current.identity?.ino !== expectedIdentity.ino)
    ) {
      const error = new Error("the target identity changed")
      error.code = "ERR_FAKE_MUTATION_RACE"
      throw error
    }
    if (expectedHash !== undefined && current.contentHash !== expectedHash) {
      const error = new Error("the target content changed")
      error.code = "ERR_FAKE_MUTATION_RACE"
      throw error
    }
    if (expectedMode !== undefined && expectedMode !== null && current.mode !== expectedMode) {
      const error = new Error("the target mode changed")
      error.code = "ERR_FAKE_MUTATION_RACE"
      throw error
    }
    return true
  }

  function requireTenure(tenure, target) {
    if (!tenure || tenure.id === undefined || leases.get(tenure.id) !== tenure) {
      const error = new Error("the mutation tenure is not held")
      error.code = "ERR_FAKE_MUTATION_TENURE"
      throw error
    }
    if (exclusiveTenure !== tenure) {
      const error = new Error("another writer holds the mutation tenure")
      error.code = "ERR_FAKE_MUTATION_TENURE"
      throw error
    }
    tenure.verify()
    if (
      Array.isArray(tenure.paths) &&
      !tenure.paths.some((entry) => path.resolve(entry) === path.resolve(target))
    ) {
      const error = new Error("the mutation target is outside the tenure")
      error.code = "ERR_FAKE_MUTATION_TENURE"
      throw error
    }
    return tenure
  }

  function witness(tenure) {
    return { tenureWitness: tenure.id, tenureNonce: tenure.nonce }
  }

  function commit(kind, tenure, targets, expectedGenerations, mutate) {
    hooks.afterFinalValidation?.(kind, targets[0], {
      operations: api,
      targets,
      generations: expectedGenerations,
    })
    for (let index = 0; index < targets.length; index += 1) {
      if (generationOf(targets[index]) !== expectedGenerations[index]) {
        const error = new Error("another writer changed the target generation")
        error.code = "ERR_FAKE_MUTATION_RACE"
        throw error
      }
    }
    for (const target of targets) requireTenure(tenure, target)
    mutate()
    for (const target of targets) bump(target)
  }

  const api = {
    root: canonicalRoot,
    calls,
    generationOf,
    beginTenure({ transactionId, paths, capability }) {
      if (typeof transactionId !== "string" || transactionId.length === 0) {
        throw new TypeError("a fake tenure requires a transaction id")
      }
      if (exclusiveTenure !== null && leases.has(exclusiveTenure.id)) {
        const error = new Error("another writer already holds the mutation tenure")
        error.code = "ERR_FAKE_MUTATION_TENURE"
        throw error
      }
      const tenure = {
        id: randomBytes(12).toString("hex"),
        nonce: randomBytes(16).toString("hex"),
        transactionId,
        paths: [...paths].map((entry) => path.resolve(entry)),
        capability: capability ?? "content-generation-cas",
        verify() {
          if (leases.get(this.id) !== this || exclusiveTenure !== this) {
            const error = new Error("the mutation tenure was lost or fenced")
            error.code = "ERR_FAKE_MUTATION_TENURE"
            throw error
          }
          return true
        },
      }
      leases.set(tenure.id, tenure)
      exclusiveTenure = tenure
      calls.push({ kind: "beginTenure", transactionId, paths: tenure.paths })
      return tenure
    },
    endTenure(tenure) {
      if (tenure && exclusiveTenure === tenure) exclusiveTenure = null
      if (tenure) leases.delete(tenure.id)
      calls.push({ kind: "endTenure", tenure: tenure?.id })
    },
    stat(target) {
      const current = snapshot(target)
      return {
        exists: current.exists,
        identity: current.identity,
        mode: current.mode,
        contentHash: current.contentHash,
        generation: current.generation,
      }
    },
    stage({ transactionId, operationId, filePath, bytes, backupBytes, mode, tenure }) {
      const owner = requireTenure(tenure, filePath)
      const directory = path.join(canonicalRoot, dir, transactionId)
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
      const stagingPath = path.join(directory, `${operationId}.stage`)
      const backupPath = path.join(directory, `${operationId}.backup`)
      const write = (target, content, targetMode) => {
        fs.writeFileSync(target, content, { mode: targetMode ?? 0o644 })
        const fd = fs.openSync(target, "r+")
        try {
          fs.fsyncSync(fd)
        } finally {
          fs.closeSync(fd)
        }
        const stats = fs.statSync(target)
        return {
          path: target,
          identity: identity(stats),
          mode: stats.mode & 0o7777,
          contentHash: hash(fs.readFileSync(target)),
        }
      }
      const staged = write(stagingPath, bytes, mode)
      const backup = backupBytes === undefined ? undefined : write(backupPath, backupBytes, mode)
      calls.push({ kind: "stage", transactionId, operationId, path: filePath })
      return {
        ...staged,
        ...(backup === undefined
          ? {}
          : {
              backupPath: backup.path,
              backupHash: backup.contentHash,
              backupIdentity: backup.identity,
              backupMode: backup.mode,
            }),
        ...witness(owner),
      }
    },
    applyReplace({ filePath, bytes, mode, expectedIdentity, expectedHash, tenure }) {
      requireTenure(tenure, filePath)
      const before = snapshot(filePath)
      validateSnapshot(before, { expectedIdentity, expectedHash })
      const generation = generationOf(filePath)
      commit("replace", tenure, [filePath], [generation], () => {
        fs.writeFileSync(filePath, bytes, { mode: mode ?? before.mode ?? 0o644 })
        fs.chmodSync(filePath, mode ?? before.mode ?? 0o644)
      })
      const after = snapshot(filePath)
      calls.push({ kind: "applyReplace", filePath })
      return {
        identity: after.identity,
        mode: after.mode,
        contentHash: after.contentHash,
        ...witness(tenure),
      }
    },
    applyCreate({ filePath, bytes, mode, tenure }) {
      requireTenure(tenure, filePath)
      commit("create", tenure, [filePath], [generationOf(filePath)], () => {
        if (fs.existsSync(filePath)) {
          const error = new Error("the destination already exists")
          error.code = "ERR_FAKE_MUTATION_EXISTS"
          throw error
        }
        fs.mkdirSync(path.dirname(filePath), { recursive: true })
        fs.writeFileSync(filePath, bytes, { mode: mode ?? 0o644, flag: "wx" })
      })
      const after = snapshot(filePath)
      calls.push({ kind: "applyCreate", filePath })
      return {
        identity: after.identity,
        mode: after.mode,
        contentHash: after.contentHash,
        ...witness(tenure),
      }
    },
    applyUnlink({ filePath, expectedIdentity, expectedHash, tenure }) {
      requireTenure(tenure, filePath)
      const before = snapshot(filePath)
      validateSnapshot(before, { expectedIdentity, expectedHash })
      const generation = generationOf(filePath)
      commit("unlink", tenure, [filePath], [generation], () => {
        fs.unlinkSync(filePath)
      })
      calls.push({ kind: "applyUnlink", filePath })
      return { absent: true, ...witness(tenure) }
    },
    applyRename({ source, destination, expectedSourceIdentity, expectedSourceHash, tenure }) {
      requireTenure(tenure, source)
      requireTenure(tenure, destination)
      const before = snapshot(source)
      validateSnapshot(before, {
        expectedIdentity: expectedSourceIdentity,
        expectedHash: expectedSourceHash,
      })
      commit(
        "rename",
        tenure,
        [source, destination],
        [generationOf(source), generationOf(destination)],
        () => {
          if (fs.existsSync(destination)) {
            const error = new Error("the destination already exists")
            error.code = "ERR_FAKE_MUTATION_EXISTS"
            throw error
          }
          // link is the atomic no-overwrite operation; the source unlink happens
          // only after the linked inode is proven to be the expected object.
          fs.linkSync(source, destination)
          const linked = snapshot(destination)
          if (
            !linked.exists ||
            !before.identity ||
            linked.identity.dev !== before.identity.dev ||
            linked.identity.ino !== before.identity.ino
          ) {
            try {
              fs.unlinkSync(destination)
            } catch {
              // The unexpected link is best-effort removed before failure.
            }
            const error = new Error("the linked destination is not the expected source")
            error.code = "ERR_FAKE_MUTATION_RACE"
            throw error
          }
          fs.unlinkSync(source)
        }
      )
      const after = snapshot(destination)
      calls.push({ kind: "applyRename", source, destination })
      return {
        sourceAbsent: true,
        destinationIdentity: after.identity,
        destinationMode: after.mode,
        contentHash: after.contentHash,
        ...witness(tenure),
      }
    },
    cleanup(transactionId) {
      fs.rmSync(path.join(canonicalRoot, dir, transactionId), { recursive: true, force: true })
    },
    externalWrite(target, bytes, { expectedGeneration, tenure } = {}) {
      if (tenure !== undefined) requireTenure(tenure, target)
      if (exclusiveTenure !== null && (tenure === undefined || exclusiveTenure !== tenure)) {
        const error = new Error("another writer holds the mutation tenure")
        error.code = "ERR_FAKE_MUTATION_TENURE"
        throw error
      }
      if (!Number.isInteger(expectedGeneration)) {
        const error = new Error("an external write requires an expected generation")
        error.code = "ERR_FAKE_MUTATION_INVALID"
        throw error
      }
      if (generationOf(target) !== expectedGeneration) {
        const error = new Error("the external writer's generation is stale")
        error.code = "ERR_FAKE_MUTATION_RACE"
        throw error
      }
      if (bytes === undefined) {
        fs.rmSync(target, { force: true })
      } else {
        fs.writeFileSync(target, bytes)
      }
      bump(target)
      calls.push({ kind: "externalWrite", target })
    },
  }

  return api
}
