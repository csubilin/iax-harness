"""Measure selected IAX objects, distances, surface change and sections through native kernels."""

import argparse
from dataclasses import asdict, replace
import json
from math import isfinite
from pathlib import Path

from .project_manifest import (
    ManifestError, _domain_identity, _file_stamp, _identifier, _open_domain_document,
    _resolve_documents, _revision_text, read_manifest,
)
from .project_objects import ElementReference
from .project_relation import _KINDS, _MESH_LIMIT, _check_selection, _check_size, _distance, _read_mesh
from .project_scene import _read_placements


MEASUREMENT_SCHEMA = "iax.project-measurement/1"
_REFERENCE_LIMIT = 64


def _reference_row(reference, document):
    if not isinstance(reference, ElementReference):
        raise ManifestError("Measurement requires a versioned element reference.")
    if not isinstance(reference.resource, str) or not reference.resource.strip() or any(
            ord(char) < 32 for char in reference.resource):
        raise ManifestError("The measured resource must name a native object ID.")
    if not _revision_text(reference.revision):
        raise ManifestError("Provide the document revision as a canonical unsigned integer.")
    _distance(reference.registration_error_m, "Registration error")
    return dict(**asdict(reference), domain=document.domain)


def _measure_grid_surface(manifest, document, reference):
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    stamp = _file_stamp(path)
    from iam import _abi
    from iam_algorithms import measure_grid_surface
    import numpy

    with _open_domain_document("iam", path) as project:
        _check_selection(document, reference, *_domain_identity("iam", project))
        resource = project.resource(_abi.RESOURCE_GRID_SURFACE, reference.resource)
        frame = project.coordinate_frame or document.id
    width, height = resource.get("width"), resource.get("height")
    elevations = resource.get("elevations")
    if (type(width) is not int or type(height) is not int or not 2 <= width <= 2000 or not 2 <= height <= 2000
            or not isinstance(elevations, list) or len(elevations) != width * height):
        raise ManifestError(f"Grid surface {reference.resource!r} has an incomplete elevation grid.")
    origin = resource.get("origin")
    if (not isinstance(origin, dict) or not all(isinstance(origin.get(axis), (int, float)) for axis in "xyz")):
        raise ManifestError(f"Grid surface {reference.resource!r} has no origin.")
    grid = numpy.ascontiguousarray(numpy.asarray(elevations, dtype=numpy.float32).reshape(height, width))
    measured = measure_grid_surface(
        [float(origin["x"]), float(origin["y"]), float(origin["z"])],
        float(resource["spacing_x"]), float(resource["spacing_y"]), grid,
        coordinate_frame=frame, length_unit="m", unit_to_meters=1.0)
    if _file_stamp(path) != stamp:
        raise ManifestError(f"Document {document.id!r} changed during the measurement.")
    return dict(schema=MEASUREMENT_SCHEMA, operation="area", reference=_reference_row(reference, document),
                kind="grid_surface", value=measured["value"], unit="m2", algorithm=measured["algorithm"])


def measure_object(manifest_path, reference, *, native_dir=None):
    """Measure a pinned surface, TIN, grid surface or Architecture solid without returning geometry."""
    manifest = read_manifest(manifest_path)
    documents = {document.id: document for document in manifest.documents}
    document = documents.get(reference.document)
    if document is None:
        raise ManifestError(f"Unknown manifest document {reference.document!r}.")
    if document.domain == "iam" and reference.kind == "grid_surface":
        return _measure_grid_surface(manifest, document, reference)
    kinds = _KINDS.get(document.domain, ())
    if reference.kind not in kinds:
        raise ManifestError(f"{document.domain.upper()} measurement supports "
                            f"{', '.join(sorted(kinds))} resources.")
    path, = _resolve_documents(replace(manifest, documents=(document,)))
    stamp = _file_stamp(path)
    remaining = [_MESH_LIMIT, _MESH_LIMIT]
    try:
        mesh_kind, points, triangles = _read_mesh(document, path, reference, remaining)
        _check_size(len(points), len(triangles), remaining)
    except Exception as error:
        raise ManifestError(f"Could not read {reference.kind} {reference.resource!r} in "
                            f"{reference.document!r}: {error}") from error
    try:
        from iam_algorithms import Library

        library = Library(_load_providers=False)
        with library.create_mesh(points, triangles, coordinate_frame="source", length_unit="m") as mesh:
            area = mesh.measure_area()
            result = dict(schema=MEASUREMENT_SCHEMA, operation="area", reference=_reference_row(reference, document),
                          kind=mesh_kind, vertices=len(points), triangles=len(triangles),
                          value=area["value"], unit="m2", algorithm=area["algorithm"])
            if mesh_kind == "solid_mesh":
                volume = mesh.measure_volume()
                result.update(volume_m3=volume["value"], volume_algorithm=volume["algorithm"])
    except ManifestError:
        raise
    except Exception as error:
        raise ManifestError(f"Native mesh measurement failed for {reference.resource!r}: {error}") from error
    if _file_stamp(path) != stamp:
        raise ManifestError(f"Document {document.id!r} changed during the measurement.")
    return result


