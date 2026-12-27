# Pi Session and Workspace File History

- Status: approved (2026-12-26); two independent reviews completed and all verified findings are resolved below
- Date: 2026-12-26
- Scope: `@omagents/omagents-pi`, its human maintenance CLI, and Pi documentation
- Size: project; implement in independently verified stages, not as one hook patch

## 1. Intent

Pi already preserves conversation history as a tree. `/tree`, `/fork`, `/clone`,
and `/resume` change the active conversation, but they do not restore the files
that belonged to that conversation position. The model can therefore resume an
old conversation while seeing a newer, unrelated worktree.

OmAgents will add a Pi-only, opt-in file-history capability with one product
rule:

> A managed session transition restores the conversation position and its
> workspace file state together. OmAgents never exposes a files-only restore.

The supported transitions are `/tree`, `/fork`, `/clone`, and `/resume`.
`/new` establishes a fresh baseline at the current worktree state. There is no
`/rewind`, files-only tree option, conversation-only compatibility option, or
model-invocable restore tool.

Snapshot metadata follows Pi session lineage. Snapshot content lives in an
OmAgents-owned, per-worktree Git object database, never in the user's Git
repository. Retention is reachability-based: a snapshot needed by a retained
session is never deleted merely because it is old.

## 2. Decisions Already Made with the User

These are product decisions, not choices left to the builder:

1. Conversation and file state must move together.
2. `/tree` and `/fork` are both required; `/clone` uses the same Pi hook and is
   included.
3. `/resume` is also required because returning to the source session after a
   fork must restore that session's files.
4. Independent file restoration is forbidden because it can create the exact
   mismatch this feature is intended to remove.
5. Git is the snapshot engine, but snapshot objects and refs do not belong in
   the user's repository.
6. Session and snapshot retention must be lineage-aware; snapshots cannot have
   an independent age-only expiry while their sessions remain recoverable.
7. The store is logically session-scoped and physically shared per canonical
   Git worktree so forks deduplicate content.

The remaining rollout and implementation choices in this document are design
proposals by the author and require design approval before implementation.

## 3. Current Behavior and Prior Art

### 3.1 Verified Pi 1.11.0 surface

Pi sessions are append-only JSONL trees. Entries have `id` and `parentId`; the
current leaf selects the active branch. Relevant extension APIs are:

- `before_agent_start`, `turn_start`, `turn_end`, `agent_end`, `agent_settled`;
  in Pi 1.11, `before_agent_start` runs before the starting user message is
  constructed, and `turn_start` also runs before initial and queued user
  messages are emitted/persisted. The `context` transform runs after those
  `message_end` handlers and session appends complete, so it is the earliest
  reliable per-request binding point; `tool_call`/`turn_end` are fallbacks;
- `session_before_tree(targetId, oldLeafId, commonAncestorId, ...)` followed by
  `session_tree(newLeafId, oldLeafId, summaryEntry, ...)`;
- `session_before_fork(entryId, position)` for both fork and clone;
- `session_before_switch(reason, targetSessionFile)` for new and resume;
- `session_start(reason, previousSessionFile)` and `session_shutdown`;
- `ctx.sessionManager.getBranch/getEntry/getEntries/getLeafId/getSessionFile/
getSessionId/getHeader/getSessionDir`;
- `pi.appendEntry(customType, data)`, whose custom entries persist without
  entering LLM context but are real tree children and advance the current leaf;
- assistant `turn_end` occurs after the assistant and its tool-result children
  have been persisted. Native tree navigation to the assistant entry excludes
  those tool-result children, so an assistant entry's file state must mean
  **before that assistant's tools**, not after them;
- `SessionManager.branch()`/`resetLeaf()` changes only in-memory leaf state;
  reopening a JSONL selects its last non-header entry. Native CLI
  `--resume`/`--continue`/`--session`/`--fork` opens the target before
  extensions load and therefore bypasses the interactive before-hooks;
- a new session ID/path can exist with `flushed = false` and no JSONL on disk
  until the first user/assistant message. `pi.appendEntry()` alone does not
  materialize that file;
- `ctx.ui.confirm/select/notify`, `ctx.hasUI`, and `pi.exec(command, args,
{ cwd, timeout, signal, maxBuffer })`.

The before-tree/fork/switch hooks can cancel their native operation. Pi has no
after-failure hook and no transaction spanning a file restore and the native
session transition. `session_before_fork.skipConversationRestore` is only a
reserved type in Pi 1.11.0 and is not used by this design.

Pi saves sessions indefinitely unless started with `--no-session`. Compaction
adds a summary and does not remove original entries. Users delete sessions in
`/resume` with `Ctrl+D`; Pi uses a `trash` executable when available. Pi has no
session-retention setting and does not know how to delete OmAgents sidecars.

OmAgents background children run with `pi --mode json -p --no-session`; they do
not create Pi session JSONL files. The child role must not open a second
file-history runtime.

### 3.2 Prior art

- `@tduyng/pi-rewind` uses temporary-index Git snapshots and preserves the real
  HEAD/index/stash. Its production source is small, but it uses POSIX helpers,
  has no crash journal, and does not provide OmAgents' required diagnostics and
  fail-closed behavior.
- `pi-rewind-hook` demonstrates hidden session ledgers, `parentSession`
  lineage, entry bindings, and a reachability store ref. It also demonstrates
  the additional complexity introduced by retention and submodules.
- `pi-checkpoints` demonstrates content-addressed per-file blobs and branch
  undo/replay, but tracks only `edit`/`write`, not arbitrary shell writes.
- OpenCode uses a separate internal Git object database. Its open issue #36093
  documents why age-based Git pruning can delete objects still referenced by a
  resumable session, and proposes durable reachability roots before collection.
- omp provides the best maintenance UX: `omp gc` is a dry run by default,
  `--apply` performs maintenance, cold-session retention protects active and
  newest sessions, and unreferenced blobs are swept separately.
- Claude Code provides opt-out-style transcript retention through
  `cleanupPeriodDays` (default 30 days). This design does not copy its automatic
  deletion default.

References:

- <https://opencode.ai/docs/snapshots>
- <https://opencode.ai/docs/cli/commands>
- <https://github.com/anomalyco/opencode/issues/36093>
- <https://omp.sh/docs/sessions>
- <https://code.claude.com/docs/en/settings-reference>
- <https://pi.dev/packages/@tduyng/pi-rewind>
- <https://github.com/nicobailon/pi-rewind-hook>

## 4. Goals

1. Capture an exact, restorable worktree tree at every supported session
   boundary, including changes made by `bash`, MCP tools, and child processes,
   not only Pi's `edit` and `write` tools.
2. Make managed `/tree`, `/fork`, `/clone`, and `/resume` joint conversation and
   file transitions, with confirmation before destructive file replacement.
3. Preserve the source state before every transition so a failed or cancelled
   operation can be reconciled without inventing a user-facing files-only undo.
4. Keep all user Git refs, HEAD, branches, stash, real index, and user-owned Git
   object storage unchanged.
5. Deduplicate snapshots across sessions and forks and collect only objects
   unreachable from retained session state.
6. Provide a human-only, dry-run-first maintenance command for storage and
   optional old-session deletion.
7. Preserve startup silence, bounded diagnostics, prompt-cache placement,
   restricted process execution, package boundaries, and cross-platform gates.
