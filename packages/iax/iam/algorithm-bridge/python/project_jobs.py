"""Run read-only cross-domain project queries authorized by a workspace-local descriptor."""

import base64
import json
import math
import os
import re
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

from geometry_jobs import local_directory, write_report

MAX_AUTHORIZATION_BYTES = 256 * 1024
MAX_ARGUMENT_BYTES = 16 * 1024
MAX_DOCUMENTS = 16
MAX_OBJECTS = 16
MAX_FIELDS = 16
MAX_REFERENCE_LENGTH = 512
MAX_FIELD_LENGTH = 80
OPERATIONS = ("inventory", "objects", "attribute", "relation", "distance", "measure", "surface-difference", "section")
_IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}\Z")
_FIELD_KEY = re.compile(r"[a-z][a-z0-9_]{0,31}\Z")
_DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
_RELATION_CATEGORIES = {
    "coincident", "contains", "edge_contact", "face_contact", "near",
    "penetration", "point_contact", "separated", "undetermined",
}
_OBJECT_DOMAINS = {"iam", "iac", "iaa", "modeler", "drawing"}
_CURSOR = re.compile(r"[A-Za-z0-9_-]{1,1024}\Z")


def local_file(root, name):
    if (not isinstance(name, str) or not name or any(ord(char) < 32 for char in name)
            or Path(name).is_absolute() or Path(name).drive):
        raise ValueError("Project inputs must be workspace-relative paths.")
    target = (root / name).resolve(strict=True)
    if not target.is_relative_to(root) or not target.is_file():
        raise ValueError("Project inputs must resolve inside the workspace.")
    return target


def load_authorization(root):
    path = root / ".iax" / "project-jobs" / "project.json"
    if path.is_symlink() or not path.is_file():
        raise ValueError("Prepare .iax/project-jobs/project.json in the workspace.")
    raw = path.read_bytes()
    if len(raw) > MAX_AUTHORIZATION_BYTES:
        raise ValueError("The project authorization exceeds its size limit.")
    spec = json.loads(raw.decode("utf-8-sig"))
    if (not isinstance(spec, dict) or spec.get("schema") != "iax.project-authorization/1"
            or set(spec) - {"schema", "manifest", "placements", "vertical_datum", "documents", "resources"}
            or not isinstance(spec.get("manifest"), str)):
        raise ValueError("Use iax.project-authorization/1 with a workspace-relative manifest.")
    manifest_path = local_file(root, spec["manifest"])
    if manifest_path.suffix.lower() != ".json":
        raise ValueError("The authorized project manifest must be a pinned JSON manifest.")
    from iax.project_manifest import ManifestError, read_manifest

    try:
        manifest = read_manifest(manifest_path)
    except ManifestError as error:
        raise ValueError(str(error)) from error
    documents = {document.id: document for document in manifest.documents}
    if len(documents) > MAX_DOCUMENTS:
        raise ValueError(f"Authorize at most {MAX_DOCUMENTS} project documents.")
    if any(document.revision is None and document.digest is None for document in manifest.documents):
        raise ValueError("Pin the project manifest before authorizing project queries.")
    allowed_documents = set(documents)
    if "documents" in spec:
        listed = spec["documents"]
        if (not isinstance(listed, list) or not listed or len(listed) > MAX_DOCUMENTS
                or any(not isinstance(item, str) or item not in documents for item in listed)):
            raise ValueError("Authorize a nonempty subset of the manifest documents.")
        allowed_documents = set(listed)
    allowed_resources = None
    if "resources" in spec:
        listed = spec["resources"]
        if not isinstance(listed, list) or len(listed) > 256:
            raise ValueError("Authorize at most 256 explicit project objects.")
        allowed_resources = set()
        for item in listed:
            if (not isinstance(item, dict) or set(item) != {"document", "kind", "resource"}
                    or any(not isinstance(item[key], str) or not item[key] or len(item[key]) > MAX_REFERENCE_LENGTH
                           for key in item)):
                raise ValueError("Each authorized object names document, kind and resource.")
            if item["document"] not in allowed_documents:
                raise ValueError("An authorized object must belong to an authorized document.")
            allowed_resources.add((item["document"], item["kind"], item["resource"]))
    placements = None
    if "placements" in spec:
        placements = local_file(root, spec["placements"])
        if placements.suffix.lower() != ".json":
            raise ValueError("The authorized placements must be a JSON file.")
    datum = spec.get("vertical_datum")
    if datum is not None and (not isinstance(datum, str) or not _IDENTIFIER.fullmatch(datum)):
        raise ValueError("The authorized vertical datum must be an identifier.")
    return dict(root=root, manifest_path=manifest_path, manifest=manifest, documents=documents,
                allowed_documents=allowed_documents, allowed_resources=allowed_resources,
                placements=placements, vertical_datum=datum)


