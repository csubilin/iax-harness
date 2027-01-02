"""Read versioned engineering objects through the native domain catalogues."""

from contextlib import contextmanager
from dataclasses import dataclass, replace
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from .project_manifest import (
    ManifestError, _drawing_query, _file_stamp, _inspect_document, _open_resource,
    _resolve_documents, _single_resource_manifest,
)


_MINING = {
    "point_set": "POINT_SET", "line_set": "LINE_SET", "surface": "SURFACE", "grid_surface": "GRID_SURFACE",
    "block_model": "BLOCK_MODEL", "feature": "FEATURE", "polyline_3d": "POLYLINE_3D", "attribute": "ATTRIBUTE",
    "coordinate_frame": "COORDINATE_FRAME", "field": "FIELD", "cross_section": "CROSS_SECTION",
    "network": "NETWORK", "composite": "COMPOSITE",
}
_CIVIL = {
    "route": "routes", "profile": "profiles", "tin": "tins", "sample_line_group": "sample_line_groups",
    "section_template": "section_templates", "corridor": "corridors", "site": "sites", "catchment": "catchments",
    "pressure_network": "pressure_networks", "control_network": "control_networks",
}
_ARCHITECTURE = (
    "level", "material", "wall", "opening", "slab", "roof", "stair", "railing", "space", "zone", "column_grid",
    "structural_member", "grid_assembly", "curtain_wall", "property_set", "schedule", "classification", "classified_element",
)
_KINDS = {"iam": tuple(_MINING), "iac": tuple(_CIVIL), "iaa": _ARCHITECTURE,
          "drawing": ("entity",), "modeler": ("brep",)}


@dataclass(frozen=True)
class ElementReference:
    """A stable native object ID and the version against which it was read."""

    document: str
    kind: str
    resource: str
    revision: str
    registration_error_m: float = 0.0


def object_kinds(manifest_path, document_id):
    manifest = _single_resource_manifest(manifest_path, document_id)
    return _KINDS[manifest.documents[0].domain]


def object_page(manifest_path, document_id, kind, *, cursor=None, limit=64, native_dir=None):
    """Return (rows, next cursor). Each row has a reference and native properties."""
    manifest = _single_resource_manifest(manifest_path, document_id)
    return _object_page(manifest, kind, cursor, limit, native_dir)


def _object_page(manifest, kind, cursor, limit, native_dir):
    document, = manifest.documents
    if not isinstance(kind, str) or kind not in _KINDS[document.domain]:
        raise ManifestError(f"Unsupported element kind for {document.domain.upper()} document {document.id!r}.")
    if type(limit) is not int or not 1 <= limit <= 64:
        raise ManifestError("Object enumeration requires a limit from 1 to 64.")
    version = document.revision or document.digest
    if version is None:
        raise ManifestError("Pin the manifest before enumerating element references.")
    if document.domain == "drawing":
        rows, next_cursor = _drawing_page(manifest, document, cursor, limit, native_dir)
    else:
        offset = 0 if cursor is None else cursor
        if type(offset) is not int or not 0 <= offset < 2**63:
            raise ManifestError("Object enumeration requires a nonnegative 64-bit offset.")
        target, = _resolve_documents(manifest)
        before = _file_stamp(target)
        with _open_resource(manifest) as handle:
            rows, next_cursor = _domain_page(document, handle, kind, offset, limit)
        if _resolve_documents(manifest) != [target] or _file_stamp(target) != before:
            raise ManifestError(f"Resource {document.id!r} changed during the object query.")
    return _records(document, kind, rows), next_cursor


def _records(document, kind, rows):
    version = document.revision or document.digest
    return tuple(dict(reference=ElementReference(document.id, kind, row["id"], version), properties=row) for row in rows)


def _domain_page(document, handle, kind, offset, limit):
    if document.domain == "iac":
        result = handle.list_resources(resource=_CIVIL[kind], offset=offset, limit=limit, revision=document.revision)
        return result["items"], result.get("next_offset")
    if document.domain == "iaa":
        result = handle.list_resources(kind=kind, offset=offset, limit=limit)
        rows = result["items"]
        if kind == "classified_element":
            for row in rows:
                row["id"] = json.dumps([row["element_kind"], row["element_id"], row["classification_id"]],
                                       ensure_ascii=False, separators=(",", ":"))
        return rows, result.get("next_offset")
    if document.domain == "modeler":
        return ([dict(id=document.id, **handle.metadata())] if offset == 0 else []), None

    from iam import _abi

    element_type = getattr(_abi, f"ELEMENT_{_MINING[kind]}")
    ids = handle.ids(element_type)
    end = min(offset + limit, len(ids))
    if kind == "attribute":
        return [dict(id=key, field_id=handle.attribute_field_id(key), element_id=handle.attribute_element_id(key),
                     geometry_id=handle.attribute_geometry_id(key)) for key in ids[offset:end]], (
                         end if end < len(ids) else None)
    names = handle.element_strings(element_type)
    rows = [dict(id=ids[index], name=names[index]) for index in range(offset, end)]
    if kind == "feature":
        parents = handle.element_strings(element_type, _abi.ELEMENT_PARENT)
        for index, row in enumerate(rows, offset):
            row["parent_id"] = parents[index]
            row["geometry_ids"] = handle.element_geometry_ids(row["id"])
    return rows, end if end < len(ids) else None


