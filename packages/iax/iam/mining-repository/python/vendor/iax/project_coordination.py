"""Screen local cross-domain scene bounds for overlap and clearance candidates."""

import argparse
from collections import Counter
from itertools import combinations
import json
from math import isfinite
from pathlib import Path

from .project_manifest import ManifestError
from .project_scene import _file_stamp, _load_scene


SCHEMA = "iax.project-coordination/1"
_STATES = ("overlapping_bounds", "touching_bounds", "within_clearance", "separated_bounds", "unavailable")


def _pair_result(left, right, clearance_m, point_distance):
    if left is None or right is None:
        return dict(state="unavailable", bounds_gap_m=None, bounds_intersection=None)

    common_min = [max(a, b) for a, b in zip(left["minimum"], right["minimum"])]
    common_max = [min(a, b) for a, b in zip(left["maximum"], right["maximum"])]
    if all(low <= high for low, high in zip(common_min, common_max)):
        dim = sum(low < high for low, high in zip(common_min, common_max))
        return dict(state="overlapping_bounds" if dim == 3 else "touching_bounds", bounds_gap_m=0.0,
                    bounds_intersection=dict(minimum=common_min, maximum=common_max, dimension=dim))

    # Each axis contributes only the separating interval. Reuse the native
    # point-distance kernel to combine those offsets in scene metres.
    axis_gaps = [max(0.0, low - high) for low, high in zip(common_min, common_max)]
    if not all(isfinite(gap) for gap in axis_gaps):
        raise ValueError("The separation exceeds the finite scene distance range.")
    gap = point_distance(axis_gaps)
    if not isfinite(gap) or gap <= 0:
        raise ValueError("The native distance could not represent the positive separation.")
    state = "within_clearance" if gap <= clearance_m else "separated_bounds"
    return dict(state=state, bounds_gap_m=gap, bounds_intersection=None)


def screen_project(manifest, placements, native_dir, *, clearance_m=0.0):
    """Return a revision-bound, local report of conservative document-level candidates."""
    try:
        valid_clearance = type(clearance_m) in (int, float) and isfinite(clearance_m) and clearance_m >= 0
    except OverflowError:
        valid_clearance = False
    if not valid_clearance:
        raise ManifestError("Clearance must be a finite, nonnegative distance in metres.")
    scene, sources = _load_scene(manifest, placements, native_dir)
    try:
        from iam_algorithms.geometry import point_distance
    except (ImportError, OSError) as error:
        raise ManifestError("The native IAX point-distance binding is unavailable.") from error

    units = dict(coordinate_frame=scene["frame"], length_unit=scene["length_unit"], unit_to_meters=1.0)

    def native_distance(separation):
        return point_distance(a=[0, 0, 0], b=separation, **units)["value"]

    pairs = []
    for left, right in combinations(scene["layers"], 2):
        if left["domain"] == right["domain"]:
            continue
        try:
            result = _pair_result(left["scene_bounds"], right["scene_bounds"], clearance_m, native_distance)
        except (RuntimeError, ValueError, TypeError, OverflowError) as error:
            raise ManifestError(f"Cannot compare documents {left['id']!r} and {right['id']!r}: {error}") from error
        pairs.append(dict(left=left["id"], right=right["id"], **result))

    for layer, (_, target, stamp) in zip(scene["layers"], sources):
        try:
            unchanged = _file_stamp(target) == stamp
        except OSError:
            unchanged = False
        if not unchanged:
            raise ManifestError(f"Document {layer['id']!r} changed during coordination screening.")

    counts = Counter(pair["state"] for pair in pairs)
    layers = [{name: layer[name] for name in ("id", "domain", "revision", "view_to_scene", "scene_bounds")}
              for layer in scene["layers"]]
    return dict(schema=SCHEMA, manifest_id=scene["manifest_id"], frame=scene["frame"],
                length_unit=scene["length_unit"], basis="native_view_bounds", clearance_m=clearance_m,
                counts={state: counts[state] for state in _STATES}, layers=layers, pairs=pairs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("placements", type=Path)
    parser.add_argument("--native-dir", type=Path, required=True, help="Trusted local IAX executable directory.")
    parser.add_argument("--clearance-m", type=float, default=0.0, help="Include gaps up to this distance in metres.")
    args = parser.parse_args()
    try:
        result = screen_project(args.manifest, args.placements, args.native_dir, clearance_m=args.clearance_m)
    except ManifestError as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
