"""Canonical filesystem layout for deep-research runs."""
from __future__ import annotations

import hashlib
import json
import os
import re
import unicodedata
from dataclasses import dataclass, replace
from pathlib import Path


class LayoutError(ValueError):
    """Raised when public and internal storage would overlap."""


def _resolve_workspace_physical(path: Path) -> Path:
    """Resolve links before parent traversal, including on normpath-first hosts."""
    resolved = Path(path.anchor).resolve()
    for part in path.parts[1:]:
        if part == "..":
            resolved = resolved.parent
        elif part != ".":
            resolved = (resolved / part).resolve()
    return resolved


@dataclass(frozen=True)
class ResearchLayout:
    """Resolved public and internal paths for one research workspace."""

    project_root: Path
    workspace: Path
    run_id: str
    run_dir: Path
    storage_dir: Path
    legacy: bool
    registration_path: Path | None = None

    @classmethod
    def resolve(
        cls,
        workspace: str | Path,
        project_root: str | Path | None = None,
    ) -> "ResearchLayout":
        caller_root = Path(project_root) if project_root is not None else Path.cwd()
        caller_root = caller_root.resolve()
        workspace_path = Path(workspace)
        if not workspace_path.is_absolute():
            workspace_path = caller_root / workspace_path
        workspace_anchor = Path(os.path.abspath(workspace_path))
        workspace_path = _resolve_workspace_physical(workspace_path)

        # Check both the spelled path and its physical identity before any new
        # or legacy marker reads. Resolving first would erase internal anchors.
        _reject_internal_workspace_anchor(workspace_anchor, workspace_path)
        _reject_existing_storage_overlap(
            workspace_anchor, workspace_path, caller_root
        )
        if project_root is None:
            root = _recover_project_root(workspace_path, caller_root)
        else:
            root = caller_root

        run_id = _run_id(workspace_path, root)
        run_dir = root / ".omagents" / "deep-research" / run_id
        loop_dir = root / ".omagents" / "loops"
        if project_root is not None:
            _candidate_marker_matches(run_dir, workspace_path, root)

        new_markers = _new_marker_paths(run_dir)
        legacy_markers = (
            workspace_path / "plan.json",
            workspace_path / "orchestration_state.json",
            workspace_path / "pre_research_state.json",
        )
        if any(path.exists() for path in new_markers):
            legacy = False
        else:
            legacy = any(path.exists() for path in legacy_markers)

        # The lexical anchor guards spelled internal paths above, but a
        # symlink followed by .. can give it a different physical identity.
        # Candidate storage must overlap the requested physical workspace.
        if not legacy and any(
            _identities_overlap(storage, (workspace_path,))
            for storage in (run_dir, loop_dir)
        ):
            _raise_workspace_overlap(workspace_path)

        return cls(
            project_root=root,
            workspace=workspace_path,
            run_id=run_id,
            run_dir=run_dir,
            storage_dir=workspace_path if legacy else run_dir,
            legacy=legacy,
        )

    @property
    def plan_path(self) -> Path:
        return self.storage_dir / "plan.json"

    @property
    def pre_research_path(self) -> Path:
        return self.storage_dir / "pre_research.json"

    @property
    def curated_pre_research_path(self) -> Path:
        return self.storage_dir / "pre_research_curated.json"

    @property
    def pre_research_state_path(self) -> Path:
        if self.legacy:
            return self.storage_dir / "pre_research_state.json"
        return self.storage_dir / "state" / "pre_research_state.json"

    @property
    def orchestration_state_path(self) -> Path:
        if self.legacy:
            return self.storage_dir / "orchestration_state.json"
        return self.storage_dir / "state" / "orchestration_state.json"

    @property
    def pre_findings_dir(self) -> Path:
        return self.storage_dir / "pre_findings"

    @property
    def findings_dir(self) -> Path:
        return self.storage_dir / "findings"

    @property
    def artifacts_dir(self) -> Path:
        return self.storage_dir / "artifacts"

    @property
    def merged_path(self) -> Path:
        return self.artifacts_dir / "findings_merged.json"

    @property
    def gap_path(self) -> Path:
        return self.artifacts_dir / "gap_report.json"

    @property
    def audit_path(self) -> Path:
        return self.artifacts_dir / "audit_report.json"

    @property
    def final_audit_path(self) -> Path:
        return self.artifacts_dir / "final_audit_report.json"

    @property
    def report_manifest_path(self) -> Path:
        if self.legacy:
            return self.storage_dir / "report_manifest.json"
        return self.storage_dir / "state" / "report_manifest.json"

    @property
    def semantic_review_path(self) -> Path:
        return self.artifacts_dir / "semantic_review.json"

    @property
    def leases_path(self) -> Path:
        if self.legacy:
            return self.storage_dir / "dispatch_leases.json"
        return self.storage_dir / "state" / "dispatch_leases.json"

    @property
    def raw_report_path(self) -> Path:
        return self.artifacts_dir / "report_raw.md"

    @property
    def package_path(self) -> Path:
        return self.artifacts_dir / "package.json"

    @property
    def provenance_path(self) -> Path:
        if self.legacy:
            return self.artifacts_dir / "provenance.jsonl"
        return self.storage_dir / "logs" / "provenance.jsonl"

    @property
    def report_path(self) -> Path:
        return self.workspace / "report.md"

    @property
    def summary_path(self) -> Path:
        return self.workspace / "summary.md"

    @property
    def readme_path(self) -> Path:
        if self.legacy:
            return self.artifacts_dir / "README.md"
        return self.workspace / "README.md"

    def loop_skill(self, pre: bool = False) -> str:
        base = "deep-research-pre" if pre else "deep-research"
        if self.legacy:
            return base
        return f"{base}-{self.run_id}"

    def loop_state_path(self, pre: bool = False) -> Path:
        """Resolve the durable queue without duplicating loop-store layout."""
        return (
            self.project_root / ".omagents" / "loops" / self.loop_skill(pre) / "tasks.json"
        )

    def display_path(self, path: Path) -> str:
        resolved = path.resolve()
        try:
            return resolved.relative_to(self.project_root).as_posix()
        except ValueError:
            return str(resolved)


