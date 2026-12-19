/**
 * LSP path authorization and secure file reads.
 *
 * Authorization is always resolved against the out-of-band InvocationContext
 * (the host's trusted root plus explicitly approved additional read roots); a
 * model-supplied path can never widen it. Reads are bound to an opened file
 * descriptor: the parent directory is verified, the final component is opened
 * with O_NOFOLLOW, and every read re-checks the descriptor identity so a file or
 * parent swap can never redirect the bytes that are hashed or sent to a server.
 *
 * On a platform without these primitives (Windows) the caller receives
 * `unsupported` and must not fall back to a pathname read.
 */

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

import { isInvocationContext } from "../authorization.js"

export const LSP_PATH_ERROR_CODES = Object.freeze({
  UNAUTHORIZED: "ERR_LSP_UNAUTHORIZED",
  NOT_FOUND: "ERR_LSP_NOT_FOUND",
  UNSUPPORTED: "ERR_LSP_UNSUPPORTED",
  TOO_LARGE: "ERR_LSP_DOCUMENT_TOO_LARGE",
})

export class LspPathError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "LspPathError"
    this.code = code
    Object.assign(this, details)
  }
}

const NOFOLLOW = fs.constants.O_NOFOLLOW
const DIRECTORY = fs.constants.O_DIRECTORY
const READ_ONLY = fs.constants.O_RDONLY

function identityOf(stats) {
  return Object.freeze({ dev: Number(stats.dev), ino: Number(stats.ino) })
}

function sameIdentity(left, right) {
  return Boolean(left && right && left.dev === right.dev && left.ino === right.ino)
}

function normalizedForComparison(value, platform) {
  return platform === "win32" ? value.toLowerCase() : value
}

export function isPathWithin(candidate, root, { platform = process.platform } = {}) {
  const resolvedCandidate = normalizedForComparison(path.resolve(candidate), platform)
  const resolvedRoot = normalizedForComparison(path.resolve(root), platform)
  const relative = path.relative(resolvedRoot, resolvedCandidate)
  if (relative === "") return true
  return !relative.startsWith("..") && !path.isAbsolute(relative)
}

function canonicalRootValue(root) {
  try {
    return fs.realpathSync(root)
  } catch {
    return undefined
  }
}

function normalizeReadRoots(readRoots) {
  if (readRoots === undefined) return Object.freeze([])
  if (!Array.isArray(readRoots)) throw new TypeError("readRoots must be an array")
  return Object.freeze(
    readRoots.map((root) => {
      if (typeof root !== "string" || !path.isAbsolute(root)) {
        throw new TypeError("every read root must be an absolute path")
      }
      return path.resolve(root)
    })
  )
}

/**
 * Authorize one absolute native path for a read, without opening it. The file
 * must resolve (realpath) inside the invocation's trusted root or an approved
 * additional read root.
 */
export function authorizeLspPath(filePath, invocation, { readRoots } = {}) {
  if (!isInvocationContext(invocation)) {
    throw new LspPathError(
      LSP_PATH_ERROR_CODES.UNAUTHORIZED,
      "an LSP read requires a host invocation context"
    )
  }
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\u0000")) {
    throw new LspPathError(LSP_PATH_ERROR_CODES.UNAUTHORIZED, "the path is not a valid file path")
  }
  if (!path.isAbsolute(filePath)) {
    throw new LspPathError(LSP_PATH_ERROR_CODES.UNAUTHORIZED, "the path must be absolute")
  }
  if (typeof invocation.trustedRoot !== "string" || invocation.trustedRoot.length === 0) {
    throw new LspPathError(LSP_PATH_ERROR_CODES.UNAUTHORIZED, "the invocation has no trusted root")
  }
  const candidate = path.resolve(filePath)
  const roots = [invocation.trustedRoot, ...normalizeReadRoots(readRoots)]
  const realRoots = []
  for (const root of roots) {
    const real = canonicalRootValue(root)
    if (real !== undefined) realRoots.push(real)
    // The lexical root still constrains a file that does not exist yet, so an
    // unauthorized request is refused as unauthorized rather than not-found.
  }
  const lexical = roots.some((root) => isPathWithin(candidate, path.resolve(root)))
  if (!lexical) {
    throw new LspPathError(
      LSP_PATH_ERROR_CODES.UNAUTHORIZED,
      "the path is outside every authorized root"
    )
  }
  let realPath
  try {
    realPath = fs.realpathSync(candidate)
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw new LspPathError(LSP_PATH_ERROR_CODES.NOT_FOUND, "the file does not exist")
    }
    throw new LspPathError(LSP_PATH_ERROR_CODES.UNAUTHORIZED, "the path cannot be resolved")
  }
  if (!realRoots.some((root) => isPathWithin(realPath, root))) {
    throw new LspPathError(
      LSP_PATH_ERROR_CODES.UNAUTHORIZED,
      "the resolved path is outside every authorized root"
    )
  }
  return Object.freeze({ path: candidate, realPath })
}

