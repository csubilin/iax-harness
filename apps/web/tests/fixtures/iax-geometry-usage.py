"""Prepare synthetic workspace manifests for IAX geometry job measurements.

Usage: python iax-geometry-usage.py <workspace> <mesh-check|contour-reconstruction> <size>
"""

import json
import sys
from pathlib import Path

from iam_algorithms import Library


def mesh_check(workspace, size):
    directory = workspace / "meshes"
    directory.mkdir(exist_ok=True)
    library = Library()
    tetrahedron = (
        [[0, 0, 0], [2, 0, 0], [0, 2, 0], [0, 0, 2]],
        [[0, 2, 1], [0, 1, 3], [0, 3, 2], [1, 2, 3]],
    )
    open_quad = (
        [[0, 0, 0], [2, 0, 0], [2, 2, 0], [0, 2, 0]],
        [[0, 1, 2], [0, 2, 3]],
    )
    names = []
    for index in range(size):
        with library.create_mesh(*(tetrahedron if index % 2 == 0 else open_quad)) as mesh:
            mesh.save(str(directory / f"mesh-{index}.iamm"))
        names.append(f"meshes/mesh-{index}.iamm")
    manifest = {"meshes": names}
    write_manifest(workspace, "mesh-check", manifest)


def contour_reconstruction(workspace, size):
    sections = []
    for index in range(size):
        z = index * 8.0
        half = 24.0 - index * 1.5
        ring = [[-half, -half, z], [half, -half, z], [half, half, z], [-half, half, z]]
        sections.append({
            "id": index,
            "plane": {"origin": [0, 0, z], "normal": [0, 0, 1]},
            "contours": [{"material": 1, "vertices": ring, "holes": []}],
        })
    manifest = {
        "sections": sections,
        "coordinate_frame": "mine",
        "length_unit": "m",
        "unit_to_meters": 1.0,
    }
    write_manifest(workspace, "contour-reconstruction", manifest)


def write_manifest(workspace, operation, manifest):
    directory = workspace / ".iax" / "geometry-jobs"
    directory.mkdir(parents=True, exist_ok=True)
    (directory / f"{operation}.json").write_text(json.dumps(manifest), encoding="utf-8")


def main(argv):
    if len(argv) != 4:
        raise SystemExit(__doc__.strip())
    workspace, operation, size = Path(argv[1]), argv[2], int(argv[3])
    if operation == "mesh-check":
        mesh_check(workspace, size)
    elif operation == "contour-reconstruction":
        contour_reconstruction(workspace, size)
    else:
        raise SystemExit(f"unsupported operation: {operation}")


if __name__ == "__main__":
    main(sys.argv)
