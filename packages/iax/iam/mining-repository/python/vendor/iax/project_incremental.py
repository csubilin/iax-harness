"""Incremental evaluation cache driven by existing project change invalidation."""

from .project_changes import ProjectChanges
from .project_manifest import ManifestError, ProjectObjectKey
from .project_objects import ElementReference


def _reference_key(reference):
    if isinstance(reference, ElementReference):
        return (reference.document, reference.kind, reference.resource), reference.revision
    if isinstance(reference, ProjectObjectKey):
        return (reference.document, reference.kind, reference.resource), None
    raise ManifestError("Incremental computations require versioned element references or project object keys.")


class ProjectIncrementalCache:
    """Reuse unchanged derived results and recompute only results invalidated by observed edits."""

    def __init__(self, manifest_path, *, native_dir=None, observer=None):
        self._manifest_path = manifest_path
        self._observer = observer if observer is not None else ProjectChanges(manifest_path, native_dir=native_dir)
        self._entries = {}
        self._dirty_documents = set()
        self._dirty_objects = set()

    def _refresh(self):
        events = self._observer.poll()
        for event in events:
            document = getattr(event, "document", None)
            if isinstance(document, str) and document:
                self._dirty_documents.add(document)
            for key in getattr(event, "affected_objects", ()) or ():
                if isinstance(key, ProjectObjectKey):
                    self._dirty_objects.add((key.document, key.kind, key.resource))
                elif isinstance(key, (tuple, list)) and len(key) == 3 and all(isinstance(value, str) for value in key):
                    self._dirty_objects.add(tuple(key))
        if not (self._dirty_documents or self._dirty_objects):
            return
        for key, entry in list(self._entries.items()):
            if any(dependency[0] in self._dirty_documents or dependency in self._dirty_objects
                   for dependency in entry["dependencies"]):
                del self._entries[key]
        self._dirty_documents.clear()
        self._dirty_objects.clear()

    def evaluate(self, name, references, compute):
        """Return a cached value when its references and observed project state are unchanged."""
        if not isinstance(name, str) or not 1 <= len(name) <= 128:
            raise ManifestError("An incremental computation needs a non-empty result name.")
        if not callable(compute):
            raise ManifestError("An incremental computation needs a callable evaluator.")
        if not isinstance(references, (list, tuple)) or not references:
            raise ManifestError("An incremental computation requires at least one reference.")
        dependencies = []
        fingerprint = []
        for reference in references:
            dependency, revision = _reference_key(reference)
            dependencies.append(dependency)
            fingerprint.append((*dependency, revision))
        self._refresh()
        key = tuple(sorted(dependencies))
        signature = tuple(fingerprint)
        entry = self._entries.get(name)
        if entry is not None and entry["fingerprint"] == signature and entry["dependencies"] == key:
            return dict(name=name, value=entry["value"], recomputed=False, reused=True)
        value = compute()
        self._entries[name] = dict(fingerprint=signature, dependencies=key, value=value)
        return dict(name=name, value=value, recomputed=True, reused=False)

    def invalidate(self, name=None):
        """Drop one cached result, or all results when no name is given."""
        if name is None:
            self._entries.clear()
        else:
            self._entries.pop(name, None)