function unsupported(reason) {
  return new LspPathError(
    LSP_PATH_ERROR_CODES.UNSUPPORTED,
    "this platform cannot provide a secure file read",
    { reason }
  )
}

const PROC_FD_ROOT = "/proc/self/fd"

/**
 * A descriptor-relative/beneath open is only available where the OS exposes a
 * file-descriptor path namespace. On Linux `/proc/self/fd/<dirfd>/<name>` gives
 * an openat-style lookup anchored to the already-verified directory
 * descriptor; Windows and macOS expose no equivalent primitive, so reads there
 * must fail closed as `unsupported` instead of falling back to pathname checks.
 */
export function isSecureFileReadSupported({ platform = process.platform } = {}) {
  return platform === "linux" && typeof NOFOLLOW === "number" && fs.existsSync(PROC_FD_ROOT)
}

function procChildPath(parentFd, base) {
  return path.join(PROC_FD_ROOT, String(parentFd), base)
}

function parentDescriptorPath(parentFd) {
  try {
    return fs.readlinkSync(path.join(PROC_FD_ROOT, String(parentFd)))
  } catch {
    throw unsupported("parent-unresolved")
  }
}

/**
 * Open an authorized regular file and return a descriptor-bound handle.
 *
 * The final open is anchored to the verified parent directory descriptor via
 * `/proc/self/fd/<dirfd>/<name>` (openat-style beneath semantics) with
 * O_NOFOLLOW, and the opened descriptor identity must equal the descriptor-
 * relative lstat identity before and after the open. A pathname swap (even one
 * that is later restored) cannot redirect that syscall. `read()` reads only from
 * the opened descriptor.
 *
 * `interpose` is a deterministic test seam called at `after-parent`,
 * `after-lstat`, and `after-open` so swap-and-restore races can be interposed
 * exactly at those boundaries.
 */
