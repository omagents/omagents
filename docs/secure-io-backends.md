# Secure I/O backend primitives: macOS and Windows equivalence research

**Status:** research plus a non-enabling experimental prototype. Linux `/proc/self/fd` is the only enabled backend. macOS (`darwin`) and Windows (`win32`) remain `unsupported`; neither has been runtime-verified on its real operating system. The research on this page is not capability evidence.

**Research date:** 2026-12-21. The available execution host is Linux. Apple and Microsoft documentation establishes that candidate primitives exist, not that OmAgents' security properties hold for a particular implementation, filesystem, or race interleaving.

## 1. The equivalence target

`packages/core/src/secure-io.js` defines the operating-system boundary. Authorization, public error mapping, content hashing, and stale-result settlement remain in its consumers. A backend must provide the existing operations without moving secure lookup back into pathname-only consumer code:

- `openDirectory`, `readDescriptorLink`, `childPath`, `lstatBeneath`, and `openBeneath` support descriptor-bound LSP reads and mutations;
- `openPinnedDirectory` and `openPinnedFile` support research reads for which every ancestor, including ancestors of the allowed root, is pinned;
- `supported` and `pinnedReadsSupported` must be derived from real runtime evidence, never from a platform name, environment variable, or caller assertion alone.

The Linux implementation uses two related but distinct patterns:

1. For an authorized LSP file, it opens the authorized parent, reads `/proc/self/fd/<parent-fd>` to verify the opened parent pathname, performs descriptor-relative `lstat` and `open(...|O_NOFOLLOW)` operations, and compares `st_dev`/`st_ino` before and after the final open. Bytes are read only from the opened file descriptor.
2. For a pinned research read, it opens `/` and then opens every component beneath the preceding descriptor through `/proc/self/fd/<fd>/<component>` with `O_DIRECTORY|O_NOFOLLOW`. The final file is opened beneath the pinned parent with `O_NOFOLLOW`, checked as a regular file, and read from that descriptor.

The LSP engine then reauthorizes and reopens the original model-requested path at settlement. It compares both content hash and identity and returns `stale_document` when either changes. A backend that safely opens a file but cannot preserve this settlement behavior is not equivalent.

### Required common invariants

A candidate implementation must satisfy all of these, under adversarial interleaving rather than only sequential calls:

- Each relative lookup is anchored to an already-open directory object. Absolute child names, separators, `.`, `..`, device/namespace syntax, and alternate streams must not turn a one-component lookup into an unpinned lookup.
- Every ancestor is either pinned or the operation is explicitly limited to the narrower authorized-parent pattern and performs the same post-open parent verification as Linux.
- Symbolic links, junctions, and other redirection objects in scope are refused. A flag that affects only the final component is not enough for a multi-component path.
- The object inspected before the final open, the object actually opened, and the object observed after the open have the expected type and identity. Any missing, partial, or unsupported identity query fails closed.
- All bytes and metadata used for a result come from the verified descriptor/handle. Resolving that descriptor/handle to a string and reopening the string is a new, unsafe lookup.
- Rename, replacement, swap-and-restore, unlink, and stale-content tests must fail closed or continue to read the originally pinned object, according to the existing consumer contract. They must never read an unauthorized replacement.
- Settlement repeats authorization and detects content/identity changes. A successful initial read alone is not proof.

## 2. macOS primitive analysis

### `openat`: the ancestor anchor

Apple's `open(2)` manual documents `openat(fd, path, oflag, ...)`: when `path` is relative, resolution is relative to the directory associated with `fd`, not the process current working directory. `openat` appeared in OS X 10.10 [A1]. This is the candidate replacement for `/proc/self/fd/<fd>/<component>`.

A native shim would open `/` with `O_RDONLY|O_DIRECTORY|O_NOFOLLOW`, then call `openat` once per validated component, closing the preceding descriptor only after the next descriptor is held. Ancestors require `O_DIRECTORY`; the final regular-file candidate requires `O_NOFOLLOW` and a subsequent type check. The shim must reject absolute paths and anything other than one real component for each step. `AT_FDCWD` is not an acceptable substitute for a held directory descriptor.