def _validate_scene_reference(documents, reference, label):
    if not isinstance(reference, ElementReference):
        raise ManifestError(f"{label} requires versioned element references.")
    document = documents.get(reference.document)
    if document is None:
        raise ManifestError(f"Unknown manifest document {reference.document!r}.")
    kinds = _KINDS.get(document.domain, ())
    if reference.kind not in kinds:
        raise ManifestError(f"{label} supports {document.domain.upper()} "
                            f"{', '.join(sorted(kinds))} resources.")
    _reference_row(reference, document)
    return document


def _measurement_paths(manifest, references, label):
    documents = {document.id: document for document in manifest.documents}
    selected, seen = {}, set()
    for reference in references:
        document = _validate_scene_reference(documents, reference, label)
        key = (reference.document, reference.kind, reference.resource)
        if key in seen:
            raise ManifestError(f"{label} needs distinct objects.")
        seen.add(key)
        selected[document.id] = document
    subset = replace(manifest, documents=tuple(selected.values()))
    return {document.id: (document, path)
            for document, path in zip(subset.documents, _resolve_documents(subset))}


def _scene_frame(manifest, placements_path, vertical_datum, label="Scene vertical datum"):
    vertical_datum = _identifier(vertical_datum, label)
    frame, matrices = _read_placements(placements_path, manifest)
    if manifest.spatial_reference is not None and vertical_datum != manifest.spatial_reference.vertical_datum:
        raise ManifestError("The task vertical datum must match the project spatial reference.")
    return frame, matrices, vertical_datum


def _load_placed(frame, matrices, documents, references, transform):
    meshes, stamps, remaining = {}, {}, [_MESH_LIMIT, _MESH_LIMIT]
    for reference in references:
        key = (reference.document, reference.kind, reference.resource, reference.revision)
        if key in meshes:
            continue
        document, path = documents[reference.document]
        if reference.document not in stamps:
            stamps[reference.document] = (path, _file_stamp(path))
        try:
            mesh_kind, points, triangles = _read_mesh(document, path, reference, remaining)
            _check_size(len(points), len(triangles), remaining)
        except Exception as error:
            raise ManifestError(f"Could not read {reference.kind} {reference.resource!r} in "
                                f"{reference.document!r}: {error}") from error
        remaining[0] -= len(points)
        remaining[1] -= len(triangles)
        matrix = matrices[reference.document]
        placed = [transform(matrix=matrix, value=list(point), is_vector=False, coordinate_frame=frame,
                            length_unit="m", unit_to_meters=1.0)["value"] for point in points]
        meshes[key] = (mesh_kind, placed, triangles)
    return meshes, stamps


def _check_stamps(stamps):
    for document_id, (path, stamp) in stamps.items():
        try:
            unchanged = _file_stamp(path) == stamp
        except OSError:
            unchanged = False
        if not unchanged:
            raise ManifestError(f"Document {document_id!r} changed during the measurement.")


def _flat_triangles(points, triangles):
    return [coordinate for triangle in triangles for index in triangle for coordinate in points[index]]


