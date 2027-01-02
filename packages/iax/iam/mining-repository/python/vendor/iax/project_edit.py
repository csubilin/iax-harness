"""Apply auditable project edits through the existing native domain writers."""

from contextlib import closing
from dataclasses import replace
import hashlib
import json
from math import isfinite
import os
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory

from .project_manifest import (
    ManifestError, _DIGEST, _identifier, _read_json, _resolve_documents, _revision_text, read_manifest,
)
from .project_objects import ElementReference


EDIT_SCHEMA = "iax.project-edit/1"
MANIFEST_EDIT_SCHEMA = "iax.project-manifest-edit/1"
_ARCHITECTURE_COLLECTIONS = {
    "level": "levels", "material": "materials", "wall": "walls", "opening": "openings", "slab": "slabs",
    "roof": "roofs", "stair": "stairs", "railing": "railings", "space": "spaces", "zone": "zones",
    "column_grid": "column_grids", "structural_member": "structural_members",
    "grid_assembly": "grid_assemblies", "curtain_wall": "curtain_walls",
    "property_set": "property_sets", "schedule": "schedules",
    "classification": "classifications", "classified_element": "classified_elements",
}
_MINED_ROW_LIMIT = 1024
_FIELD_LIMIT = 16
_STRING_LIMIT = 256
_RESOURCE_BYTES_LIMIT = 4 * 1024 * 1024
_MINED_EDIT_BYTES_LIMIT = 32 * 1024 * 1024
_DEPTH_LIMIT = 32
_MINED_ERASE_TYPES = {
    "field": "FIELD", "element": "ELEMENT", "point_set": "POINT_SET", "line_set": "LINE_SET",
    "polyline_3d": "POLYLINE_3D", "grid_surface": "GRID_SURFACE", "block_model": "BLOCK_MODEL",
    "surface": "SURFACE", "attribute_column": "ATTRIBUTE_COLUMN", "attribute": "ATTRIBUTE_COLUMN",
    "cross_section": "CROSS_SECTION", "line_network": "LINE_NETWORK", "network": "LINE_NETWORK",
    "composite": "COMPOSITE",
}


class ProjectEditConflict(ManifestError):
    """An edit target no longer matches the revision or identity the caller read."""

    def __init__(self, document, *, kind, resource, expected_revision, actual_revision,
                 reason="revision_changed", expected_identity=None, actual_identity=None):
        self.document = document
        self.kind = kind
        self.resource = resource
        self.reason = reason
        self.expected_revision = expected_revision
        self.actual_revision = actual_revision
        self.expected_identity = expected_identity
        self.actual_identity = actual_identity
        if reason == "identity_changed":
            message = (f"Edit conflict for {kind} {resource!r} in {document!r}: native project identity "
                       f"{actual_identity!r} does not match pinned {expected_identity!r}.")
        else:
            message = (f"Expected revision {expected_revision}, found {actual_revision}. "
                       f"Edit conflict for {kind} {resource!r} in {document!r}.")
        super().__init__(message)

    def details(self):
        return dict(schema="iax.project-edit-conflict/1", document=self.document, kind=self.kind,
                    resource=self.resource, reason=self.reason,
                    expected_revision=self.expected_revision, actual_revision=self.actual_revision,
                    expected_project_id=self.expected_identity, actual_project_id=self.actual_identity)


def _scalar(value, label):
    if value is None or isinstance(value, bool) and type(value) is bool:
        return value
    if type(value) in (int, float):
        if type(value) is float and not isfinite(value):
            raise ManifestError(f"{label} must be a finite value.")
        return value
    if isinstance(value, str):
        if len(value) > _STRING_LIMIT or any(ord(char) < 32 for char in value):
            raise ManifestError(f"{label} must be a short printable string.")
        return value
    raise ManifestError(f"{label} must be a JSON scalar value.")


def _changes(changes):
    if not isinstance(changes, dict) or not 1 <= len(changes) <= _FIELD_LIMIT:
        raise ManifestError(f"Provide between 1 and {_FIELD_LIMIT} field changes.")
    result = {}
    for key, value in changes.items():
        if (not isinstance(key, str) or key == "id" or not 1 <= len(key) <= 32
                or not "a" <= key[0] <= "z"
                or any(character not in "abcdefghijklmnopqrstuvwxyz0123456789_" for character in key)):
            raise ManifestError("A changed field must be a lowercase identifier other than 'id'.")
        result[key] = _scalar(value, f"Field {key!r}")
    return result


def _json_payload(value, label, depth=0, *, raw_text=False):
    if depth > _DEPTH_LIMIT:
        raise ManifestError(f"{label} is nested too deeply.")
    if value is None or type(value) is bool:
        return value
    if type(value) in (int, float):
        if type(value) is float and not isfinite(value):
            raise ManifestError(f"{label} contains a non-finite number.")
        return value
    if type(value) is str:
        if not raw_text and (len(value) > 4096 or any(ord(char) < 32 for char in value)):
            raise ManifestError(f"{label} contains an invalid string.")
        return value
    if type(value) is list:
        if len(value) > 100000:
            raise ManifestError(f"{label} contains too many items.")
        return [_json_payload(item, label, depth + 1, raw_text=raw_text) for item in value]
    if type(value) is dict:
        if len(value) > 256:
            raise ManifestError(f"{label} contains too many fields.")
        result = {}
        for key, item in value.items():
            if type(key) is not str or not 1 <= len(key) <= 128 or any(ord(char) < 32 for char in key):
                raise ManifestError(f"{label} contains an invalid field name.")
            result[key] = _json_payload(item, label, depth + 1, raw_text=raw_text)
        return result
    raise ManifestError(f"{label} must contain only JSON values.")


