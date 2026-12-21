# Board Service platform and filesystem support

The per-profile Board Service holds a kernel lock for its whole lifetime. This
file records exactly what that lock is, which platforms are proven, and what the
service refuses instead of pretending to be safe.

## Kernel lock mechanism per platform

| Platform      | Mechanism                                                   | How it is released                               |
| ------------- | ----------------------------------------------------------- | ------------------------------------------------ |
| `linux`       | POSIX `fcntl` byte-range lock (SQLite rollback-journal VFS) | Kernel, on process exit / `kill -9` / power loss |
| `darwin`      | POSIX `fcntl` byte-range lock (same VFS)                    | Kernel, on process exit                          |
| `win32`       | `LockFileEx` (same VFS)                                     | Kernel, on process termination                   |
| anything else | **refused** (`ERR_BOARD_SERVICE_UNSUPPORTED_PLATFORM`)      | n/a                                              |

`BOARD_SERVICE_KERNEL_LOCK_MECHANISMS` in
`packages/core/src/board-service/kernel-lock.js` is the authoritative table;
`boardServiceKernelLockMechanism()` is the only place a platform is mapped.

## Why a lock file is not a lock

The lock anchor file (`service.lock`) is deliberately **never unlinked while
held**: on POSIX, unlinking a locked file lets another starter open and lock a
new inode, producing two owners. Its existence therefore carries no liveness
meaning. Liveness comes only from holding the `EXCLUSIVE` transaction, which the
kernel releases when the holder dies.

## Fail-closed conditions

The service refuses to start (it does not degrade to a pathname check or an
in-memory fallback) when:

- the platform has no proven mechanism (`ERR_BOARD_SERVICE_UNSUPPORTED_PLATFORM`);
- the lock database cannot use a rollback journal, for example a WAL or
  memory-backed database (`ERR_BOARD_SERVICE_LOCK_UNSUPPORTED_FILESYSTEM`);
- acquiring the transaction fails with anything other than `SQLITE_BUSY`
  (busy means "another live service owns it", any other error is a real fault);
- the profile writer evidence is unreadable, or the writer protocol requires a
  maintenance window that was not confirmed.

## What is proven where

| Claim                                                                          | Evidence                                                |
| ------------------------------------------------------------------------------ | ------------------------------------------------------- |
| Linux: exclusive lock, contention rejection, release on demand                 | Real lock file test in `board-service-platform.test.js` |
| Linux: `kill -9` releases the lock, residue is cleaned, effects stay `unknown` | `board-service.test.js` crash test (real `SIGKILL`)     |
| Concurrency: 16 simultaneous starters yield exactly one service                | `board-service.test.js` start-storm test                |
| Idle exit and clean re-acquisition                                             | `board-service.test.js` idle test                       |
| Windows: `LockFileEx` is the reported mechanism and release rolls back         | Simulated-platform test with a fake database            |
| macOS: `fcntl` is the reported mechanism                                       | Same table/assertion as Windows                         |

**Not locally proven:** real Darwin and Windows runs. The simulated tests prove
the mapping and fail-closed branches, not OS behaviour. The three-OS CI gate must
exercise the real paths before any cross-platform support claim.

## Unsupported filesystems

Advisory locks are only as good as the filesystem. Network filesystems with
broken or emulated `fcntl`/`LockFileEx` semantics (some SMB/NFS/FUSE mounts,
certain container overlay configurations) are **not supported** for the profile
directory. The service does not detect them by name and must not claim to; an
operator pointing `PI_CODING_AGENT_DIR` / `DSH_HOME` at such a mount is outside
the proven envelope. Keeping the profile on a local filesystem is a documented
requirement, not a guess the code makes.