This supplies the necessary *anchoring mechanism*. It does not by itself prove the complete chain: component validation, error mapping, close behavior, filesystem behavior, and adversarial tests remain implementation responsibilities.

### `O_NOFOLLOW`, `O_NOFOLLOW_ANY`, and `O_DIRECTORY`

Apple documents that `O_NOFOLLOW` fails when the target is a symbolic link (`ELOOP`), while `O_NOFOLLOW_ANY` fails if any component of the supplied path is a symbolic link. Darwin's `fcntl.h` defines both flags and `O_DIRECTORY` [A1][A2].

For a chain of one-component `openat` calls, `O_NOFOLLOW` on each call is the direct counterpart of the Linux final-component defense. `O_NOFOLLOW_ANY` may be defense in depth where available, but it is not a replacement for descriptor-relative opens: rejecting symbolic links does not itself keep a multi-component lookup beneath the original directory objects across rename/replacement races. Its deployment-target and filesystem behavior also need real tests.

`O_DIRECTORY` enforces the expected ancestor type at open time. A final file still needs `fstat` verification because the backend and consumers must reject non-regular objects explicitly.

### `fstatat` and `fstat`: link inspection and identity

The full backend also needs the equivalent of descriptor-relative `lstat`. Apple documents `fstatat(fd, path, buf, AT_SYMLINK_NOFOLLOW)`, including relative resolution against `fd` and returning information about a final symbolic link rather than its target [A3]. `fstat(fd, ...)` obtains information for the open descriptor.

The candidate final-open sequence is therefore:

1. `fstatat(parentFd, name, ..., AT_SYMLINK_NOFOLLOW)` and reject links/non-regular files;
2. `openat(parentFd, name, O_RDONLY|O_NOFOLLOW)`;
3. `fstat(fileFd, ...)` and compare `st_dev`/`st_ino` with the expected identity;
4. repeat the descriptor-relative `fstatat` and reject replacement;
5. read only from `fileFd`, with the existing before/after metadata checks.

The 64-bit inode ABI and filesystem-specific identity behavior must be covered. Documentation of `st_dev`/`st_ino` does not prove that every macOS filesystem provides stable identity over the required interval; unsupported or partial results must be rejected.

### `fcntl(F_GETPATH)`: supplementary handle-derived path evidence

Apple's `fcntl(2)` manual documents `F_GETPATH` as “get the path of the file descriptor”; current Darwin sources also document `F_GETPATH_NOFIRMLINK` for the non-firmlinked path [A4]. This is the candidate for `readDescriptorLink` and for comparing the opened parent with the authorized parent realpath.

`F_GETPATH` is not an ancestor-pinning primitive. It must never be used to reopen the returned pathname. The documentation does not, by itself, prove OmAgents' required behavior for renamed or unlinked descriptors, hard links, mount transitions, firmlinks, or every supported filesystem. A future implementation must define which of `F_GETPATH` and `F_GETPATH_NOFIRMLINK` matches its canonical authorization comparison and test those cases. Where the string comparison is not well-defined, it must return `unsupported`, not skip the check.

### Node integration boundary

Node's built-in `fs` API does not expose the required `openat`/`fstatat`/`F_GETPATH` contract. A real backend therefore needs a native shim or another independently reviewed system-call bridge with exact integer-width, descriptor-ownership, error, and cancellation semantics. Substituting Node pathname calls with `O_NOFOLLOW` would not provide ancestor pinning.

## 3. Windows primitive analysis

### `NtCreateFile` with `OBJECT_ATTRIBUTES.RootDirectory`: the ancestor anchor

Microsoft documents that a non-`NULL` `OBJECT_ATTRIBUTES.RootDirectory` is a directory handle and that `ObjectName` is then relative to that directory [W1][W2]. `NtCreateFile` can return a new handle from that relative lookup. This is the candidate replacement for the Linux descriptor-relative namespace.