def _printable(value):
    return (isinstance(value, str) and 0 < len(value) <= MAX_REFERENCE_LENGTH
            and not any(ord(char) < 32 for char in value))


def reference(value, authorization):
    if not isinstance(value, dict) or set(value) != {"document", "kind", "resource", "revision"}:
        raise ValueError("A project reference names document, kind, resource and revision.")
    if not all(_printable(value[key]) for key in ("document", "kind", "resource", "revision")):
        raise ValueError("Project reference fields must be printable identifiers.")
    if value["document"] not in authorization["allowed_documents"]:
        raise ValueError("The document is outside the project authorization.")
    if not _DIGEST.fullmatch(value["revision"]) and not value["revision"].isdecimal():
        raise ValueError("Project references must name a pinned revision.")
    if (authorization["allowed_resources"] is not None
            and (value["document"], value["kind"], value["resource"]) not in authorization["allowed_resources"]):
        raise ValueError("The object is outside the project authorization.")
    from iax.project_objects import ElementReference

    return ElementReference(value["document"], value["kind"], value["resource"], value["revision"])


def _arguments(arguments, operation, fields):
    if not isinstance(arguments, dict) or arguments.get("operation") != operation:
        raise ValueError("The project query arguments must name the called operation.")
    unknown = set(arguments) - {"operation"} - set(fields)
    if unknown:
        raise ValueError("The project query contains unsupported arguments.")
    return arguments


def _scene_datum(authorization):
    if authorization["placements"] is None:
        raise ValueError("Authorize project placements for scene operations.")
    declared = authorization["manifest"].spatial_reference
    datum = authorization["vertical_datum"] or (declared.vertical_datum if declared is not None else None)
    if datum is None:
        raise ValueError("Authorize a vertical datum for scene operations.")
    if declared is not None and datum != declared.vertical_datum:
        raise ValueError("The authorized vertical datum must match the project spatial reference.")
    return datum


def _native_dir():
    return os.environ.get("IAM_NATIVE_DIR") or None


def query_inventory(authorization, arguments):
    _arguments(arguments, "inventory", ())
    documents, revisions = {}, {}
    for document_id in sorted(authorization["allowed_documents"]):
        document = authorization["documents"][document_id]
        version = document.revision if document.revision is not None else document.digest
        if not isinstance(version, str) or not version:
            raise ValueError("An authorized document has no pinned version.")
        documents[document_id] = document.domain
        revisions[document_id] = version
    return dict(status="complete", documents=documents, revisions=revisions)


def _encode_cursor(cursor):
    raw = json.dumps(list(cursor), ensure_ascii=True, separators=(",", ":")).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _decode_cursor(value):
    if not isinstance(value, str) or not _CURSOR.fullmatch(value):
        raise ValueError("The project object cursor is invalid.")
    try:
        decoded = json.loads(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)).decode("utf-8"))
    except (ValueError, UnicodeDecodeError) as error:
        raise ValueError("The project object cursor is invalid.") from error
    if (not isinstance(decoded, list) or len(decoded) != 2
            or any(not isinstance(item, str) or not 0 < len(item) <= 512
                   or any(ord(char) < 32 for char in item) for item in decoded)):
        raise ValueError("The project object cursor is invalid.")
    return tuple(decoded)


