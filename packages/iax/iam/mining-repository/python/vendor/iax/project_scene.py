"""Inspect native view bounds in a common scene coordinate frame."""

import argparse
from itertools import product
import json
from math import isfinite
import os
from pathlib import Path
import subprocess

from .project_manifest import (
    ManifestError, _file_stamp, _identifier, _inspect_document, _read_json, _resolve_documents, read_manifest,
)


PLACEMENTS_SCHEMA = "iax.scene-placements/1"
SCENE_SCHEMA = "iax.project-scene/1"
_NATIVE_INFO_SCHEMA = "iax.headless-scene-info/1"
_TOOLS = {
    "iam": "IamNativeHeadlessMining",
    "iac": "IacNativeHeadlessCivil",
    "iaa": "IaaNativeHeadlessArchitecture",
}


def _coordinates(value, count):
    return (isinstance(value, list) and len(value) == count
            and all(type(number) in (float, int) and isfinite(number) for number in value))


def _read_placements(path, manifest):
    _, config = _read_json(path)
    if (not isinstance(config, dict) or config.keys() != {"schema", "manifest_id", "frame", "placements"}
            or config["schema"] != PLACEMENTS_SCHEMA):
        raise ManifestError("Invalid scene placements schema.")
    if config["manifest_id"] != manifest.id:
        raise ManifestError("The placements name a different project manifest.")
    frame = _identifier(config["frame"], "Scene frame")
    if manifest.spatial_reference is not None and frame != manifest.spatial_reference.frame:
        raise ManifestError("The placement frame must match the project spatial reference.")
    matrices = config["placements"]
    if not isinstance(matrices, dict) or matrices.keys() != {document.id for document in manifest.documents}:
        raise ManifestError("Provide exactly one placement matrix for each manifest document.")
    for entry, matrix in matrices.items():
        try:
            valid = _coordinates(matrix, 16) and matrix[12:] == [0, 0, 0, 1]
        except OverflowError:
            valid = False
        if not valid:
            raise ManifestError(f"Placement {entry!r} must be a finite, row-major affine 4×4 matrix.")
    return frame, matrices


def _native_info(executable, path, args=("--width", "64", "--height", "64")):
    result = subprocess.run(
        [str(executable), *args, "--scene-info", str(path)],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, encoding="utf-8", errors="replace",
        check=True, timeout=60,
    )
    prefix = "scene-info "
    records = [line[len(prefix):] for line in result.stdout.splitlines() if line.startswith(prefix)]
    if len(records) != 1:
        raise ValueError("Did not receive exactly one native scene record.")
    info = json.loads(records[0])
    if (not isinstance(info, dict) or info.keys() - {"camera"} != {"schema", "revision", "unit_count", "bounds"}
            or info["schema"] != _NATIVE_INFO_SCHEMA
            or type(info["unit_count"]) is not int or info["unit_count"] < 0):
        raise ValueError("Invalid native scene record.")
    bounds = info["bounds"]
    if bounds is not None and (
        not isinstance(bounds, dict) or bounds.keys() != {"min", "max"}
        or not _coordinates(bounds["min"], 3) or not _coordinates(bounds["max"], 3)
        or any(low > high for low, high in zip(bounds["min"], bounds["max"]))
    ):
        raise ValueError("Invalid native bounds.")
    return info


def inspect_scene(manifest_path, placements_path, native_dir):
    """Read a local scene with explicit placements, using existing native views and geometry."""
    scene, _ = _load_scene(manifest_path, placements_path, native_dir)
    return scene


def _load_scene(manifest_path, placements_path, native_dir):
    manifest = read_manifest(manifest_path)
    frame, matrices = _read_placements(placements_path, manifest)
    targets = _resolve_documents(manifest)
    directory = Path(native_dir).resolve()
    extension = ".exe" if os.name == "nt" else ""
    domains = {document.domain for document in manifest.documents}
    if domains - _TOOLS.keys():
        raise ManifestError("This scene preview supports Mining, Civil and Architecture documents. "
                            "Use the project inventory for Drawing and standalone B-rep resources.")
    tools = {domain: directory / (_TOOLS[domain] + extension) for domain in domains}
    for domain, executable in tools.items():
        if not executable.is_file():
            raise ManifestError(f"The {domain.upper()} headless executable is missing in the native directory.")

    try:
        from iam_algorithms.direct import geometry__transform__matrix_apply, geometry__transform__matrix_inverse
        from iam_algorithms.geometry import bounds_of_points
    except (ImportError, OSError) as error:
        raise ManifestError("The native IAX matrix and bounds bindings are unavailable.") from error

    units = dict(coordinate_frame=frame, length_unit="m", unit_to_meters=1.0)
    for entry, matrix in matrices.items():
        try:
            inverse = geometry__transform__matrix_inverse(matrix=matrix, **units)["value"]
            if not _coordinates(inverse, 16):
                raise ValueError("Non-finite inverse.")
        except (RuntimeError, ValueError, TypeError, OverflowError) as error:
            raise ManifestError(f"Placement {entry!r} must be invertible.") from error

    layers, corners, sources = [], [], []
    for document, target in zip(manifest.documents, targets):
        try:
            stamp = _file_stamp(target)
            item = _inspect_document(document, target)
            info = _native_info(tools[document.domain], target)
            if info["revision"] != item["revision"] or _file_stamp(target) != stamp:
                raise ValueError("The document changed between metadata and view reads.")
        except (OSError, ValueError, OverflowError, subprocess.SubprocessError) as error:
            raise ManifestError(f"Could not read a consistent native scene for document {document.id!r}.") from error
        matrix = matrices[document.id]
        source_bounds = info["bounds"]
        scene_bounds = None
        if source_bounds is not None:
            try:
                placed = [geometry__transform__matrix_apply(
                    matrix=matrix, value=list(point), is_vector=False, **units
                )["value"] for point in product(*zip(source_bounds["min"], source_bounds["max"]))]
                scene_bounds = bounds_of_points(points=placed, **units)["value"]
            except (RuntimeError, ValueError, TypeError, OverflowError) as error:
                raise ManifestError(f"Could not place document {document.id!r} in the scene.") from error
            corners.extend((scene_bounds["minimum"], scene_bounds["maximum"]))
        layers.append(dict(**item, view_to_scene=matrix, view_bounds=source_bounds,
                           scene_bounds=scene_bounds, unit_count=info["unit_count"]))
        sources.append((tools[document.domain], target, stamp))

    bounds = bounds_of_points(points=corners, **units)["value"] if corners else None
    return dict(schema=SCENE_SCHEMA, manifest_id=manifest.id, frame=frame, length_unit="m",
                bounds=bounds, layers=layers), sources


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("placements", type=Path)
    parser.add_argument("--native-dir", type=Path, required=True, help="Trusted local IAX executable directory.")
    args = parser.parse_args()
    try:
        result = inspect_scene(args.manifest, args.placements, args.native_dir)
    except ManifestError as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
