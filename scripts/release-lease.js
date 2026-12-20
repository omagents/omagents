import { randomUUID } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export function releaseLeasePath(root) {
  return path.join(path.resolve(root), ".omagents", "release-lease")
}

const LEASE_PATH_ENV = "OMAGENTS_RELEASE_LEASE_PATH"
const LEASE_TOKEN_ENV = "OMAGENTS_RELEASE_LEASE_TOKEN"

/**
 * The environment a lease holder passes to a spawned child process (for example
 * the `npm test` suite run by `check-release`). It is passed as the child's
 * environment only and is never written into the parent's own `process.env`, so
 * a concurrent operation in the parent cannot mistake it for a reusable lease.
 */
export function releaseLeaseEnv(lease) {
  return {
    [LEASE_PATH_ENV]: lease.path,
    [LEASE_TOKEN_ENV]: lease.owner.token,
  }
}

/**
 * A nested release operation running inside an outer release (for example the
 * `npm test` suite executed by `check-release`) inherits the outer lease through
 * the process environment. It may only borrow that lease when the inherited path
 * matches this checkout and the inherited token matches the live owner record,
 * which proves the caller is a descendant of the lease holder rather than a
 * competing release or a forged environment.
 */
function readInheritedLease(leasePath) {
  const inheritedPath = process.env[LEASE_PATH_ENV]
  const inheritedToken = process.env[LEASE_TOKEN_ENV]
  if (!inheritedPath || !inheritedToken) return null
  if (path.resolve(inheritedPath) !== leasePath) return null
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf8"))
    if (owner.token !== inheritedToken) return null
    return owner
  } catch {
    return null
  }
}

function heldLeaseError(leasePath) {
  let owner = "owner record unavailable"
  try {
    const record = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf8"))
    owner = `pid=${record.pid} operation=${JSON.stringify(record.operation)} acquiredAt=${JSON.stringify(record.acquiredAt)}`
  } catch {
    // A missing or malformed record is still evidence of a lease, never a
    // reason to take it over.
  }
  const error = new Error(
    `Release lease is already held at ${leasePath} (${owner}). Refusing to steal it; stop the other release and inspect the lease before retrying.`
  )
  error.code = "ERR_RELEASE_LEASE_HELD"
  return error
}

export function acquireReleaseLease(root, operation) {
  const leasePath = releaseLeasePath(root)
  const inherited = readInheritedLease(leasePath)
  if (inherited) {
    // Borrow the outer lease: never create, delete, or re-own the directory, and
    // let the outer holder perform the real release.
    return { path: leasePath, owner: inherited, borrowed: true, release() {} }
  }

  fs.mkdirSync(path.dirname(leasePath), { recursive: true })
  try {
    fs.mkdirSync(leasePath)
  } catch (error) {
    if (error.code === "EEXIST") throw heldLeaseError(leasePath)
    throw error
  }

  const owner = {
    schemaVersion: 1,
    token: randomUUID(),
    operation,
    pid: process.pid,
    hostname: os.hostname(),
    acquiredAt: new Date().toISOString(),
  }
  try {
    fs.writeFileSync(path.join(leasePath, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    })
  } catch (error) {
    fs.rmSync(leasePath, { recursive: true, force: true })
    throw error
  }

  let released = false
  return {
    path: leasePath,
    owner,
    borrowed: false,
    release() {
      if (released) return
      const current = JSON.parse(fs.readFileSync(path.join(leasePath, "owner.json"), "utf8"))
      if (current.token !== owner.token) {
        const error = new Error(`Release lease ownership changed at ${leasePath}; not removing it`)
        error.code = "ERR_RELEASE_LEASE_OWNERSHIP"
        throw error
      }
      fs.rmSync(leasePath, { recursive: true, force: true })
      released = true
    },
  }
}