export function openAuthorizedFile(filePath, invocation, { readRoots, maxBytes, interpose } = {}) {
  if (!isSecureFileReadSupported()) throw unsupported("secure-file-read")
  const authorized = authorizeLspPath(filePath, invocation, { readRoots })
  const realPath = authorized.realPath
  const parent = path.dirname(realPath)
  const base = path.basename(realPath)
  const runInterpose = (stage) => {
    if (typeof interpose === "function") interpose(stage)
  }

  let parentFd
  let fileFd
  try {
    parentFd = fs.openSync(parent, READ_ONLY | (DIRECTORY ?? 0))
    const openedParent = fs.fstatSync(parentFd)
    // The descriptor path proves which directory object the syscall opened. A
    // path that was repointed between authorization and open cannot match the
    // authorized parent realpath and must fail closed.
    const openedParentPath = parentDescriptorPath(parentFd)
    if (openedParentPath !== parent) throw unsupported("parent-changed")
    runInterpose("after-parent")

    const childPath = procChildPath(parentFd, base)
    let linkStats
    try {
      linkStats = fs.lstatSync(childPath)
    } catch {
      throw new LspPathError(LSP_PATH_ERROR_CODES.NOT_FOUND, "the file does not exist")
    }
    if (linkStats.isSymbolicLink() || !linkStats.isFile()) {
      throw new LspPathError(LSP_PATH_ERROR_CODES.UNSUPPORTED, "only a regular file can be read")
    }
    const expectedIdentity = identityOf(linkStats)
    runInterpose("after-lstat")

    fileFd = fs.openSync(childPath, READ_ONLY | NOFOLLOW)
    const opened = fs.fstatSync(fileFd)
    if (!opened.isFile()) {
      throw new LspPathError(LSP_PATH_ERROR_CODES.UNSUPPORTED, "only a regular file can be read")
    }
    const fileIdentity = identityOf(opened)
    if (!sameIdentity(fileIdentity, expectedIdentity)) {
      throw unsupported("file-changed")
    }
    runInterpose("after-open")

    // A descriptor-relative lstat after the open detects a replacement that was
    // swapped in (even if it is swapped back later): the open already captured
    // the wrong object and the identity comparison above would fail; this second
    // check also catches a swap after the open.
    let afterStats
    try {
      afterStats = fs.lstatSync(childPath)
    } catch {
      throw unsupported("file-changed")
    }
    if (!sameIdentity(expectedIdentity, identityOf(afterStats))) {
      throw unsupported("file-changed")
    }
    if (maxBytes !== undefined && opened.size > maxBytes) {
      throw new LspPathError(
        LSP_PATH_ERROR_CODES.TOO_LARGE,
        "the file exceeds the configured byte bound",
        { limit: maxBytes, observed: opened.size }
      )
    }
    const parentIdentity = identityOf(openedParent)

    let closed = false
    return Object.freeze({
      path: authorized.path,
      realPath,
      identity: fileIdentity,
      parentIdentity,
      size: opened.size,
      mode: opened.mode,
      read({ maxBytes: readLimit = maxBytes } = {}) {
        if (closed) throw new LspPathError(LSP_PATH_ERROR_CODES.UNSUPPORTED, "the handle is closed")
        const before = fs.fstatSync(fileFd)
        if (readLimit !== undefined && before.size > readLimit) {
          throw new LspPathError(
            LSP_PATH_ERROR_CODES.TOO_LARGE,
            "the file exceeds the configured byte bound",
            { limit: readLimit, observed: before.size }
          )
        }
        const buffer = Buffer.alloc(Number(before.size))
        let offset = 0
        while (offset < buffer.length) {
          const read = fs.readSync(fileFd, buffer, offset, buffer.length - offset, offset)
          if (read === 0) break
          offset += read
        }
        const after = fs.fstatSync(fileFd)
        if (
          !sameIdentity(identityOf(before), identityOf(after)) ||
          before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs
        ) {
          throw unsupported("file-changed-while-reading")
        }
        return buffer.subarray(0, offset)
      },
      close() {
        if (closed) return
        closed = true
        try {
          fs.closeSync(fileFd)
        } finally {
          fs.closeSync(parentFd)
        }
      },
    })
  } catch (error) {
    if (fileFd !== undefined) {
      try {
        fs.closeSync(fileFd)
      } catch {
        // The descriptor is already unusable.
      }
    }
    if (parentFd !== undefined) {
      try {
        fs.closeSync(parentFd)
      } catch {
        // The descriptor is already unusable.
      }
    }
    throw error
  }
}

/** Read an authorized file through its descriptor and hash the exact bytes. */
export function readAuthorizedFile(filePath, invocation, { readRoots, maxBytes } = {}) {
  const handle = openAuthorizedFile(filePath, invocation, { readRoots, maxBytes })
  try {
    const bytes = handle.read({ maxBytes })
    return Object.freeze({
      path: handle.path,
      realPath: handle.realPath,
      bytes,
      size: bytes.length,
      identity: handle.identity,
      parentIdentity: handle.parentIdentity,
      mode: handle.mode,
      contentHash: createHash("sha256").update(bytes).digest("hex"),
    })
  } finally {
    handle.close()
  }
}

/**
 * Filter a server-returned file path against the same boundaries. Non-file
 * URIs, missing files, and paths outside every root are dropped rather than
 * revealed.
 */
