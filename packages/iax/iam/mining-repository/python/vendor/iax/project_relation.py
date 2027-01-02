"""Check the spatial relation of two selected IAX resources in a registered scene."""

import argparse
from dataclasses import asdict, dataclass
import json
from math import isfinite, radians, cos, sin
from pathlib import Path

from .project_manifest import (
    ManifestError, _document_identity, _domain_identity, _file_stamp, _identifier, _open_domain_document,
    _resolve_documents, _revision_text, read_manifest,
)
from .project_objects import ElementReference, object_page
from .project_scene import _read_placements


_KINDS = {"iam": {"surface", "grid_surface"}, "iac": {"tin"}, "iaa": {"wall", "slab", "structural_member"}}
_MESH_LIMIT = 250_000  # Native SpatialSession aggregate vertices and faces, each.
_OBJECT_LIMIT = 512  # Native SpatialSession selection capacity.


def list_elements(manifest_path, document_id, kind, *, offset=0, limit=64):
    """Page native object references using the existing offset-based entry point."""
    if type(offset) is not int or not 0 <= offset < 2**63:
        raise ManifestError("Element enumeration requires a nonnegative 64-bit offset.")
    rows, next_cursor = object_page(manifest_path, document_id, kind, cursor=offset, limit=limit)
    return tuple(row["reference"] for row in rows), next_cursor


@dataclass(frozen=True)
class _RelationPair:
    id: str
    left: str
    right: str
    tolerance_m: float


def _check_selection(document, reference, project_id, revision):
    _, revision = _document_identity(document, project_id, revision)
    if revision != reference.revision:
        raise ValueError(f"Expected revision {reference.revision}, found {revision}.")


def _check_size(vertices, faces, remaining):
    if not (0 < vertices <= remaining[0] and 0 < faces <= remaining[1]):
        raise ValueError("The selected mesh is empty or exceeds the native spatial-session size limit.")


def _grid_surface_mesh(project, resource_id, remaining):
    """Triangulate a stored grid surface in project metres (row-major, base-to-diagonal)."""
    from iam import _abi

    resource = project.resource(_abi.RESOURCE_GRID_SURFACE, resource_id)
    width, height = resource.get("width"), resource.get("height")
    if type(width) is not int or type(height) is not int or width < 2 or height < 2:
        raise ValueError("The grid surface needs at least two samples per axis.")
    if width * height > remaining[0] or (width - 1) * (height - 1) * 2 > remaining[1]:
        raise ValueError("The selected grid surface exceeds the native spatial-session size limit.")
    elevations = resource.get("elevations")
    if (not isinstance(elevations, list) or len(elevations) != width * height
            or any(type(value) not in (int, float) for value in elevations)):
        raise ValueError("The grid surface has an incomplete elevation grid.")
    origin, spacing_x, spacing_y = resource.get("origin"), resource.get("spacing_x"), resource.get("spacing_y")
    if (not isinstance(origin, dict) or any(type(origin.get(axis)) not in (int, float) for axis in "xyz")
            or type(spacing_x) not in (int, float) or type(spacing_y) not in (int, float)):
        raise ValueError("The grid surface has no origin or spacing.")
    info = project.coordinate_frame_info()
    scale, origin_x, origin_y, origin_z, cos_yaw, sin_yaw = 1.0, 0.0, 0.0, 0.0, 1.0, 0.0
    if info.located:
        angle = radians(info.yaw_degrees)
        scale = info.metres_per_unit
        cos_yaw, sin_yaw = cos(angle), sin(angle)
        origin_x, origin_y, origin_z = (float(value) for value in info.origin_metres)
    points = []
    for row in range(height):
        for column in range(width):
            x = float(origin["x"]) + float(spacing_x) * column
            y = float(origin["y"]) + float(spacing_y) * row
            z = float(origin["z"]) + float(elevations[row * width + column])
            if info.located:
                x, y, z = (origin_x + scale * (x * cos_yaw - y * sin_yaw),
                           origin_y + scale * (x * sin_yaw + y * cos_yaw),
                           origin_z + scale * z)
            points.append((x, y, z))
    triangles = []
    for row in range(height - 1):
        for column in range(width - 1):
            base = row * width + column
            right, down = base + 1, base + width
            diagonal = down + 1
            triangles.append((base, right, diagonal))
            triangles.append((base, diagonal, down))
    return points, triangles