def query_objects(authorization, arguments):
    _arguments(arguments, "objects", ("document", "kind", "offset", "limit", "cursor"))
    from iax.project_objects import _KINDS, object_page

    document = arguments.get("document")
    kind = arguments.get("kind")
    limit = arguments.get("limit", MAX_OBJECTS)
    if not isinstance(document, str) or document not in authorization["allowed_documents"]:
        raise ValueError("The document is outside the project authorization.")
    entry = authorization["documents"][document]
    if entry.domain not in _OBJECT_DOMAINS:
        raise ValueError("Object listing supports Mining, Civil, Architecture, Modeler and Drawing documents.")
    if not isinstance(kind, str) or kind not in _KINDS[entry.domain]:
        raise ValueError("Choose a supported object kind for the document.")
    if type(limit) is not int or not 1 <= limit <= MAX_OBJECTS:
        raise ValueError(f"Use a limit from 1 to {MAX_OBJECTS}.")
    next_offset, next_cursor = None, None
    if entry.domain == "drawing":
        if "offset" in arguments:
            raise ValueError("Drawing objects continue with the returned cursor.")
        cursor_value = arguments.get("cursor")
        cursor = _decode_cursor(cursor_value) if cursor_value is not None else None
        rows, continuation = object_page(authorization["manifest_path"], document, kind, cursor=cursor,
                                         limit=limit, native_dir=_native_dir())
        next_cursor = _encode_cursor(continuation) if continuation is not None else None
    else:
        if "cursor" in arguments:
            raise ValueError("This object kind continues with the offset.")
        offset = arguments.get("offset", 0)
        if type(offset) is not int or not 0 <= offset <= 10 ** 9:
            raise ValueError("Use a nonnegative object offset.")
        rows, continuation = object_page(authorization["manifest_path"], document, kind, cursor=offset,
                                         limit=limit, native_dir=_native_dir())
        if continuation is not None and type(continuation) is not int:
            raise ValueError("The object kind does not support offset continuation.")
        next_offset = continuation
    objects = []
    for row in rows:
        resource = row["reference"].resource
        if (not isinstance(resource, str) or not 0 < len(resource) <= 200
                or any(ord(char) < 32 for char in resource) or resource.startswith("/")
                or ".." in resource or "\\" in resource or re.match(r"[A-Za-z]:", resource)):
            raise ValueError("The native object identifier cannot be disclosed.")
        objects.append(resource)
    return dict(status="complete", objects=objects, next_offset=next_offset, next_cursor=next_cursor)


def _attribute_fields(properties):
    fields = {}
    for key, value in properties.items():
        if len(fields) >= MAX_FIELDS:
            break
        if not isinstance(key, str) or not _FIELD_KEY.fullmatch(key):
            continue
        if isinstance(value, bool) or type(value) is int:
            fields[key] = value
        elif type(value) is float:
            if math.isfinite(value):
                fields[key] = value
        elif isinstance(value, str) and 0 < len(value) <= MAX_FIELD_LENGTH and all(ord(c) >= 32 for c in value):
            fields[key] = value
    return fields


def query_attribute(authorization, arguments):
    _arguments(arguments, "attribute", ("document", "kind", "resource", "revision"))
    from iax.project_objects import inspect_object

    item = reference({key: arguments.get(key) for key in ("document", "kind", "resource", "revision")}, authorization)
    row = inspect_object(authorization["manifest_path"], item, native_dir=_native_dir())
    properties = row.get("properties")
    if not isinstance(properties, dict):
        raise ValueError("The object exposes no attributes.")
    return dict(status="complete", fields=_attribute_fields(properties))