export function isAuthorizedServerPath(filePath, invocation, { readRoots } = {}) {
  try {
    authorizeLspPath(filePath, invocation, { readRoots })
    return true
  } catch (error) {
    if (error instanceof LspPathError) return false
    throw error
  }
}

// ---------------------------------------------------------------------------
// Mutation-specific primitives (Task 10)
//
// These extend the read primitives above and are intentionally conservative:
// they exist only where a descriptor-relative/beneath directory namespace
// exists, they never fall back to a pathname operation, and every operation
// compares the object identity captured at validation time with the object the
// actual syscall touches. The capability that these primitives alone cannot
// provide is content-generation CAS / writer exclusion; that is attested (or
// refused) by `resolveSecureMutationAdapter`.
// ---------------------------------------------------------------------------

export const LSP_MUTATION_ERROR_CODES = Object.freeze({
  UNAUTHORIZED: "ERR_LSP_MUTATION_UNAUTHORIZED",
  UNSUPPORTED: "ERR_LSP_MUTATION_UNSUPPORTED",
  NOT_FOUND: "ERR_LSP_MUTATION_NOT_FOUND",
  EXISTS: "ERR_LSP_MUTATION_EXISTS",
  RACE: "ERR_LSP_MUTATION_RACE",
  INVALID: "ERR_LSP_MUTATION_INVALID",
})

export class LspMutationError extends Error {
  constructor(code, message, reason) {
    super(message)
    this.name = "LspMutationError"
    this.code = code
    if (reason !== undefined) this.reason = reason
  }
}

function mutationUnsupported(reason) {
  return new LspMutationError(
    LSP_MUTATION_ERROR_CODES.UNSUPPORTED,
    "this platform cannot provide a secure file mutation",
    reason
  )
}

/** True only where the descriptor-relative mutation primitives exist (Linux). */
export function isSecureMutationSupported({ platform = process.platform } = {}) {
  return (
    isSecureFileReadSupported({ platform }) &&
    typeof fs.linkSync === "function" &&
    typeof fs.renameSync === "function"
  )
}

function mutationRoots(invocation, readRoots) {
  if (!isInvocationContext(invocation)) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.UNAUTHORIZED,
      "a file mutation requires a host invocation context"
    )
  }
  if (typeof invocation.trustedRoot !== "string" || invocation.trustedRoot.length === 0) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.UNAUTHORIZED,
      "the invocation has no trusted root"
    )
  }
  return [invocation.trustedRoot, ...normalizeReadRoots(readRoots)]
}

/**
 * Authorize a mutation target (which may not exist yet) lexically and against
 * every canonical root. The target's existing parent must resolve inside a
 * root; a missing parent fails closed as unauthorized because creating parent
 * directories is not a supported primitive.
 */
export function authorizeLspMutationPath(filePath, invocation, { readRoots } = {}) {
  if (typeof filePath !== "string" || filePath.length === 0 || filePath.includes("\u0000")) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.INVALID,
      "the path is not a valid file path"
    )
  }
  if (!path.isAbsolute(filePath)) {
    throw new LspMutationError(LSP_MUTATION_ERROR_CODES.UNAUTHORIZED, "the path must be absolute")
  }
  const candidate = path.resolve(filePath)
  const roots = mutationRoots(invocation, readRoots)
  if (!roots.some((root) => isPathWithin(candidate, path.resolve(root)))) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.UNAUTHORIZED,
      "the path is outside every authorized root"
    )
  }
  let parentReal
  let parentStats
  try {
    parentReal = fs.realpathSync(path.dirname(candidate))
    parentStats = fs.statSync(parentReal)
  } catch {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.UNAUTHORIZED,
      "the parent directory cannot be resolved"
    )
  }
  if (!parentStats.isDirectory()) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.UNAUTHORIZED,
      "the parent is not a directory"
    )
  }
  const canonicalRoots = roots
    .map((root) => canonicalRootValue(root))
    .filter((root) => root !== undefined)
  if (!canonicalRoots.some((root) => isPathWithin(parentReal, root))) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.UNAUTHORIZED,
      "the resolved parent is outside every authorized root"
    )
  }
  return Object.freeze({
    path: candidate,
    parentReal,
    name: path.basename(candidate),
  })
}

