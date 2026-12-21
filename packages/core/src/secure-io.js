/**
 * Operating-system backend for descriptor-relative secure file access.
 *
 * Only Linux is implemented: `/proc/self/fd/<fd>/<name>` anchors a lookup to
 * an already-open directory descriptor. Other platforms return an unsupported
 * backend; they never fall back to pathname-only operations. Authorization,
 * public error mapping, and content-hash settlement remain in the consumers.
 */

import fs from "node:fs"
import fsPromises from "node:fs/promises"
import path from "node:path"

export const SECURE_IO_ERROR_CODES = Object.freeze({
  UNSUPPORTED: "ERR_SECURE_IO_UNSUPPORTED",
  IO: "ERR_SECURE_IO_IO",
})

export class SecureIoError extends Error {
  constructor(code, message, details = {}) {
    super(message, details.cause === undefined ? undefined : { cause: details.cause })
    this.name = "SecureIoError"
    this.code = code
    Object.assign(this, details)
  }
}

const PROC_FD_ROOT = "/proc/self/fd"
const NOFOLLOW = fs.constants.O_NOFOLLOW
const DIRECTORY = fs.constants.O_DIRECTORY
const READ_ONLY = fs.constants.O_RDONLY

function unsupported(platform, operation) {
  return new SecureIoError(
    SECURE_IO_ERROR_CODES.UNSUPPORTED,
    "this platform cannot provide descriptor-relative secure file access",
    { platform, operation, reason: "secure-io-unsupported" }
  )
}

function unsupportedBackend(platform) {
  const fail = (operation) => () => {
    throw unsupported(platform, operation)
  }
  const failAsync = (operation) => async () => {
    throw unsupported(platform, operation)
  }
  return Object.freeze({
    platform,
    supported: false,
    pinnedReadsSupported: false,
    openDirectory: fail("open-directory"),
    readDescriptorLink: fail("read-descriptor-link"),
    childPath: fail("child-path"),
    lstatBeneath: fail("lstat-beneath"),
    openBeneath: fail("open-beneath"),
    openPinnedDirectory: failAsync("open-pinned-directory"),
    openPinnedFile: failAsync("open-pinned-file"),
  })
}

/**
 * Research-only placeholder for a future native macOS or Windows backend.
 * It implements the complete backend surface as unsupported operations: the
 * experimental marker is not capability evidence and never enables path I/O.
 */
function experimentalUnsupportedBackend(platform) {
  return Object.freeze({
    ...unsupportedBackend(platform),
    experimental: true,
  })
}

function procRootIsDirectory() {
  try {
    return fs.statSync(PROC_FD_ROOT).isDirectory()
  } catch {
    return false
  }
}

function ioFailure(operation, cause) {
  return new SecureIoError(SECURE_IO_ERROR_CODES.IO, "a secure file operation failed", {
    operation,
    reason: operation,
    cause,
  })
}

/**
 * Create the secure I/O backend for one real or simulated platform.
 *
 * The platform option can only narrow support for deterministic negative
 * tests; it is not capability evidence and cannot select Linux on another
 * host. Linux also requires the real `/proc/self/fd` namespace and O_NOFOLLOW.
 */
export function createSecureIoBackend({ platform = process.platform } = {}) {
  if (platform !== "linux" || process.platform !== "linux") {
    if (platform === "darwin" || platform === "win32") {
      return experimentalUnsupportedBackend(platform)
    }
    return unsupportedBackend(platform)
  }

  const supported = () => typeof NOFOLLOW === "number" && fs.existsSync(PROC_FD_ROOT)
  const pinnedReadsSupported = () => supported() && DIRECTORY !== undefined && procRootIsDirectory()
  const assertSupported = (operation, pinned = false) => {
    if (pinned ? !pinnedReadsSupported() : !supported()) throw unsupported(platform, operation)
  }
  const childPath = (parentFd, base) => path.join(PROC_FD_ROOT, String(parentFd), base)

  return Object.freeze({
    platform,
    get supported() {
      return supported()
    },
    get pinnedReadsSupported() {
      return pinnedReadsSupported()
    },

    /** Open a directory for synchronous descriptor-relative operations. */
    openDirectory(directoryPath) {
      assertSupported("open-directory")
      return fs.openSync(directoryPath, READ_ONLY | (DIRECTORY ?? 0))
    },

    /** Return the kernel's current pathname for an open descriptor. */
    readDescriptorLink(fd) {
      assertSupported("read-descriptor-link")
      return fs.readlinkSync(path.join(PROC_FD_ROOT, String(fd)))
    },

    /** Construct a lookup anchored to an open directory descriptor. */
    childPath(parentFd, base) {
      assertSupported("child-path")
      return childPath(parentFd, base)
    },

    lstatBeneath(parentFd, base) {
      assertSupported("lstat-beneath")
      return fs.lstatSync(childPath(parentFd, base))
    },

    /** Open a child without following a final-component symbolic link. */
    openBeneath(parentFd, base, flags = READ_ONLY, mode) {
      assertSupported("open-beneath")
      return fs.openSync(childPath(parentFd, base), flags | NOFOLLOW, mode)
    },

    /**
     * Pin every component from the filesystem root to a directory. Each next
     * descriptor is opened beneath the previous one with O_NOFOLLOW, so a
     * pathname replacement cannot redirect the chain after it is held.
     */
    async openPinnedDirectory(directoryPath, { fsImpl = fsPromises } = {}) {
      assertSupported("open-pinned-directory", true)
      const flags = READ_ONLY | (DIRECTORY ?? 0) | (NOFOLLOW ?? 0)
      const absolute = path.resolve(directoryPath)
      const parts = absolute.split(path.sep).filter((part) => part !== "")
      let handle
      try {
        handle = await fsImpl.open(path.sep, flags)
      } catch (error) {
        throw ioFailure("root-open", error)
      }
      for (const part of parts) {
        let next
        try {
          next = await fsImpl.open(childPath(handle.fd, part), flags)
        } catch (error) {
          await handle.close().catch(() => {})
          throw ioFailure("chain-open", error)
        }
        await handle.close().catch(() => {})
        handle = next
      }
      return handle
    },

    /** Open a regular-file candidate beneath an already-pinned directory. */
    async openPinnedFile(directoryFd, name, { fsImpl = fsPromises } = {}) {
      assertSupported("open-pinned-file", true)
      const flags = READ_ONLY | (NOFOLLOW ?? 0)
      try {
        return await fsImpl.open(childPath(directoryFd, name), flags)
      } catch (error) {
        throw ioFailure("file-open", error)
      }
    },
  })
}