def _drawing_page(manifest, document, cursor, limit, native_dir):
    target, = _resolve_documents(manifest)
    before = _file_stamp(target)
    _inspect_document(document, target, native_dir=native_dir)
    arguments = [str(_drawing_query(native_dir)), str(target), "--limit", str(limit)]
    if cursor is not None:
        if (not isinstance(cursor, tuple) or len(cursor) != 2
                or any(not isinstance(value, str) or not value for value in cursor)):
            raise ManifestError("Resume a Drawing query with its returned cursor.")
        arguments.extend(("--after", cursor[0], "--document-digest", cursor[1]))
    try:
        with TemporaryDirectory() as folder:
            output = Path(folder) / "entities.json"
            subprocess.run([*arguments, "--out", str(output)], check=True, timeout=60,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            result = json.loads(output.read_text(encoding="utf-8"))
        if _resolve_documents(manifest) != [target] or _file_stamp(target) != before:
            raise ManifestError(f"Drawing {document.id!r} changed during the object query.")
    except (OSError, subprocess.SubprocessError, json.JSONDecodeError) as error:
        raise ManifestError(f"Could not read the native Drawing page for {document.id!r}.") from error
    if result["counts"]["failed"]:
        raise ManifestError(f"Drawing {document.id!r} returned an incomplete entity page.")
    page = result["page"]
    next_cursor = (page["next_after_handle"], result["document_digest"]) if page["has_more"] else None
    return [dict(id=row["cursor"], **row) for row in result["entities"]], next_cursor


def inspect_object(manifest_path, reference, *, native_dir=None):
    """Resolve a prior selection without substituting a newer document revision."""
    with open_object(manifest_path, reference, native_dir=native_dir) as (row, _):
        return row


@contextmanager
def open_object(manifest_path, reference, *, native_dir=None):
    """Lend the selected record and its native domain handle. Drawing includes native query geometry in the record."""
    manifest = _single_resource_manifest(manifest_path, reference.document)
    document, = manifest.documents
    version = document.revision or document.digest
    if version is None:
        raise ManifestError("Pin the manifest before resolving an object reference.")
    if reference.revision != version:
        raise ManifestError(f"Object {reference.resource!r} belongs to a different document version.")
    if reference.kind not in _KINDS[document.domain]:
        raise ManifestError(f"Unsupported element kind for {document.domain.upper()} document {document.id!r}.")
    if document.domain == "drawing":
        yield _find_object(manifest, reference.kind, reference.resource, native_dir), None
        return
    with _open_resource(manifest) as handle:
        yield _find_object(manifest, reference.kind, reference.resource, native_dir, handle=handle), handle


def _find_object(manifest, kind, resource, native_dir, *, handle=None):
    document, = manifest.documents
    cursor = None
    while True:
        if handle is None:
            rows, cursor = _object_page(manifest, kind, cursor, 64, native_dir)
        else:
            records, cursor = _domain_page(document, handle, kind, cursor or 0, 64)
            rows = _records(document, kind, records)
        for row in rows:
            if row["reference"].resource == resource:
                return row
        if cursor is None:
            raise ManifestError(f"Object {resource!r} does not exist in {document.id!r}.")


def _check_dependencies(manifest, native_dir):
    documents = {document.id: document for document in manifest.documents}
    endpoints = {}
    for edge in manifest.dependencies:
        for key in (edge.source, edge.dependent):
            endpoints.setdefault((key.document, key.kind), set()).add(key.resource)
    for (document_id, kind), pending in endpoints.items():
        subset = replace(manifest, documents=(documents[document_id],))
        cursor = None
        while pending:
            page, cursor = _object_page(subset, kind, cursor, 64, native_dir)
            pending.difference_update(row["reference"].resource for row in page)
            if pending and cursor is None:
                raise ManifestError(f"Dependency objects do not exist in {document_id!r}: {', '.join(sorted(pending))}.")