/**
 * Open the verified parent directory of an authorized mutation target and
 * expose descriptor-relative child operations. The descriptor path is checked
 * against the authorized parent realpath, so a parent swap after authorization
 * fails closed before any child syscall.
 */
export function openAuthorizedParentDirectory(filePath, invocation, { readRoots } = {}) {
  if (!isSecureMutationSupported()) throw mutationUnsupported("secure-mutation")
  const authorized = authorizeLspMutationPath(filePath, invocation, { readRoots })
  let parentFd
  try {
    parentFd = fs.openSync(authorized.parentReal, READ_ONLY | (DIRECTORY ?? 0))
    const stats = fs.fstatSync(parentFd)
    if (!stats.isDirectory()) throw mutationUnsupported("parent-not-directory")
    let descriptorPath
    try {
      descriptorPath = fs.readlinkSync(path.join(PROC_FD_ROOT, String(parentFd)))
    } catch {
      throw mutationUnsupported("parent-unresolved")
    }
    if (descriptorPath !== authorized.parentReal) {
      throw mutationUnsupported("parent-changed")
    }
    const handle = {
      path: authorized.path,
      parentPath: authorized.parentReal,
      name: authorized.name,
      parentIdentity: identityOf(stats),
      childPath() {
        return procChildPath(parentFd, authorized.name)
      },
      lstat() {
        try {
          return fs.lstatSync(handle.childPath())
        } catch (error) {
          if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined
          throw error
        }
      },
      open(flags, mode) {
        return fs.openSync(handle.childPath(), flags | NOFOLLOW, mode)
      },
      fsyncDirectory() {
        fs.fsyncSync(parentFd)
      },
      verifyParent() {
        const current = identityOf(fs.fstatSync(parentFd))
        if (!sameIdentity(current, handle.parentIdentity)) {
          throw new LspMutationError(
            LSP_MUTATION_ERROR_CODES.RACE,
            "the parent directory identity changed"
          )
        }
        let currentPath
        try {
          currentPath = fs.readlinkSync(path.join(PROC_FD_ROOT, String(parentFd)))
        } catch {
          throw mutationUnsupported("parent-unresolved")
        }
        if (currentPath !== authorized.parentReal) {
          throw new LspMutationError(
            LSP_MUTATION_ERROR_CODES.RACE,
            "the parent directory was repointed"
          )
        }
        return true
      },
      close() {
        if (parentFd === undefined) return
        const fd = parentFd
        parentFd = undefined
        try {
          fs.closeSync(fd)
        } catch {
          // The descriptor is already unusable.
        }
      },
    }
    return Object.freeze(handle)
  } catch (error) {
    if (parentFd !== undefined) {
      try {
        fs.closeSync(parentFd)
      } catch {
        // The descriptor is already unusable.
      }
    }
    throw error
  }
}

function readDescriptor(fd, limit) {
  const before = fs.fstatSync(fd)
  if (!before.isFile()) {
    throw new LspMutationError(LSP_MUTATION_ERROR_CODES.INVALID, "only a regular file is supported")
  }
  if (limit !== undefined && before.size > limit) {
    throw new LspPathError(
      LSP_PATH_ERROR_CODES.TOO_LARGE,
      "the file exceeds the configured byte bound",
      { limit, observed: before.size }
    )
  }
  const buffer = Buffer.alloc(Number(before.size))
  let offset = 0
  let current = before
  while (offset < buffer.length) {
    const read = fs.readSync(fd, buffer, offset, buffer.length - offset, offset)
    if (read === 0) break
    offset += read
    current = fs.fstatSync(fd)
  }
  const after = fs.fstatSync(fd)
  if (
    !sameIdentity(identityOf(before), identityOf(after)) ||
    before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs
  ) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.RACE,
      "the file changed while it was being read"
    )
  }
  return { bytes: buffer.subarray(0, offset), stats: after }
}