8. Fail closed when an exact transition cannot be proven. Never report a
   conversation-only navigation as a successful joint restore.

## 5. Non-goals

- No OpenCode, Codex, or DSH file-history behavior in this project.
- No files-only restore, `/rewind`, model tool, automatic agent turn, or custom
  session-tree picker.
- No restoration of commits, branches, staging state, stash, databases,
  processes, network resources, external services, or files outside the active
  worktree.
- No secure-erasure claim. Deleting a session is not proof that exported data,
  terminal scrollback, provider logs, or every local object has been erased.
- No automatic background deletion of user sessions in the initial release.
- No migration or fabrication of historical file states for sessions created
  before this feature.
- No parallel writable worktrees for forks. A fork is a session lineage, not a
  second independent filesystem.
- No cross-worktree `/resume`, including Pi's continue-in-current-directory
  override for a session whose recorded cwd is unavailable. The initial
  journal and store protocol is deliberately single-worktree.
- No arbitrary tool-result or metadata-node restoration. Only canonical
  user/assistant boundaries and explicit current/alias records are restorable.
- No managed `/import` transition in the initial release: Pi emits its resume
  before-hook before creating the destination file, so exact target evidence is
  unavailable at that boundary.
- No branch-summary generation combined with a nonempty file restore in the
  initial release. Pi performs that LLM call after `session_before_tree` but
  before moving the leaf; only an equal-tree navigation may use summarization.
- No submodule or nested-repository restoration in the initial format. Such a
  workspace is explicitly unsupported rather than partially restored.
- No new runtime npm dependency and no import of Pi host packages.

## 6. Anti-goals and Failure Conditions

The feature fails its purpose if it does any of the following, even when its
happy-path tests pass:

- silently leaves the conversation at one position and managed files at
  another;
- deletes or overwrites an excluded path because it was absent from a snapshot;
- claims that a best-effort snapshot is a transaction or backup;
- prunes a snapshot still referenced by a retained session or fork;
- treats an unreadable/missing session file as proof that its snapshots are
  garbage;
- runs `git gc` against the user's repository;
- prints startup degradation to stderr or silently swallows a failed capture;
- allows an untrusted project file to authorize deletion or recovery;
- adds per-turn model messages that rewrite cached history prefixes.

## 7. Approaches

### A. Snapshot refs in the user's repository (rejected)

Temporary-index capture is simple and deduplicates with user history, but it
pollutes the user's object database and makes safe GC difficult. OmAgents would
need refs such as `refs/omagents/...` in every user repository and could not
safely reclaim objects without considering unrelated dangling user objects.
Rejected despite its use by several Pi extensions.

### B. Independent content-addressed file blobs per session (rejected)

This makes session deletion intuitive and works without Git, but duplicates
content across forks and requires new tree/diff/rename/delete formats. More
importantly, tool-call-only capture misses shell and MCP changes. A full
worktree scanner plus a second object database would reinvent Git poorly.

### C. Per-worktree private Git store plus session-native ledger (chosen)

Each canonical Git worktree gets one OmAgents-owned bare repository. Session
custom entries bind entry IDs to snapshot commit IDs. Git refs in the private
store are reachability pins, not a second ledger. The user's repository is
used only to discover tracked/untracked files and ignore rules.

This approach covers shell changes, deduplicates across forks, permits safe GC
wholly inside OmAgents' own repository, and keeps metadata on the session tree.
Its cost is a real storage/recovery subsystem rather than a small extension
hook. Stages in §17 keep that cost reviewable.

## 8. Definitions and Invariants

### 8.1 Managed and unsupported sessions

A **managed session** belongs to a supported canonical Git worktree, has the
feature explicitly enabled, and has a valid private store. The child role is
never managed.

The first release is **opt-in** through `OMAGENTS_PI_FILE_HISTORY=1`. This is a
rollout choice: enabling it changes native navigation semantics and can reject
legacy transitions, so the upgrade must not surprise every existing Pi user.
When unset or disabled, Pi retains its native conversation-only behavior and
OmAgents captures nothing. A later default-on rollout requires a separate
migration decision.

A managed session created before the feature has no historical bindings. Its
current state may be baselined, but earlier entries remain unbound. Navigation
to an unbound target is rejected; current disk contents are never relabeled as
historical evidence.

Non-Git workspaces, Git worktrees containing submodule gitlinks in the capture
domain, unsupported store versions, and failed workspace identity checks are
unsupported. Native Pi behavior remains unchanged there, with an explicit
diagnostic; OmAgents makes no file-history claim for them.

### 8.2 Snapshot domain

A snapshot covers:

- every tracked file in the active worktree, including deletions and executable
  mode bits;
- untracked, non-ignored regular files and symlinks;
- untracked regular files up to 5 MiB each, with at most 10,000 untracked
  files. Exceeding either bound fails the entire capture closed; no subset is
  silently selected in filesystem traversal order.

It excludes Git-ignored content, `.git`, empty directories, oversized
untracked files, sockets/devices/FIFOs, nested repositories, and anything
outside the canonical worktree. It also excludes every identified Pi session
directory/session JSONL and the OmAgents file-history store when any of them is
located inside the worktree. These host-owned files are conversation and
snapshot state, not restorable workspace content; capturing them would make
ledger appends self-invalidate snapshots and could overwrite conversation
history during restore.

Exclusions are never deleted during restore. If an excluded path collides with
a path that must be written or deleted to reach the target tree, the transition
fails instead of overwriting it.

Snapshot objects may contain source code, credentials, and other sensitive file
content in plaintext Git objects. The store inherits the private Pi config
location, is created with user-only permissions where POSIX modes apply, and
is documented as sensitive local data. It is not encrypted.

### 8.3 Core invariants

1. **Pin before publish:** snapshot objects and a private reachability ref must
   exist before a session custom entry may name the snapshot commit.
2. **No nearest-point guessing:** only an entry with an exact binding, or an
   explicitly recorded alias, is restorable.
3. **Capture before mutation:** the first tool call of a run waits for the
   pre-run capture. If it fails, every tool in that run is blocked with a
   visible reason; the assistant may answer without tools.
4. **Current state before departure:** leaving a managed branch/session first
   captures the current worktree, including user edits made after the last
   agent turn. Failure cancels the departure.
5. **Restore all or cancel:** external edits inside the snapshot domain are
   never skipped. They are listed and overwritten only after confirmation;
   without UI confirmation the transition cancels.
6. **Excluded means untouched:** restore never deletes a path merely because it
   is absent from the target if that path was outside the capture domain.
7. **Journal before mutation:** a durable operation record and before/target
   pins exist before the first destructive restore syscall.
8. **Verify before success:** a fresh capture must equal the target tree before
   the native session transition is allowed to proceed.
9. **No durable session reference without a Git object:** a missing object is
   explicit unavailable evidence, never a successful no-op.
10. **GC requires a complete root inventory:** unreadable sessions,
    unrecognized ledger versions, active operations, unexplained refs, or
    uncertain lineage abort destructive collection.
11. **Conversation-position equality:** a user entry maps to its pre-prompt
    state; an assistant entry maps to its state before that assistant's first
    tool, never its post-tool state. Post-tool state belongs to an explicit
    `current` record anchored at the last visible conversation entry.