def query_relation(authorization, arguments):
    _arguments(arguments, "relation", ("left", "right", "tolerance_m"))
    from iax.project_manifest import ManifestError
    from iax.project_relation import check_relation

    left, right = reference(arguments.get("left"), authorization), reference(arguments.get("right"), authorization)
    tolerance = arguments.get("tolerance_m", 0.0)
    if (type(tolerance) not in (int, float) or not math.isfinite(tolerance)
            or not 0 <= tolerance <= 10 ** 9):
        raise ValueError("The tolerance must be a finite distance in metres.")
    datum = _scene_datum(authorization)
    try:
        report = check_relation(authorization["manifest_path"], authorization["placements"], left, right,
                                vertical_datum=datum, tolerance_m=float(tolerance))
    except ManifestError as error:
        raise ValueError(str(error)) from error
    relation = report.get("relation")
    if not isinstance(relation, dict) or relation.get("status") not in ("complete", "partial"):
        raise ValueError("The native relation did not settle.")
    counts = relation.get("counts")
    categories = [name for name, amount in (counts if isinstance(counts, dict) else {}).items()
                  if name not in ("pairs_checked", "pairs_requested") and amount]
    if len(categories) != 1 or categories[0] not in _RELATION_CATEGORIES:
        raise ValueError("The native relation returned an unexpected category.")
    return dict(status=relation["status"], relation=categories[0])


def query_distance(authorization, arguments):
    _arguments(arguments, "distance", ("left", "right"))
    from iax.project_manifest import ManifestError
    from iax.project_measure import measure_distance

    left, right = reference(arguments.get("left"), authorization), reference(arguments.get("right"), authorization)
    try:
        report = measure_distance(authorization["manifest_path"], authorization["placements"], left, right,
                                  vertical_datum=_scene_datum(authorization))
    except ManifestError as error:
        raise ValueError(str(error)) from error
    distance = report.get("distance_m")
    if type(distance) not in (int, float) or not math.isfinite(distance) or distance < 0:
        raise ValueError("The native distance is not finite.")
    return dict(status="complete", distance_m=float(distance), intersects=bool(report.get("intersects")))


def query_measure(authorization, arguments):
    _arguments(arguments, "measure", ("document", "kind", "resource", "revision"))
    from iax.project_manifest import ManifestError
    from iax.project_measure import measure_object

    item = reference({key: arguments.get(key) for key in ("document", "kind", "resource", "revision")}, authorization)
    try:
        report = measure_object(authorization["manifest_path"], item)
    except ManifestError as error:
        raise ValueError(str(error)) from error
    area = report.get("value")
    if type(area) not in (int, float) or not math.isfinite(area) or area < 0:
        raise ValueError("The native measurement is not finite.")
    result = dict(status="complete", area_m2=float(area))
    volume = report.get("volume_m3")
    if volume is not None:
        if type(volume) not in (int, float) or not math.isfinite(volume) or volume < 0:
            raise ValueError("The native volume is not finite.")
        result["volume_m3"] = float(volume)
    return result


def _vector3(value, name):
    if (not isinstance(value, list) or len(value) != 3
            or any(type(item) not in (int, float) or not math.isfinite(item) or abs(item) > 10 ** 12 for item in value)):
        raise ValueError(f"The section {name} must be three finite numbers.")
    return [float(item) for item in value]


def _number(value, name, *, signed=False):
    if (type(value) not in (int, float) or not math.isfinite(value)
            or (not signed and value < 0) or abs(value) > 10 ** 18):
        raise ValueError(f"The native {name} is not finite.")
    return float(value)