/**
 * Read a mutation target through a descriptor-relative open and return its
 * durable identity/content hash. A missing file is reported as `absent` rather
 * than as an error so callers can distinguish a create from a replace.
 */
export function statAuthorizedMutationTarget(filePath, invocation, { readRoots, maxBytes } = {}) {
  const handle = openAuthorizedParentDirectory(filePath, invocation, { readRoots })
  try {
    handle.verifyParent()
    const stats = handle.lstat()
    if (!stats) return Object.freeze({ path: handle.path, exists: false, identity: null })
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new LspMutationError(
        LSP_MUTATION_ERROR_CODES.INVALID,
        "only a regular file can be mutated"
      )
    }
    const fd = handle.open(READ_ONLY)
    let read
    try {
      read = readDescriptor(fd, maxBytes)
    } finally {
      fs.closeSync(fd)
    }
    const identity = identityOf(read.stats)
    if (!sameIdentity(identity, identityOf(stats))) {
      throw new LspMutationError(
        LSP_MUTATION_ERROR_CODES.RACE,
        "the target file identity changed while it was being read"
      )
    }
    return Object.freeze({
      path: handle.path,
      exists: true,
      identity,
      mode: read.stats.mode & 0o7777,
      bytes: read.bytes,
      contentHash: createHash("sha256").update(read.bytes).digest("hex"),
      size: read.bytes.length,
    })
  } finally {
    handle.close()
  }
}

function requireExpectedIdentity(expected, actual, what) {
  if (!sameIdentity(expected, actual)) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.RACE,
      `${what} identity does not match the expected identity`
    )
  }
}

/**
 * Conditional create (exclusive) relative to a verified parent descriptor. The
 * content-generation capability is still the caller's responsibility; this
 * primitive only guarantees that an already-existing object is never
 * overwritten and that the created object is the one that was fsynced.
 */
export function createFileBeneath(parentHandle, bytes, { mode = 0o644, fsync = true } = {}) {
  parentHandle.verifyParent()
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW
  let fd
  try {
    fd = parentHandle.open(flags, mode)
    writeAll(fd, bytes)
    if (fsync) fs.fsyncSync(fd)
    const stats = fs.fstatSync(fd)
    const identity = identityOf(stats)
    if (fsync) parentHandle.fsyncDirectory()
    return Object.freeze({
      identity,
      mode: stats.mode & 0o7777,
      contentHash: createHash("sha256").update(bytes).digest("hex"),
    })
  } catch (error) {
    if (error?.code === "EEXIST") {
      throw new LspMutationError(LSP_MUTATION_ERROR_CODES.EXISTS, "the destination already exists")
    }
    throw error
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // The descriptor is already unusable.
      }
    }
  }
}

/** Write every byte to an already-open descriptor without producing short writes. */
export function writeAll(fd, bytes) {
  let offset = 0
  while (offset < bytes.length) {
    offset += fs.writeSync(fd, bytes, offset, bytes.length - offset, offset)
  }
}

/**
 * Conditional replace through a descriptor-relative open. The expected object
 * identity is compared at lstat time, at open time, and after the open; the
 * expected content hash is re-read from the open descriptor immediately before
 * truncation. This is the strongest primitive Node exposes without a native
 * content-generation CAS, so `resolveSecureMutationAdapter` refuses a host that
 * cannot additionally attest CAS or a writer-exclusion lease.
 */