12. **Self-contained object closure:** every snapshot's commits, trees, and
    blobs must exist in `snapshot.git`; no alternate points at the user's
    object database.

## 9. Storage Layout and Formats

The existing `piConfigDir()` supplies `<config-dir>` (`PI_CODING_AGENT_DIR` or
`~/.pi/agent`). The store root is:

```text
<config-dir>/omagents/file-history/<workspace-id>/
├── workspace.json
├── activity.json                         # lastActiveSessionId/Commit evidence
├── snapshot.git/
│   ├── objects/
│   └── refs/omagents/
│       ├── bindings/<session-key>/<binding-id>
│       └── operations/<operation-id>/{before,target}
├── operations/
│   └── <operation-id>.json
├── sessions/
│   └── <session-key>.json
└── tmp/
```

`workspace-id` is SHA-256 over a versioned canonical-workspace identity, not a
raw path or cwd string. `workspace.json` is a small versioned identity record:

```json
{
  "schemaVersion": 1,
  "workspaceRoot": "/canonical/path/to/worktree",
  "storeId": "random-uuid",
  "createdAt": "2026-12-26T00:00:00.000Z"
}
```

Every open revalidates the canonical root and store identity. A moved worktree
gets a new store; old stores are never redirected automatically.

### 9.1 Private Git repository

`snapshot.git` is a bare repository owned only by OmAgents. Capture uses a
fresh temporary index and explicit process arguments/environment, never a
shell. The implementation may use `git -C`, `--git-dir`, `--work-tree`, and
`GIT_INDEX_FILE`, but it must not use POSIX `env`, `sh`, or platform-specific
path joining.

The user's real index is read only to discover tracked paths and modes,
deduplicating unmerged stages 1–3 by path and rejecting mode `160000` gitlinks.
Untracked/ignored discovery also runs read-only against the user repository so
`.git/info/exclude` and tracked-yet-ignored paths retain their native meaning.
The index is **not** copied as a sufficient snapshot: copied index OIDs do not
copy the underlying blobs into the private object database.

Capture builds a fresh temporary index from the worktree and forces every
included blob into `snapshot.git`, then writes the tree and commit and validates
the complete object closure. Regular-file bytes are hashed with raw
`hash-object --no-filters`; symlinks are read with `readlink` and stored as link
blobs. NUL-safe `update-index -z --index-info` supplies exact modes and paths.
Restore reads raw blobs without clean/smudge filters or EOL conversion. Neither
capture nor restore executes `.gitattributes` filters, LFS smudging, or
CRLF/LF conversion. No Git alternate may reference the user's object database.
The real index, HEAD, refs, and object directory are never modified. A later
optimization may avoid rehashing only after proving both content identity and
presence of the complete object closure in the private store.

The private repository config disables automatic GC (`gc.auto=0`,
`gc.autoDetach=false`) and enables object durability (`core.fsync=all`, with an
explicit capability-probed `core.fsyncObjectFiles=true` fallback). Directory
fsync remains best-effort on platforms that cannot fsync a directory handle.

Snapshot commits carry no prompt text or file contents in their message.
Identical trees may share one commit; multiple binding refs may pin that
commit. A `session-key` is lowercase SHA-256 hex over the raw Pi session ID; the raw ID
lives only inside the versioned registry JSON. Both ref paths and registry
filenames use this key, so IDs containing `..`, ending in `.lock`, or differing
only by case cannot create invalid refs or case-insensitive collisions.
Binding UUIDs are OmAgents-generated, so refs do not depend on a
not-yet-assigned Pi custom-entry ID and repeated bindings never overwrite one
another. Update-ref uses compare-and-swap so a racing writer cannot silently
replace another ref.

### 9.2 Session registry

`sessions/<session-key>.json` is OmAgents' discovery index, not a duplicate
ledger:

```json
{
  "schemaVersion": 1,
  "sessionId": "raw-pi-session-id",
  "sessionKey": "sha256-hex",
  "sessionFile": "/absolute/path/to/session.jsonl",
  "workspaceRoot": "/canonical/path/to/worktree",
  "lastSeenAt": "2026-12-26T00:00:00.000Z",
  "storeId": "random-uuid"
}
```

It lets maintenance find imported or custom-directory sessions. A row is
created or updated only after `sessionFile` actually exists on disk: after the
first conversation message flushes it, or when opening an already-persisted
session. Merely starting Pi, creating `/new`, or forking to root creates no
registry row or session-scoped binding ref. This prevents empty sessions from
becoming permanent GC blockers.

A missing registered file is ambiguous (deleted, moved, or temporarily
unavailable), not automatic evidence of garbage. Writes use staged files,
fsync, Core's bounded atomic replacement, and best-effort directory fsync.

### 9.3 Hidden session ledger and effective targets

`pi.appendEntry()` appends versioned custom entries. Proposed custom types are
`omagents-file-history-turn`, `omagents-file-history-state`, and
`omagents-file-history-transition`. Each contains independently addressable
binding records:

```json
{
  "schemaVersion": 1,
  "storeId": "random-uuid",
  "workspaceId": "sha256-hex",
  "records": [
    {
      "bindingId": "random-uuid",
      "anchorId": "pi-entry-id-or-null",
      "snapshot": "commit-sha",
      "kind": "pre-prompt | pre-tools | current | alias"
    }
  ]
}
```

`bindingId`, not the Pi custom-entry ID, names the private ref and is generated
before the ref and custom entry are published. `anchorId: null` represents the
pre-conversation root baseline. The actual parent of a first user message may
instead be a `model_change`, `thinking_level_change`, or `system` setup entry;
that setup-only leaf and `null` map to the same root baseline. No rule assumes
`firstUserEntry.parentId === null`. If appending at `null` creates another root,
resolvers treat it as the same pre-conversation position rather than assigning
a different file state.

Resolution is kind-specific and deterministic:

- `pre-prompt` records are immutable and bind a real user entry to the state
  immediately before its assistant run.
- `pre-tools` records are immutable and bind an assistant entry to the state
  before that assistant's first tool call.
- `current` records bind the effective conversation leaf (which may be a final
  tool result or `bashExecution`) to the latest post-run/departure state. They
  never overwrite canonical `pre-prompt` or `pre-tools` records. For the same
  anchor, the latest `current` record in branch order wins when resolving the
  current position or a later departure from that position. Eligibility is
  structural, never based on a `/tree` filter: the target must have no
  conversation descendants on that branch, and an assistant with tool calls
  cannot use a post-tool `current` when selecting it drops its tool-result
  children.
- `alias` records bind compaction, branch-summary, transition, and root custom
  entries to an exact existing state.

OmAgents custom entries advance Pi's leaf, so a **metadata leaf is not treated
as a new conversation instant**. Resuming or cloning at it uses the latest
`current` record at or before that leaf. Selecting a metadata entry in `/tree`
uses its own `current`/`alias` record, or resolves its anchor without inventing
a new snapshot. A root transition appends a `current`/`alias` record with
`anchorId: null`, making a later root resume explicit.

The ledger is authoritative for entry-to-commit mapping; refs are GC roots.
An intermediate tool-result without a `current` record, an unbound legacy
entry, or an unknown payload version is not restorable.

### 9.4 Review resolution: binding conflicts

