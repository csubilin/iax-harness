"""Read and inspect a local, multi-domain IAX project manifest."""

import argparse
from contextlib import closing, contextmanager
from dataclasses import asdict, dataclass, replace
from graphlib import CycleError, TopologicalSorter
import hashlib
import json
from math import isfinite, radians
import ntpath
import os
from pathlib import Path, PurePosixPath, PureWindowsPath
import re
import subprocess
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from .offline_crs import HeightGrid


SCHEMA = "iax.project-manifest/1"
INVENTORY_SCHEMA = "iax.project-inventory/1"
_DOMAINS = {
    ".iam": "iam", ".iamh": "iam",
    ".iac": "iac", ".iach": "iac",
    ".iaa": "iaa", ".iaah": "iaa",
    ".iaxp": "drawing",
}
_ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\Z")
_DIGEST = re.compile(r"sha256:[0-9a-f]{64}\Z")
_MAX_REVISION = (1 << 64) - 1
_is_reserved = getattr(ntpath, "isreserved", lambda name: PureWindowsPath(name).is_reserved())


class ManifestError(ValueError):
    """The manifest or one of its referenced project files could not be read."""


@dataclass(frozen=True)
class ProjectReference:
    """An explicit, workspace-relative reference to a domain document."""

    id: str
    path: str
    domain: str
    project_id: str | None = None
    revision: str | None = None
    sheet_id: str | None = None
    digest: str | None = None


@dataclass(frozen=True)
class ProjectSpatialReference:
    """The common engineering frame and declared vertical datum."""

    frame: str
    vertical_datum: str
    length_unit: str
    horizontal_epsg: int | None = None
    vertical_epsg: int | None = None
    height_grid: "HeightGrid | None" = None


@dataclass(frozen=True)
class ProjectObjectKey:
    document: str
    kind: str
    resource: str


@dataclass(frozen=True)
class ObjectDependency:
    dependent: ProjectObjectKey
    source: ProjectObjectKey


@dataclass(frozen=True)
class ProjectManifest:
    """Validated manifest and its resolved directory."""

    id: str
    directory: Path
    documents: tuple[ProjectReference, ...]
    spatial_reference: ProjectSpatialReference | None = None
    dependencies: tuple[ObjectDependency, ...] = ()


def _object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ManifestError("Manifest JSON contains a duplicate key.")
        result[key] = value
    return result


def _identifier(value, field):
    if not isinstance(value, str) or not _ID.fullmatch(value):
        raise ManifestError(f"{field} must be a portable identifier.")
    return value


def _revision_text(value):
    return (isinstance(value, str) and value.isascii() and value.isdecimal()
            and len(value) <= 20 and int(value) <= _MAX_REVISION and str(int(value)) == value)


def _project_path(value, kind=None):
    if not isinstance(value, str) or any(ord(char) < 32 or char in '\\:*?"<>|' for char in value):
        raise ManifestError("Project paths must be relative paths using forward slashes.")
    for part in value.split("/"):
        if not part or part != part.rstrip(" .") or _is_reserved(part):
            raise ManifestError("Project paths must use portable names inside the manifest directory.")
    extension = PurePosixPath(value).suffix.lower()
    if kind is not None:
        if kind != "brep" or extension != ".json":
            raise ManifestError("An explicit brep resource must reference an IAX geometry JSON payload.")
        return value, "modeler"
    domain = _DOMAINS.get(extension)
    if domain is None:
        raise ManifestError("Project path has an unsupported document extension.")
    return value, domain


def _read_json(path):
    try:
        source = Path(path).resolve(strict=True)
        value = json.loads(source.read_text(encoding="utf-8-sig"), object_pairs_hook=_object)
    except ManifestError:
        raise
    except (OSError, ValueError, RuntimeError) as error:
        raise ManifestError("Could not read the configuration as UTF-8 JSON.") from error
    return source, value


