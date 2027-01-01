"""Render a registered set of orthographic layer previews with one scene camera."""

import argparse
from array import array
from html import escape
import json
from math import hypot, isclose, isfinite
from pathlib import Path
from struct import pack
import subprocess
import sys
from tempfile import TemporaryDirectory
from zlib import compressobj, crc32

from .project_manifest import ManifestError
from .project_scene import _coordinates, _file_stamp, _load_scene, _native_info


_BACKGROUND_DEPTH = float("inf")
_VIEWS = {
    "isometric": ([-1, -1, -1], [0, 0, 1]),
    "top": ([0, 0, -1], [0, 1, 0]),
    "front": ([0, 1, 0], [0, 0, 1]),
    "right": ([-1, 0, 0], [0, 0, 1]),
}
_VIEW_LABELS = {"isometric": "等轴测", "top": "顶视", "front": "前视", "right": "右视"}


def _close_vector(left, right, tolerance=1e-8):
    return all(abs(a - b) <= tolerance for a, b in zip(left, right))


def _scene_camera(bounds, width, height, units, view):
    from iam_algorithms.drawing import view_frame

    lowest, highest = bounds["minimum"], bounds["maximum"]
    radius = hypot(*(high / 2 - low / 2 for low, high in zip(lowest, highest)))
    target = [(low / 2 + high / 2) for low, high in zip(lowest, highest)]
    if radius <= 0 or not isfinite(radius):
        raise ManifestError("A preview needs a finite scene with nonzero extent.")
    direction, up = _VIEWS[view]
    axes = view_frame(target, direction, up, **units)["value"]
    eye = [center + 2 * radius * normal for center, normal in zip(target, axes["normal"])]
    return dict(eye=eye, target=target, up=axes["v_axis"],
                width=2.1 * radius * max(1, width / height),
                height=2.1 * radius * max(1, height / width), perspective=False)


def _layer_camera(matrix, camera, units):
    from iam_algorithms.direct import geometry__transform__matrix_apply, geometry__transform__matrix_inverse
    from iam_algorithms.drawing import view_frame

    axes = [matrix[column:12:4] for column in range(3)]
    scales = [hypot(*axis) for axis in axes]
    scale = scales[0]
    if not isfinite(scale) or scale <= 0 or not all(isclose(x, scale, rel_tol=1e-8) for x in scales):
        raise ValueError("Preview placement must have a positive uniform scale.")
    x, y, z = [[value / scale for value in axis] for axis in axes]
    basis = view_frame([0, 0, 0], [-value for value in z], y, **units)["value"]
    if not all(_close_vector(actual, expected)
               for actual, expected in zip((x, y, z), (basis["u_axis"], basis["v_axis"], basis["normal"]))):
        raise ValueError("Preview placement must be right-handed and free of shear.")
    inverse = geometry__transform__matrix_inverse(matrix=matrix, **units)["value"]

    transformed = {
        name: geometry__transform__matrix_apply(
            matrix=inverse, value=camera[name], is_vector=name == "up", **units
        )["value"] for name in ("eye", "target", "up")
    }
    up_length = hypot(*transformed["up"])
    transformed["up"] = [value / up_length for value in transformed["up"]]
    return dict(**transformed, width=camera["width"] / scale, height=camera["height"] / scale, perspective=False)


def _verify_native_camera(expected, actual):
    tolerance = max(expected["width"], expected["height"]) * 1e-8
    if not isinstance(actual, dict) or actual.get("perspective") is not False:
        raise ValueError("The native view did not report an orthographic camera.")
    for name in ("eye", "target", "up"):
        if not _coordinates(actual.get(name), 3) or not _close_vector(
                expected[name], actual[name], 1e-8 if name == "up" else tolerance):
            raise ValueError("The native view changed the requested camera pose.")
    for name in ("width", "height"):
        size = actual.get(name)
        if type(size) not in (int, float) or not isclose(expected[name], size, rel_tol=1e-8):
            raise ValueError("The native view changed the requested camera scale.")


def _read_depth_frame(path, width, height):
    count = width * height
    with path.open("rb") as frame:
        if (frame.readline(32) != b"IAX_DEPTH_RGB_F32LE 1\n"
                or frame.readline(32) != f"{width} {height}\n".encode("ascii")):
            raise ValueError("The native depth frame has an invalid header or extent.")
        rgb = frame.read(count * 3)
        distance = array("f")
        if len(rgb) != count * 3 or distance.itemsize != 4:
            raise ValueError("The native depth frame has an invalid RGB payload or float format.")
        try:
            distance.fromfile(frame, count)
        except EOFError as error:
            raise ValueError("The native depth frame has a truncated depth payload.") from error
        if frame.read(1):
            raise ValueError("The native depth frame contains trailing data.")
        if sys.byteorder != "little":
            distance.byteswap()
    return rgb, distance