def _resource_payload(resource, kind):
    result = _json_payload(resource, "Architecture resource")
    if not isinstance(result, dict):
        raise ManifestError("An Architecture resource must be a JSON object.")
    _identifier(result.get("id"), "Architecture resource id")
    collection = _ARCHITECTURE_COLLECTIONS[kind]
    try:
        size = len(json.dumps(result, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    except (TypeError, ValueError) as error:
        raise ManifestError("The Architecture resource is not valid JSON.") from error
    if size > _RESOURCE_BYTES_LIMIT:
        raise ManifestError(f"The {kind} resource exceeds the {_RESOURCE_BYTES_LIMIT} byte edit limit for {collection}.")
    return result


def _rows(rows):
    if not isinstance(rows, dict) or not 1 <= len(rows) <= _MINED_ROW_LIMIT:
        raise ManifestError(f"Provide between 1 and {_MINED_ROW_LIMIT} attribute row edits.")
    result = {}
    for index, value in rows.items():
        if type(index) is not int or not 0 <= index < 2 ** 31:
            raise ManifestError("Attribute row indices must be nonnegative integers.")
        result[str(index)] = _scalar(value, f"Row {index}")
    return result


def _reference(manifest, reference, domain):
    documents = {document.id: document for document in manifest.documents}
    if not isinstance(reference, ElementReference):
        raise ManifestError("Project edits require a versioned element reference.")
    document = documents.get(reference.document)
    if document is None:
        raise ManifestError(f"Unknown manifest document {reference.document!r}.")
    if document.domain != domain:
        raise ManifestError(f"Edit target {reference.document!r} is not a {domain.upper()} document.")
    if not isinstance(reference.resource, str) or not reference.resource or len(reference.resource) > 128 or any(
            ord(char) < 32 for char in reference.resource):
        raise ManifestError("The edit target must name a native resource ID.")
    if not _revision_text(reference.revision):
        raise ManifestError("Provide the document revision as a canonical unsigned integer.")
    return document


def _architecture_invoke():
    try:
        from iaa_algorithms import invoke
    except (ImportError, OSError) as error:
        raise ManifestError("The native Architecture binding is unavailable.") from error
    return invoke


def _architecture_read(invoke, path, document_id):
    try:
        current = invoke("iaa.project.get", project_path=str(path))["project"]
    except Exception as error:
        raise ManifestError(f"Could not read {document_id!r}: {error}") from error
    if not isinstance(current, dict) or not isinstance(current.get("revision"), (int, str)):
        raise ManifestError(f"The Architecture project {document_id!r} has no revision.")
    return current, str(current["revision"])


def _architecture_verify(document, kind, resource, current, current_revision, expected_revision,
                         reason="revision_changed"):
    if current_revision != expected_revision:
        raise ProjectEditConflict(document.id, kind=kind, resource=resource,
                                  expected_revision=expected_revision, actual_revision=current_revision,
                                  reason=reason, expected_identity=document.project_id,
                                  actual_identity=current.get("id"))
    if document.project_id is not None and current.get("id") != document.project_id:
        raise ProjectEditConflict(document.id, kind=kind, resource=resource,
                                  expected_revision=expected_revision, actual_revision=current_revision,
                                  reason="identity_changed", expected_identity=document.project_id,
                                  actual_identity=current.get("id"))


def _architecture_next_revision(current_revision):
    try:
        return int(current_revision) + 1
    except (TypeError, ValueError) as error:
        raise ManifestError(f"The Architecture project has an invalid revision {current_revision!r}.") from error


def _architecture_write(invoke, path, current):
    try:
        updated = invoke("iaa.project.update", project_path=str(path), project=current)
    except Exception as error:
        raise ManifestError(f"Architecture edit failed: {error}") from error
    if updated.get("status") != "written":
        raise ManifestError("The Architecture writer did not publish the edit.")
    return str(updated.get("revision", current["revision"]))


def _architecture_collection(current, kind, document_id):
    collection = current.get(_ARCHITECTURE_COLLECTIONS[kind])
    if not isinstance(collection, list):
        raise ManifestError(f"The Architecture project {document_id!r} has no {kind} collection.")
    return collection


def _architecture_index(collection, kind, resource, document_id):
    matches = [index for index, item in enumerate(collection)
               if isinstance(item, dict) and item.get("id") == resource]
    if len(matches) != 1:
        raise ManifestError(f"{kind} {resource!r} does not exist in {document_id!r}.")
    return matches[0]


def _dependency_edges(manifest, document_id, kind, resource):
    key = (document_id, kind, resource)
    return [edge for edge in manifest.dependencies
            if (edge.dependent.document, edge.dependent.kind, edge.dependent.resource) == key
            or (edge.source.document, edge.source.kind, edge.source.resource) == key]


def edit_architecture(manifest_path, reference, changes):
    """Update scalar fields of one Architecture resource through iaa.project.update."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iaa")
    if reference.kind not in _ARCHITECTURE_COLLECTIONS:
        raise ManifestError(f"Architecture edits support {', '.join(sorted(_ARCHITECTURE_COLLECTIONS))} resources.")
    updates = _changes(changes)
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _architecture_invoke()
    current, current_revision = _architecture_read(invoke, path, reference.document)
    _architecture_verify(document, reference.kind, reference.resource, current, current_revision,
                          reference.revision)
    next_revision = _architecture_next_revision(current_revision)
    collection = _architecture_collection(current, reference.kind, reference.document)
    target = collection[_architecture_index(collection, reference.kind, reference.resource, reference.document)]
    previous = {key: target.get(key) for key in updates}
    target.update(updates)
    current["revision"] = next_revision
    revision = _architecture_write(invoke, path, current)
    return dict(schema=EDIT_SCHEMA, operation="edit", domain="iaa", document=reference.document,
                kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                revision=revision, previous=previous, changes=updates)


def replace_architecture_resource(manifest_path, reference, resource):
    """Replace one whole Architecture resource, including its geometry fields, through iaa.project.update."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iaa")
    if reference.kind not in _ARCHITECTURE_COLLECTIONS:
        raise ManifestError(f"Architecture edits support {', '.join(sorted(_ARCHITECTURE_COLLECTIONS))} resources.")
    payload = _resource_payload(resource, reference.kind)
    if payload["id"] != reference.resource:
        raise ManifestError(f"Resource id {payload['id']!r} does not match edit target {reference.resource!r}.")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _architecture_invoke()
    current, current_revision = _architecture_read(invoke, path, reference.document)
    _architecture_verify(document, reference.kind, reference.resource, current, current_revision,
                          reference.revision)
    next_revision = _architecture_next_revision(current_revision)
    collection = _architecture_collection(current, reference.kind, reference.document)
    index = _architecture_index(collection, reference.kind, reference.resource, reference.document)
    previous = collection[index]
    collection[index] = payload
    current["revision"] = next_revision
    revision = _architecture_write(invoke, path, current)
    return dict(schema=EDIT_SCHEMA, operation="replace", domain="iaa", document=reference.document,
                kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                revision=revision, previous=previous, changes=payload)


def create_architecture_resource(manifest_path, document_id, revision, kind, resource):
    """Create one Architecture resource and publish the next project revision."""
    manifest = read_manifest(manifest_path)
    documents = {document.id: document for document in manifest.documents}
    document = documents.get(document_id)
    if document is None:
        raise ManifestError(f"Unknown manifest document {document_id!r}.")
    if document.domain != "iaa":
        raise ManifestError(f"Edit target {document_id!r} is not a IAA document.")
    if kind not in _ARCHITECTURE_COLLECTIONS:
        raise ManifestError(f"Architecture edits support {', '.join(sorted(_ARCHITECTURE_COLLECTIONS))} resources.")
    if not _revision_text(revision):
        raise ManifestError("Provide the document revision as a canonical unsigned integer.")
    payload = _resource_payload(resource, kind)
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _architecture_invoke()
    current, current_revision = _architecture_read(invoke, path, document_id)
    _architecture_verify(document, kind, payload["id"], current, current_revision, revision)
    next_revision = _architecture_next_revision(current_revision)
    collection = _architecture_collection(current, kind, document_id)
    if any(isinstance(item, dict) and item.get("id") == payload["id"] for item in collection):
        raise ManifestError(f"{kind} {payload['id']!r} already exists in {document_id!r}.")
    collection.append(payload)
    current["revision"] = next_revision
    written = _architecture_write(invoke, path, current)
    return dict(schema=EDIT_SCHEMA, operation="create", domain="iaa", document=document_id,
                kind=kind, resource=payload["id"], previous_revision=revision,
                revision=written, previous=None, changes=payload)


def delete_architecture_resource(manifest_path, reference):
    """Delete one unreferenced Architecture resource and publish the next project revision."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iaa")
    if reference.kind not in _ARCHITECTURE_COLLECTIONS:
        raise ManifestError(f"Architecture edits support {', '.join(sorted(_ARCHITECTURE_COLLECTIONS))} resources.")
    edges = _dependency_edges(manifest, reference.document, reference.kind, reference.resource)
    if edges:
        described = "; ".join(
            f"{edge.dependent.document}:{edge.dependent.kind}/{edge.dependent.resource} <- "
            f"{edge.source.document}:{edge.source.kind}/{edge.source.resource}" for edge in edges)
        raise ManifestError(
            f"{reference.kind} {reference.resource!r} is referenced by project dependencies ({described}); "
            "update the manifest dependencies in the same change before deleting it.")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _architecture_invoke()
    current, current_revision = _architecture_read(invoke, path, reference.document)
    _architecture_verify(document, reference.kind, reference.resource, current, current_revision,
                          reference.revision)
    next_revision = _architecture_next_revision(current_revision)
    collection = _architecture_collection(current, reference.kind, reference.document)
    index = _architecture_index(collection, reference.kind, reference.resource, reference.document)
    previous = collection.pop(index)
    current["revision"] = next_revision
    revision = _architecture_write(invoke, path, current)
    return dict(schema=EDIT_SCHEMA, operation="delete", domain="iaa", document=reference.document,
                kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                revision=revision, previous=previous, changes=None)


def _mining_verify(document, reference, project_id, current_revision, expected_revision,
                   reason="revision_changed"):
    if str(current_revision) != expected_revision:
        raise ProjectEditConflict(reference.document, kind=reference.kind, resource=reference.resource,
                                  expected_revision=expected_revision, actual_revision=str(current_revision),
                                  reason=reason, expected_identity=document.project_id,
                                  actual_identity=project_id)
    if document.project_id is not None and document.project_id != project_id:
        raise ProjectEditConflict(reference.document, kind=reference.kind, resource=reference.resource,
                                  expected_revision=expected_revision, actual_revision=str(current_revision),
                                  reason="identity_changed", expected_identity=document.project_id,
                                  actual_identity=project_id)


def _civil_invoke():
    try:
        from iac_algorithms import invoke
    except (ImportError, OSError) as error:
        raise ManifestError("The native Civil binding is unavailable.") from error
    return invoke


def _civil_inspect(invoke, path, document_id):
    try:
        info = invoke("iac.project.inspect", project_path=str(path))
    except Exception as error:
        raise ManifestError(f"Could not read Civil project {document_id!r}: {error}") from error
    project_id, revision = info.get("project_id"), info.get("revision")
    if not isinstance(project_id, str) or not _revision_text(str(revision)):
        raise ManifestError(f"The Civil project {document_id!r} has no valid identity or revision.")
    return project_id, str(revision)


def _civil_verify(document, reference, project_id, current_revision, expected_revision,
                  reason="revision_changed"):
    if current_revision != expected_revision:
        raise ProjectEditConflict(reference.document, kind=reference.kind, resource=reference.resource,
                                  expected_revision=expected_revision, actual_revision=current_revision,
                                  reason=reason, expected_identity=document.project_id,
                                  actual_identity=project_id)
    if document.project_id is not None and document.project_id != project_id:
        raise ProjectEditConflict(reference.document, kind=reference.kind, resource=reference.resource,
                                  expected_revision=expected_revision, actual_revision=current_revision,
                                  reason="identity_changed", expected_identity=document.project_id,
                                  actual_identity=project_id)


def _civil_payload(value, label):
    payload = _json_payload(value, label)
    if not isinstance(payload, dict):
        raise ManifestError(f"{label} must be a JSON object.")
    size = len(json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    if size > 1024 * 1024:
        raise ManifestError(f"{label} exceeds the 1 MiB Civil edit limit.")
    return payload


def _civil_format(path):
    extension = path.suffix.lower()
    if extension not in (".iac", ".iach"):
        raise ManifestError(f"Civil edits require a .iac or .iach project, not {extension!r}.")
    return extension[1:]


def _civil_finish(invoke, source, temporary, result, document, reference, project_id):
    if result.get("project_id") != project_id:
        raise ManifestError("The Civil writer published a different project id.")
    revision = str(result.get("revision"))
    if not _revision_text(revision) or int(revision) != int(reference.revision) + 1:
        raise ManifestError("The Civil writer did not publish the next revision.")
    saved_id, saved_revision = _civil_inspect(invoke, temporary, reference.document)
    if saved_id != project_id or saved_revision != revision:
        raise ManifestError("The saved Civil edit did not preserve its project identity or revision.")
    source_id, source_revision = _civil_inspect(invoke, source, reference.document)
    if source_revision != reference.revision:
        raise ProjectEditConflict(reference.document, kind=reference.kind, resource=reference.resource,
                                  expected_revision=reference.revision, actual_revision=source_revision,
                                  reason="changed_during_edit", expected_identity=project_id,
                                  actual_identity=source_id)
    if source_id != project_id:
        raise ProjectEditConflict(reference.document, kind=reference.kind, resource=reference.resource,
                                  expected_revision=reference.revision, actual_revision=source_revision,
                                  reason="identity_changed", expected_identity=project_id,
                                  actual_identity=source_id)
    return revision


def _civil_read_alignment(invoke, path, resource, route_id, profile_id=None):
    arguments = dict(project_path=str(path), route_id=route_id)
    if profile_id is not None:
        arguments["profile_id"] = profile_id
    try:
        return invoke("iac.project.read_alignment", **arguments)
    except Exception as error:
        raise ManifestError(f"Could not read Civil alignment {resource!r}: {error}") from error


def replace_civil_route(manifest_path, reference, alignment):
    """Replace one Civil route alignment through the native iac.project.edit_alignment writer."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iac")
    if reference.kind != "route":
        raise ManifestError("Civil route edits require kind 'route'.")
    payload = _civil_payload(alignment, "Civil route alignment")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _civil_invoke()
    project_id, current_revision = _civil_inspect(invoke, path, reference.document)
    _civil_verify(document, reference, project_id, current_revision, reference.revision)
    previous_response = _civil_read_alignment(invoke, path, reference.resource, reference.resource)
    previous = previous_response.get("alignment")
    if not isinstance(previous, dict) or str(previous_response.get("revision")) != current_revision:
        raise ManifestError(f"Could not read Civil route {reference.resource!r}.")
    with TemporaryDirectory(dir=path.parent) as directory:
        temporary = Path(directory) / path.name
        try:
            result = invoke("iac.project.edit_alignment", project_path=str(path),
                            expected_project_id=project_id, expected_revision=reference.revision,
                            output_path=str(temporary), output_format=_civil_format(path),
                            routes=[{"id": reference.resource, "alignment": payload}])
        except Exception as error:
            raise ManifestError(f"Civil route edit failed: {error}") from error
        revision = _civil_finish(invoke, path, temporary, result, document, reference, project_id)
        _civil_read_alignment(invoke, temporary, reference.resource, reference.resource)
        os.replace(temporary, path)
    return dict(schema=EDIT_SCHEMA, operation="replace", domain="iac", document=reference.document,
                kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                revision=revision, previous=previous, changes=payload)