def _read_mesh(document, path, reference, remaining):
    domain = document.domain
    with _open_domain_document(domain, path) as project:
        _check_selection(document, reference, *_domain_identity(domain, project))
        if domain == "iam":
            from iam import IamError, _abi

            if reference.kind == "grid_surface":
                points, faces = _grid_surface_mesh(project, reference.resource, remaining)
                _check_size(len(points), len(faces), remaining)
                return ("surface_mesh", points, faces)
            coordinates = True
            try:
                _, vertices = project.surface_vertices_page(reference.resource, 0, 1)
            except IamError as error:
                if error.status != _abi.UNLOCATED:
                    raise
                # An unlocated frame stores its geometry directly in the project frame.
                coordinates = False
                _, vertices = project.surface_vertices_page(reference.resource, 0, 1, False)
            _, faces = project.surface_triangles_page(reference.resource, 0, 1)
            _check_size(vertices, faces, remaining)
            return ("surface_mesh", project.read_points(_abi.ELEMENT_SURFACE, reference.resource, coordinates),
                    project.surface_triangles(reference.resource))

        if domain == "iac":
            from iac_algorithms import direct

            mesh = direct.iac__project__tin(project, reference.resource)
            _check_size(mesh.vertex_count, mesh.face_count, remaining)
            return ("surface_mesh", [mesh.vertex(i) for i in range(mesh.vertex_count)],
                    [mesh.face(i) for i in range(mesh.face_count)])

        from iaa_algorithms.modeling import element_solid

        mesh = element_solid(project, reference.kind, reference.resource, include_openings=reference.kind == "wall")
        _check_size(mesh.vertex_count, mesh.triangle_count, remaining)
        return ("solid_mesh", [mesh.vertex(i) for i in range(mesh.vertex_count)],
                [mesh.triangle(i) for i in range(mesh.triangle_count)])


def _distance(distance, name):
    try:
        valid = type(distance) in (int, float) and isfinite(distance) and distance >= 0
    except OverflowError:
        valid = False
    if not valid:
        raise ManifestError(f"{name} must be a finite, nonnegative distance in metres.")


def check_relation(manifest_path, placements_path, left, right, *, vertical_datum, tolerance_m=0.0):
    """Read two pinned resources and return the native relation summary without mesh payloads."""
    pair = _RelationPair("single", "left", "right", tolerance_m)
    context, resources, results = _evaluate_relations(manifest_path, placements_path, {"left": left, "right": right},
                                                      (pair,), vertical_datum=vertical_datum)
    return dict(schema="iax.project-element-relation/1", **context, tolerance_m=tolerance_m,
                left=resources["left"], right=resources["right"], relation=results[0]["relation"])