def _write_rgb_png(path, rgb, width, height):
    # Native depth frames contain packed RGB8 rows. Wrap those rows in PNG
    # chunks so the offline preview needs no additional image dependency.
    def chunk(stream, kind, data):
        stream.write(pack(">I", len(data)))
        stream.write(kind)
        stream.write(data)
        stream.write(pack(">I", crc32(data, crc32(kind))))

    pixels = memoryview(rgb)
    compressor = compressobj()
    stride = width * 3
    with path.open("wb") as stream:
        stream.write(b"\x89PNG\r\n\x1a\n")
        chunk(stream, b"IHDR", pack(">2I5B", width, height, 8, 2, 0, 0, 0))
        for start in range(0, len(pixels), stride):
            compressed = compressor.compress(b"\0") + compressor.compress(pixels[start:start + stride])
            if compressed:
                chunk(stream, b"IDAT", compressed)
        chunk(stream, b"IDAT", compressor.flush())
        chunk(stream, b"IEND", b"")


class _DepthComposite:
    def __init__(self, count):
        self.rgb = None
        self.distance = array("d", [_BACKGROUND_DEPTH]) * count
        self.coverage = bytearray(count)
        self.overlap = 0

    def add(self, rgb, distance, scale):
        if self.rgb is None:
            self.rgb = bytearray(rgb)
        occupied = 0
        for pixel, local_depth in enumerate(distance):
            if local_depth == _BACKGROUND_DEPTH:
                continue
            depth = local_depth * scale
            if not isfinite(depth):
                raise ValueError("The native depth frame contains an invalid scene distance.")
            occupied += 1
            coverage = self.coverage[pixel]
            if coverage < 2:
                self.coverage[pixel] = coverage + 1
                self.overlap += coverage
            if depth < self.distance[pixel]:
                self.distance[pixel] = depth
                color = pixel * 3
                self.rgb[color:color + 3] = rgb[color:color + 3]
        return occupied


def _html(scene, entries, view):
    tabs, images, selectors = [], [], []
    for i, entry in enumerate(entries):
        label = escape(entry["id"])
        selected = " checked" if i == 0 else ""
        domain = escape(entry["domain"].upper())
        tabs.append(f'<input type="radio" id="layer{i}" name="layer"{selected}>'
                    f'<label for="layer{i}">{label}<small>{domain}</small></label>')
        images.append(f'<img class="image{i}" src="{entry["image"]}" alt="{label}">')
        selectors.append(f"#layer{i}:checked ~ .images .image{i} {{ display:block }}")
    title = escape(scene["manifest_id"])
    frame = escape(scene["frame"])
    return f"""<!doctype html>
<html lang="zh-CN">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src 'self' file:">
<title>{title} · IAX 场景预览</title>
<style>
* {{ box-sizing:border-box }}
body {{ margin:0; background:#101720; color:#e5edf4; font:16px system-ui,sans-serif }}
main {{ max-width:1080px; margin:auto; padding:28px 20px }}
h1 {{ margin:0 0 8px; font-size:1.5rem }}
p {{ margin:0 0 22px; color:#aabac9 }}
fieldset {{ padding:0; margin:0; border:0 }}
legend {{ margin-bottom:8px; font-size:.875rem }}
input {{ position:absolute; opacity:0 }}
label {{ display:inline-flex; align-items:center; gap:8px; padding:8px 12px; margin:0 8px 8px 0;
         cursor:pointer; border:1px solid #4b6377; border-radius:5px }}
label small {{ color:#aabac9 }}
input:checked + label {{ background:#22465c; border-color:#72c4ed }}
input:focus-visible + label {{ outline:2px solid #72c4ed; outline-offset:3px }}
.images {{ margin-top:12px; border:1px solid #4b6377; border-radius:5px; overflow:hidden }}
img {{ display:none; width:100%; height:auto }}
{" ".join(selectors)}
</style>
<main>
<h1>{title}</h1>
<p>{_VIEW_LABELS[view]} · {frame}</p>
<fieldset><legend>选择图层</legend>
{"".join(tabs)}
<div class="images">{"".join(images)}</div>
</fieldset>
</main>
</html>
"""


