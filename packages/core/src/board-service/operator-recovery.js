import { randomBytes } from "node:crypto"
import fs from "node:fs/promises"

import { replaceWithRetry } from "../atomic-fs.js"
import { platformPath } from "../platform-path.js"
import {
  PROFILE_OWNERSHIP_CODES,
  ProfileOwnershipError,
  recoverProfileOwnership,
} from "../profile-ownership.js"
import { cleanupBoardServiceResidue, readJsonFile } from "./files.js"
import { acquireBoardServiceKernelLock } from "./kernel-lock.js"
import { resolveBoardServicePaths } from "./paths.js"

/** Error codes of the operator-confirmed Board Service profile recovery. */
export const BOARD_SERVICE_RECOVERY_CODES = Object.freeze({
  CONFIRMATION_REQUIRED: PROFILE_OWNERSHIP_CODES.MAINTENANCE_WINDOW_REQUIRED,
  BUSY: "ERR_BOARD_SERVICE_RECOVERY_BUSY",
})

/**
 * Read the durable Board Service lifecycle record without judging it. An
 * unreadable record is still evidence, so it stays archived rather than
 * silently disappearing.
 */
async function readLifecycleEvidence(lifecyclePath) {
  try {
    return { present: true, value: await readJsonFile(lifecyclePath), unreadable: false }
  } catch (error) {
    if (error?.code === "ENOENT") return { present: false, value: null, unreadable: false }
    return {
      present: true,
      value: null,
      unreadable: true,
      code: error?.code ?? "ERR_BOARD_SERVICE_LIFECYCLE_UNREADABLE",
    }
  }
}

async function pathExists(target, fsImpl) {
  try {
    await fsImpl.stat(target)
    return true
  } catch (error) {
    if (error?.code === "ENOENT") return false
    throw error
  }
}

/**
 * Operator-confirmed recovery of one Board Service profile.
 *
 * The Board Service closes durable admission when a previous generation died
 * without a clean `stopped` record, and profile tenure has no stale takeover.
 * Neither state clears itself: `recovery_required` is sticky by design because
 * unknown crash effects must never be redeclared clean automatically. This is
 * the explicit maintenance action the remediation text refers to, and it is
 * only reachable by an operator who confirmed that every host able to write
 * this profile is stopped (`confirmQuiescent` plus a named `operator`).
 *
 * Quiescence is machine-checked where it can be: the caller must win the Board
 * Service kernel lock, so a live service holding the profile is reported as
 * `ERR_BOARD_SERVICE_RECOVERY_BUSY` instead of being recovered underneath. The
 * crash record is preserved as `lifecycle.recovered-<timestamp>-<id>.json`, and
 * the stale tenure is cleared through the existing claim-guarded
 * `recoverProfileOwnership()`.
 */
export async function recoverBoardServiceProfile({
  profileRoot,
  confirmQuiescent,
  operator,
  platform = process.platform,
  fsImpl = fs,
  clock = Date.now,
  randomness = randomBytes,
  Database,
} = {}) {
  const paths = resolveBoardServicePaths(profileRoot)
  if (confirmQuiescent !== true) {
    throw new ProfileOwnershipError(
      BOARD_SERVICE_RECOVERY_CODES.CONFIRMATION_REQUIRED,
      "Board Service recovery requires an externally confirmed quiescent maintenance window with every host that can write this profile stopped",
      { profileRoot: paths.profileRoot }
    )
  }
  if (typeof operator !== "string" || operator.length === 0) {
    throw new ProfileOwnershipError(
      BOARD_SERVICE_RECOVERY_CODES.CONFIRMATION_REQUIRED,
      "Board Service recovery requires a named external operator",
      { profileRoot: paths.profileRoot }
    )
  }

  const path = platformPath(platform)
  const tenureDirectory = path.join(paths.profileRoot, "omagents", "profile-tenure")

  // Nothing to recover: do not create the service directory or the lock
  // database for a clean profile just to report a no-op.
  const lifecycle = await readLifecycleEvidence(paths.lifecyclePath)
  const tenurePresent = await pathExists(tenureDirectory, fsImpl)
  if (!lifecycle.present && !tenurePresent) {
    return {
      recovered: false,
      reason: "clean",
      profileRoot: paths.profileRoot,
      archivedLifecyclePath: null,
      tenure: { recovered: false, reason: "free", lockDirectory: tenureDirectory },
    }
  }

  const lock = await acquireBoardServiceKernelLock({
    lockPath: paths.lockPath,
    platform,
    ...(Database === undefined ? {} : { Database }),
  })
  if (!lock.owned) {
    throw new ProfileOwnershipError(
      BOARD_SERVICE_RECOVERY_CODES.BUSY,
      "A live Board Service still owns this profile; stop every host that can use it and retry recovery",
      { profileRoot: paths.profileRoot, lockPath: paths.lockPath }
    )
  }
  try {
    // Re-read under the kernel lock: a service start or another recoverer may
    // have changed the evidence between the pre-check and the lock.
    const current = await readLifecycleEvidence(paths.lifecyclePath)
    await cleanupBoardServiceResidue(paths, { fsImpl })
    let archivedLifecyclePath = null
    if (current.present) {
      const stamp = new Date(clock()).toISOString().replace(/[:.]/g, "-")
      archivedLifecyclePath = path.join(
        paths.directory,
        `lifecycle.recovered-${stamp}-${randomness(4).toString("hex")}.json`
      )
      await replaceWithRetry(paths.lifecyclePath, archivedLifecyclePath, { fsImpl })
    }
    const tenure = await recoverProfileOwnership({
      lockDirectory: tenureDirectory,
      confirmQuiescent: true,
      operator,
      clock,
      fsImpl,
    })
    return {
      recovered: current.present || tenure.recovered === true,
      profileRoot: paths.profileRoot,
      previousLifecycle: current.value,
      ...(current.unreadable ? { unreadableLifecycle: current.code } : {}),
      archivedLifecyclePath,
      tenure,
    }
  } finally {
    await lock.release()
  }
}