export function replaceFileBeneath(
  parentHandle,
  bytes,
  { expectedIdentity, expectedHash, mode, fsync = true } = {}
) {
  parentHandle.verifyParent()
  const stats = parentHandle.lstat()
  if (!stats) {
    throw new LspMutationError(LSP_MUTATION_ERROR_CODES.NOT_FOUND, "the target file does not exist")
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.INVALID,
      "only a regular file can be replaced"
    )
  }
  requireExpectedIdentity(expectedIdentity, identityOf(stats), "the target")
  let fd
  try {
    fd = parentHandle.open(fs.constants.O_RDWR)
    const opened = fs.fstatSync(fd)
    requireExpectedIdentity(expectedIdentity, identityOf(opened), "the opened target")
    const current = readDescriptor(fd)
    requireExpectedIdentity(expectedIdentity, identityOf(current.stats), "the read target")
    const currentHash = createHash("sha256").update(current.bytes).digest("hex")
    if (expectedHash !== undefined && currentHash !== expectedHash) {
      throw new LspMutationError(
        LSP_MUTATION_ERROR_CODES.RACE,
        "the target content changed after it was validated"
      )
    }
    fs.ftruncateSync(fd, 0)
    writeAll(fd, bytes)
    if (fsync) fs.fsyncSync(fd)
    const written = fs.fstatSync(fd)
    if (mode !== undefined) fs.fchmodSync(fd, mode)
    if (fsync) parentHandle.fsyncDirectory()
    return Object.freeze({
      identity: identityOf(written),
      mode: written.mode & 0o7777,
      contentHash: createHash("sha256").update(bytes).digest("hex"),
    })
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // The descriptor is already unusable.
      }
    }
  }
}

/** Conditional unlink: only the object with the expected identity is removed. */
export function unlinkFileBeneath(parentHandle, { expectedIdentity, expectedHash, maxBytes } = {}) {
  parentHandle.verifyParent()
  const stats = parentHandle.lstat()
  if (!stats) {
    throw new LspMutationError(LSP_MUTATION_ERROR_CODES.NOT_FOUND, "the target file does not exist")
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.INVALID,
      "only a regular file can be unlinked"
    )
  }
  requireExpectedIdentity(expectedIdentity, identityOf(stats), "the target")
  let fd
  try {
    fd = parentHandle.open(READ_ONLY)
    const opened = fs.fstatSync(fd)
    requireExpectedIdentity(expectedIdentity, identityOf(opened), "the opened target")
    const current = readDescriptor(fd, maxBytes)
    const currentHash = createHash("sha256").update(current.bytes).digest("hex")
    if (expectedHash !== undefined && currentHash !== expectedHash) {
      throw new LspMutationError(
        LSP_MUTATION_ERROR_CODES.RACE,
        "the target content changed after it was validated"
      )
    }
    // Re-lstat immediately before the unlink: the same descriptor-relative
    // lookup path is used, so a replacement is detected instead of deleted.
    parentHandle.verifyParent()
    const finalStats = parentHandle.lstat()
    requireExpectedIdentity(expectedIdentity, identityOf(finalStats), "the target")
    fs.unlinkSync(parentHandle.childPath())
    parentHandle.fsyncDirectory()
    return Object.freeze({ absent: true })
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // The descriptor is already unusable.
      }
    }
  }
}

/**
 * No-overwrite move implemented as link + unlink in the same filesystem,
 * anchored to both verified parent descriptors. `link` fails atomically when the
 * destination exists, so an existing file is never overwritten. The linked
 * inode must equal the expected source identity before the source is unlinked.
 */