Repeated departures do not mutate historical user/assistant meanings. They add
new `current` bindings with fresh UUIDs and refs. Canonical tree/fork targets
use `pre-prompt`/`pre-tools`; a structurally leaf/current position may prefer
the latest `current`; explicit metadata targets use their own
`current`/`alias`. A tool-less assistant with no conversation descendants may
therefore use departure `current`, while an assistant with tool calls always
uses `pre-tools` even when Pi's `no-tools` filter makes it appear to be the
last visible row. This removes the otherwise ambiguous case where one Pi entry
could name several incompatible “exact” states.

## 10. Capture Lifecycle

### 10.1 Session initialization

On `session_start`, the adapter:

1. ignores child-role and disabled sessions;
2. resolves and canonicalizes the session cwd and Git worktree independently;
3. rejects unsupported submodule/nested-repository cases;
4. opens or initializes the private store without starting long-lived children;
5. rebuilds immutable `pre-prompt`/`pre-tools` bindings from the **full session
   tree (`getEntries()`)**, because a ledger appended below an anchor is absent
   after branching away from that anchor; `current`/`alias` resolution remains
   scoped to active-branch order;
6. inspects any interrupted operation before admitting another transition;
7. records the session registry only once its JSONL exists, and reports
   diagnostics without stderr output.

No background Git scan runs merely because Pi started. Capture starts with the
first agent run or with a transition that needs a departure state.

### 10.1A Startup parity for CLI entry and fork

Interactive before-hooks cannot cover `--resume`, `--continue`, `--session`, or
`--fork`, because Pi opens those targets before loading extensions. The store
therefore maintains versioned `lastActiveSessionId`/`lastActiveCommit` metadata
on every managed departure and clean shutdown.

On `session_start(reason: "startup")` for an existing managed session:

- if the opened ID equals `lastActiveSessionId`, the current tree may be
  baselined as a fresh `current` record; edits made while Pi was closed are not
  overwritten;
- if the ID differs, the opened session's exact expected `current` commit is
  compared with a fresh capture. A difference requires the same explicit joint
  restore confirmation as interactive resume before tools are admitted;
- a CLI-created fork has a new ID. Resolve its copied target binding, materialize
  inherited refs from the parent's full tree, and perform the parity restore
  before accepting work;
- missing last-active evidence, an unbound expected position, an unreadable
  target, or an unavailable UI blocks tools with a mismatch diagnostic rather
  than silently running old conversation against newer files.

An interactive `/import` is rejected when its `targetSessionFile` does not yet
exist. A startup-opened imported file is handled by the same persisted-session
registry and parity rules.

### 10.2 Per-user baseline

`before_agent_start` records a cursor before the run and starts an optimistic,
single-flight capture. `turn_start` may start or continue capture for queued
steering/follow-up turns, but **neither event reads the new user leaf**: Pi
emits both before those messages are emitted and appended.

The `context` transform is the authoritative binding point. It runs after
`message_end` persistence, so the adapter scans active-branch entries appended
after the cursor and binds each new real `user` entry (and the run-starting
`custom_message` where applicable) to its exact pre-request tree. The scan does
not assume the current leaf is the user entry: system patches, next-turn
messages, and `before_agent_start` custom messages may follow it. `tool_call`
and `turn_end` repeat the same cursor-based resolution as fallbacks. Prompt
text is never used as identity.

An optimistic capture is reused only if its complete tree still matches;
otherwise capture is repeated. The first `tool_call` awaits the latest required
capture. This includes apparently read-only and MCP tools because their
mutation semantics are not a reliable security boundary. The wait is normally
hidden behind the model's first response. A capture failure blocks every tool
in that run, records `ERR_PI_FILE_HISTORY_CAPTURE`, and tells the user to retry
after repairing the store.

### 10.3 Assistant, post-run, and departure boundaries

An assistant tree entry excludes its tool-result children. Its snapshot must
therefore describe the instant **after the assistant message but before its
first tool execution**:

- for an assistant with tools, capture at the first `tool_call` of that
  assistant turn, after its message entry is persisted and before executing the
  tool, and bind that assistant entry as `pre-tools`;
- whenever `turn_end` finds `messageEntryId` still unbound, capture and bind it
  as `pre-tools`. This covers assistants without tools and assistants whose
  calls all failed argument validation, named unknown tools, or were rejected
  because of `stopReason: "length"` without a `tool_call` event;
- after the assistant's tool batch, capture once more and write a `current`
  record anchored at the last visible entry, using `messageEntryId` and
  `toolResultEntryIds` rather than guessing from text. This post-tool state is
  never bound backwards to the assistant entry.

Thus capture is per user/assistant boundary, not per tool. Intermediate
tool-result nodes remain unavailable unless an exact `current` record exists.

At `agent_end`, flush pending bindings with `pi.appendEntry()`. Do not wait for
`agent_settled` to make objects durable. Immutable binding lookup nevertheless
uses the full tree because this custom entry is below its anchors and can leave
the active branch. Departure capture at tree/fork/switch time adds a fresh
`current` record for the effective visible leaf, including manual edits and
completed background-child changes.

On `session_compact`, capture the actual current tree and append a `current`
record anchored to `compactionEntry.id`. Compaction itself does not mutate
files, so the same rule serves manual and automatic compaction; unchanged trees
reuse the existing commit. This makes the compaction leaf resumable, cloneable,
and tree-restorable without inventing an alias to an older state.

If any capture fails, earlier exact snapshots remain valid but the affected
boundary is unavailable for restore. The failure is visible in diagnostics;
it is not silently replaced with the next snapshot.

## 11. Joint Transition Protocol

### 11.1 Shared plan

Every tree/fork/clone/resume transition constructs a plan:

```json
{
  "schemaVersion": 1,
  "operationId": "uuid",
  "kind": "tree | fork | clone | resume",
  "sourceSessionId": "uuid",
  "sourceLeafId": "pi-entry-id",
  "targetSessionId": "uuid-or-null-before-fork-creation",
  "targetSessionFile": "path-or-null-before-fork-creation",
  "targetEntryId": "pi-entry-id",
  "expectedParentSessionFile": "/source/session.jsonl",
  "expectedTargetLeafId": "pi-effective-navigation-leaf-or-null",
  "beforeCommit": "commit-sha",
  "targetCommit": "commit-sha",
  "expectedCurrentTree": "tree-sha",
  "writes": ["repo-relative-path"],
  "deletes": ["repo-relative-path"],
  "externalEdits": ["repo-relative-path"],
  "phase": "planned"
}
```

Paths and displayed lists are bounded, but the durable plan retains the full
operation identity and hashes. If the full change set exceeds the durable plan
budget, store a Git diff manifest object and its hash rather than truncating
the operation itself.

Planning first proves that source and target resolve to the same canonical
worktree and store. A cross-worktree resume, a missing recorded cwd, Pi's
continue-in-current-directory override, or `/import` with a destination that
does not exist yet is rejected before capture or file mutation. Supporting
cross-worktree resume later would require a separately designed dual-store
pinning, locking, and recovery protocol.

For fork/clone, `targetSessionId` and `targetSessionFile` are legitimately
`null` in the prepared journal because Pi has not called
`createBranchedSession()` yet. The journal instead carries
`expectedParentSessionFile`, the selected source entry, and
`expectedTargetLeafId`. `expectedTargetLeafId` follows Pi's
`resolveTreeNavigationTarget`: a user/custom-message target uses its parent;
other targets use their own ID.