def _civil_profile_route(path, document, reference):
    from iac_algorithms import CivilProject
    try:
        with closing(CivilProject.from_file(str(path))) as project:
            offset = 0
            while True:
                page = project.list_resources(resource="profiles", offset=offset, limit=64,
                                              revision=reference.revision)
                for item in page.get("items", []):
                    if item.get("id") == reference.resource:
                        route_id = item.get("route_id")
                        if isinstance(route_id, str) and route_id:
                            return route_id
                        raise ManifestError(f"Civil profile {reference.resource!r} has no route.")
                next_offset = page.get("next_offset")
                if next_offset is None or next_offset <= offset:
                    break
                offset = next_offset
    except ManifestError:
        raise
    except Exception as error:
        raise ManifestError(f"Could not list Civil profiles in {document.id!r}: {error}") from error
    raise ManifestError(f"Civil profile {reference.resource!r} does not exist in {document.id!r}.")


def replace_civil_profile(manifest_path, reference, profile):
    """Replace one Civil profile through the native iac.project.edit_alignment writer."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iac")
    if reference.kind != "profile":
        raise ManifestError("Civil profile edits require kind 'profile'.")
    payload = _civil_payload(profile, "Civil profile")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _civil_invoke()
    project_id, current_revision = _civil_inspect(invoke, path, reference.document)
    _civil_verify(document, reference, project_id, current_revision, reference.revision)
    route_id = _civil_profile_route(path, document, reference)
    previous_response = _civil_read_alignment(invoke, path, reference.resource, route_id, reference.resource)
    previous = previous_response.get("profile")
    if not isinstance(previous, dict) or str(previous_response.get("revision")) != current_revision:
        raise ManifestError(f"Could not read Civil profile {reference.resource!r}.")
    with TemporaryDirectory(dir=path.parent) as directory:
        temporary = Path(directory) / path.name
        try:
            result = invoke("iac.project.edit_alignment", project_path=str(path),
                            expected_project_id=project_id, expected_revision=reference.revision,
                            output_path=str(temporary), output_format=_civil_format(path),
                            profiles=[{"id": reference.resource, "route_id": route_id, "profile": payload}])
        except Exception as error:
            raise ManifestError(f"Civil profile edit failed: {error}") from error
        revision = _civil_finish(invoke, path, temporary, result, document, reference, project_id)
        _civil_read_alignment(invoke, temporary, reference.resource, route_id, reference.resource)
        os.replace(temporary, path)
    return dict(schema=EDIT_SCHEMA, operation="replace", domain="iac", document=reference.document,
                kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                revision=revision, previous=previous, changes=payload)


def _civil_read_corridor(invoke, path, resource):
    try:
        return invoke("iac.project.read_corridor", project_path=str(path), corridor_id=resource)
    except Exception as error:
        raise ManifestError(f"Could not read Civil corridor {resource!r}: {error}") from error


def replace_civil_corridor(manifest_path, reference, corridor):
    """Replace one Civil corridor through the native iac.project.edit_design writer."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iac")
    if reference.kind != "corridor":
        raise ManifestError("Civil corridor edits require kind 'corridor'.")
    payload = _civil_payload(corridor, "Civil corridor")
    if payload.get("id") != reference.resource:
        raise ManifestError(f"Corridor id {payload.get('id')!r} does not match edit target {reference.resource!r}.")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _civil_invoke()
    project_id, current_revision = _civil_inspect(invoke, path, reference.document)
    _civil_verify(document, reference, project_id, current_revision, reference.revision)
    previous_response = _civil_read_corridor(invoke, path, reference.resource)
    previous = previous_response.get("corridor")
    if not isinstance(previous, dict) or str(previous_response.get("revision")) != current_revision:
        raise ManifestError(f"Could not read Civil corridor {reference.resource!r}.")
    with TemporaryDirectory(dir=path.parent) as directory:
        temporary = Path(directory) / path.name
        try:
            result = invoke("iac.project.edit_design", project_path=str(path),
                            expected_project_id=project_id, expected_revision=reference.revision,
                            output_path=str(temporary), output_format=_civil_format(path),
                            corridors=[payload])
        except Exception as error:
            raise ManifestError(f"Civil corridor edit failed: {error}") from error
        revision = _civil_finish(invoke, path, temporary, result, document, reference, project_id)
        _civil_read_corridor(invoke, temporary, reference.resource)
        os.replace(temporary, path)
    return dict(schema=EDIT_SCHEMA, operation="replace", domain="iac", document=reference.document,
                kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                revision=revision, previous=previous, changes=payload)


def _civil_read_template(invoke, path, resource):
    try:
        response = invoke("iac.project.read_section_template", project_path=str(path), template_id=resource)
    except Exception as error:
        raise ManifestError(f"Could not read Civil section template {resource!r}: {error}") from error
    if not isinstance(response, dict) or not isinstance(response.get("template"), dict):
        raise ManifestError(f"Could not read Civil section template {resource!r}.")
    return response