def _dependencies(rows, documents):
    def key(row):
        if not isinstance(row, dict) or row.keys() != {"document", "kind", "resource"}:
            raise ManifestError("Each dependency endpoint requires document, kind and resource.")
        document = _identifier(row["document"], "Dependency document")
        if document not in documents:
            raise ManifestError(f"Unknown dependency document {document!r}.")
        resource = row["resource"]
        if not isinstance(resource, str) or not resource.strip() or any(ord(char) < 32 for char in resource):
            raise ManifestError("A dependency endpoint must specify a native object ID.")
        return ProjectObjectKey(document, _identifier(row["kind"], "Dependency object kind"), resource)

    if not isinstance(rows, list):
        raise ManifestError("Project dependencies must be a list of object edges.")
    dependencies, seen = [], set()
    graph = TopologicalSorter()
    for row in rows:
        if not isinstance(row, dict) or row.keys() != {"dependent", "source"}:
            raise ManifestError("Each dependency needs a dependent and a source.")
        edge = ObjectDependency(key(row["dependent"]), key(row["source"]))
        if edge in seen:
            raise ManifestError("Project dependencies cannot contain duplicate edges.")
        seen.add(edge)
        graph.add(edge.dependent, edge.source)
        dependencies.append(edge)
    try:
        graph.prepare()
    except CycleError as error:
        raise ManifestError("Project dependencies contain a cycle.") from error
    return tuple(dependencies)


def read_manifest(path):
    """Validate the manifest without loading its referenced documents or native bindings."""
    source, value = _read_json(path)
    if (not isinstance(value, dict)
            or value.keys() - {"spatial_reference", "dependencies"} != {"schema", "id", "documents"}):
        raise ManifestError("A manifest requires schema, id and documents.")
    if value["schema"] != SCHEMA:
        raise ManifestError("Unsupported project manifest schema.")
    identifier = _identifier(value["id"], "Manifest id")
    if not isinstance(value["documents"], list) or not value["documents"]:
        raise ManifestError("A manifest must reference at least one document.")
    spatial = None
    if "spatial_reference" in value:
        reference = value["spatial_reference"]
        if (not isinstance(reference, dict)
                or reference.keys() - {"horizontal_epsg", "vertical_epsg", "height_grid"}
                != {"frame", "vertical_datum", "length_unit"}
                or reference["length_unit"] != "m"):
            raise ManifestError("A project spatial reference needs a frame, a vertical datum and length_unit m.")
        for field in ("horizontal_epsg", "vertical_epsg"):
            if field in reference and (type(reference[field]) is not int or reference[field] < 1):
                raise ManifestError("Project EPSG codes must be positive integers.")
        if "vertical_epsg" in reference and "horizontal_epsg" not in reference:
            raise ManifestError("A project vertical EPSG code needs a horizontal EPSG code.")
        grid = None
        if "height_grid" in reference:
            from .offline_crs import HeightGrid

            values = reference["height_grid"]
            if (not isinstance(values, dict) or values.keys() != {"filename", "geographic_epsg", "source_datum",
                                                                  "target_datum", "accuracy_m", "sha256"}
                    or not values["sha256"]):
                raise ManifestError("A project height grid needs complete registration and a pinned SHA-256.")
            grid = HeightGrid(**values)
            if ("horizontal_epsg" not in reference or "vertical_epsg" in reference
                    or grid.target_datum != reference["vertical_datum"]):
                raise ManifestError("The registered height grid must match a project EPSG frame and its named height datum.")
        spatial = ProjectSpatialReference(_identifier(reference["frame"], "Project frame"),
                                          _identifier(reference["vertical_datum"], "Project vertical datum"), "m",
                                          reference.get("horizontal_epsg"), reference.get("vertical_epsg"), grid)

    documents, ids, paths = [], set(), set()
    for row in value["documents"]:
        if not isinstance(row, dict) or not {"id", "path"} <= row.keys():
            raise ManifestError("Each resource requires id and path.")
        entry = _identifier(row["id"], "Document id")
        relative, domain = _project_path(row["path"], row.get("kind"))
        if entry in ids or relative.casefold() in paths:
            raise ManifestError("Document ids and paths must be unique within a manifest.")
        ids.add(entry)
        paths.add(relative.casefold())
        project_id, revision = row.get("project_id"), row.get("revision")
        sheet_id, digest = row.get("sheet_id"), row.get("digest")
        if domain == "modeler":
            if (row.keys() - {"digest"} != {"id", "path", "kind"}
                    or ("digest" in row and (not isinstance(digest, str) or not _DIGEST.fullmatch(digest)))):
                raise ManifestError(f"B-rep resource {entry!r} has invalid fields or digest.")
        else:
            pinned_fields = {"id", "path", "project_id", "revision"}
            if domain == "drawing":
                pinned_fields.add("sheet_id")
            if row.keys() not in ({"id", "path"}, pinned_fields):
                raise ManifestError(f"Document {entry!r} has invalid pin fields.")
            if "project_id" in row and (not isinstance(project_id, str) or not project_id.strip()
                                        or not _revision_text(revision)
                                        or (domain == "drawing" and (not isinstance(sheet_id, str) or not sheet_id.strip()))):
                raise ManifestError(f"Document {entry!r} has an invalid native identity or revision pin.")
        documents.append(ProjectReference(entry, relative, domain, project_id, revision, sheet_id, digest))
    return ProjectManifest(identifier, source.parent, tuple(documents), spatial,
                           _dependencies(value.get("dependencies", []), ids))