Planning then captures `beforeCommit`, resolves `targetCommit`, computes a
NUL-safe Git diff, and compares current state with the last settled baseline to
label possible external edits. There is no option to skip those edits:
overwriting them requires explicit confirmation.

If the target tree equals the current tree, no file mutation or extra file
confirmation is needed and native navigation may proceed. Otherwise the TUI
shows one bounded confirmation with write/delete counts and sample paths. Escape,
no UI, a changed fingerprint, or any uncertainty cancels the transition.

### 11.2 Restore and journal

The restore executor:

1. acquires the per-worktree transition tenure with Core's atomic
   `acquireProfileOwnership()` primitive. Any existing tenure, live or
   unreadable, cancels the operation; no pathname/PID-only check is treated as
   kernel liveness. The tenure covers journal writes, apply, verification, and
   readback;
2. pins before/target commits under the operation ID and writes the durable
   `prepared` journal;
3. recaptures the worktree and requires `expectedCurrentTree` to match;
4. validates every path component with `lstat`, refusing directory-symlink
   traversal outside the canonical root;
5. performs all planned deletions and empty-directory cleanup **before any
   writes**, so case-only renames and file↔directory replacement cannot delete
   the target or fail on `EEXIST`/`ENOTDIR`;
6. writes raw target blobs without filters, preserves identical files and their
   mtimes, and never follows a final-component or ancestor symlink during
   ordinary file writes;
7. recaptures and requires exact target-tree equality;
8. records `files-restored`, releases the tenure only after readback, and
   releases control to the native Pi transition.

A failed apply attempts rollback only for the plan's writes/deletes, and only
for paths whose current bytes still equal the applied target bytes. An external
edit to any other path is untouched; a differing planned path is preserved as
conflict evidence. The executor then recaptures and compares against
`beforeCommit`. Any remaining mismatch is `recovery_required`, never a
successful rollback claim. No journal or tenure is deleted merely because a
process disappeared.

### 11.3 Native transition completion and compensation

After files are restored, the before-hook allows Pi to continue:

- `session_tree` binds the new leaf or `summaryEntry` to the target snapshot and
  finalizes the journal;
- `session_shutdown(reason: "fork", targetSessionFile)` runs after Pi created
  the child path, so it durably writes the new child path/ID into the journal
  before old-runtime teardown. A crash before this event but after child
  creation is matched by `header.parentSession`, expected target leaf, and a
  bounded creation-time window; no unrelated new session is adopted;
- `session_start(reason: "fork")` validates `previousSessionFile`, parses the
  parent's **full tree**, collects every immutable binding for entry IDs copied
  into the child, pins child refs, and appends one materialized inherited-
  bindings custom entry so the child remains self-contained after parent branch
  pruning. An unmaterialized root fork finalizes parity without creating a
  child registry row/ref until its JSONL actually flushes;
- `session_start(reason: "resume")` finalizes the resume handoff.

`recovery accept` is forbidden for a fork/clone journal whose child JSONL does
not exist; the only safe operator resolution is `rollback`. A root fork whose
child has not flushed yet is finalized only by exact root-tree parity and
creates no dangling registry state.

Pi can still cancel or fail after the before-hook, and Pi 1.x emits no matching
failure event. Therefore strict atomicity is impossible. Reconciliation runs at
the entry of `session_start`, `session_before_tree`,
`session_before_fork`, `session_before_switch`, `input`,
`before_agent_start`, `context`, and `tool_call`, not only after a completed
navigation:

- if the intended target is active, finish its handoff and mark it completed;
- if the source session/leaf is active and a fresh capture still exactly equals
  the restored target tree, no later edit has occurred: restore and verify the
  source `beforeCommit`, then mark the transition cancelled;
- if the current tree differs from that restored target, a later user/external
  edit may exist. Never overwrite it automatically. Preserve both pins and
  enter `recovery_required`;
- if neither conversation position is provable, preserve both pins and require
  operator recovery.

While a journal is unresolved, every model tool call and further managed
transition is blocked with a recovery diagnostic; the assistant may respond
without tools. This prevents new agent work from being built on a known split
state. A cancelled native transition with no subsequent Pi event cannot be
repaired immediately by the public API, so the limitation is surfaced on the
next event/restart rather than hidden by a timer or fabricated completion.

This provides durable eventual reconciliation, not a claim of instantaneous
atomicity. The UI says “restore and navigation completed” only after the native
completion event. A crash window is surfaced through diagnostics on restart.

### 11.4 Operation-specific target resolution

- **Tree:** user entries use immutable `pre-prompt`; assistant entries use
  immutable `pre-tools`; the last visible entry may use a newer `current` when
  returning to a departed position; compaction/branch-summary/metadata entries
  require an exact `current`/`alias`; a first-prompt target uses the root
  binding with `anchorId: null`.
- **Fork (`position: "before"`):** use the selected user prompt's `pre-prompt`
  snapshot, matching the history Pi will copy and the prompt restored to the
  editor.
- **Clone/fork (`position: "at"`):** use the same kind-specific resolution as
  tree. At a current/metadata leaf, prefer the latest `current`; at an
  intermediate tool result without one, reject.
- **Resume:** read the target session header and effective current position,
  require the same canonical worktree, and use the latest exact `current` or
  explicit root alias. Legacy positions without one are rejected.
- **New:** capture the source departure state but do not restore files. The new
  session starts with the current tree as its baseline.

`session_before_fork` and `session_before_switch` use `ctx.isIdle()` plus
extension-tracked activity to reject a switch that would abort active work.
Inside `session_before_tree`, Pi has already installed its branch-summary abort
controller, so `ctx.isIdle()` is always false and must not be called as the
gate. Tree admission instead relies on Pi's own pre-check (streaming,
preflighting, and compaction are rejected before that controller is installed)
plus OmAgents' tracked agent run, `user_bash`, restore, and Board-job activity.

When `preparation.userWantsSummary` is true and the file diff is nonempty, the
before-hook rejects navigation and asks the user to select **No summary**. Pi's
summary LLM call happens after this hook and before leaf movement, so allowing
it would create an avoidable multi-second split window. Equal-tree navigation
may summarize normally.

No transition is allowed while the current parent has running/cancelling
OmAgents Board jobs in the same worktree. The user must join or cancel them
first. This prevents a background child from recreating changes immediately
after a restore. Other processes and external editors are handled by the
fingerprint check; simultaneous managed writers in one worktree are not claimed
to be isolated.

`user_bash` (`!`/`!!`) is blocked while a transition or recovery is unresolved
and marks extension activity while it runs. `bashExecution` entries have no
canonical pre/post-bash binding and are not ordinary historical restore
targets; only an exact leaf-level `current`/departure record can make one
current/resumable. An intermediate bash entry without that record is rejected.

## 12. UI, Headless Behavior, and Model Context

The native Pi pickers remain unchanged. OmAgents adds only a confirmation when
files differ:

```text
Restore conversation and files?
Session: before “Add workspace snapshots”
Files: 6 to write, 2 to delete
  ~ src/extension.js
  - scratch/output.txt
  … 5 more
2 paths changed outside the last agent run and will be overwritten.
The current state is saved for recovery.
[ Yes, restore both ]   [ Cancel ]
```

There is no “files only” or “conversation only” choice. File restore failure
cancels before the native transition whenever the before-hook is still active.