def _new_marker_paths(run_dir: Path) -> tuple[Path, Path, Path]:
    return (
        run_dir / "plan.json",
        run_dir / "state" / "orchestration_state.json",
        run_dir / "state" / "pre_research_state.json",
    )


def _recover_project_root(workspace: Path, caller_root: Path) -> Path:
    """Find one exact existing run in the caller's project-root ancestry."""
    matches: list[Path] = []
    for candidate in (caller_root, *caller_root.parents):
        run_dir = (
            candidate
            / ".omagents"
            / "deep-research"
            / _run_id(workspace, candidate)
        )
        if _candidate_marker_matches(run_dir, workspace, candidate):
            matches.append(candidate)

    if len(matches) > 1:
        roots = ", ".join(str(path) for path in matches)
        raise LayoutError(
            f"Ambiguous deep-research layout for {workspace}: multiple project "
            f"roots contain an exact matching run: {roots}"
        )
    return matches[0] if matches else caller_root


def _candidate_marker_matches(
    run_dir: Path, workspace: Path, project_root: Path
) -> bool:
    """Evaluate every present marker before accepting an exact candidate run."""
    present = [path for path in _new_marker_paths(run_dir) if path.exists()]
    outcomes = [
        (path, _marker_matches(path, workspace, project_root)) for path in present
    ]
    matches = [matched for _, matched in outcomes]
    if any(matches) and not all(matches):
        invalid = ", ".join(path.name for path, matched in outcomes if not matched)
        raise LayoutError(
            f"Exact deep-research run {run_dir} contains invalid or conflicting "
            f"markers: {invalid}; a valid plan cannot hide a conflicting checkpoint"
        )
    return any(matches)