def _evaluate_relations(manifest_path, placements_path, resources, pairs, *, vertical_datum, expected_scene=None):
    for pair in pairs:
        _distance(pair.tolerance_m, "Tolerance")
    vertical_datum = _identifier(vertical_datum, "Scene vertical datum")
    manifest = read_manifest(manifest_path)
    frame, matrices = _read_placements(placements_path, manifest)
    if manifest.spatial_reference is not None and vertical_datum != manifest.spatial_reference.vertical_datum:
        raise ManifestError("The task vertical datum must match the project spatial reference.")
    if expected_scene is not None and expected_scene != (manifest.id, frame):
        raise ManifestError("The batch names a different project manifest or scene frame.")
    documents = {document.id: (document, path)
                 for document, path in zip(manifest.documents, _resolve_documents(manifest))}
    selected = dict.fromkeys(alias for pair in pairs for alias in (pair.left, pair.right))
    if len(selected) > _OBJECT_LIMIT:
        raise ManifestError("The batch exceeds the native spatial-session selection capacity of 512 resources.")
    for alias in selected:
        ref = resources[alias]
        _distance(ref.registration_error_m, "Registration error")
        if not _revision_text(ref.revision):
            raise ManifestError("Provide the document revision as a canonical unsigned integer.")
        if ref.document not in documents:
            raise ManifestError(f"Unknown manifest document {ref.document!r}.")
        if not isinstance(ref.resource, str) or not ref.resource.strip() or any(ord(c) < 32 for c in ref.resource):
            raise ManifestError(f"Resource {alias!r} must name a native resource ID.")
        document, _ = documents[ref.document]
        kinds = _KINDS.get(document.domain, ())
        if not kinds:
            raise ManifestError(f"Document {ref.document!r} has no supported spatial relation resources.")
        if ref.kind not in kinds:
            raise ManifestError(f"{document.domain.upper()} resource kind must be one of "
                                f"{', '.join(sorted(kinds))}.")
    for pair in pairs:
        left_document = documents[resources[pair.left].document][0]
        right_document = documents[resources[pair.right].document][0]
        if left_document.domain == right_document.domain:
            raise ManifestError(f"Pair {pair.id!r} must select resources from two different domains.")

    try:
        from iam_algorithms import SpatialSession, spatial
    except (ImportError, OSError) as error:
        raise ManifestError("The native IAX spatial session binding is unavailable.") from error

    target_frame = dict(frame=frame, vertical_datum=vertical_datum)
    context = dict(project=manifest.id, revision="selected-revisions", scope="element-relation")
    objects, transforms, provenance, stamps, meshes = [], [], {}, {}, {}
    remaining = [_MESH_LIMIT, _MESH_LIMIT]
    for alias in selected:
        ref = resources[alias]
        document, path = documents[ref.document]
        mesh_key = (ref.document, ref.kind, ref.resource, ref.revision)
        try:
            if ref.document not in stamps:
                stamps[ref.document] = (path, _file_stamp(path))
            if mesh_key not in meshes:
                meshes[mesh_key] = _read_mesh(document, path, ref, remaining)
            kind, points, triangles = meshes[mesh_key]
            _check_size(len(points), len(triangles), remaining)
        except Exception as error:
            raise ManifestError(f"Could not read {ref.kind} {ref.resource!r} in {ref.document!r}: {error}") from error
        remaining[0] -= len(points)
        remaining[1] -= len(triangles)
        # These aliases address the supplied transforms within the local snapshot.
        source_frame = dict(frame=f"{frame}:{len(objects)}", vertical_datum=vertical_datum)
        matrix = matrices[ref.document]
        transforms.append(dict(id=f"{alias}-placement", source=source_frame, target=target_frame,
                               matrix=[matrix[0:4], matrix[4:8], matrix[8:12]], error_m=ref.registration_error_m))
        objects.append(dict(id=alias, kind=kind, unit="m", points=points, triangles=triangles, **source_frame))
        provenance[alias] = dict(**asdict(ref), domain=document.domain, view_to_scene=matrix)

    session = SpatialSession()
    bound = session.bind_snapshot(dict(context, **target_frame, transforms=transforms, objects=objects,
                                       selection=list(selected)))
    if bound["status"] != "bound":
        raise ManifestError(f"The native spatial session refused the selection: {bound.get('reason', bound['status'])}.")
    results = []
    for pair in pairs:
        result = spatial.relation(session, dict(context, first=pair.left, second=pair.right, space="xyz",
                                                tolerance_m=pair.tolerance_m))
        result.pop("result_ref", None)
        results.append(dict(**asdict(pair), relation=result))

    for document_id, (path, stamp) in stamps.items():
        try:
            unchanged = _file_stamp(path) == stamp
        except OSError:
            unchanged = False
        if not unchanged:
            raise ManifestError(f"Document {document_id!r} changed during the check.")
    return dict(manifest_id=manifest.id, **target_frame), provenance, results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("placements", type=Path)
    for side in ("left", "right"):
        parser.add_argument(f"--{side}", nargs=4, required=True, metavar=("DOCUMENT", "KIND", "RESOURCE", "REVISION"))
        parser.add_argument(f"--{side}-registration-error-m", type=float, default=0.0)
    parser.add_argument("--vertical-datum", required=True, help="Identifier of the registered scene's vertical datum.")
    parser.add_argument("--tolerance-m", type=float, default=0.0)
    args = parser.parse_args()
    try:
        result = check_relation(args.manifest, args.placements,
                                ElementReference(*args.left, args.left_registration_error_m),
                                ElementReference(*args.right, args.right_registration_error_m),
                                vertical_datum=args.vertical_datum, tolerance_m=args.tolerance_m)
    except ManifestError as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