def replace_civil_section_template(manifest_path, reference, template):
    """Replace one Civil section template through the native iac.project.edit_design writer."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iac")
    if reference.kind != "section_template":
        raise ManifestError("Civil section template edits require kind 'section_template'.")
    payload = _civil_payload(template, "Civil section template")
    if payload.get("id") != reference.resource:
        raise ManifestError(
            f"Section template id {payload.get('id')!r} does not match edit target {reference.resource!r}.")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _civil_invoke()
    project_id, current_revision = _civil_inspect(invoke, path, reference.document)
    _civil_verify(document, reference, project_id, current_revision, reference.revision)
    previous = _civil_read_template(invoke, path, reference.resource).get("template")
    with TemporaryDirectory(dir=path.parent) as directory:
        temporary = Path(directory) / path.name
        try:
            result = invoke("iac.project.edit_design", project_path=str(path),
                            expected_project_id=project_id, expected_revision=reference.revision,
                            output_path=str(temporary), output_format=_civil_format(path),
                            section_templates=[payload])
        except Exception as error:
            raise ManifestError(f"Civil section template edit failed: {error}") from error
        revision = _civil_finish(invoke, path, temporary, result, document, reference, project_id)
        saved = _civil_read_template(invoke, temporary, reference.resource).get("template")
        if not isinstance(saved, dict) or saved.get("id") != reference.resource:
            raise ManifestError("The saved Civil edit does not contain the replaced section template.")
        os.replace(temporary, path)
    return dict(schema=EDIT_SCHEMA, operation="replace", domain="iac", document=reference.document,
                kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                revision=revision, previous=previous, changes=payload)


_CIVIL_DESIGN_KINDS = ("route", "profile", "corridor", "section_template")
_CIVIL_RESTORABLE_KINDS = set(_CIVIL_DESIGN_KINDS)
_CIVIL_LIST_RESOURCES = {
    "route": "routes", "profile": "profiles", "tin": "tins", "sample_line_group": "sample_line_groups",
    "section_template": "section_templates", "corridor": "corridors", "site": "sites",
    "catchment": "catchments", "pressure_network": "pressure_networks", "control_network": "control_networks",
}
_CIVIL_INSPECT_FIELDS = {
    "route": "routes", "profile": "profiles", "tin": "tins", "sample_line_group": "sample_line_groups",
    "corridor": "corridors", "pipe_network": "pipe_networks", "grid": "grids", "road": "roads",
    "site": "sites", "catchment": "catchments", "pressure_network": "pressure_networks",
    "control_network": "control_networks",
}
_CIVIL_DELETE_KINDS = set(_CIVIL_LIST_RESOURCES) | {"pipe_network", "grid", "road"}


def _civil_id(value, label):
    if not isinstance(value, str) or not value or len(value) > 128 or any(ord(char) < 32 for char in value):
        raise ManifestError(f"{label} must be a native resource ID.")
    return value


def _civil_items(invoke, path, document_id, resource, revision=None):
    items = []
    offset = 0
    while True:
        arguments = dict(project_path=str(path), resource=resource, offset=offset, limit=64)
        if revision is not None:
            arguments["revision"] = revision
        try:
            page = invoke("iac.project.list_resources", **arguments)
        except Exception as error:
            raise ManifestError(f"Could not list Civil resources {resource!r} in {document_id!r}: {error}") from error
        rows = page.get("items")
        if not isinstance(rows, list):
            raise ManifestError(f"The Civil binding returned an invalid {resource!r} resource page.")
        items.extend(row for row in rows if isinstance(row, dict))
        next_offset = page.get("next_offset")
        if next_offset is None:
            return items
        if not isinstance(next_offset, int) or next_offset <= offset:
            raise ManifestError(f"The Civil binding returned an invalid {resource!r} next offset.")
        offset = next_offset


def _civil_inspect_summary(invoke, path, document_id):
    try:
        summary = invoke("iac.project.inspect", project_path=str(path))
    except Exception as error:
        raise ManifestError(f"Could not inspect Civil project {document_id!r}: {error}") from error
    if not isinstance(summary, dict):
        raise ManifestError(f"The Civil binding returned an invalid project summary for {document_id!r}.")
    return summary


def _civil_create(manifest_path, document_id, revision, kind, resource_id, payload, route_id=None):
    manifest = read_manifest(manifest_path)
    reference = ElementReference(document_id, kind, resource_id, revision)
    document = _reference(manifest, reference, "iac")
    if kind not in _CIVIL_DESIGN_KINDS:
        raise ManifestError(f"Civil resource creation supports {', '.join(_CIVIL_DESIGN_KINDS)} resources.")
    _identifier(resource_id, f"Civil {kind} id")
    labels = {"route": "Civil route alignment", "profile": "Civil profile",
              "corridor": "Civil corridor", "section_template": "Civil section template"}
    data = _civil_payload(payload, labels[kind])
    if kind in ("corridor", "section_template") and data.get("id") != resource_id:
        raise ManifestError(f"{kind.replace('_', ' ').title()} id {data.get('id')!r} does not match "
                            f"creation target {resource_id!r}.")
    if kind == "profile":
        _civil_id(route_id, "Civil profile route id")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _civil_invoke()
    project_id, current_revision = _civil_inspect(invoke, path, document_id)
    _civil_verify(document, reference, project_id, current_revision, revision)
    resource_name = _CIVIL_LIST_RESOURCES[kind]
    if any(item.get("id") == resource_id
           for item in _civil_items(invoke, path, document_id, resource_name, revision)):
        raise ManifestError(f"{kind} {resource_id!r} already exists in {document_id!r}.")
    with TemporaryDirectory(dir=path.parent) as directory:
        temporary = Path(directory) / path.name
        try:
            if kind == "route":
                result = invoke("iac.project.edit_alignment", project_path=str(path),
                                expected_project_id=project_id, expected_revision=revision,
                                output_path=str(temporary), output_format=_civil_format(path),
                                routes=[{"id": resource_id, "alignment": data}])
            elif kind == "profile":
                result = invoke("iac.project.edit_alignment", project_path=str(path),
                                expected_project_id=project_id, expected_revision=revision,
                                output_path=str(temporary), output_format=_civil_format(path),
                                profiles=[{"id": resource_id, "route_id": route_id, "profile": data}])
            elif kind == "corridor":
                result = invoke("iac.project.edit_design", project_path=str(path),
                                expected_project_id=project_id, expected_revision=revision,
                                output_path=str(temporary), output_format=_civil_format(path),
                                corridors=[data])
            else:
                result = invoke("iac.project.edit_design", project_path=str(path),
                                expected_project_id=project_id, expected_revision=revision,
                                output_path=str(temporary), output_format=_civil_format(path),
                                section_templates=[data])
        except Exception as error:
            raise ManifestError(f"Civil {kind} creation failed: {error}") from error
        new_revision = _civil_finish(invoke, path, temporary, result, document, reference, project_id)
        if kind == "route":
            _civil_read_alignment(invoke, temporary, resource_id, resource_id)
        elif kind == "profile":
            _civil_read_alignment(invoke, temporary, resource_id, route_id, resource_id)
        elif kind == "corridor":
            _civil_read_corridor(invoke, temporary, resource_id)
        else:
            saved = _civil_read_template(invoke, temporary, resource_id).get("template")
            if not isinstance(saved, dict) or saved.get("id") != resource_id:
                raise ManifestError("The saved Civil edit does not contain the created section template.")
        os.replace(temporary, path)
    record = dict(schema=EDIT_SCHEMA, operation="create", domain="iac", document=document_id,
                  kind=kind, resource=resource_id, previous_revision=revision, revision=new_revision,
                  previous=None, changes=data)
    if kind == "profile":
        record["route_id"] = route_id
    return record


def create_civil_route(manifest_path, document_id, revision, route_id, alignment):
    """Create one Civil route alignment through the native iac.project.edit_alignment writer."""
    return _civil_create(manifest_path, document_id, revision, "route", route_id, alignment)


def create_civil_profile(manifest_path, document_id, revision, profile_id, route_id, profile):
    """Create one Civil profile through the native iac.project.edit_alignment writer."""
    return _civil_create(manifest_path, document_id, revision, "profile", profile_id, profile, route_id=route_id)


def create_civil_corridor(manifest_path, document_id, revision, corridor):
    """Create one Civil corridor through the native iac.project.edit_design writer."""
    corridor_id = corridor.get("id") if isinstance(corridor, dict) else None
    _civil_id(corridor_id, "Civil corridor id")
    return _civil_create(manifest_path, document_id, revision, "corridor", corridor_id, corridor)


def create_civil_section_template(manifest_path, document_id, revision, template):
    """Create one Civil section template through the native iac.project.edit_design writer."""
    template_id = template.get("id") if isinstance(template, dict) else None
    _civil_id(template_id, "Civil section template id")
    return _civil_create(manifest_path, document_id, revision, "section_template", template_id, template)


def delete_civil_resource(manifest_path, reference):
    """Delete one Civil resource through the native iac.project.delete_resources writer."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iac")
    if reference.kind not in _CIVIL_DELETE_KINDS:
        raise ManifestError(f"Civil resource deletion supports {', '.join(sorted(_CIVIL_DELETE_KINDS))} kinds.")
    edges = _dependency_edges(manifest, reference.document, reference.kind, reference.resource)
    if edges:
        described = "; ".join(
            f"{edge.dependent.document}:{edge.dependent.kind}/{edge.dependent.resource} <- "
            f"{edge.source.document}:{edge.source.kind}/{edge.source.resource}" for edge in edges)
        raise ManifestError(
            f"{reference.kind} {reference.resource!r} is referenced by project dependencies ({described}); "
            "update the manifest dependencies in the same change before deleting it.")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    invoke = _civil_invoke()
    project_id, current_revision = _civil_inspect(invoke, path, reference.document)
    _civil_verify(document, reference, project_id, current_revision, reference.revision)
    previous = None
    extra = {}
    if reference.kind == "route":
        previous = _civil_read_alignment(invoke, path, reference.resource, reference.resource).get("alignment")
    elif reference.kind == "profile":
        route_id = _civil_profile_route(path, document, reference)
        extra["route_id"] = route_id
        previous = _civil_read_alignment(
            invoke, path, reference.resource, route_id, reference.resource).get("profile")
    elif reference.kind == "corridor":
        previous = _civil_read_corridor(invoke, path, reference.resource).get("corridor")
    elif reference.kind == "section_template":
        previous = _civil_read_template(invoke, path, reference.resource).get("template")
    if reference.kind in _CIVIL_RESTORABLE_KINDS and not isinstance(previous, dict):
        raise ManifestError(f"Could not read Civil {reference.kind} {reference.resource!r}.")
    before = None
    count_field = _CIVIL_INSPECT_FIELDS.get(reference.kind)
    if reference.kind not in _CIVIL_LIST_RESOURCES:
        before = _civil_inspect_summary(invoke, path, reference.document).get(count_field)
        if not isinstance(before, int) or before < 1:
            raise ManifestError(f"Civil {reference.kind} {reference.resource!r} does not exist in "
                                f"{reference.document!r}.")
    elif not any(item.get("id") == reference.resource for item in _civil_items(
            invoke, path, reference.document, _CIVIL_LIST_RESOURCES[reference.kind], reference.revision)):
        raise ManifestError(f"Civil {reference.kind} {reference.resource!r} does not exist in "
                            f"{reference.document!r}.")
    with TemporaryDirectory(dir=path.parent) as directory:
        temporary = Path(directory) / path.name
        try:
            result = invoke("iac.project.delete_resources", project_path=str(path),
                            expected_project_id=project_id, expected_revision=reference.revision,
                            output_path=str(temporary), output_format=_civil_format(path),
                            resources=[{"kind": reference.kind, "id": reference.resource}])
        except Exception as error:
            raise ManifestError(f"Civil {reference.kind} deletion failed: {error}") from error
        new_revision = _civil_finish(invoke, path, temporary, result, document, reference, project_id)
        if reference.kind in _CIVIL_LIST_RESOURCES:
            if any(item.get("id") == reference.resource for item in _civil_items(
                    invoke, temporary, reference.document,
                    _CIVIL_LIST_RESOURCES[reference.kind], new_revision)):
                raise ManifestError(f"The saved Civil edit still contains {reference.kind} {reference.resource!r}.")
        else:
            after = _civil_inspect_summary(invoke, temporary, reference.document).get(count_field)
            if after != before - 1:
                raise ManifestError(f"The saved Civil edit did not remove {reference.kind} {reference.resource!r}.")
        os.replace(temporary, path)
    record = dict(schema=EDIT_SCHEMA, operation="delete", domain="iac", document=reference.document,
                  kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                  revision=new_revision, previous=previous, changes=None)
    record.update(extra)
    return record


