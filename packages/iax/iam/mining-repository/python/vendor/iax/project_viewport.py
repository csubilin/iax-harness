"""Publish selected IAX display geometry for the resident Native and Wasm viewport."""

import argparse
from dataclasses import replace
import json
from pathlib import Path
from shutil import copyfileobj
import struct
import subprocess
from tempfile import TemporaryDirectory

from .project_manifest import (
    ManifestError, _DIGEST, _file_stamp, _inspect_document, _resolve_documents, _revision_text,
    read_manifest,
)
from .project_objects import inspect_object, open_object
from .project_relation_batch import _read_batch
from .project_scene import _coordinates, _read_placements


# Resource kinds the native display adapters in PdfModelContent can encode.
# Spatial relations use a narrower subset; the viewport shows every supported kind.
_DISPLAY_KINDS = {
    "iam": ("surface", "grid_surface", "line_set", "network", "polyline_3d", "composite",
            "point_set", "block_model"),
    "iac": ("tin", "grid", "route", "pipe_network", "site", "catchment", "pressure_network",
            "control_network", "survey_points"),
    "iaa": ("wall", "opening", "slab", "roof", "stair", "railing", "space", "zone", "structural_member",
            "column_grid", "grid_assembly", "curtain_wall"),
    "drawing": ("entity",), "modeler": ("brep",),
}


def _publish_drawing(manifest, reference, matrix, frame, destination):
    from iam_algorithms.direct import geometry__transform__matrix_apply

    geometry = inspect_object(manifest, reference)["properties"].get("geometry")
    kind = geometry.get("type") if isinstance(geometry, dict) else None
    if kind == "line":
        points = [geometry["start"], geometry["end"]]
    elif kind == "polyline" and not any(geometry["bulges"]):
        points = geometry["vertices"]
        if geometry["closed"] and points:
            points = [*points, points[0]]
    else:
        raise ManifestError(f"Drawing object {reference.resource!r} has unsupported display geometry {kind!r}.")
    if not 2 <= len(points) <= 1_000_000:
        raise ManifestError(f"Drawing object {reference.resource!r} is outside the displayable polyline size.")
    placed = [geometry__transform__matrix_apply(
        matrix=matrix, value=point, is_vector=False, coordinate_frame=frame,
        length_unit="m", unit_to_meters=1.0,
    )["value"] for point in points]
    destination.write_text(json.dumps(placed, allow_nan=False), encoding="utf-8")