export function renameFileBeneath(
  sourceHandle,
  destinationHandle,
  { expectedSourceIdentity, expectedSourceHash, maxBytes } = {}
) {
  sourceHandle.verifyParent()
  destinationHandle.verifyParent()
  if (sourceHandle.parentIdentity.dev !== destinationHandle.parentIdentity.dev) {
    throw mutationUnsupported("cross-device-rename")
  }
  const sourceStats = sourceHandle.lstat()
  if (!sourceStats) {
    throw new LspMutationError(LSP_MUTATION_ERROR_CODES.NOT_FOUND, "the source file does not exist")
  }
  if (sourceStats.isSymbolicLink() || !sourceStats.isFile()) {
    throw new LspMutationError(
      LSP_MUTATION_ERROR_CODES.INVALID,
      "only a regular file can be renamed"
    )
  }
  requireExpectedIdentity(expectedSourceIdentity, identityOf(sourceStats), "the source")
  const destinationStats = destinationHandle.lstat()
  if (destinationStats) {
    throw new LspMutationError(LSP_MUTATION_ERROR_CODES.EXISTS, "the destination already exists")
  }
  let sourceFd
  try {
    sourceFd = sourceHandle.open(READ_ONLY)
    requireExpectedIdentity(
      expectedSourceIdentity,
      identityOf(fs.fstatSync(sourceFd)),
      "the source"
    )
    if (expectedSourceHash !== undefined) {
      const current = readDescriptor(sourceFd, maxBytes)
      const currentHash = createHash("sha256").update(current.bytes).digest("hex")
      if (currentHash !== expectedSourceHash) {
        throw new LspMutationError(
          LSP_MUTATION_ERROR_CODES.RACE,
          "the source content changed after it was validated"
        )
      }
    }
    // link() is atomic with respect to an existing destination: it fails with
    // EEXIST instead of replacing it.
    try {
      fs.linkSync(sourceHandle.childPath(), destinationHandle.childPath())
    } catch (error) {
      if (error?.code === "EEXIST") {
        throw new LspMutationError(
          LSP_MUTATION_ERROR_CODES.EXISTS,
          "the destination already exists"
        )
      }
      if (error?.code === "EXDEV") throw mutationUnsupported("cross-device-rename")
      throw error
    }
    let linked
    try {
      linked = destinationHandle.lstat()
    } catch (error) {
      throw new LspMutationError(
        LSP_MUTATION_ERROR_CODES.RACE,
        "the linked destination cannot be verified"
      )
    }
    if (!sameIdentity(expectedSourceIdentity, identityOf(linked))) {
      try {
        fs.unlinkSync(destinationHandle.childPath())
      } catch {
        // The unexpected link is best-effort removed; the failure is reported.
      }
      throw new LspMutationError(
        LSP_MUTATION_ERROR_CODES.RACE,
        "the source was replaced while it was being renamed"
      )
    }
    sourceHandle.verifyParent()
    const finalSource = sourceHandle.lstat()
    if (!sameIdentity(expectedSourceIdentity, identityOf(finalSource))) {
      throw new LspMutationError(
        LSP_MUTATION_ERROR_CODES.RACE,
        "the source was replaced while it was being renamed"
      )
    }
    fs.unlinkSync(sourceHandle.childPath())
    sourceHandle.fsyncDirectory()
    destinationHandle.fsyncDirectory()
    return Object.freeze({
      sourceAbsent: true,
      destinationIdentity: identityOf(linked),
      contentHash:
        expectedSourceHash ??
        (() => {
          const current = readDescriptor(sourceFd, maxBytes)
          return createHash("sha256").update(current.bytes).digest("hex")
        })(),
    })
  } finally {
    if (sourceFd !== undefined) {
      try {
        fs.closeSync(sourceFd)
      } catch {
        // The descriptor is already unusable.
      }
    }
  }
}

/** Fsync a staging file and its directory, returning the observed identity. */
export function fsyncStagedFile(stagingPath, bytes) {
  let fd
  try {
    fd = fs.openSync(
      stagingPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
    )
    writeAll(fd, bytes)
    fs.fsyncSync(fd)
    const stats = fs.fstatSync(fd)
    const expectedHash = createHash("sha256").update(bytes).digest("hex")
    // Re-read the staged object before publishing its evidence: a short or
    // silently corrupted write must never become a recovery before-image.
    const stagedBytes = fs.readFileSync(stagingPath)
    const stagedHash = createHash("sha256").update(stagedBytes).digest("hex")
    if (stagedBytes.length !== bytes.length || stagedHash !== expectedHash) {
      throw new LspMutationError(
        LSP_MUTATION_ERROR_CODES.RACE,
        "the staged file does not match the written content"
      )
    }
    const directoryFd = fs.openSync(path.dirname(stagingPath), READ_ONLY | (DIRECTORY ?? 0))
    try {
      fs.fsyncSync(directoryFd)
    } finally {
      fs.closeSync(directoryFd)
    }
    return Object.freeze({
      path: stagingPath,
      identity: identityOf(stats),
      mode: stats.mode & 0o7777,
      contentHash: expectedHash,
    })
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // The descriptor is already unusable.
      }
    }
  }
}