Non-TUI/RPC operation follows the same rule: a nonempty restore without a
verifiable confirmation cancels; an already-equal tree needs no prompt. There
is no automatic newest-snapshot fallback.

Successful transitions use `ctx.ui.notify` only. OmAgents does not append a
model-visible restoration message and never triggers an agent turn. Ledger
custom entries do not enter LLM context. Existing Board-note and system-prompt
placement remain byte-for-byte governed by their current tests.

Degradations use a new `file-history` diagnostics capability and the existing
footer/`/ps`/doctor channel. Proposed codes include:

- `ERR_PI_FILE_HISTORY_UNSUPPORTED`;
- `ERR_PI_FILE_HISTORY_CAPTURE`;
- `ERR_PI_FILE_HISTORY_TARGET_UNAVAILABLE`;
- `ERR_PI_FILE_HISTORY_RESTORE`;
- `ERR_PI_FILE_HISTORY_RECOVERY_REQUIRED`;
- `ERR_PI_FILE_HISTORY_GC`.

## 13. Retention and Human Maintenance

### 13.1 No automatic session deletion in the initial release

The extension never deletes session JSONL files at startup or after a timer.
Users can continue to delete sessions natively in Pi. A new human CLI,
`omagents-pi-history`, performs read-only inspection and explicitly approved
maintenance. It is not a model tool and is never invoked by skills.

```bash
omagents-pi-history status --workspace /path/to/worktree
omagents-pi-history gc --workspace /path/to/worktree
omagents-pi-history gc --workspace /path/to/worktree --apply --yes
omagents-pi-history gc --workspace /path/to/worktree \
  --delete-sessions --older-than-days 30 --apply --yes
omagents-pi-history forget <session-id> --workspace /path/to/worktree --yes
```

`status` and unqualified `gc` are dry runs. `--apply --yes` is the operator's
explicit attestation that every Pi process using the worktree has been stopped.
The CLI must state this requirement and must not infer a quiescent window from
a missing lock file. A model cannot supply that approval.

### 13.2 Snapshot-only GC

The collector:

1. validates the store and requires no active operation journals;
2. builds the inventory from every registry row, the native Pi session catalog
   for the worktree, every known custom session directory, and every reachable
   `parentSession` ancestor needed for inherited bindings;
3. collects snapshot hashes from valid custom entries and current transition
   records, including all copies of a session ID discovered in those catalogs;
4. pins that complete set before deleting anything;
5. treats unreadable files, missing-but-ambiguous registries, unknown schema
   versions, unexplained refs, crash-created unregistered forks, and active
   sessions as blockers, not garbage. Registry discovery alone is not a
   completeness proof;
6. removes only unreachable OmAgents refs after a 24-hour grace for recent
   orphaned captures;
7. runs Git GC only inside `snapshot.git` with `--prune=24.hours.ago`, a
   bounded timeout, and verified exit status. `gc.auto=0` prevents an
   incidental command from collecting outside this explicit protocol; the
   24-hour window protects a racing writer's not-yet-journaled loose objects.

Every managed binding is normally preceded by a registry write, and operation
journals cover the fork crash window. Nevertheless, manually copied session
JSONLs can share an ID and bindings, so destructive GC always scans the native
catalogs as well as the registry. An operator may supply additional session
roots for inspection; without a complete readable inventory nothing is
deleted.

An apparently orphaned binding ref is collectible only when its `session-key`
is present and cleanly parsed in that inventory (or explicitly forgotten/
deleted in the same plan), its `bindingId` is absent from every retained ledger
and active journal, and it exceeds the 24-hour grace. A ref under an
unaccounted `session-key`, every `refs/omagents/operations/*` ref, and every
ref outside `refs/omagents/` blocks collection. This distinguishes a crashed
capture before `pi.appendEntry()` from evidence belonging to an unscanned
custom session directory.

Native Pi `Ctrl+D` deletion has no OmAgents tombstone and may move the JSONL to
trash. A missing registered file is therefore ambiguous and its snapshots are
retained. After natively deleting a session, the operator may explicitly run
`omagents-pi-history forget <session-id> --yes`. This attests that the session
and any copies that should remain recoverable have been accounted for. The CLI
re-scans all known catalogs and retained descendants, reports the references
being released, and only then removes that registry identity's unshared pins.
Without this explicit attestation, native-deletion snapshots remain retained;
there is no unsafe inference from a missing file.

### 13.3 Optional old-session deletion

`--delete-sessions --older-than-days N` adds session deletion to the same plan.
The dry run lists candidates and their dependent forks. The newest session per
worktree, active sessions, named sessions, sessions with labels, and any lineage
required by a retained session are protected. N must be a positive safe
integer; zero never means “delete everything.”

Deletion is explicit and irreversible from the active session catalog. The CLI
recommends `/export` first and reports that exported copies and provider-side
history are outside its scope. After selected session files are deleted, the
same reachability pass releases only snapshots no longer needed by retained
sessions or forks.

An automated retention scheduler is deliberately left out of the initial
release. If added later, it must reuse this exact planner, protection rules,
and quiescent-window proof rather than introducing an independent age prune.

### 13.4 Recovery command

The same CLI exposes operator-only inspection and recovery:

```bash
omagents-pi-history recovery inspect --workspace /path/to/worktree
omagents-pi-history recovery rollback --workspace /path/to/worktree --yes
omagents-pi-history recovery accept --workspace /path/to/worktree --yes
```

Inspection is read-only. Accept/rollback require a stopped-workspace
attestation, verify the journal's before/target evidence, and never select a
“most likely” state automatically. A lost or unreadable journal blocks further
managed transitions rather than being deleted as stale.

Recovery resolves **both** sides of the split; it is not a back-door files-only
restore:

- `accept` designates the target session/position as the only valid final
  conversation state, verifies or restores `targetCommit`, and writes a
  recovery-resolution record;
- `rollback` designates the source session/position, verifies or restores
  `beforeCommit`, and writes the opposite resolution;
- before applying either, the CLI captures and pins the present tree as new
  recovery evidence and displays the diff. Late edits are never silently
  discarded;
- the CLI does not rewrite Pi's session JSONL or pretend to change a running
  Pi process.

Pi persists neither `branch()` nor `resetLeaf()`: reopening a JSONL selects its
last entry. Therefore an intra-session tree recovery cannot require the user to
open a non-leaf node while simultaneously blocking every tree transition.
Instead, for `sourceSessionId === targetSessionId`, the adapter permits exactly
one **recovery-completion `/tree`** to the designated entry:

1. match the requested entry and Pi's `resolveTreeNavigationTarget` result
   against `expectedTargetLeafId`, accepting a Pi-created branch-summary/label
   child where applicable;
2. require `summarize: false` and a fresh capture exactly equal to the
   CLI-restored/verified commit;
3. skip all file mutation and ordinary confirmation;
4. let Pi move the in-memory leaf, append the final transition ledger in
   `session_tree`, and close the journal.

Every other managed transition remains blocked until that completion occurs.
For fork/resume, the next `session_start` must instead match the designated
child/target session. A fork/clone with no child JSONL cannot be accepted and
must roll back. If the designated position cannot be proven, recovery remains
manual and blocked.