def measure_distance(manifest_path, placements_path, left, right, *, vertical_datum, tolerance_m=0.0):
    """Return the minimum surface-to-surface distance of two objects in the registered scene frame."""
    _distance(tolerance_m, "Tolerance")
    manifest = read_manifest(manifest_path)
    frame, matrices, vertical_datum = _scene_frame(manifest, placements_path, vertical_datum)
    documents = _measurement_paths(manifest, (left, right), "Distance measurement")
    try:
        from iam_algorithms import primitive_distance
        from iam_algorithms.direct import geometry__transform__matrix_apply
    except (ImportError, OSError) as error:
        raise ManifestError("The native IAX measurement bindings are unavailable.") from error
    meshes, stamps = _load_placed(frame, matrices, documents, (left, right), geometry__transform__matrix_apply)
    first, second = (meshes[(reference.document, reference.kind, reference.resource, reference.revision)]
                     for reference in (left, right))
    result = primitive_distance([], [], _flat_triangles(first[1], first[2]), [],
                                [], _flat_triangles(second[1], second[2]), tolerance=1e-6)
    _check_stamps(stamps)
    uncertainty = left.registration_error_m + right.registration_error_m
    return dict(schema=MEASUREMENT_SCHEMA, operation="distance", manifest_id=manifest.id, frame=frame,
                vertical_datum=vertical_datum, tolerance_m=tolerance_m, uncertainty_m=uncertainty,
                left=_reference_row(left, documents[left.document][0]),
                right=_reference_row(right, documents[right.document][0]),
                distance_m=result["distance"], intersects=result["intersects"],
                from_primitive=result["from_primitive"], to_primitive=result["to_primitive"],
                algorithm="iam.spatial.primitive_distance")


def compare_surfaces(manifest_path, placements_path, existing, design, *, vertical_datum, resolution=64):
    """Compare two surfaces as XY heightfields and return cut/fill volumes and thickness statistics."""
    if type(resolution) is not int or not 8 <= resolution <= 128:
        raise ManifestError("Surface comparison resolution must be an integer from 8 to 128.")
    manifest = read_manifest(manifest_path)
    frame, matrices, vertical_datum = _scene_frame(manifest, placements_path, vertical_datum)
    documents = _measurement_paths(manifest, (existing, design), "Surface comparison")
    try:
        from iam_algorithms import surface_difference
        from iam_algorithms.direct import geometry__transform__matrix_apply
    except (ImportError, OSError) as error:
        raise ManifestError("The native IAX surface comparison bindings are unavailable.") from error
    meshes, stamps = _load_placed(frame, matrices, documents, (existing, design), geometry__transform__matrix_apply)
    first, second = (meshes[(reference.document, reference.kind, reference.resource, reference.revision)]
                     for reference in (existing, design))
    result = surface_difference(_flat_triangles(first[1], first[2]), _flat_triangles(second[1], second[2]),
                                resolution=resolution)
    _check_stamps(stamps)
    return dict(schema=MEASUREMENT_SCHEMA, operation="surface-difference", manifest_id=manifest.id, frame=frame,
                vertical_datum=vertical_datum, resolution=resolution,
                existing=_reference_row(existing, documents[existing.document][0]),
                design=_reference_row(design, documents[design.document][0]),
                cut_volume_m3=result["cut_volume"], fill_volume_m3=result["fill_volume"],
                net_volume_m3=result["net_volume"], overlap_area_m2=result["overlap_area"],
                coverage_ratio=result["coverage_ratio"], thickness_min_m=result["thickness_min"],
                thickness_max_m=result["thickness_max"], thickness_mean_m=result["thickness_mean"],
                matched_samples=result["matched_samples"], total_samples=result["total_samples"],
                algorithm="iam.spatial.surface_difference")