def render_preview(manifest, placements, native_dir, output_dir, *, width=960, height=720,
                   composite=False, view="isometric"):
    """Write registered layer PNGs and optionally a shared-depth composite."""
    if not (0 < width <= 4096 and 0 < height <= 4096):
        raise ManifestError("Preview width and height must be between 1 and 4096 pixels.")
    if view not in _VIEWS:
        raise ManifestError(f"Unknown preview view {view!r}. Choose from {', '.join(_VIEWS)}.")
    output = Path(output_dir).absolute()
    if output.exists() or output.is_symlink():
        raise ManifestError("The preview directory already exists.")
    scene, sources = _load_scene(manifest, placements, native_dir)
    if scene["bounds"] is None:
        raise ManifestError("The scene has no view bounds.")
    units = dict(coordinate_frame=scene["frame"], length_unit="m", unit_to_meters=1.0)
    camera = _scene_camera(scene["bounds"], width, height, units, view)
    cameras = []
    for layer in scene["layers"]:
        try:
            cameras.append(_layer_camera(layer["view_to_scene"], camera, units))
        except (RuntimeError, ValueError, OverflowError) as error:
            raise ManifestError(f"Cannot render placement {layer['id']!r}: {error}") from error
    entries = []
    merged = _DepthComposite(width * height) if composite else None
    with TemporaryDirectory(dir=output.parent) as temp:
        staging = Path(temp) / "preview"
        staging.mkdir()
        for i, (layer, source, pose) in enumerate(zip(scene["layers"], sources, cameras)):
            executable, target, stamp = source
            image = f"layer-{i + 1:03}.png"
            native_frame = Path(temp) / "layer.depth" if merged is not None else staging / image
            values = [*pose["eye"], *pose["target"], *pose["up"], pose["width"], pose["height"]]
            args = ("--width", str(width), "--height", str(height), "--orthographic-camera",
                    ",".join(format(value, ".17g") for value in values), "--out", str(native_frame))
            if merged is not None:
                args += ("--depth-frame",)
            entry = dict(id=layer["id"], domain=layer["domain"], revision=layer["revision"],
                         image=image, view_camera=pose)
            try:
                if _file_stamp(target) != stamp:
                    raise ValueError("The input changed before rendering.")
                observed = _native_info(executable, target, args)
                if (_file_stamp(target) != stamp or observed["revision"] != layer["revision"]
                        or not native_frame.is_file()):
                    raise ValueError("The revision or native frame did not match the scene.")
                _verify_native_camera(pose, observed.get("camera"))
                if merged is not None:
                    rgb, distance = _read_depth_frame(native_frame, width, height)
                    native_frame.unlink()
                    entry["depth_pixels"] = merged.add(rgb, distance, camera["width"] / pose["width"])
                    _write_rgb_png(staging / image, rgb, width, height)
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                raise ManifestError(f"Could not render document {layer['id']!r}: {error}") from error
            entries.append(entry)
        summary = dict(schema="iax.scene-preview/1", manifest_id=scene["manifest_id"], frame=scene["frame"],
                       width=width, height=height, view=view, camera=camera, layers=entries)
        tabs = entries
        if merged is not None:
            _write_rgb_png(staging / "composite.png", merged.rgb, width, height)
            summary["composite"] = dict(image="composite.png", method="nearest-opaque-depth",
                                        overlap_pixels=merged.overlap)
            tabs = [dict(id="合成", domain="", image="composite.png"), *entries]
        (staging / "index.html").write_text(_html(scene, tabs, view), encoding="utf-8")
        (staging / "preview.json").write_text(json.dumps(summary, allow_nan=False, indent=2) + "\n",
                                               encoding="utf-8")
        staging.rename(output)
    return output / "index.html"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("placements", type=Path)
    parser.add_argument("--native-dir", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True, help="New preview directory.")
    parser.add_argument("--width", type=int, default=960)
    parser.add_argument("--height", type=int, default=720)
    parser.add_argument("--view", choices=_VIEWS, default="isometric", help="Orthographic scene view.")
    parser.add_argument("--composite", action="store_true", help="Composite opaque geometry by scene depth.")
    args = parser.parse_args()
    try:
        entry = render_preview(args.manifest, args.placements, args.native_dir, args.out,
                               width=args.width, height=args.height, composite=args.composite, view=args.view)
    except (ManifestError, OSError) as error:
        parser.exit(1, f"{error}\n")
    print(entry)


if __name__ == "__main__":
    main()