def _read_identity(document, path, native_dir=None):
    if document.domain == "drawing":
        result = subprocess.run([str(_drawing_query(native_dir)), "--describe", str(path)], check=True, timeout=60,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, encoding="utf-8")
        header = json.loads(result.stdout)["header"]
        return header["projectId"], header["revision"], header["sheetId"]
    with _open_domain_document(document.domain, path) as project:
        return _domain_identity(document.domain, project)


def _drawing_query(native_dir):
    directory = native_dir if native_dir is not None else os.environ.get("IAM_NATIVE_DIR")
    if not directory:
        raise ManifestError("Drawing inventory needs --native-dir or IAM_NATIVE_DIR for IaxDrawingQuery.")
    executable = Path(directory).resolve() / ("IaxDrawingQuery.exe" if os.name == "nt" else "IaxDrawingQuery")
    if not executable.is_file():
        raise ManifestError("Drawing inventory requires the local IaxDrawingQuery executable.")
    return executable


def _open_domain_document(domain, path):
    if domain == "iam":
        import iam

        return iam.open(path)
    if domain == "iac":
        from iac_algorithms import CivilProject

        return closing(CivilProject.from_file(str(path)))
    from iaa_algorithms import ArchitectureProject

    return closing(ArchitectureProject.from_file(str(path)))


def _domain_identity(domain, project):
    if domain == "iam":
        return project.project_id, project.revision
    info = project.inspect() if domain == "iac" else project.describe()
    return info["project_id"], info["revision"]


def _resolve_documents(manifest):
    targets, seen = [], set()
    for document in manifest.documents:
        try:
            target = (manifest.directory / document.path).resolve(strict=True)
            if not target.is_relative_to(manifest.directory) or not target.is_file():
                raise ManifestError(f"Document {document.id!r} must be a file inside the manifest directory.")
            stamp = _file_stamp(target)
        except (OSError, RuntimeError) as error:
            raise ManifestError(f"Document {document.id!r} could not be resolved.") from error
        identity = stamp[:2] if stamp[1] else target
        if identity in seen:
            raise ManifestError(f"Document {document.id!r} refers to an already listed file.")
        seen.add(identity)
        targets.append(target)
    return targets


def _file_stamp(path):
    status = path.stat()
    return status.st_dev, status.st_ino, status.st_size, status.st_mtime_ns, status.st_ctime_ns


def _project_file_stamps(manifest):
    return [(path, _file_stamp(path)) for path in _resolve_documents(manifest)]