def edit_mining_rows(manifest_path, reference, rows):
    """Update attribute rows of one Mining project through the native Port commit path."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iam")
    if reference.kind != "attribute":
        raise ManifestError("Mining edits support attribute columns (kind 'attribute').")
    edits = _rows(rows)
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    try:
        import iam
    except (ImportError, OSError) as error:
        raise ManifestError("The native Mining binding is unavailable.") from error
    try:
        with TemporaryDirectory(dir=path.parent) as directory:
            temporary = Path(directory) / path.name
            with iam.open(path) as port:
                _mining_verify(document, reference, port.project_id, port.revision, reference.revision)
                try:
                    values = port.attribute_values(reference.resource)
                except Exception as error:
                    raise ManifestError(f"Could not read attribute column {reference.resource!r}: {error}") from error
                previous = {}
                for key in edits:
                    index = int(key)
                    if index >= len(values):
                        raise ManifestError(f"Row {index} is outside attribute column {reference.resource!r}.")
                    previous[key] = values[index]
                try:
                    revision = port.commit_attribute_rows(
                        reference.resource, {int(key): value for key, value in edits.items()},
                        expected_revision=int(reference.revision))
                    port.save(temporary)
                except Exception as error:
                    raise ManifestError(f"Mining edit failed: {error}") from error
            try:
                with iam.open(temporary) as check:
                    if str(check.revision) != str(revision):
                        raise ManifestError("The saved Mining edit did not preserve its revision.")
                    saved = check.attribute_values(reference.resource)
                    for key, value in edits.items():
                        stored = saved[int(key)]
                        if stored != value and not (
                                type(stored) in (int, float) and type(value) in (int, float) and stored == value):
                            raise ManifestError("The saved Mining edit did not preserve the edited rows.")
                with iam.open(path) as current:
                    if str(current.revision) != reference.revision:
                        raise ProjectEditConflict(
                            reference.document, kind=reference.kind, resource=reference.resource,
                            expected_revision=reference.revision, actual_revision=str(current.revision),
                            reason="changed_during_edit")
            except ManifestError:
                raise
            except Exception as error:
                raise ManifestError(f"Could not verify the saved Mining edit: {error}") from error
            os.replace(temporary, path)
    except ManifestError:
        raise
    except OSError as error:
        raise ManifestError(f"Could not publish the Mining edit: {error}") from error
    return dict(schema=EDIT_SCHEMA, operation="edit", domain="iam", document=reference.document,
                kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                revision=str(revision), previous=previous, changes=edits)


def _mining_edit(value, label):
    raw = _json_payload(value, label)
    if not isinstance(raw, dict) or not raw.keys() <= {"put", "attach", "erase"}:
        raise ManifestError(f"{label} accepts only put, attach and erase.")
    def entries(name):
        item = raw.get(name, [])
        if isinstance(item, dict):
            return [item]
        if not isinstance(item, list):
            raise ManifestError(f"{label} {name} must be an object or array of objects.")
        return item
    puts = entries("put")
    attaches = entries("attach")
    erases = entries("erase")
    if not (puts or attaches or erases):
        raise ManifestError(f"{label} must name at least one put, attach or erase.")
    if len(puts) > 64 or len(attaches) > 128 or len(erases) > 128:
        raise ManifestError(f"{label} exceeds the Mining transaction entry limits.")
    normalized = {"put": [], "attach": [], "erase": []}
    for payload in puts:
        if not isinstance(payload, dict) or not payload:
            raise ManifestError(f"{label} put entries must be non-empty JSON objects.")
        normalized["put"].append(payload)
    for item in attaches:
        if not isinstance(item, dict) or not {"element"} < item.keys() or item.keys() - {"element", "geometry", "geometry_ids"}:
            raise ManifestError(f"{label} attach entries require element and geometry.")
        element = item["element"]
        geometry = item.get("geometry", item.get("geometry_ids"))
        if "geometry" in item and "geometry_ids" in item:
            raise ManifestError(f"{label} attach entries name geometry once.")
        if isinstance(geometry, str):
            geometry = [geometry]
        if not isinstance(geometry, list) or not 1 <= len(geometry) <= 256:
            raise ManifestError(f"{label} attach entries need between 1 and 256 geometry ids.")
        values = [element, *geometry]
        if any(not isinstance(value, str) or not 1 <= len(value) <= 128 or any(ord(c) < 32 for c in value)
               for value in values):
            raise ManifestError(f"{label} attach entries must use printable resource ids.")
        normalized["attach"].append({"element": element, "geometry": list(geometry)})
    for item in erases:
        if not isinstance(item, dict) or item.keys() != {"type", "id"}:
            raise ManifestError(f"{label} erase entries require type and id.")
        kind, identifier = item["type"], item["id"]
        if kind not in _MINED_ERASE_TYPES:
            raise ManifestError(f"{label} erase type {kind!r} is not supported.")
        if not isinstance(identifier, str) or not 1 <= len(identifier) <= 128 or any(ord(c) < 32 for c in identifier):
            raise ManifestError(f"{label} erase entries must use printable resource ids.")
        normalized["erase"].append({"type": kind, "id": identifier})
    size = len(json.dumps(normalized, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    if size > _MINED_EDIT_BYTES_LIMIT:
        raise ManifestError(f"{label} exceeds the {_MINED_EDIT_BYTES_LIMIT} byte Mining transaction limit.")
    return normalized


def edit_mining_transaction(manifest_path, document_id, revision, edit, inverse):
    """Apply one declarative Mining resource transaction and record its explicit inverse."""
    manifest = read_manifest(manifest_path)
    documents = {document.id: document for document in manifest.documents}
    document = documents.get(document_id)
    if document is None:
        raise ManifestError(f"Unknown manifest document {document_id!r}.")
    if document.domain != "iam":
        raise ManifestError(f"Edit target {document_id!r} is not a IAM document.")
    if not _revision_text(revision):
        raise ManifestError("Provide the document revision as a canonical unsigned integer.")
    changes = _mining_edit(edit, "Mining transaction")
    inverse_edit = _mining_edit(inverse, "Mining transaction inverse")
    reference = ElementReference(document_id, "transaction", document_id, revision)
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    try:
        import iam
    except (ImportError, OSError) as error:
        raise ManifestError("The native Mining binding is unavailable.") from error
    try:
        with TemporaryDirectory(dir=path.parent) as directory:
            temporary = Path(directory) / path.name
            with iam.open(path) as port:
                _mining_verify(document, reference, port.project_id, port.revision, revision)
                project_id = port.project_id
                try:
                    for payload in changes["put"]:
                        port.put(payload)
                    for item in changes["attach"]:
                        port.attach(item["element"], item["geometry"])
                    for item in changes["erase"]:
                        port.erase(getattr(iam._abi, "RESOURCE_" + _MINED_ERASE_TYPES[item["type"]]),
                                   item["id"])
                    port.dry_run()
                    next_revision = port.commit(expected_revision=int(revision))
                    port.save(temporary)
                except Exception as error:
                    raise ManifestError(f"Mining transaction failed: {error}") from error
            try:
                with iam.open(temporary) as check:
                    if str(check.revision) != str(next_revision) or check.project_id != project_id:
                        raise ManifestError("The saved Mining transaction did not preserve its revision or identity.")
                with iam.open(path) as current:
                    if str(current.revision) != revision:
                        raise ProjectEditConflict(
                            document_id, kind="transaction", resource=document_id,
                            expected_revision=revision, actual_revision=str(current.revision),
                            reason="changed_during_edit", expected_identity=project_id,
                            actual_identity=current.project_id)
                    if current.project_id != project_id:
                        raise ProjectEditConflict(
                            document_id, kind="transaction", resource=document_id,
                            expected_revision=revision, actual_revision=str(current.revision),
                            reason="identity_changed", expected_identity=project_id,
                            actual_identity=current.project_id)
            except ManifestError:
                raise
            except Exception as error:
                raise ManifestError(f"Could not verify the saved Mining transaction: {error}") from error
            os.replace(temporary, path)
    except ManifestError:
        raise
    except OSError as error:
        raise ManifestError(f"Could not publish the Mining transaction: {error}") from error
    return dict(schema=EDIT_SCHEMA, operation="transaction", domain="iam", document=document_id,
                kind="transaction", resource=document_id, previous_revision=revision,
                revision=str(next_revision), previous=inverse_edit, changes=changes)


def _mining_field_payload(value):
    payload = _json_payload(value, "Mining field")
    if not isinstance(payload, dict):
        raise ManifestError("A Mining field must be a JSON object.")
    field_id = payload.get("id")
    if not isinstance(field_id, str) or not 1 <= len(field_id) <= 128 or any(ord(char) < 32 for char in field_id):
        raise ManifestError("A Mining field needs a printable id.")
    size = len(json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    if size > 1024 * 1024:
        raise ManifestError("The Mining field exceeds the 1 MiB edit limit.")
    return payload


def replace_mining_field(manifest_path, reference, field):
    """Replace one Mining field definition through the native Port put/commit path."""
    manifest = read_manifest(manifest_path)
    document = _reference(manifest, reference, "iam")
    if reference.kind != "field":
        raise ManifestError("Mining field edits require kind 'field'.")
    payload = _mining_field_payload(field)
    if payload["id"] != reference.resource:
        raise ManifestError(f"Mining field id {payload['id']!r} does not match edit target {reference.resource!r}.")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    try:
        import iam
    except (ImportError, OSError) as error:
        raise ManifestError("The native Mining binding is unavailable.") from error
    try:
        with TemporaryDirectory(dir=path.parent) as directory:
            temporary = Path(directory) / path.name
            with iam.open(path) as port:
                _mining_verify(document, reference, port.project_id, port.revision, reference.revision)
                project_id = port.project_id
                try:
                    previous = port.resource(iam._abi.RESOURCE_FIELD, reference.resource)
                except Exception as error:
                    raise ManifestError(f"Could not read Mining field {reference.resource!r}: {error}") from error
                if not isinstance(previous, dict):
                    raise ManifestError(f"Could not read Mining field {reference.resource!r}.")
                try:
                    port.put({"fields": [payload]})
                    port.dry_run()
                    revision = port.commit(expected_revision=int(reference.revision))
                    port.save(temporary)
                except Exception as error:
                    raise ManifestError(f"Mining field edit failed: {error}") from error
            try:
                with iam.open(temporary) as check:
                    if str(check.revision) != str(revision) or check.project_id != project_id:
                        raise ManifestError("The saved Mining edit did not preserve its revision or identity.")
                    stored = check.resource(iam._abi.RESOURCE_FIELD, reference.resource)
                    if not isinstance(stored, dict) or any(stored.get(key) != value for key, value in payload.items()):
                        raise ManifestError("The saved Mining edit did not preserve the edited field.")
                with iam.open(path) as current:
                    if str(current.revision) != reference.revision:
                        raise ProjectEditConflict(
                            reference.document, kind=reference.kind, resource=reference.resource,
                            expected_revision=reference.revision, actual_revision=str(current.revision),
                            reason="changed_during_edit", expected_identity=project_id,
                            actual_identity=current.project_id)
                    if current.project_id != project_id:
                        raise ProjectEditConflict(
                            reference.document, kind=reference.kind, resource=reference.resource,
                            expected_revision=reference.revision, actual_revision=str(current.revision),
                            reason="identity_changed", expected_identity=project_id,
                            actual_identity=current.project_id)
            except ManifestError:
                raise
            except Exception as error:
                raise ManifestError(f"Could not verify the saved Mining edit: {error}") from error
            os.replace(temporary, path)
    except ManifestError:
        raise
    except OSError as error:
        raise ManifestError(f"Could not publish the Mining edit: {error}") from error
    return dict(schema=EDIT_SCHEMA, operation="replace", domain="iam", document=reference.document,
                kind=reference.kind, resource=reference.resource, previous_revision=reference.revision,
                revision=str(revision), previous=previous, changes=payload)


def _modeler_reference(manifest, reference):
    if not isinstance(reference, ElementReference):
        raise ManifestError("Project edits require a versioned element reference.")
    documents = {document.id: document for document in manifest.documents}
    document = documents.get(reference.document)
    if document is None:
        raise ManifestError(f"Unknown manifest document {reference.document!r}.")
    if document.domain != "modeler":
        raise ManifestError(f"Edit target {reference.document!r} is not a MODELER document.")
    if reference.kind != "brep":
        raise ManifestError("Modeler edits require kind 'brep'.")
    if reference.resource != document.id:
        raise ManifestError("Modeler edits target the single B-rep resource named by its document id.")
    if not isinstance(reference.revision, str) or not _DIGEST.fullmatch(reference.revision):
        raise ManifestError("Provide the B-rep document digest as sha256:<64 hex>.")
    return document


def _modeler_payload(value):
    payload = _json_payload(value, "Modeler B-rep payload", raw_text=True)
    if not isinstance(payload, dict):
        raise ManifestError("A Modeler B-rep payload must be a JSON object.")
    if payload.get("schema_version") != 1 or payload.get("representation") != "brep.iax-md-json-v1":
        raise ManifestError("A Modeler B-rep payload must use the existing brep.iax-md-json-v1 representation.")
    metadata = payload.get("metadata")
    if not isinstance(metadata, dict):
        raise ManifestError("A Modeler B-rep payload needs source frame and unit metadata.")
    frame, unit, scale = metadata.get("coordinate_frame"), metadata.get("length_unit"), metadata.get("unit_to_meters")
    if (not isinstance(frame, str) or not frame.strip() or not isinstance(unit, str) or not unit.strip()
            or type(scale) not in (int, float) or not isfinite(scale) or scale <= 0):
        raise ManifestError("A Modeler B-rep payload must declare its source frame, length unit and positive metric scale.")
    if not isinstance(payload.get("body_json"), str) or not payload["body_json"].strip():
        raise ManifestError("A Modeler B-rep payload needs its native body JSON.")
    size = len(json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8"))
    if size > 64 * 1024 * 1024:
        raise ManifestError("The Modeler B-rep payload exceeds the 64 MiB edit limit.")
    return payload


def _validate_modeler_payload(payload):
    try:
        from iam_algorithms import Library
    except (ImportError, OSError) as error:
        raise ManifestError("The native Modeler binding is unavailable.") from error
    try:
        with Library(_load_providers=False).create_geometry(payload) as body:
            exported = body.to_payload()
        if not isinstance(exported, dict) or exported.get("representation") != payload["representation"]:
            raise ManifestError("The native Modeler reader did not accept the B-rep payload.")
    except ManifestError:
        raise
    except Exception as error:
        raise ManifestError(f"The native Modeler reader rejected the B-rep payload: {error}") from error


def replace_modeler_brep(manifest_path, reference, resource):
    """Replace a Modeler B-rep geometry payload and publish its new content digest."""
    manifest = read_manifest(manifest_path)
    document = _modeler_reference(manifest, reference)
    payload = _modeler_payload(resource)
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    current_bytes = path.read_bytes()
    current_digest = "sha256:" + hashlib.sha256(current_bytes).hexdigest()
    if current_digest != reference.revision:
        raise ProjectEditConflict(document.id, kind="brep", resource=document.id,
                                  expected_revision=reference.revision, actual_revision=current_digest,
                                  expected_identity=document.digest, actual_identity=current_digest)
    _, previous = _read_json(path)
    previous_payload = _modeler_payload(previous)
    _validate_modeler_payload(payload)
    new_bytes = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    new_digest = "sha256:" + hashlib.sha256(new_bytes).hexdigest()
    if new_digest == current_digest:
        raise ManifestError("The new B-rep payload is identical to the current document; nothing to publish.")
    try:
        with TemporaryDirectory(dir=path.parent) as directory:
            temporary = Path(directory) / path.name
            temporary.write_bytes(new_bytes)
            if path.read_bytes() != current_bytes:
                raise ProjectEditConflict(document.id, kind="brep", resource=document.id,
                                          expected_revision=reference.revision, actual_revision=current_digest,
                                          reason="changed_during_edit", expected_identity=document.digest,
                                          actual_identity=current_digest)
            os.replace(temporary, path)
    except ManifestError:
        raise
    except OSError as error:
        raise ManifestError(f"Could not publish the Modeler B-rep edit: {error}") from error
    return dict(schema=EDIT_SCHEMA, operation="replace", domain="modeler", document=document.id,
                kind="brep", resource=document.id, previous_revision=reference.revision,
                revision=new_digest, previous=previous_payload, changes=payload)


def _edge_key(row):
    if not isinstance(row, dict) or row.keys() != {"dependent", "source"}:
        raise ManifestError("Each dependency needs a dependent and a source.")
    values = []
    for endpoint in (row["dependent"], row["source"]):
        if not isinstance(endpoint, dict) or endpoint.keys() != {"document", "kind", "resource"}:
            raise ManifestError("Each dependency endpoint requires document, kind and resource.")
        document, kind, resource = endpoint["document"], endpoint["kind"], endpoint["resource"]
        if not all(isinstance(value, str) for value in (document, kind, resource)):
            raise ManifestError("Dependency endpoints must use string document, kind and resource values.")
        values.append((document, kind, resource))
    return values[0], values[1]


def _edge_list(value, label):
    if not isinstance(value, (list, tuple)):
        raise ManifestError(f"{label} must be a list.")
    return list(value)


def edit_manifest_resources(manifest_path, output, *, add_documents=(), remove_documents=(),
                            add_dependencies=(), remove_dependencies=()):
    """Write a new manifest with added or removed documents and dependency edges; never overwrites output."""
    manifest = read_manifest(manifest_path)
    source = Path(manifest_path).resolve(strict=True)
    destination = Path(output).absolute()
    if destination.parent.resolve() != manifest.directory:
        raise ManifestError("The edited manifest must be saved beside the input so relative references stay valid.")
    if destination.exists() or destination.is_symlink():
        raise ManifestError("Provide a new manifest destination; existing manifests are not overwritten.")
    _, raw = _read_json(source)
    documents = list(raw["documents"])
    dependencies = list(raw.get("dependencies", []))
    adds = _edge_list(add_documents, "Added documents")
    removes = _edge_list(remove_documents, "Removed documents")
    if any(not isinstance(document, dict) or not {"id", "path"} <= document.keys()
           or document.keys() - {"id", "path", "kind"} for document in adds):
        raise ManifestError("Added documents require only id, path and an optional brep kind.")
    for document in adds:
        documents.append(dict(document))
    if not all(isinstance(document_id, str) for document_id in removes):
        raise ManifestError("Removed document ids must be strings.")
    if len(set(removes)) != len(removes):
        raise ManifestError("Removed document ids must be unique.")
    for document_id in removes:
        if document_id not in {document["id"] for document in documents if isinstance(document.get("id"), str)}:
            raise ManifestError(f"Unknown document {document_id!r} to remove.")
    if removes:
        removed_ids = set(removes)
        documents = [document for document in documents if document.get("id") not in removed_ids]
        if not documents:
            raise ManifestError("A manifest must reference at least one document.")
    removes_edges = _edge_list(remove_dependencies, "Removed dependencies")
    adds_edges = _edge_list(add_dependencies, "Added dependencies")
    known_edges = [_edge_key(row) for row in dependencies]
    for row in removes_edges:
        key = _edge_key(row)
        if key not in known_edges:
            raise ManifestError("A dependency edge to remove does not exist.")
        known_edges.remove(key)
        dependencies = [existing for existing in dependencies if _edge_key(existing) != key]
    for row in adds_edges:
        key = _edge_key(row)
        if key in known_edges:
            raise ManifestError("A dependency edge to add already exists.")
        known_edges.append(key)
        dependencies.append(dict(row))
    if removes:
        removed_ids = set(removes)
        for row in dependencies:
            dependent, origin = _edge_key(row)
            if dependent[0] in removed_ids or origin[0] in removed_ids:
                raise ManifestError(
                    f"Dependency {dependent[0]}:{dependent[1]}/{dependent[2]} <- "
                    f"{origin[0]}:{origin[1]}/{origin[2]} still references a removed document; "
                    "remove that dependency in the same edit.")
    candidate = dict(raw)
    candidate["documents"] = documents
    if dependencies or "dependencies" in candidate:
        candidate["dependencies"] = dependencies
    handle = NamedTemporaryFile("w", encoding="utf-8", newline="\n", dir=destination.parent,
                                prefix=".manifest-edit-", suffix=".json", delete=False)
    temporary = Path(handle.name)
    try:
        with handle:
            json.dump(candidate, handle, ensure_ascii=False, indent=2)
            handle.write("\n")
        updated = read_manifest(temporary)
        _resolve_documents(updated)
        if destination.exists() or destination.is_symlink():
            raise ManifestError("Provide a new manifest destination; existing manifests are not overwritten.")
        os.replace(temporary, destination)
    except ManifestError:
        if temporary.exists():
            temporary.unlink()
        raise
    except (OSError, TypeError, ValueError) as error:
        if temporary.exists():
            temporary.unlink()
        raise ManifestError(f"Could not write the edited manifest: {error}") from error
    return dict(
        schema=MANIFEST_EDIT_SCHEMA, manifest_id=updated.id,
        added_documents=[document["id"] for document in adds],
        removed_documents=list(removes),
        added_dependencies=len(adds_edges), removed_dependencies=len(removes_edges),
        document_count=len(updated.documents), dependency_count=len(updated.dependencies))


JOURNAL_SCHEMA = "iax.project-edit-journal/1"


class ProjectEditJournalError(ManifestError):
    """The native revision was committed, but its history has not reached the journal."""

    def __init__(self, result):
        self.committed_result = dict(result)
        super().__init__(
            f"Document {result['document']!r} committed revision {result['revision']}, "
            "but the edit journal could not be saved. Retry persist_history() on this session.")
_SESSION_ACTIONS = {
    "edit_fields", "edit_rows", "replace_resource", "create_resource", "delete_resource",
    "replace_civil_route", "replace_civil_profile", "replace_civil_corridor",
    "replace_civil_section_template", "replace_mining_field", "mining_transaction",
    "replace_modeler_brep", "create_civil_resource", "delete_civil_resource",
}


class ProjectEditSession:
    """Track applied cross-domain edits and undo or redo them as new forward revisions."""

    def __init__(self, manifest_path, *, journal_path=None):
        self._manifest_path = Path(manifest_path)
        manifest = read_manifest(self._manifest_path)
        self._manifest_id = manifest.id
        self._documents = {document.id: document for document in manifest.documents}
        self._revisions = {
            document.id: document.revision if document.revision is not None else document.digest
            for document in manifest.documents
        }
        self._done = []
        self._undone = []
        self.records = []
        self._journal_path = Path(journal_path).absolute() if journal_path is not None else None
        if self._journal_path is not None and self._journal_path.exists():
            self._load_journal()

    def _load_journal(self):
        try:
            data = json.loads(self._journal_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise ManifestError(f"Could not read the project edit journal: {error}") from error
        keys = {"schema", "manifest_id", "revisions", "done", "undone", "records"}
        if (not isinstance(data, dict) or data.keys() != keys or data.get("schema") != JOURNAL_SCHEMA
                or data.get("manifest_id") != self._manifest_id
                or not isinstance(data.get("revisions"), dict)
                or set(data["revisions"]) != set(self._documents)
                or any(value is not None and not isinstance(value, str) for value in data["revisions"].values())
                or not isinstance(data.get("records"), list)):
            raise ManifestError("The project edit journal does not match this project manifest.")
        def stack(name):
            if not isinstance(data[name], list):
                raise ManifestError("The project edit journal has an invalid edit stack.")
            result = []
            for item in data[name]:
                if (not isinstance(item, dict) or item.keys() != {"action", "record"}
                        or item["action"] not in _SESSION_ACTIONS or not isinstance(item["record"], dict)):
                    raise ManifestError("The project edit journal has an invalid edit stack entry.")
                result.append((item["record"], item["action"]))
            return result
        self._done = stack("done")
        self._undone = stack("undone")
        self._revisions = dict(data["revisions"])
        self.records = list(data["records"])

    def persist_history(self):
        """Save the current session history without modifying any project resource."""
        if self._journal_path is None:
            return
        payload = dict(
            schema=JOURNAL_SCHEMA, manifest_id=self._manifest_id, revisions=self._revisions,
            done=[dict(action=action, record=record) for record, action in self._done],
            undone=[dict(action=action, record=record) for record, action in self._undone],
            records=self.records)
        try:
            self._journal_path.parent.mkdir(parents=True, exist_ok=True)
            handle = NamedTemporaryFile("w", encoding="utf-8", newline="\n", dir=self._journal_path.parent,
                                        prefix=".edit-journal-", suffix=".json", delete=False)
            temporary = Path(handle.name)
            try:
                with handle:
                    json.dump(payload, handle, ensure_ascii=False, allow_nan=False)
                    handle.write("\n")
                os.replace(temporary, self._journal_path)
            except Exception:
                if temporary.exists():
                    temporary.unlink()
                raise
        except (OSError, TypeError, ValueError) as error:
            raise ManifestError(f"Could not write the project edit journal: {error}") from error

    def _persist_committed_edit(self, result):
        try:
            self.persist_history()
        except ManifestError as error:
            raise ProjectEditJournalError(result) from error

    def revision(self, document_id):
        if document_id not in self._documents:
            raise ManifestError(f"Unknown manifest document {document_id!r}.")
        return self._revisions[document_id]

    def _reference(self, target):
        document_id = target["document"]
        revision = self._revisions.get(document_id)
        if revision is None:
            raise ManifestError(f"Document {document_id!r} has no pinned version.")
        return ElementReference(document_id, target["kind"], target["resource"], str(revision)), str(revision)

    def _apply(self, action, target, forward):
        document_id = target["document"]
        reference, revision = self._reference(target)
        values = target["changes"] if forward else target["previous"]
        if action == "edit_fields":
            result = edit_architecture(self._manifest_path, reference, values)
        elif action == "replace_civil_route":
            result = replace_civil_route(self._manifest_path, reference, values)
        elif action == "replace_civil_profile":
            result = replace_civil_profile(self._manifest_path, reference, values)
        elif action == "replace_civil_corridor":
            result = replace_civil_corridor(self._manifest_path, reference, values)
        elif action == "replace_civil_section_template":
            result = replace_civil_section_template(self._manifest_path, reference, values)
        elif action == "create_civil_resource":
            if forward:
                result = _civil_create(self._manifest_path, document_id, revision, target["kind"],
                                       target["resource"], values, route_id=target.get("route_id"))
            else:
                result = delete_civil_resource(self._manifest_path, reference)
        elif action == "delete_civil_resource":
            if forward:
                result = delete_civil_resource(self._manifest_path, reference)
            else:
                result = _civil_create(self._manifest_path, document_id, revision, target["kind"],
                                       target["resource"], values, route_id=target.get("route_id"))
        elif action == "replace_mining_field":
            result = replace_mining_field(self._manifest_path, reference, values)
        elif action == "mining_transaction":
            if forward:
                result = edit_mining_transaction(
                    self._manifest_path, document_id, revision, target["changes"], target["previous"])
            else:
                result = edit_mining_transaction(
                    self._manifest_path, document_id, revision, target["previous"], target["changes"])
        elif action == "replace_modeler_brep":
            result = replace_modeler_brep(self._manifest_path, reference, values)
        elif action == "edit_rows":
            result = edit_mining_rows(self._manifest_path, reference,
                                      {int(key): value for key, value in values.items()})
        elif action == "replace_resource":
            result = replace_architecture_resource(self._manifest_path, reference, values)
        elif action == "create_resource":
            if forward:
                result = create_architecture_resource(
                    self._manifest_path, document_id, revision, target["kind"], values)
            else:
                result = delete_architecture_resource(self._manifest_path, reference)
        else:
            if forward:
                result = delete_architecture_resource(self._manifest_path, reference)
            else:
                result = create_architecture_resource(
                    self._manifest_path, document_id, revision, target["kind"], values)
        self._revisions[document_id] = result["revision"]
        return result

    def _record(self, result, action):
        self._revisions[result["document"]] = result["revision"]
        self._undone.clear()
        self._done.append((result, action))
        self.records.append(result)
        self._persist_committed_edit(result)
        return result

    def edit_architecture(self, reference, changes):
        return self._record(edit_architecture(self._manifest_path, reference, changes), "edit_fields")

    def replace_architecture(self, reference, resource):
        return self._record(
            replace_architecture_resource(self._manifest_path, reference, resource), "replace_resource")

    def create_architecture(self, document_id, kind, resource):
        if document_id not in self._documents:
            raise ManifestError(f"Unknown manifest document {document_id!r}.")
        revision = self._revisions.get(document_id)
        if revision is None:
            raise ManifestError(f"Document {document_id!r} has no pinned version.")
        return self._record(create_architecture_resource(
            self._manifest_path, document_id, str(revision), kind, resource), "create_resource")

    def delete_architecture(self, reference):
        return self._record(delete_architecture_resource(self._manifest_path, reference), "delete_resource")

    def replace_civil_route(self, reference, alignment):
        return self._record(replace_civil_route(self._manifest_path, reference, alignment), "replace_civil_route")

    def replace_civil_profile(self, reference, profile):
        return self._record(replace_civil_profile(self._manifest_path, reference, profile), "replace_civil_profile")

    def replace_civil_corridor(self, reference, corridor):
        return self._record(replace_civil_corridor(self._manifest_path, reference, corridor),
                            "replace_civil_corridor")

    def replace_civil_section_template(self, reference, template):
        return self._record(replace_civil_section_template(self._manifest_path, reference, template),
                            "replace_civil_section_template")

    def create_civil_route(self, document_id, route_id, alignment):
        if document_id not in self._documents:
            raise ManifestError(f"Unknown manifest document {document_id!r}.")
        revision = self._revisions.get(document_id)
        if revision is None:
            raise ManifestError(f"Document {document_id!r} has no pinned version.")
        return self._record(create_civil_route(
            self._manifest_path, document_id, str(revision), route_id, alignment), "create_civil_resource")

    def create_civil_profile(self, document_id, profile_id, route_id, profile):
        if document_id not in self._documents:
            raise ManifestError(f"Unknown manifest document {document_id!r}.")
        revision = self._revisions.get(document_id)
        if revision is None:
            raise ManifestError(f"Document {document_id!r} has no pinned version.")
        return self._record(create_civil_profile(
            self._manifest_path, document_id, str(revision), profile_id, route_id, profile),
            "create_civil_resource")

    def create_civil_corridor(self, document_id, corridor):
        if document_id not in self._documents:
            raise ManifestError(f"Unknown manifest document {document_id!r}.")
        revision = self._revisions.get(document_id)
        if revision is None:
            raise ManifestError(f"Document {document_id!r} has no pinned version.")
        return self._record(create_civil_corridor(
            self._manifest_path, document_id, str(revision), corridor), "create_civil_resource")

    def create_civil_section_template(self, document_id, template):
        if document_id not in self._documents:
            raise ManifestError(f"Unknown manifest document {document_id!r}.")
        revision = self._revisions.get(document_id)
        if revision is None:
            raise ManifestError(f"Document {document_id!r} has no pinned version.")
        return self._record(create_civil_section_template(
            self._manifest_path, document_id, str(revision), template), "create_civil_resource")

    def delete_civil_resource(self, reference):
        if reference.kind not in _CIVIL_RESTORABLE_KINDS:
            raise ManifestError(
                f"Session undo covers Civil design resource deletion ({', '.join(_CIVIL_DESIGN_KINDS)}).")
        return self._record(delete_civil_resource(self._manifest_path, reference), "delete_civil_resource")

    def replace_mining_field(self, reference, field):
        return self._record(replace_mining_field(self._manifest_path, reference, field), "replace_mining_field")

    def edit_mining_transaction(self, document_id, edit, inverse):
        if document_id not in self._documents:
            raise ManifestError(f"Unknown manifest document {document_id!r}.")
        revision = self._revisions.get(document_id)
        if revision is None:
            raise ManifestError(f"Document {document_id!r} has no pinned version.")
        return self._record(edit_mining_transaction(
            self._manifest_path, document_id, str(revision), edit, inverse), "mining_transaction")

    def replace_modeler_brep(self, reference, payload):
        return self._record(replace_modeler_brep(self._manifest_path, reference, payload), "replace_modeler_brep")

    def edit_mining_rows(self, reference, rows):
        return self._record(edit_mining_rows(self._manifest_path, reference, rows), "edit_rows")

    def undo(self):
        if not self._done:
            raise ManifestError("There is no applied project edit to undo.")
        target, action = self._done[-1]
        inverse = self._apply(action, target, False)
        inverse["operation"] = "undo"
        self._done.pop()
        self._undone.append((target, action))
        self.records.append(inverse)
        self._persist_committed_edit(inverse)
        return inverse

    def redo(self):
        if not self._undone:
            raise ManifestError("There is no undone project edit to redo.")
        target, action = self._undone[-1]
        replayed = self._apply(action, target, True)
        replayed["operation"] = "redo"
        self._undone.pop()
        self._done.append((replayed, action))
        self.records.append(replayed)
        self._persist_committed_edit(replayed)
        return replayed