A native backend would open a verified volume root, then perform one-component `NtCreateFile` calls with the preceding directory handle as `RootDirectory`. Ancestors require `FILE_DIRECTORY_FILE`; the final regular file requires `FILE_NON_DIRECTORY_FILE` and handle metadata checks. The wrapper must reject rooted names, path separators, `.`/`..`, NT/Win32 device namespace forms, and alternate-data-stream syntax in component names. Initial volume/root handling and any volume transition require an explicit, tested policy.

Win32 `CreateFile` plus a returned pathname is not an equivalent substitute: Node does not expose this NT handle-relative open contract.

### `OBJ_DONT_REPARSE` and `FILE_OPEN_REPARSE_POINT`

`OBJECT_ATTRIBUTES.Attributes` supports `OBJ_DONT_REPARSE`: Microsoft says no reparse points are followed and an encountered reparse causes `STATUS_REPARSE_POINT_ENCOUNTERED` [W2]. This is the strongest documented candidate for refusing symbolic links, junctions, and other reparse-based redirection at each relative open.

`NtCreateFile` also documents `FILE_OPEN_REPARSE_POINT`: normal reparse processing is suppressed and the reparse-point file itself is opened [W1]. That option can support an `lstat`-like inspection operation when combined with handle metadata queries, but **opening the reparse object is not the same as rejecting every reparse encounter**. The exact interaction of `OBJ_DONT_REPARSE`, `FILE_OPEN_REPARSE_POINT`, object type checks, and filesystem drivers must be tested; the flags must not be treated as interchangeable or assumed to compose safely.

A candidate inspection path can query `FileAttributeTagInfo` through `GetFileInformationByHandleEx`, which returns `FileAttributes` and `ReparseTag` [W3]. Any reparse attribute/tag policy must default to rejection. Allowlisting only selected tags would require separate security evidence and is outside the current prototype.

### Handle identity and same-handle reads

For NTFS, `GetFileInformationByHandle` returns `VolumeSerialNumber` and a 64-bit `FileIndex`, which Microsoft documents as identifying a file on a computer [W4]. The documentation also states important limits: file IDs are filesystem-specific, can be reused or change, the 64-bit form is not guaranteed unique on ReFS, and network queries can fail or return partial information. `GetFileInformationByHandleEx(FileIdInfo)` returns a volume serial number plus a 128-bit ID [W5][W6].

A future implementation should use the 128-bit form where supported and restrict any 64-bit fallback to a separately proven filesystem subset such as the tested NTFS scope. Identity, type, size, timestamp, and reparse queries must all fail closed on missing or partial data. The final open must repeat the Linux pattern of pre-open inspection, opened-handle identity comparison, and post-open replacement detection.

`ReadFile` (or an equivalent native read) must consume the verified handle itself. Share modes, delete/rename sharing, oplocks, and metadata timestamps need adversarial tests so that “cannot perform the safe check” becomes `unsupported`/I/O failure rather than a weaker check.

### `GetFinalPathNameByHandleW`: supplementary handle-derived path evidence

Microsoft documents `GetFinalPathNameByHandleW` as retrieving the final path for a file or directory handle [W7]. It offers normalized/opened-name and volume-format options. The documented SMB behavior is especially relevant: normalized-path queries may perform component queries and fail on permissions, and volume GUID paths are unavailable for network shares.

This function is the candidate counterpart of reading `/proc/self/fd/<fd>` for parent-path verification. It is not a handle-relative open and provides no safe way to perform the next lookup. Reopening its output would recreate the TOCTOU vulnerability. Canonical volume format, case behavior, renamed handles, long paths, local versus network namespaces, and filesystem driver behavior must be fixed and tested before it can replace the Linux comparison. Unsupported formats must fail closed.

### Node integration boundary

