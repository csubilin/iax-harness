"""Observe native resource revisions and report affected project objects locally."""

from collections import defaultdict, deque
from dataclasses import dataclass, replace
from pathlib import Path

from .project_manifest import ManifestError, ProjectObjectKey, _file_stamp, _inventory, read_manifest
from .project_objects import _check_dependencies


@dataclass(frozen=True)
class ProjectChange:
    document: str
    status: str
    previous_version: str | None
    current_version: str | None
    affected_objects: tuple[ProjectObjectKey, ...]
    diagnostic: str | None = None


@dataclass(frozen=True)
class _ResourceState:
    stamp: tuple | None = None
    identity: tuple[str | None, str | None] | None = None
    version: str | None = None
    diagnostic: str | None = None


class ProjectChanges:
    """A pollable observer of one pinned project, for use by a local Host event loop."""

    def __init__(self, path, *, native_dir=None):
        self.path = Path(path).resolve(strict=True)
        self._manifest_stamp = _file_stamp(self.path)
        self._manifest = read_manifest(self.path)
        self._native_dir = native_dir
        self._dependents = defaultdict(list)
        self._objects = defaultdict(list)
        for edge in self._manifest.dependencies:
            self._dependents[edge.source].append(edge.dependent)
            self._objects[edge.source.document].append(edge.source)
            self._objects[edge.dependent.document].append(edge.dependent)
        if any(not (doc.revision or doc.digest) for doc in self._manifest.documents):
            raise ManifestError("Pin the manifest before observing project changes.")
        _check_dependencies(self._manifest, native_dir)
        self._states = {document.id: self._state(document, None) for document in self._manifest.documents}
        for document in self._manifest.documents:
            state = self._states[document.id]
            if state.diagnostic:
                raise ManifestError(f"Cannot observe {document.id!r}: {state.diagnostic}")
            if (state.version != (document.revision or document.digest)
                    or state.identity != (document.project_id, document.sheet_id)):
                raise ManifestError(f"Resource {document.id!r} changed before observation began.")

    def _state(self, document, previous):
        directory = self._manifest.directory
        try:
            path = (directory / document.path).resolve(strict=True)
            if not path.is_relative_to(directory) or not path.is_file():
                raise ManifestError(f"Resource {document.id!r} is outside the project directory.")
            stamp = (path, _file_stamp(path))
            if previous is not None and previous.stamp == stamp:
                return previous
            unpinned = replace(document, project_id=None, revision=None, sheet_id=None, digest=None)
            row, = _inventory(replace(self._manifest, documents=(unpinned,)), self._native_dir)["documents"]
            current = (directory / document.path).resolve(strict=True)
            if (current, _file_stamp(current)) != stamp:
                raise ManifestError(f"Resource {document.id!r} changed while being observed.")
        except (OSError, RuntimeError, ManifestError) as error:
            return _ResourceState(diagnostic=str(error))
        return _ResourceState(stamp, (row.get("project_id"), row.get("sheet_id")), row.get("revision", row.get("digest")))

    def _affected(self, document_id):
        pending = deque(self._objects[document_id])
        visited, affected = set(), []
        while pending:
            item = pending.popleft()
            if item in visited:
                continue
            visited.add(item)
            affected.append(item)
            pending.extend(self._dependents[item])
        return tuple(affected)

    def poll(self):
        """Return transitions since the prior poll, with transitive invalidations."""
        try:
            same_manifest = _file_stamp(self.path) == self._manifest_stamp
        except OSError:
            same_manifest = False
        if not same_manifest:
            raise ManifestError("The project manifest changed. Open an observer for its new versions and dependencies.")
        events, states = [], {}
        for document in self._manifest.documents:
            previous = self._states[document.id]
            current = self._state(document, previous)
            states[document.id] = current
            if current == previous:
                continue
            if current.stamp is None:
                status = "unavailable"
            elif previous.stamp is None:
                status = "available"
            elif current.identity != previous.identity:
                status = "identity_changed"
            elif current.version != previous.version:
                status = "version_changed"
            else:
                status = "file_changed"
            events.append(ProjectChange(document.id, status, previous.version, current.version,
                                        self._affected(document.id), current.diagnostic))
        self._states = states
        return tuple(events)