def _document_identity(document, project_id, revision):
    if type(revision) is int and 0 <= revision <= _MAX_REVISION:
        revision = str(revision)
    if not isinstance(project_id, str) or not project_id.strip() or not _revision_text(revision):
        raise ManifestError(f"Document {document.id!r} has invalid native identity or revision.")
    if document.project_id is not None and document.project_id != project_id:
        raise ManifestError(f"Document {document.id!r} does not match the pinned native project identity.")
    if document.revision is not None and document.revision != revision:
        raise ManifestError(f"Document {document.id!r} expected revision {document.revision}, found {revision}.")
    return project_id, revision


def _inspect_document(document, target, *, native_dir=None):
    if document.domain == "modeler":
        return _inspect_brep(document, target)
    try:
        project_id, revision, *extra = _read_identity(document, target, native_dir)
    except ManifestError:
        raise
    except Exception as error:
        raise ManifestError(f"Could not inspect {document.domain.upper()} document {document.id!r}.") from error
    project_id, revision = _document_identity(document, project_id, revision)
    row = dict(id=document.id, domain=document.domain, path=document.path, project_id=project_id, revision=revision)
    if document.domain == "drawing":
        sheet = extra[0]
        if not isinstance(sheet, str) or not sheet.strip():
            raise ManifestError(f"Drawing {document.id!r} has no native sheet identity.")
        if document.sheet_id is not None and document.sheet_id != sheet:
            raise ManifestError(f"Drawing {document.id!r} does not match the pinned sheet identity.")
        row["sheet_id"] = sheet
    return row


@contextmanager
def _open_brep(document, target):
    try:
        from iam_algorithms import BrepBody, Library

        raw = target.read_bytes()
        digest = "sha256:" + hashlib.sha256(raw).hexdigest()
        if document.digest is not None and document.digest != digest:
            raise ManifestError(f"B-rep resource {document.id!r} does not match the pinned digest.")
        payload = json.loads(raw.decode("utf-8-sig"), object_pairs_hook=_object)
        if not isinstance(payload, dict) or payload.get("representation") != "brep.iax-md-json-v1":
            raise ValueError("Expected the existing IAX B-rep geometry payload.")
        source = payload.get("metadata")
        if (not isinstance(source, dict)
                or any(not isinstance(source.get(key), str) or not source[key].strip()
                       for key in ("coordinate_frame", "length_unit"))
                or type(source.get("unit_to_meters")) not in (int, float)
                or not isfinite(source["unit_to_meters"]) or source["unit_to_meters"] <= 0):
            raise ValueError("A B-rep payload must declare its source frame, length unit and positive metric scale.")
        owned = Library(_load_providers=False).create_geometry(payload)
    except ManifestError:
        raise
    except (ImportError, OSError, ValueError, TypeError, RuntimeError, OverflowError) as error:
        raise ManifestError(f"Could not inspect B-rep resource {document.id!r}: {error}") from error
    with owned as body:
        if not isinstance(body, BrepBody):
            raise ManifestError(f"The native reader did not return a B-rep for {document.id!r}.")
        yield body, digest, payload["representation"]


def _inspect_brep(document, target):
    with _open_brep(document, target) as (body, digest, representation):
        return dict(id=document.id, domain=document.domain, path=document.path, digest=digest,
                    representation=representation, metadata=body.metadata())


def _inventory(manifest, native_dir, refresh=()):
    targets = _resolve_documents(manifest)
    references = [replace(document, revision=None, digest=None) if document.id in refresh else document
                  for document in manifest.documents]
    try:
        stamps = [_file_stamp(target) for target in targets]
        documents = [_inspect_document(document, target, native_dir=native_dir)
                     for document, target in zip(references, targets)]
        stable = _resolve_documents(manifest) == targets and [_file_stamp(target) for target in targets] == stamps
    except OSError as error:
        raise ManifestError("Could not read a consistent set of referenced documents.") from error
    if not stable:
        raise ManifestError("A referenced document changed during inventory.")
    for prior, current in zip(manifest.documents, documents):
        if prior.id in refresh and prior.revision is not None and int(current["revision"]) < int(prior.revision):
            raise ManifestError(f"Document {prior.id!r} cannot refresh to an older native revision.")
    result = dict(schema=INVENTORY_SCHEMA, id=manifest.id, documents=documents)
    if manifest.spatial_reference is not None:
        result["spatial_reference"] = {key: value for key, value in asdict(manifest.spatial_reference).items()
                                       if value is not None}
    if manifest.dependencies:
        result["dependencies"] = [asdict(dependency) for dependency in manifest.dependencies]
    return result