The required `RootDirectory` open, reparse policy, native identity queries, and same-handle reads are not exposed by Node's built-in `fs` API. A native implementation and its handle ownership/error boundary are required. A Win32 pathname emulation behind the same JavaScript interface would not be equivalent.

## 4. Equivalence assessment

“Conditional” below means the named operating-system mechanisms are plausible building blocks for an equivalent proof. It does **not** mean support exists. On this Linux host, no macOS or Windows row can be promoted to proven.

| Linux security property | macOS candidate and assessment | Windows candidate and assessment |
| --- | --- | --- |
| Real host capability gates Linux + `/proc/self/fd` + `O_NOFOLLOW`; simulated platforms cannot opt in. | Runtime probe of the actual native shim plus real-Darwin tests. **Conditional, unproven.** A platform string or successful import is insufficient. | Runtime probe of the actual native shim, supported filesystem scope, and real-Windows tests. **Conditional, unproven.** API presence alone is insufficient. |
| `openDirectory` verifies the opened authorized parent against `/proc/self/fd/<fd>`. | `open`/`openat` plus `F_GETPATH` and canonical comparison. **Conditional; rename, firmlink, and canonicalization behavior unproven.** | `NtCreateFile` plus `GetFinalPathNameByHandleW` and canonical comparison. **Conditional; namespace, SMB, and rename behavior unproven.** |
| `openPinnedDirectory` anchors every ancestor to the preceding open directory. | Root `open` followed by one-component `openat` calls. **Primitive-level equivalent design is possible; implementation and adversarial proof absent.** | Volume-root handle followed by one-component `NtCreateFile(RootDirectory=...)` calls. **Primitive-level equivalent design is possible; root/volume policy and adversarial proof absent.** |
| Every ancestor symlink is refused during pinned opens. | `O_NOFOLLOW` on each one-component ancestor open; optional `O_NOFOLLOW_ANY` defense in depth. **Conditional, unproven across APFS/firmlinks and supported versions.** | `OBJ_DONT_REPARSE` on every open, with fail-closed status handling. **Conditional, unproven across reparse types and filesystem drivers.** |
| Descriptor-relative `lstatBeneath` inspects the final link/object without following it. | `fstatat(..., AT_SYMLINK_NOFOLLOW)`. **Candidate is direct; no native implementation or real-host proof.** | `FILE_OPEN_REPARSE_POINT` inspection plus `FileAttributeTagInfo`/type metadata. **Candidate exists, but flag interactions and complete reparse semantics remain unproven.** |
| Final `openBeneath`/`openPinnedFile` does not follow a final symlink. | `openat(..., O_NOFOLLOW)` beneath the pinned parent. **Conditional, unproven.** | `NtCreateFile` beneath `RootDirectory` with `OBJ_DONT_REPARSE` and regular-file checks. **Conditional, unproven.** |
| Pre-open and opened-object identities are compared; post-open replacement is detected. | `fstatat` + `fstat` `st_dev`/`st_ino`, then repeat `fstatat`. **Plausible for a defined filesystem scope; identity stability and race tests absent.** | Handle ID queries before/after open, preferably `FileIdInfo` (volume + 128-bit ID), then repeat inspection. **Plausible for a defined scope; ReFS/FAT/network limits and replacement races require proof.** |
| Reads come only from the verified descriptor; metadata is rechecked around the read. | `read(fileFd)` + repeated `fstat`. **Equivalent consumer design is possible; native descriptor ownership and filesystem behavior unverified.** | `ReadFile`/native read on the verified handle + repeated metadata queries. **Equivalent consumer design is possible; handle ownership, sharing, and partial metadata behavior unverified.** |
| Ancestor swap-and-restore cannot redirect a pinned research read. | Held `openat` parent descriptors keep later lookup anchored. **Must be tested at each open boundary; F_GETPATH is not the defense.** | Held `RootDirectory` handles keep later lookup anchored. **Must be tested at each open boundary; GetFinalPathNameByHandle is not the defense.** |
| Final-handle replacement between inspection and open fails closed. | Compare `fstatat` and `fstat` identities and repeat inspection. **Possible in principle; no Darwin race run.** | Compare native handle IDs and repeat inspection. **Possible in principle for supported IDs; no Windows race run.** |
| Settlement reauthorizes/reopens and compares SHA-256 plus identity, yielding `stale_document` on change. | The existing engine can remain unchanged once its backend contract is genuinely equivalent. **Platform-neutral algorithm, but end-to-end Darwin settlement is unproven.** | The same. **Platform-neutral algorithm, but end-to-end Windows settlement and filesystem identity semantics are unproven.** |
| No secure primitive means `unsupported`; no pathname fallback or self-attestation. | The current experimental placeholder implements this negatively. **Proven on Linux by simulated-platform contract tests only, not by a Darwin run.** | The current experimental placeholder implements this negatively. **Proven on Linux by simulated-platform contract tests only, not by a Windows run.** |

