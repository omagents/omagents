# Pi Session Board and filesystem support

Pi does not start a profile-wide Board Service. Each parent Session owns a private
`<config-dir>/omagents/sessions/<parentSessionId>/` directory containing:

- `board.jsonl`: the append-only Session event log;
- `subagents/`: persistent child Pi session JSONL files;
- `transcripts/`: bounded derived transcript and raw artifact files;
- `session.lock`: a live-owner guard for this one parent Session.

Directories are created with mode `0700` and files with mode `0600` where the host
supports POSIX modes. Legacy profile files are read-only history and are not migrated.

## Ownership and crash semantics

Opening a Session first checks the lock's recorded PID. A live second Pi process is a
read-only observer: it can refresh and inspect the log but cannot launch, cancel, or
queue follow-ups. A dead or unreadable lock is taken over automatically; there is no
`recovery_required` state or doctor repair command. An unwritable config directory
falls back to an ephemeral in-memory Board without durable continuation.

On reopen, prepared, running, or cancelling jobs without a live PID become
`interrupted` with `HOST_RESTARTED`. A terminal job never becomes running again, and a
queued prompt held only in process memory is never replayed. Live orphan evidence is
settled conservatively without claiming writer-safe process reaping. Terminal state is
not proof that descendants were reaped.

## Replay and paths

The event reader accepts only the current schema. A truncated final JSONL line is
ignored with a warning and can be repaired by the owning process; malformed complete
lines and future versions fail closed without rewriting the source. Paths are
resolved through Core `platformPath(platform)`, not by string concatenation. The test
suite exercises both POSIX and Windows path semantics without depending on the host
OS. Artifact and transcript reads are authorized on every call and capped at 64 KiB
per page.

OpenCode V2 and DSH use process-local in-memory Boards instead. Research uses
run-scoped registration and local artifacts, retaining sealed-plan, digest, and
Linux pinned-read security boundaries.