The transition tenure itself uses Core's operator recovery model: a crashed or
unreadable tenure is never stolen. `omagents-pi-history recovery` and
`gc --apply` first claim `<tenure>.recovery-claim` with an atomic `mkdir`, then
call Core's `recoverProfileOwnership()` under the operator's stopped-workspace
attestation. A live/raced claimant aborts recovery; an unreadable claim gets
the Core grace semantics, not automatic deletion.

## 14. Pi Adapter Structure

Keep the feature Pi-owned; do not add a speculative cross-host Core API.
Proposed internal modules:

- `packages/pi/src/file-history.js`: lifecycle controller and public (to the
  adapter) session interface;
- `packages/pi/src/file-history-git.js`: private Git store, capture, diff,
  restore, refs, and bounded direct-process wrappers;
- `packages/pi/src/file-history-process.js`: short-lived
  `node:child_process.spawn` execution with shell disabled, sanitized explicit
  environment, stdin, raw `Buffer` stdout/stderr, timeouts/output bounds, and
  deterministic process-tree teardown;
- `packages/pi/src/file-history-ledger.js`: versioned payload validation,
  branch/lineage reconstruction, and alias resolution;
- `packages/pi/src/file-history-transitions.js`: plans, confirmation, operation
  journal, restore verification, and reconciliation;
- `packages/pi/src/file-history-maintenance.js`: shared read-only GC planning
  and recovery evidence;
- `packages/pi/bin/history.js`: human CLI; apply paths call the same maintenance
  implementation with explicit operator options.

`extension.js` wires one controller per top-level extension instance and
disposes it on `session_shutdown`. Child-role sessions do not instantiate it.
The existing host-capability hook inventory gains the newly used Pi hooks, but
no model tool, Board schema, `JobDto`, result artifact, or Core public export is
added.