def _marker_matches(path: Path, workspace: Path, project_root: Path) -> bool:
    """Validate one exact marker without enumerating sibling run directories."""
    try:
        # is_file() follows symlinks, retaining symlink-to-regular-file support
        # without ever opening directories, FIFOs, sockets, or device nodes.
        if not path.is_file():
            return False
        marker = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(marker, dict):
        return False

    if path.name != "plan.json":
        # Older pre-research checkpoints predate the phase field. All other
        # checkpoints, and newer pre-research checkpoints, require a phase.
        if (
            path.name == "orchestration_state.json" or "phase" in marker
        ) and (
            not isinstance(marker.get("phase"), str)
            or not marker["phase"].strip()
        ):
            return False
        if not checkpoint_workspace_matches(marker, workspace, project_root):
            return False
    return True


def checkpoint_workspace_matches(
    marker: dict, workspace: Path, project_root: Path
) -> bool:
    """Check optional additive checkpoint identity, retaining legacy states."""
    if "workspace" not in marker:
        return True
    identity = marker["workspace"]
    if not isinstance(identity, str) or not identity.strip():
        return False
    try:
        identity_path = Path(identity)
        if not identity_path.is_absolute():
            identity_path = project_root / identity_path
        return identity_path.resolve() == workspace.resolve()
    except (OSError, RuntimeError, ValueError):
        return False


def _reject_internal_workspace_anchor(*workspaces: Path) -> None:
    for workspace in workspaces:
        if (
            _internal_run_root_anchor(workspace) is not None
            or _internal_loop_root(workspace) is not None
        ):
            _raise_workspace_overlap(workspace)


def _reject_existing_storage_overlap(
    workspace_anchor: Path, workspace: Path, caller_root: Path
) -> None:
    for candidate in (caller_root, *caller_root.parents):
        storage_roots = (
            candidate / ".omagents" / "deep-research",
            candidate / ".omagents" / "loops",
        )
        for storage in storage_roots:
            if not storage.exists():
                continue
            # Preserve both physical containment directions. The lexical
            # anchor only adds protection for paths spelled inside storage;
            # it is not the public parent of a resolved symlink/.. workspace.
            physical_overlap = _identities_overlap(storage, (workspace,))
            lexical_internal_anchor = any(
                workspace_anchor.is_relative_to(storage_identity)
                for storage_identity in _path_identities(storage)
            )
            if physical_overlap or lexical_internal_anchor:
                _raise_workspace_overlap(workspace)


def _identities_overlap(
    storage: Path, workspace_identities: tuple[Path, ...]
) -> bool:
    """Compare lexical and canonical identities in both directions."""
    storage_identities = _path_identities(storage)
    return any(
        _paths_overlap(workspace, storage_identity)
        for workspace in workspace_identities
        for storage_identity in storage_identities
    )


def _path_identities(path: Path) -> tuple[Path, Path]:
    absolute = Path(os.path.abspath(path))
    return absolute, absolute.resolve()


def _paths_overlap(first: Path, second: Path) -> bool:
    return (
        first == second
        or first.is_relative_to(second)
        or second.is_relative_to(first)
    )


def _internal_loop_root(anchor: Path) -> Path | None:
    absolute = Path(os.path.abspath(anchor))
    for candidate in (absolute, *absolute.parents):
        if candidate.name == "loops" and candidate.parent.name == ".omagents":
            return candidate
    return None


def _internal_run_root_anchor(anchor: Path) -> Path | None:
    absolute = Path(os.path.abspath(anchor))
    for candidate in (absolute, *absolute.parents):
        if (
            candidate.parent.name == "deep-research"
            and candidate.parent.parent.name == ".omagents"
        ):
            return candidate
    return None


def _raise_workspace_overlap(workspace: Path) -> None:
    raise LayoutError(
        f"Public workspace {workspace} would overlap internal "
        "run or loop storage; select a separate child workspace "
        "(for example, --workspace research/topic). Use the public --workspace "
        "path printed in the dispatch command, never the internal "
        ".omagents/deep-research directory."
    )


