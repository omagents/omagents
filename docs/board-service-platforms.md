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

## Transport

The service listens on **loopback TCP only** (`127.0.0.1`) and publishes the
kernel-assigned port, service id, pid, and a 32-byte token in the profile's
`omagents/board-service/endpoint.json` (directory mode `0700`, file mode
`0600`, atomic replace). There is no Unix socket path and no Windows named pipe:
both behaved differently across hosts (path length, pipe-handle lifetime), while
a loopback listener has identical semantics on Linux, macOS, and Windows. Port
`0` also means two profiles cannot collide and a stale endpoint cannot hold a
live port.

A loopback listener is reachable by every local process regardless of the
endpoint directory mode, so the service checks the peer address before reading
any frame (`isBoardServiceLoopbackAddress`, accepting only `127.0.0.1`, `::1`,
and `::ffff:127.0.0.1`) and every request still carries the profile id and
token. The kernel lock, not the endpoint, remains the single-owner authority.
The trade-off is that an environment whose policy blocks loopback listeners
(for example a locked-down Windows firewall profile) cannot use the service and
degrades through the documented unavailable path instead of writing locally.

## Runtime

The service is a JavaScript entry and never reuses a host application executable
as if it were a runtime. `resolveBoardServiceRuntime()` selects, in order:
`OMAGENTS_NODE` when set to an existing binary, the current `node`/`bun`
executable when `process.execPath` is one, the embedded Bun runtime of a
compiled Bun host via `BUN_BE_BUN=1` (so a packaged Pi needs no separate Node.js
or Bun install), and finally `node`/`bun` on `PATH`. `BUN_BE_BUN` is injected
only for the service child when the embedded runtime is selected and is never
inherited from the parent environment. A host with no JavaScript runtime fails
the start with `ERR_BOARD_SERVICE_RUNTIME_UNAVAILABLE` instead of spawning a
decoy application.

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
  (any other error is a real fault). `SQLITE_BUSY` is retried with jittered
  backoff over a bounded budget because two cold starters racing on a fresh lock
  database can both see transient lock-upgrade contention; only a candidate
  that still sees busy after the budget reports `not_owner`. A candidate that
  exits cleanly without an endpoint triggers a bounded replacement spawn in the
  client, so a race cannot leave clients waiting for a phantom winner;
- the profile writer evidence is unreadable, or the writer protocol requires a
  maintenance window that was not confirmed.

## What is proven where

| Claim                                                                                                                | Evidence                                                                                                           |
| -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Linux: exclusive lock, contention rejection, release on demand                                                       | Real lock file test in `board-service-platform.test.js`                                                            |
| Concurrent cold starts always produce one owner (transient BUSY retried, bounded budget)                              | `board-service-lock-race.test.js` real two-process race over 12 fresh profiles; transient-busy unit tests in `board-service-platform.test.js` |
| Clean-exit candidate without a winner is replaced within the startup deadline                                        | `board-service.test.js` replacement-candidate test                                                                  |
| Linux: `kill -9` releases the lock, residue is cleaned, effects stay `unknown`                                       | `board-service.test.js` crash test (real `SIGKILL`)                                                                |
| Concurrency: 16 simultaneous starters yield exactly one service                                                      | `board-service.test.js` start-storm test                                                                           |
| Idle exit and clean re-acquisition                                                                                   | `board-service.test.js` idle test                                                                                  |
| Windows: `LockFileEx` is the reported mechanism and release rolls back                                               | Simulated-platform test with a fake database                                                                       |
| macOS: `fcntl` is the reported mechanism                                                                             | Same table/assertion as Windows                                                                                    |
| Runtime resolution: embedded Bun, Node/Bun executable, `OMAGENTS_NODE`, PATH fallback, typed missing-runtime failure | `board-service.test.js` resolver and captured-child-environment tests                                              |
| Packaged Bun host starts the real service with no external Node/Bun install                                          | Linux x64: packaged Pi 1.10.0 (Bun 1.4.4) started the service through `BUN_BE_BUN=1` and reported `board: durable` |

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