All new path operations use Core `platformPath(platform)` and file URLs use
`fileURLToPath`/`pathToFileURL`. Durable replacements use Core atomic-fs retry.
Git is invoked through direct `spawn`, **never `pi.exec`**: Pi 1.11's exec
surface inherits the host environment, ignores stdin, and decodes output as
UTF-8, so it cannot safely select a temporary index or transport NUL/binary
Git data. The process wrapper starts from Core's restricted environment, then
applies adapter-owned constants after inherited values have been scrubbed:
`GIT_DIR`, `GIT_WORK_TREE`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
`GIT_CONFIG_NOSYSTEM=1`, platform-correct `GIT_CONFIG_GLOBAL` (`/dev/null` or
`NUL`), `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, and fixed unsigned
commit identity. All inherited repository/config selectors and numbered
`GIT_CONFIG_*` channels are rejected. `NODE_OPTIONS`, loader hooks, and shell
startup files never reach the child.

No Git daemon, file watcher, polling loop, or long-lived helper process is
introduced. Every Git child and every temporary index/pathspec file has bounded
lifetime, stdin/backpressure handling, raw-byte output caps, and deterministic
cleanup on success, timeout, abort, or spawn failure.

## 15. Documentation and Release Contract

The same change must update:

- `AGENTS.md`: Pi file-history architecture, supported transitions, storage,
  recovery, retention, and limitations;
- `packages/pi/README.md`: enablement, UX, sensitive-store warning, CLI;
- root README and all four localized READMEs in the same commit;
- `docs/secure-io-backends.md` and platform-support documentation if any new
  secure path mechanism is introduced;
- architecture-governance/public-surface baselines for the new CLI and internal
  module budget, with deliberate rationale;
- `CHANGELOG.md` when the feature is released.

Documentation must not promise instantaneous atomicity, backup semantics,
submodule support, cross-process isolation, secure erasure, cache savings, or
reversal of external side effects.

The feature remains opt-in until the complete gate and real Pi interaction
evidence support a later default decision. No version bump, branch/commit/tag,
push, package publication, or upstream change is authorized by this design.

## 16. Verification Design

### 16.1 Pure and fake-Pi tests

Use bounded fake Pi APIs and temporary config homes for:

- optimistic `before_agent_start`/`turn_start` capture followed by cursor-based
  user binding in `context`, with `tool_call`/`turn_end` fallback and queued
  steering/follow-up messages; neither early event reads the new user leaf;
- assistant `pre-tools` binding with and without tool calls, including argument-
  validation/unknown-tool/`length` failures with zero executed tools, plus
  post-tool `current` anchored to the last tool result rather than the assistant;
- metadata leaves, structural `current` eligibility, immutable canonical
  bindings, and shared pre-conversation baselines for both `null` and setup-only
  parents;
- full-tree immutable reconstruction after branching and materialized inherited
  bindings for fork/clone;
- custom and unknown ledger versions;
- manual and automatic `session_compact` current capture;
- tree user/assistant/summary target selection, rejection of summary plus a
  nonempty file diff, and no `ctx.isIdle()` call inside `session_before_tree`;
- fork `before` and clone `at` target selection, null prepared child identity,
  `session_shutdown` child-path binding, and no-accept without a child file;
- same-worktree resume and `parentSession` handoff, plus rejection of
  cross-worktree, recorded-cwd-override, and not-yet-created `/import` targets;
- CLI startup same-session baselining, different-session parity restore, and
  CLI-fork inherited-ref materialization;
- no registry row/ref for an unflushed session or root fork;
- raw session IDs containing `..`/`.lock`/mixed case map only to hashed
  session keys;
- headless refusal and equal-tree no-op;
- active agent, `user_bash`, Board-job, restore, and recovery refusal;
- first-tool capture gating and failed-capture tool blocking;
- UI cancellation, bounded path lists, and external-edit confirmation;
- no model-visible message or automatic turn;
- startup silence and `file-history` health export.

### 16.2 Real Git integration tests

Run against temporary repositories on Linux, macOS, and Windows CI:

- tracked edits, staged-but-uncommitted changes, deletions, new untracked files;
- complete private object closure after the source repository's objects/refs
  are changed or collected, with no alternates;
- Pi session directories/JSONLs and the OmAgents store inside a worktree are
  excluded and never restored;
- ignored content, files over 5 MiB, the 10,000-file cap failing closed, and
  collision with an excluded path;
- raw bytes, `.gitattributes` clean/smudge filters, LFS placeholders, CRLF/LF,
  unmerged stages, and no filter execution during capture or restore;
- spaces, Unicode, quotes, backslashes, and newline-containing Git paths using
  NUL-safe stdin and raw `Buffer` output;
- executable bits where supported and component-wise symlink traversal checks;
- case-only renames and file↔directory replacement with deletes before writes;
- no change to HEAD, real index, stash, branches, or user refs/objects;
- inherited `GIT_DIR`, `GIT_INDEX_FILE`, `GIT_CONFIG_*`, and loader hooks cannot
  redirect or inject a Git child;
- private-store fsync/GC config, `--prune=24.hours.ago`, and no automatic GC;
- identical-tree deduplication and unchanged-file mtime preservation;
- independent-store GC with live, forked, ambiguous, collectible-orphan, and
  unexplained session roots;
- concurrent ref compare-and-swap, tenure contention, recovery-claim races, and
  bounded Git failures/timeouts/process-tree cleanup.

Tests never depend on host `node:path` behavior for a simulated platform.

### 16.3 Fault injection and recovery

At every journal boundary, interrupt before and after the mutation:

- after before/target pinning;
- before the first write and between write/delete groups;
- after apply but before verify;
- after verify but before native navigation;
- after native navigation but before finalization;
- native cancellation with no failure event, both with an unchanged restored
  target tree and with a late external edit;
- recovery accept/rollback followed by opening the correct and incorrect
  session positions;
- intra-session tree recovery completing exactly one designated no-summary
  `/tree` without another file mutation;
- fork crash before and after child-path creation, plus an unflushed root fork;
- rollback with external edits both inside and outside the planned path set;
- transition tenure crash and operator `mkdir` recovery-claim handling;
- during rollback and during GC.

Prove that restart either completes a proven target, restores a proven source
only when no late edit exists, or requires explicit operator recovery. None
may fabricate success, overwrite late edits, or delete both recovery states.

### 16.4 Package and full gates

Extend the packed Pi probe to import the new CLI, initialize an isolated store,
and exercise one real joint transition without model credentials. Run formatting,
syntax, unit/Python, lifecycle evals, offline seal, pack, and packed-install.
No browser gate is required unless DSH/UI code changes; Pi TUI behavior needs a
separate deterministic fake-UI interaction suite and a manually recorded real
Pi smoke before default-on consideration.

## 17. Implementation Stages

These stages are planning boundaries, not authorization to implement yet:

1. **Store and ledger:** identity, private Git capture, entry bindings, ref
   pinning, registry, real Git tests. No navigation behavior changes.
2. **Joint transitions:** plans, confirmation, tree/fork/clone/resume/new,
   first-tool gating, restore verification, and no-op/headless behavior.
3. **Crash recovery:** operation journal, compensation, interrupted-startup
   reconciliation, and operator recovery CLI.
4. **Maintenance:** status, dry-run GC, optional old-session deletion,
   private-store object collection, and ambiguity fail-closed tests.
5. **Documentation and packed evidence:** all language docs, doctor/health,
   package surface, full release gate, and real Pi smoke.

Each stage must preserve the invariants in §8 and must not ship a partial
restore exposed as a successful joint transition.

## 18. Independent Builder Review Resolutions

A fresh software-engineering reviewer read the first draft and identified ten
implementation-blocking questions. They are resolved as follows; none is left
as an implicit builder guess:

1. **Metadata leaves, repeated bindings, and root:** versioned binding UUIDs,
   kind-specific resolution, structural latest-`current` precedence, and shared
   null/setup-only root baselines (§§9.3–9.4).
2. **Initial and queued user-prompt timing:** optimistic
   `before_agent_start`/`turn_start` capture, then cursor-based binding in
   `context` after persistence, with tool/turn fallback (§10.2).
3. **Assistant meaning:** `pre-tools`, never the post-tool `turn_end` tree
   (§§8.3, 10.3).
4. **Private object closure:** fresh-index full blob capture, no user-object
   alternates, and closure validation (§§8.3, 9.1).
5. **Cross-worktree resume:** explicitly rejected in this release (§§5, 11.1,
   11.4).
6. **Native cancellation and late edits:** target-first reconciliation,
   automatic source rollback only on exact restored-target equality, otherwise
   blocked recovery (§11.3).
7. **Session/store self-capture:** host/session/store paths are excluded and
   collision fails closed (§8.2).
8. **Complete GC inventory:** registry plus native/custom catalogs plus
   operation journals; unexplained refs block collection (§13.2).
9. **Native deletion evidence:** explicit operator `forget`, never a missing-file
   inference (§13.2).
10. **Recovery conversation alignment:** accept/rollback designate the required
    final session position; a same-session tree gets exactly one completion
    navigation, while fork/resume requires the matching `session_start` (§13.4).

## 19. Second Independent Review (`REVIEW.md`) Verification

Every finding in the second review was checked against Pi 1.11.0 source and the
Git/OmAgents contracts. All sixteen identify real gaps in the preceding draft.
Their final resolutions are:

| Finding | Verdict and design resolution                                                                                                                                                                        |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| P0-1    | **Valid.** `turn_start` precedes user persistence. Cursor-based binding moves to `context`, with tool/turn fallback (§10.2).                                                                         |
| P0-2    | **Valid.** Immutable bindings rebuild from the full tree; fork children receive materialized inherited refs/ledger (§§10.1, 11.3).                                                                   |
| P0-3    | **Valid.** Intra-session recovery allows exactly one designated no-summary completion `/tree` with no second file restore (§13.4).                                                                   |
| P0-4    | **Valid.** Git uses direct sanitized `spawn` with stdin/raw bytes, never `pi.exec` (§§9.1, 14).                                                                                                      |
| P0-5    | **Valid.** Tree admission uses Pi's native pre-check plus tracked activity, not `ctx.isIdle()` inside the hook (§11.4).                                                                              |
| P0-6    | **Valid.** Prepared fork identity may be null, `session_shutdown` binds the child, and no-child accept is forbidden (§§11.1, 11.3, 13.4).                                                            |
| P0-7    | **Valid.** Registry rows and session refs exist only after the JSONL flushes (§§9.2, 10.1, 11.3).                                                                                                    |
| P0-8    | **Valid.** Startup parity handles CLI resume/continue/session/fork; `/import` is rejected when its destination is not yet present (§§10.1A, 11.1).                                                   |
| P1-1    | **Valid.** `session_compact` captures and binds the actual current tree for both manual and automatic compaction (§10.3).                                                                            |
| P1-2    | **Valid.** Reconciliation enters every before-hook/input; summary plus a nonempty restore is rejected to avoid the LLM split window (§§11.3–11.4).                                                   |
| P1-3    | **Valid.** Raw session IDs never enter ref/registry paths; lowercase SHA-256 session keys are used (§9.1).                                                                                           |
| P1-4    | **Valid.** Raw no-filter blob I/O, read-only user-repo discovery, delete-before-write, symlink checks, fsync/GC settings, prune grace, and scoped checked rollback are explicit (§§9.1, 11.2, 13.2). |
| P1-5    | **Valid.** Only orphan bindings under a fully accounted session key are collectible; unknown keys/operation refs block (§13.2).                                                                      |
| P1-6    | **Valid.** Core atomic tenure plus `mkdir`-claimed operator recovery defines the cross-process protocol (§§11.2, 13.4).                                                                              |
| P2-1    | **Valid.** `current` eligibility is structural; bash activity is gated and only leaf-current bash state is restorable; null and setup-only roots share a baseline (§§9.3–9.4, 11.4).                 |
| P2-2    | **Valid.** The untracked cap is exactly 10,000 and fails closed; unbound assistants at `turn_end` get `pre-tools` even when no tool executed (§§8.2, 10.3).                                          |

No finding was rejected as technically invalid. P1-1 uses a fresh exact capture
for both compaction kinds rather than assuming the previous snapshot, and
P1-2 takes the more conservative no-summary-with-diff rule. These are design
calls within the review's proposed alternatives.

## 20. What Is Left to the Builder

The builder may choose function decomposition, exact Git argv sequences, temp
file naming, journal payload compression, bounded UI formatting, and test helper
APIs, provided they preserve this document's semantics. These choices do not
need another product decision.

The builder may not independently add files-only restoration, automatic
session deletion, submodules, worktree-per-fork isolation, default-on rollout,
a model tool, new Core public APIs, or automatic user-repository GC. Those are
scope changes requiring a revised approved design.