def query_surface_difference(authorization, arguments):
    _arguments(arguments, "surface-difference", ("existing", "design", "resolution"))
    from iax.project_manifest import ManifestError
    from iax.project_measure import compare_surfaces

    existing = reference(arguments.get("existing"), authorization)
    design = reference(arguments.get("design"), authorization)
    resolution = arguments.get("resolution", 64)
    if type(resolution) is not int or not 8 <= resolution <= 128:
        raise ValueError("Surface comparison resolution must be an integer from 8 to 128.")
    try:
        report = compare_surfaces(authorization["manifest_path"], authorization["placements"], existing, design,
                                  vertical_datum=_scene_datum(authorization), resolution=resolution)
    except ManifestError as error:
        raise ValueError(str(error)) from error
    coverage = _number(report.get("coverage_ratio"), "coverage")
    if coverage > 1:
        raise ValueError("The surface coverage ratio is invalid.")
    return dict(status="complete",
                cut_volume_m3=_number(report.get("cut_volume_m3"), "cut volume"),
                fill_volume_m3=_number(report.get("fill_volume_m3"), "fill volume"),
                net_volume_m3=_number(report.get("net_volume_m3"), "net volume", signed=True),
                overlap_area_m2=_number(report.get("overlap_area_m2"), "overlap area"),
                coverage_ratio=coverage)


def query_section(authorization, arguments):
    _arguments(arguments, "section", ("references", "origin", "normal", "tolerance_m"))
    from iax.project_manifest import ManifestError
    from iax.project_measure import measure_section

    listed = arguments.get("references")
    if not isinstance(listed, list) or not 1 <= len(listed) <= 8:
        raise ValueError("A section query needs one to eight object references.")
    items = [reference(item, authorization) for item in listed]
    origin, normal = _vector3(arguments.get("origin"), "origin"), _vector3(arguments.get("normal"), "normal")
    tolerance = arguments.get("tolerance_m", 1e-6)
    if type(tolerance) not in (int, float) or not math.isfinite(tolerance) or not 0 <= tolerance <= 10 ** 9:
        raise ValueError("The tolerance must be a finite distance in metres.")
    try:
        report = measure_section(authorization["manifest_path"], authorization["placements"], items,
                                 origin=origin, normal=normal,
                                 vertical_datum=_scene_datum(authorization), tolerance_m=float(tolerance))
    except ManifestError as error:
        raise ValueError(str(error)) from error
    counts = {}
    for key in ("segments", "loops", "closed_loops"):
        value = report.get(key)
        if type(value) is not int or value < 0:
            raise ValueError("The native section counts are invalid.")
        counts[key] = value
    if not isinstance(report.get("has_intersection"), bool):
        raise ValueError("The native section result is invalid.")
    return dict(status="complete", **counts,
                length_m=_number(report.get("length_m"), "section length"),
                area_m2=_number(report.get("area_m2"), "section area"),
                has_intersection=report["has_intersection"])


_QUERIES = {
    "inventory": query_inventory,
    "objects": query_objects,
    "attribute": query_attribute,
    "relation": query_relation,
    "distance": query_distance,
    "measure": query_measure,
    "surface-difference": query_surface_difference,
    "section": query_section,
}


def run_in_directory(root, output, operation, arguments_text):
    try:
        if not isinstance(arguments_text, str) or len(arguments_text.encode("utf-8")) > MAX_ARGUMENT_BYTES:
            raise ValueError("The project query arguments exceed their size limit.")
        arguments = json.loads(arguments_text)
        result = _QUERIES[operation](load_authorization(root), arguments)
    except (OSError, ValueError, TypeError, KeyError, RecursionError, OverflowError) as error:
        write_report(output, {"status": "needs_input", "message": str(error)})
        return {"status": "needs_input"}
    except Exception as error:  # noqa: BLE001
        write_report(output, {"status": "failed", "message": str(error)})
        return {"status": "failed"}
    write_report(output, {"status": "complete", "operation": operation, "result": result})
    return result


def run_job(workspace, operation, arguments_text, run_id):
    """Publish one authorized project query report and return its bounded facts."""
    if str(UUID(run_id)) != run_id or operation not in OPERATIONS:
        raise ValueError("Invalid local project job.")
    root = Path(workspace).resolve(strict=True)
    results = local_directory(root, ".iax", "project-results")
    with TemporaryDirectory(prefix=f".{run_id}-", dir=results) as staging:
        output = Path(staging)
        result = run_in_directory(root, output, operation, arguments_text)
        output.rename(results / run_id)
    return result