### Overall conclusion

- **macOS:** the required primitive categories exist: `openat` for anchoring, `O_NOFOLLOW`/`O_DIRECTORY` for open constraints, `fstatat`/`fstat` for inspection and identity, and `F_GETPATH` for supplementary path evidence. An equivalent proof is technically plausible for an explicitly bounded filesystem/version scope. No such proof has been produced.
- **Windows:** `NtCreateFile` + `RootDirectory` + `OBJ_DONT_REPARSE`, native identity/type queries, same-handle reads, and `GetFinalPathNameByHandleW` cover the required categories. An equivalent proof is also technically plausible for a bounded scope, but Windows has additional unresolved reparse, namespace, sharing, filesystem-ID, and SMB behavior. `GetFinalPathNameByHandleW` alone is not close to equivalence.
- **This host:** Linux tests can prove only the Linux implementation and the negative simulated-platform contract. They cannot execute Darwin or NT system calls, validate native ABI/handle ownership, or establish non-Linux race behavior. Both real backends therefore remain unsupported.

## 5. Required real-host evidence before enablement

Documentation review is only the design phase. A future enablement change must run the complete existing secure-I/O suite plus native adversarial tests on the actual target OS and declare the exact supported OS/filesystem scope.

### macOS gate

- Exercise final symlinks and a symlink at every ancestor, including swap-and-restore between parent open, inspection, final open, and settlement.
- Replace the final object between `fstatat` and `openat`, after open, during read, and during settlement; verify identity mismatch or original-descriptor bytes as appropriate.
- Pin all ancestors for research reads and demonstrate that renaming/repointing the authorized root cannot redirect the read.
- Test `F_GETPATH`/chosen firmlink behavior after rename and unlink, on APFS and any other proposed filesystem; reject undefined path evidence.
- Test regular files, directories, special files, hard links, mount boundaries, case/Unicode normalization, descriptor closure, bounded reads, and native error mapping.
- Run the LSP stale-hash settlement test and all fail-closed tests on Darwin itself.

### Windows gate

- Exercise symbolic links, junctions, mount points, and every other reparse type in the declared scope at every ancestor and at the final component.
- Replace parent and final objects between inspection/open/read/settlement, including delete-sharing and swap-and-restore cases; prove the same handle supplies the bytes.
- Verify `OBJ_DONT_REPARSE` and `FILE_OPEN_REPARSE_POINT` behavior independently; do not infer one flag's semantics from the other.
- Test NTFS first if that is the intended initial scope. Separately prove or reject ReFS, FAT/exFAT, SMB/UNC, and cloud-backed reparse files; no cross-filesystem generalization is allowed.
- Test volume GUID/DOS/NT path forms, case sensitivity, 8.3 aliases, long paths, trailing syntax, reserved/device names, and alternate data streams. Reject any component that escapes the one-name contract.
- Verify 64-/128-bit identity selection, partial query failures, handle closure, native NTSTATUS/Win32 error mapping, and bounded reads.
- Run the LSP stale-hash settlement test and all fail-closed tests on Windows itself.

