# Secure I/O backend primitives: macOS and Windows research

**Status:** research only. Linux `/proc/self/fd` is the only enabled backend. macOS and Windows remain `unsupported`; neither platform has been runtime-verified for OmAgents' ancestor-pinning and replacement defenses.

The backend contract requires more than a safe-looking pathname check. Every ancestor open must stay anchored to an already-open directory, symbolic links or reparse points must be refused, the opened object must retain its expected identity, bytes must be read from that same descriptor or handle, and settlement must detect a changed content hash.

## macOS candidates

Darwin documents [`openat`](https://github.com/apple/darwin-xnu/blob/master/bsd/man/man2/open.2), introduced in OS X 10.10, plus `O_NOFOLLOW`, `O_NOFOLLOW_ANY`, and `O_DIRECTORY`. A possible backend would use a native shim to open the filesystem root and then every component with `openat` relative to the preceding directory descriptor. It would use `fstat` device/inode identity before and after the final open and read only from that descriptor. `fcntl(F_GETPATH)` can provide supplementary path evidence, but a returned pathname is not itself pinning proof.

Node's built-in `fs` API does not expose `openat`, so this cannot be implemented as a JavaScript-only flag substitution. Enabling it requires a real macOS implementation and adversarial runs covering symlinks, ancestor swap-and-restore, final-handle replacement, APFS/firmlink behavior, and stale-hash settlement. Those semantics cannot be proven on this Linux host, so no macOS capability is advertised.

## Windows candidates

Windows has no `/proc/self/fd` equivalent. A possible native backend would combine:

- directory-handle-relative `NtCreateFile` opens using `OBJECT_ATTRIBUTES.RootDirectory`, with reparse-point handling such as `OBJ_DONT_REPARSE` and `FILE_OPEN_REPARSE_POINT` evaluated and pinned down by tests;
- `GetFinalPathNameByHandleW` for final-path evidence and `GetFileInformationByHandle` volume/file identity checks; and
- reads exclusively from the verified handle.

Sources: [`NtCreateFile`](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntcreatefile), [`OBJECT_ATTRIBUTES`](https://learn.microsoft.com/en-us/windows/win32/api/ntdef/ns-ntdef-_object_attributes), and [`GetFinalPathNameByHandleW`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfinalpathnamebyhandlew).

`GetFinalPathNameByHandleW` alone is insufficient: resolving a handle to a pathname and reopening that pathname would reintroduce a TOCTOU race. Node does not expose the required NT handle-relative open contract. A Windows backend therefore needs a native implementation plus real Windows tests for symbolic links, junctions and other reparse points, parent/handle replacement, filesystem and SMB behavior, and stale-hash settlement. Documentation is not equivalent proof, and none of these backends is enabled here.

## Enablement gate

A future backend may become supported only after its runtime primitives and the complete adversarial suite pass on the actual platform. Platform names, environment variables, or caller-provided capability assertions are not proof. Until then, every operation fails closed with `unsupported`, with no pathname fallback.