def inspect_manifest(path, *, native_dir=None):
    """Read document identities in manifest order and return JSON-ready local metadata."""
    return _inventory(read_manifest(path), native_dir)


def _single_resource_manifest(path, resource_id):
    manifest = read_manifest(path)
    identity = _identifier(resource_id, "Resource id")
    resource = next((item for item in manifest.documents if item.id == identity), None)
    if resource is None:
        raise ManifestError(f"Unknown project resource {identity!r}.")
    return replace(manifest, documents=(resource,))


def inspect_resource(path, resource_id, *, native_dir=None):
    """Open and check just one referenced resource, then release its native reader."""
    result = _inventory(_single_resource_manifest(path, resource_id), native_dir)
    return result["documents"][0]


def inspect_spatial_reference(path, resource_id, *, native_dir=None):
    """Read the resource's native source frame and report absent spatial metadata."""
    manifest = _single_resource_manifest(path, resource_id)
    resource, = manifest.documents
    result = dict(id=resource.id, domain=resource.domain)
    if resource.domain == "drawing":
        _inventory(manifest, native_dir)
        data = {}
    else:
        with _open_resource(manifest) as handle:
            if resource.domain == "iam":
                from iam import _abi

                frames = handle.ids(_abi.ELEMENT_COORDINATE_FRAME)
                data = {}
                if frames:
                    frame_id = frames[0]
                    info = handle.coordinate_frame_info(frame_id)
                    data = dict(frame=frame_id, name=handle.coordinate_frame, epsg=info.epsg,
                                wkt=handle.coordinate_frame_string(_abi.FRAME_WKT, frame_id),
                                vertical_datum=handle.coordinate_frame_string(_abi.FRAME_VERTICAL_DATUM, frame_id),
                                unit_to_meters=info.metres_per_unit)
                    if info.located:
                        data.update(origin_m=list(info.origin_metres), yaw_rad=radians(info.yaw_degrees),
                                    project_reference=handle.project_reference)
            elif resource.domain in {"iac", "iaa"}:
                frame = handle.inspect_frame() if resource.domain == "iac" else handle.describe()["frame"]
                source = frame["origin_m"]
                data = dict(frame=frame.get("frame_id", frame.get("id")), epsg=frame["epsg"], wkt=frame["wkt"],
                            vertical_datum=frame["vertical_datum"], origin_m=[source[axis] for axis in "xyz"],
                            yaw_rad=frame["yaw_rad"], length_unit="m", unit_to_meters=1.0)
                if resource.domain == "iac":
                    data.update(map_unit_to_meters=frame["map_unit_m"], horizontal_scale=frame["horizontal_scale"],
                                vertical_epsg=frame["vertical_epsg"])
            else:
                metadata = handle.metadata()
                data = dict(frame=metadata["coordinate_frame"], unit_to_meters=metadata["unit_to_meters"],
                            length_unit=metadata["length_unit"])
    data = {key: value for key, value in data.items() if value not in (None, "")}
    missing = [key for key in ("frame", "vertical_datum", "unit_to_meters") if key not in data]
    if not (data.get("epsg") or data.get("wkt")):
        missing.append("horizontal_crs")
    return dict(**result, **data, missing=missing)


def open_resource(path, resource_id):
    """Lend an existing native IAM, IAC, IAA or B-rep handle for the context lifetime."""
    return _open_resource(_single_resource_manifest(path, resource_id))