def publish_viewport_layers(manifest_path, placements_path, references, tool, output, *,
                            reset=False, remove=(), origin=(0.0, 0.0, 0.0), previous=()):
    """Write a new full scene or a delta. The viewer applies deltas without replacing its camera."""
    manifest = read_manifest(manifest_path)
    frame, matrices = _read_placements(placements_path, manifest)
    origin = list(origin)
    if not _coordinates(origin, 3):
        raise ManifestError("The project viewport origin must have three finite coordinates in metres.")
    output = Path(output)
    if output.suffix.lower() != ".iaxs" or output.exists() or output.is_symlink():
        raise ManifestError("Provide a new .iaxs viewport destination.")
    documents = {document.id: document for document in manifest.documents}
    actions = [("put", item) for item in references] + [("remove", item) for item in remove]
    if not actions or (reset and remove):
        raise ManifestError("The viewport packet must contain layers, and a full scene cannot remove layers.")
    tool = Path(tool).resolve(strict=True)
    expected = {}
    for item in previous:
        key = item.document, item.kind, item.resource
        if key in expected or item.kind != "brep" or not _DIGEST.fullmatch(item.revision):
            raise ManifestError("An expected prior layer must name a unique B-rep and its digest.")
        expected[key] = item.revision
    layers, payloads, stamps, seen = [], [], {}, set()
    with TemporaryDirectory(dir=output.parent) as temporary:
        for action, reference in actions:
            key = reference.document, reference.kind, reference.resource
            document = documents.get(reference.document)
            domain = document.domain if document else ""
            supported = _DISPLAY_KINDS.get(domain, ())
            valid_revision = _DIGEST.fullmatch(reference.revision) if domain == "modeler" else _revision_text(reference.revision)
            if (reference.kind not in supported or not reference.resource
                    or any(ord(char) < 32 for char in reference.resource) or not valid_revision):
                raise ManifestError("The viewport requires an identified, supported native object and revision.")
            if key in seen:
                raise ManifestError("The viewport packet repeats an object identity.")
            seen.add(key)
            revision = reference.revision if domain == "modeler" else int(reference.revision)
            entry = dict(document=key[0], kind=key[1], object=key[2], action=action, revision=revision)
            if action == "put":
                if key in expected:
                    if reset or expected[key] == revision:
                        raise ManifestError("A B-rep replacement needs a distinct prior digest and a delta.")
                    entry["previous_revision"] = expected.pop(key)
                target, = _resolve_documents(replace(manifest, documents=(document,)))
                if target not in stamps:
                    stamp = _file_stamp(target)
                    inspected = _inspect_document(document, target)
                    stamps[target] = stamp, inspected.get("revision", inspected.get("digest"))
                if stamps[target][1] != reference.revision:
                    raise ManifestError(f"The viewport selection conflicts with the revision of {key[0]!r}.")
                matrix = matrices[key[0]].copy()
                for axis in range(3):
                    matrix[axis * 4 + 3] -= origin[axis]
                layer = Path(temporary) / f"{len(payloads)}.packet"
                if document.domain == "drawing":
                    _publish_drawing(manifest_path, reference, matrix, frame, layer)
                    entry["representation"] = "polyline"
                else:
                    placement = ",".join(format(number, ".17g") for number in matrix)
                    source = target
                    version_option = ["--3d-revision", reference.revision]
                    if domain == "modeler":
                        source = layer.with_suffix(".iaxbrep")
                        with open_object(manifest_path, reference) as (_, body):
                            source.write_text(body.to_json(), encoding="utf-8")
                        version_option = []
                    try:
                        exported = subprocess.run([str(tool), "--export-scene-layer", "--out", str(layer), "--3d-source", str(source),
                                        "--3d-kind", key[1], "--3d-model", key[2], "--3d-placement", placement,
                                        *version_option], check=True, timeout=120, capture_output=True,
                                       encoding="utf-8", errors="replace")
                    except subprocess.CalledProcessError as error:
                        raise ManifestError(f"Could not prepare display layer {key[2]!r}: {error.stderr.strip()}") from error
                    except subprocess.TimeoutExpired as error:
                        raise ManifestError(f"Display layer {key[2]!r} timed out.") from error
                    if domain == "modeler" and "section-topology=closed-solid" in exported.stdout.splitlines():
                        entry["closed_solid"] = True
                entry["bytes"] = layer.stat().st_size
                payloads.append(layer)
            layers.append(entry)
        if expected:
            raise ManifestError("Each expected prior digest must accompany its B-rep replacement.")
        for path, (stamp, _) in stamps.items():
            if _file_stamp(path) != stamp:
                raise ManifestError(f"Source {path.name!r} changed during viewport publication.")
        header = json.dumps(dict(project=manifest.id, frame=frame, origin_m=origin, reset=reset, layers=layers),
                            ensure_ascii=False, allow_nan=False).encode("utf-8")
        if len(header) > 1024 * 1024 or 10 + len(header) + sum(entry.get("bytes", 0) for entry in layers) > 256 * 1024**2:
            raise ManifestError("The viewport packet exceeds the supported size.")
        with output.open("xb") as destination:
            try:
                destination.write(b"IAXS1\n" + struct.pack("<I", len(header)) + header)
                for layer in payloads:
                    with layer.open("rb") as source:
                        copyfileobj(source, destination)
                destination.flush()
            except OSError:
                destination.close()
                output.unlink()
                raise
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("placements", type=Path)
    parser.add_argument("batch", type=Path)
    parser.add_argument("--tool", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--delta", action="store_true")
    parser.add_argument("--select", action="append", default=[])
    parser.add_argument("--remove", action="append", default=[])
    parser.add_argument("--previous-brep", nargs=2, action="append", default=[], metavar=("ALIAS", "DIGEST"))
    parser.add_argument("--origin", nargs=3, type=float, default=(0, 0, 0))
    args = parser.parse_args()
    try:
        expected, datum, references, pairs = _read_batch(args.batch)
        manifest = read_manifest(args.manifest)
        frame, _ = _read_placements(args.placements, manifest)
        if expected != (manifest.id, frame) or (manifest.spatial_reference and datum != manifest.spatial_reference.vertical_datum):
            raise ManifestError("The selection batch does not match the project's frame or vertical datum.")
        names = args.select or ([] if args.remove else list(dict.fromkeys(alias for pair in pairs for alias in (pair.left, pair.right))))
        selected = {}
        for name in names:
            reference = references[name]
            key = reference.document, reference.kind, reference.resource
            if selected.setdefault(key, reference).revision != reference.revision:
                raise ManifestError("Aliases for one display object must name the same revision.")
        print(publish_viewport_layers(args.manifest, args.placements, selected.values(),
                                      args.tool, args.out, reset=not args.delta,
                                      remove=[references[name] for name in args.remove], origin=args.origin,
                                      previous=[replace(references[name], revision=digest) for name, digest in args.previous_brep]))
    except (ManifestError, OSError, KeyError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