def measure_section(manifest_path, placements_path, references, *, origin, normal, vertical_datum, tolerance_m=1e-6):
    """Intersect several placed objects with one plane and return the unified section metrics."""
    _distance(tolerance_m, "Tolerance")

    def vector3(value, label):
        if (not isinstance(value, (list, tuple)) or len(value) != 3
                or any(type(item) not in (int, float) or not isfinite(item) for item in value)):
            raise ManifestError(f"A section plane needs a finite three-component {label} vector.")
        return [float(item) for item in value]

    origin, normal = vector3(origin, "origin"), vector3(normal, "normal")
    if normal == [0.0, 0.0, 0.0]:
        raise ManifestError("A section plane normal must be nonzero.")
    references = tuple(references)
    if not 1 <= len(references) <= _REFERENCE_LIMIT:
        raise ManifestError(f"A unified section needs between 1 and {_REFERENCE_LIMIT} object references.")
    manifest = read_manifest(manifest_path)
    frame, matrices, vertical_datum = _scene_frame(manifest, placements_path, vertical_datum)
    documents = _measurement_paths(manifest, references, "Section measurement")
    try:
        from iam_algorithms import section_summary
        from iam_algorithms.direct import geometry__transform__matrix_apply
    except (ImportError, OSError) as error:
        raise ManifestError("The native IAX section binding is unavailable.") from error
    meshes, stamps = _load_placed(frame, matrices, documents, references, geometry__transform__matrix_apply)
    triangles = []
    for reference in references:
        _, points, faces = meshes[(reference.document, reference.kind, reference.resource, reference.revision)]
        triangles.extend(_flat_triangles(points, faces))
    result = section_summary([], [], triangles, origin=origin, normal=normal, tolerance=tolerance_m)
    _check_stamps(stamps)
    return dict(schema=MEASUREMENT_SCHEMA, operation="section", manifest_id=manifest.id, frame=frame,
                vertical_datum=vertical_datum, tolerance_m=tolerance_m, origin=origin, normal=normal,
                references=[_reference_row(reference, documents[reference.document][0]) for reference in references],
                segments=result["segments"], length_m=result["length"], loops=result["loops"],
                closed_loops=result["closed_loops"], area_m2=result["area"],
                point_contacts=result["point_contacts"], has_intersection=result["has_intersection"],
                algorithm="iam.spatial.section_summary")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="operation", required=True)
    object_parser = commands.add_parser("object", help="Measure one surface, TIN, grid surface or solid.")
    object_parser.add_argument("manifest", type=Path)
    object_parser.add_argument("--document", required=True)
    object_parser.add_argument("--kind", required=True)
    object_parser.add_argument("--resource", required=True)
    object_parser.add_argument("--revision", required=True)
    distance_parser = commands.add_parser("distance", help="Measure the minimum distance of two objects.")
    distance_parser.add_argument("manifest", type=Path)
    distance_parser.add_argument("placements", type=Path)
    for side in ("left", "right"):
        distance_parser.add_argument(f"--{side}", nargs=4, required=True,
                                     metavar=("DOCUMENT", "KIND", "RESOURCE", "REVISION"))
    distance_parser.add_argument("--vertical-datum", required=True)
    distance_parser.add_argument("--tolerance-m", type=float, default=0.0)
    surface_parser = commands.add_parser("surface-difference", help="Compare two surfaces as heightfields.")
    surface_parser.add_argument("manifest", type=Path)
    surface_parser.add_argument("placements", type=Path)
    for side in ("existing", "design"):
        surface_parser.add_argument(f"--{side}", nargs=4, required=True,
                                    metavar=("DOCUMENT", "KIND", "RESOURCE", "REVISION"))
    surface_parser.add_argument("--vertical-datum", required=True)
    surface_parser.add_argument("--resolution", type=int, default=64)
    section_parser = commands.add_parser("section", help="Intersect several objects with one plane.")
    section_parser.add_argument("manifest", type=Path)
    section_parser.add_argument("placements", type=Path)
    section_parser.add_argument("--object", nargs=4, action="append", required=True,
                                metavar=("DOCUMENT", "KIND", "RESOURCE", "REVISION"))
    section_parser.add_argument("--origin", nargs=3, type=float, required=True)
    section_parser.add_argument("--normal", nargs=3, type=float, required=True)
    section_parser.add_argument("--vertical-datum", required=True)
    section_parser.add_argument("--tolerance-m", type=float, default=1e-6)
    args = parser.parse_args()
    try:
        if args.operation == "object":
            result = measure_object(args.manifest, ElementReference(args.document, args.kind, args.resource,
                                                                   args.revision))
        elif args.operation == "distance":
            result = measure_distance(args.manifest, args.placements,
                                      ElementReference(*args.left), ElementReference(*args.right),
                                      vertical_datum=args.vertical_datum, tolerance_m=args.tolerance_m)
        elif args.operation == "surface-difference":
            result = compare_surfaces(args.manifest, args.placements,
                                      ElementReference(*args.existing), ElementReference(*args.design),
                                      vertical_datum=args.vertical_datum, resolution=args.resolution)
        else:
            result = measure_section(args.manifest, args.placements,
                                     [ElementReference(*item) for item in args.object],
                                     origin=args.origin, normal=args.normal,
                                     vertical_datum=args.vertical_datum, tolerance_m=args.tolerance_m)
    except ManifestError as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