@contextmanager
def _open_resource(manifest):
    reference, = manifest.documents
    if reference.domain == "drawing":
        raise ManifestError("Drawing resources use inspect_resource with the native IaxDrawingQuery tool.")
    target, = _resolve_documents(manifest)
    before = _file_stamp(target)
    if reference.domain == "modeler":
        with _open_brep(reference, target) as (body, _, _):
            if _resolve_documents(manifest) != [target] or _file_stamp(target) != before:
                raise ManifestError(f"Resource {reference.id!r} changed while it was opened.")
            yield body
        return
    with _open_domain_document(reference.domain, target) as project:
        _document_identity(reference, *_domain_identity(reference.domain, project))
        if _resolve_documents(manifest) != [target] or _file_stamp(target) != before:
            raise ManifestError(f"Resource {reference.id!r} changed while it was opened.")
        yield project


def pin_manifest(path, output, *, native_dir=None, refresh=()):
    """Save verified native identities and revisions alongside the original manifest."""
    manifest = read_manifest(path)
    destination = Path(output).absolute()
    if destination.parent.resolve() != manifest.directory:
        raise ManifestError("The pinned manifest must be saved beside the input so relative references stay valid.")
    refresh = set(refresh)
    if refresh:
        known = {document.id for document in manifest.documents}
        if refresh - known:
            raise ManifestError(f"Unknown documents to refresh: {', '.join(sorted(refresh - known))}.")
        if any(document.revision is None and document.digest is None for document in manifest.documents):
            raise ManifestError("Pin the manifest before refreshing selected document revisions.")
    before = _project_file_stamps(manifest) if manifest.dependencies else None
    inventory = _inventory(manifest, native_dir, refresh)
    rows = []
    for document in inventory["documents"]:
        row = {key: document[key] for key in ("id", "path", "project_id", "revision", "sheet_id", "digest")
               if key in document}
        if document["domain"] == "modeler":
            row["kind"] = "brep"
        rows.append(row)
    result = dict(schema=SCHEMA, id=manifest.id, documents=rows)
    if "spatial_reference" in inventory:
        result["spatial_reference"] = inventory["spatial_reference"]
    if manifest.dependencies:
        from .project_objects import _check_dependencies

        pinned = tuple(replace(document, **{key: row[key] for key in ("project_id", "revision", "sheet_id", "digest")
                                            if key in row}) for document, row in zip(manifest.documents, rows))
        _check_dependencies(replace(manifest, documents=pinned), native_dir)
        if _project_file_stamps(manifest) != before:
            raise ManifestError("A referenced document changed during dependency verification.")
        result["dependencies"] = inventory["dependencies"]
    with destination.open("x", encoding="utf-8") as stream:
        stream.write(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    return destination


def main():
    """Inspect a manifest and print the document metadata as JSON."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--native-dir", type=Path, help="Trusted local IaxDrawingQuery executable directory.")
    operation = parser.add_mutually_exclusive_group()
    operation.add_argument("--pin-output", type=Path, help="New pinned manifest beside the input.")
    operation.add_argument("--resource", help="Inspect one referenced resource without opening the others.")
    parser.add_argument("--refresh", action="append", default=[], metavar="DOCUMENT_ID",
                        help="Accept a current or newer revision for this pinned document.")
    args = parser.parse_args()
    if args.refresh and args.pin_output is None:
        parser.error("--refresh requires --pin-output.")
    try:
        if args.resource is not None:
            print(json.dumps(inspect_resource(args.manifest, args.resource, native_dir=args.native_dir),
                             ensure_ascii=True, indent=2))
        elif args.pin_output is None:
            print(json.dumps(inspect_manifest(args.manifest, native_dir=args.native_dir), ensure_ascii=True, indent=2))
        else:
            print(pin_manifest(args.manifest, args.pin_output, native_dir=args.native_dir, refresh=args.refresh))
    except (ManifestError, OSError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