Passing these tests would justify a separate enablement review, not automatic enablement. Any unsupported case remains `unsupported`.

## 6. Current non-enabling prototype contract

`createSecureIoBackend()` now routes `darwin` and `win32` selections to an **experimental unsupported placeholder**. It is deliberately not a native implementation:

- the returned frozen object has `experimental: true`, `supported: false`, and `pinnedReadsSupported: false`;
- all five synchronous operations and both asynchronous operations throw/reject `SecureIoError` with `code: ERR_SECURE_IO_UNSUPPORTED`, the requested platform, and the operation name;
- valid temporary directories, files, and real directory descriptors are used in the contract test so a pathname/descriptor fallback cannot accidentally pass;
- `openAuthorizedFile` and `readPinnedFile` continue to surface their existing consumer-specific unsupported errors;
- selecting `platform: "linux"` on a simulated non-Linux host does not enable Linux or change the negative result;
- the real Linux backend and its `/proc/self/fd` operations are unchanged and have no experimental marker.

The marker is a maintenance/research label, not an attestation. There is no option, environment variable, native stub, or capability flag that enables the placeholder.

## 7. Sources

Apple Darwin sources (candidate semantics; not runtime proof):

- **[A1]** [`open(2)` / `openat(2)`](https://github.com/apple/darwin-xnu/blob/master/bsd/man/man2/open.2): descriptor-relative lookup, `O_NOFOLLOW`, `O_NOFOLLOW_ANY`, errors, and OS X 10.10 introduction.
- **[A2]** [`bsd/sys/fcntl.h`](https://github.com/apple/darwin-xnu/blob/master/bsd/sys/fcntl.h): Darwin definitions for `O_DIRECTORY`, `O_NOFOLLOW`, `O_NOFOLLOW_ANY`, `O_CLOEXEC`, and `AT_SYMLINK_NOFOLLOW`.
- **[A3]** [`stat(2)` / `fstatat(2)`](https://github.com/apple/darwin-xnu/blob/master/bsd/man/man2/stat.2): relative metadata lookup, no-follow inspection, `fstat`, and `st_dev`/`st_ino` structures.
- **[A4]** [`fcntl(2)`](https://github.com/apple/darwin-xnu/blob/master/bsd/man/man2/fcntl.2): `F_GETPATH` and `F_GETPATH_NOFIRMLINK` descriptor-path queries.

Microsoft Learn (candidate semantics and documented filesystem limits; not runtime proof):

- **[W1]** [`NtCreateFile`](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntcreatefile): `RootDirectory`, directory/non-directory open options, sharing, and `FILE_OPEN_REPARSE_POINT`.
- **[W2]** [`OBJECT_ATTRIBUTES`](https://learn.microsoft.com/en-us/windows/win32/api/ntdef/ns-ntdef-_object_attributes): relative root handles and `OBJ_DONT_REPARSE` failure semantics.
- **[W3]** [`FILE_ATTRIBUTE_TAG_INFO`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_attribute_tag_info): handle-based file attributes and reparse tag.
- **[W4]** [`GetFileInformationByHandle`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfileinformationbyhandle) and [`BY_HANDLE_FILE_INFORMATION`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/ns-fileapi-by_handle_file_information): volume/file identity, network caveats, and 64-bit ID limitations.
- **[W5]** [`GetFileInformationByHandleEx`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-getfileinformationbyhandleex): `FileIdInfo`, `FileAttributeTagInfo`, and other handle query classes.
- **[W6]** [`FILE_ID_INFO`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_id_info): volume serial number plus 128-bit file ID.
- **[W7]** [`GetFinalPathNameByHandleW`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getfinalpathnamebyhandlew): final-path query, output formats, and SMB limitations.
- **[W8]** [Naming files, paths, and namespaces](https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file): component, namespace, reserved-name, long-path, and case considerations.