def internal_run_root(anchor: str | Path) -> Path | None:
    """Return an internal run root by either lexical or physical identity."""
    path = Path(anchor)
    return _internal_run_root_anchor(path) or _internal_run_root_anchor(path.resolve())


def _run_id(workspace: Path, project_root: Path) -> str:
    try:
        identity = workspace.relative_to(project_root).as_posix()
    except ValueError:
        identity = str(workspace)

    slug = _slug(workspace.name)
    digest = hashlib.sha256(identity.encode("utf-8")).hexdigest()[:8]
    return f"{slug}-{digest}"


def _slug(value: str) -> str:
    ascii_value = (
        unicodedata.normalize("NFKD", value).encode("ascii", "ignore").decode()
    )
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_value.lower()).strip("-")
    return slug or "research"


_REGISTERED_RUN_ID = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def resolve_registered_layout(
    registration: dict, *, registration_path: Path | None = None
) -> "ResearchLayout":
    """Resolve the exact identity from a profile-owned run registration.

    A registered run never re-derives its run id from a workspace slug. The
    caller is trusted host code that already authorized the registration; this
    function only canonicalizes paths and keeps the registered identity intact.
    """
    if not isinstance(registration, dict):
        raise LayoutError("A registered layout requires a registration object")
    run_id = registration.get("runId", registration.get("run_id"))
    if not isinstance(run_id, str) or _REGISTERED_RUN_ID.fullmatch(run_id) is None:
        raise LayoutError("A registered layout requires a path-safe run id")
    workspace_value = registration.get("workspace")
    project_value = registration.get("projectRoot", registration.get("project_root"))
    if not isinstance(workspace_value, str) or not workspace_value.strip():
        raise LayoutError("A registered layout requires a workspace")
    if not isinstance(project_value, str) or not project_value.strip():
        raise LayoutError("A registered layout requires a project root")
    legacy = registration.get("legacy") is True

    project_root = _resolve_workspace_physical(Path(project_value))
    workspace_path = Path(workspace_value)
    if not workspace_path.is_absolute():
        workspace_path = project_root / workspace_path
    workspace_anchor = Path(os.path.abspath(workspace_path))
    workspace_path = _resolve_workspace_physical(workspace_path)

    _reject_internal_workspace_anchor(workspace_anchor, workspace_path)
    _reject_existing_storage_overlap(workspace_anchor, workspace_path, project_root)

    run_dir = project_root / ".omagents" / "deep-research" / run_id
    loop_dir = project_root / ".omagents" / "loops"
    if not legacy and any(
        _identities_overlap(storage, (workspace_path,))
        for storage in (run_dir, loop_dir)
    ):
        _raise_workspace_overlap(workspace_path)

    return ResearchLayout(
        project_root=project_root,
        workspace=workspace_path,
        run_id=run_id,
        run_dir=run_dir,
        storage_dir=workspace_path if legacy else run_dir,
        legacy=legacy,
        registration_path=registration_path,
    )


def read_registration_continuation(
    registration_path: str | Path,
) -> tuple[dict, Path]:
    """Read one trusted host continuation through a pinned, no-follow descriptor."""
    from artifact_result import secure_read_file

    absolute = Path(os.path.abspath(Path(registration_path)))
    pinned_root = (
        absolute.parent.parent.parent
        if absolute.parent.parent.name == "runs"
        else absolute.parent
    )
    contents = secure_read_file(
        absolute,
        allowed_root=pinned_root,
        max_bytes=64 * 1024,
        label="Research registration",
        require_pinned_parents=True,
    )
    try:
        registration = json.loads(contents.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LayoutError(f"Research registration is unreadable: {exc}") from exc
    if not isinstance(registration, dict):
        raise LayoutError("Research registration must be a JSON object")
    declared = registration.get("runId")
    if (
        absolute.parent.parent.name == "runs"
        and isinstance(declared, str)
        and declared != absolute.parent.name
    ):
        raise LayoutError("Research registration does not match its run directory")
    return registration, absolute
