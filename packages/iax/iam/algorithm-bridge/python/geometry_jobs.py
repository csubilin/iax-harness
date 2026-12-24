"""Execute fixed IAM geometry jobs from workspace-local manifests."""

import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

MAX_MANIFEST_BYTES = 2 * 1024 * 1024
MAX_MESHES = 128


def local_file(root, name):
    if not isinstance(name, str) or Path(name).is_absolute() or Path(name).drive:
        raise ValueError("Use a workspace-relative input path.")
    target = (root / name).resolve(strict=True)
    if not target.is_relative_to(root) or not target.is_file():
        raise ValueError("Input must be a file inside the workspace.")
    return target


def local_directory(root, *parts):
    directory = root
    for name in parts:
        directory = directory / name
        directory.mkdir(exist_ok=True)
        if directory.resolve(strict=True) != directory or not directory.is_dir():
            raise ValueError("Results directory must be inside the workspace and cannot be a link.")
    return directory


def contour_arguments(root, manifest):
    method = manifest.get("method", "ordinary")
    quality = manifest.get("quality_profile", "balanced")
    if method not in ("ordinary", "variational") or quality not in ("balanced", "strict"):
        raise ValueError("Use a supported contour method and quality profile.")
    common = dict(method=method, quality_profile=quality)
    keys = set(manifest) - {"method", "quality_profile"}
    if keys == {"sections", "coordinate_frame", "length_unit", "unit_to_meters"}:
        return {**common, **{key: manifest[key] for key in keys}}
    if keys != {"input_path", "section_groups"}:
        raise ValueError("Provide IAM section groups or inline sections with coordinate metadata.")
    source = local_file(root, manifest["input_path"])
    if source.suffix.lower() not in (".iam", ".iamh"):
        raise ValueError("Contour reconstruction needs an IAM or IAMH project.")
    groups = manifest["section_groups"]
    if not isinstance(groups, list) or len(groups) < 2:
        raise ValueError("Provide two or more ordered section groups.")
    for group in groups:
        if not isinstance(group, dict) or set(group) != {"id", "contours"}:
            raise ValueError("Each section group needs an ID and contours.")
        if type(group["id"]) is not int or not isinstance(group["contours"], list):
            raise ValueError("Invalid section group.")
        for contour in group["contours"]:
            if not isinstance(contour, dict) or set(contour) - {"geometry_id", "material", "holes"}:
                raise ValueError("Each contour needs a geometry ID and material.")
            if not isinstance(contour.get("geometry_id"), str) or type(contour.get("material")) is not int:
                raise ValueError("Invalid contour geometry ID or material.")
            holes = contour.get("holes", [])
            if not isinstance(holes, list) or any(not isinstance(hole, str) for hole in holes):
                raise ValueError("Holes must name geometry IDs in the source project.")
    return dict(input_path=str(source), section_groups=groups, **common)


def mesh_paths(root, manifest):
    if set(manifest) != {"meshes"}:
        raise ValueError("The mesh check needs a meshes list.")
    names = manifest["meshes"]
    if not isinstance(names, list) or not 1 <= len(names) <= MAX_MESHES:
        raise ValueError("Provide between 1 and 128 saved IAM meshes.")
    return [local_file(root, name) for name in names]


def write_report(output, report):
    temporary = output / ".report.tmp"
    with temporary.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, ensure_ascii=False, indent=2, default=str)
        stream.write("\n")
    os.replace(temporary, output / "report.json")


def run_job(workspace, operation, run_id, library_factory):
    """Publish a completed report and its artifacts together, then return the status."""
    if str(UUID(run_id)) != run_id or operation not in ("contour-reconstruction", "mesh-check"):
        raise ValueError("Invalid local geometry job.")
    root = Path(workspace).resolve(strict=True)
    results = local_directory(root, ".iax", "geometry-results")
    with TemporaryDirectory(prefix=f".{run_id}-", dir=results) as staging:
        output = Path(staging)
        result = run_in_directory(root, output, operation, library_factory)
        output.rename(results / run_id)
    return result


def run_in_directory(root, output, operation, library_factory):
    try:
        manifest = local_file(root, f".iax/geometry-jobs/{operation}.json")
        with manifest.open("rb") as stream:
            raw = stream.read(MAX_MANIFEST_BYTES + 1)
        if len(raw) > MAX_MANIFEST_BYTES:
            raise ValueError("The geometry job manifest exceeds 2 MiB.")
        request = json.loads(raw)
        if not isinstance(request, dict):
            raise ValueError("The geometry job manifest must be an object.")
        inputs = contour_arguments(root, request) if operation == "contour-reconstruction" else mesh_paths(root, request)
    except (OSError, ValueError, TypeError, KeyError, RecursionError) as error:
        write_report(output, {"status": "needs_input", "message": str(error)})
        return {"status": "needs_input"}

    try:
        engine = library_factory()
        if operation == "contour-reconstruction":
            model_path = output / "model.iam"
            unverified = output / ".unverified-model.iam"
            native_report = output / "native-report.json"
            try:
                with engine.invoke("geometry.surface.build_contour_model", **inputs,
                                   output_path=str(unverified), diagnostics_path=str(native_report)) as model:
                    diagnostics = model.diagnostics
                if not unverified.is_file() or unverified.stat().st_size == 0:
                    raise RuntimeError("The native algorithm did not publish the verified IAM model.")
                if not native_report.is_file():
                    raise RuntimeError("The native algorithm did not publish its reconstruction report.")
                diagnostics["output"]["path"] = model_path.name
                diagnostics["report_path"] = native_report.name
                unverified.rename(model_path)
            except Exception:
                native_report.unlink(missing_ok=True)
                raise
            finally:
                unverified.unlink(missing_ok=True)
            write_report(output, {"status": "complete", "model": model_path.name, "diagnostics": diagnostics})
            return {"status": "complete"}

        rows = []
        for path in inputs:
            try:
                with engine.load_mesh(str(path)) as mesh:
                    diagnostics = mesh.inspect()
                passes = (diagnostics["closed_manifold"]
                          and diagnostics["triangle_count"] > 0
                          and diagnostics["degenerate_triangle_count"] == 0)
                rows.append({"mesh": path.relative_to(root).as_posix(), "passed": passes, "diagnostics": diagnostics})
            except Exception as error:
                rows.append({"mesh": path.relative_to(root).as_posix(), "error": str(error)})
        failures = sum("error" in row for row in rows)
        if failures == len(rows):
            status = "failed"
        elif failures:
            status = "partial"
        else:
            status = "complete" if all(row["passed"] for row in rows) else "findings"
        write_report(output, {"status": status, "meshes": rows})
        issues = set()
        for row in rows:
            diagnostics = row.get("diagnostics")
            if diagnostics is None:
                issues.add("inspection_failed")
                continue
            if not diagnostics["closed_manifold"]:
                issues.add("non_manifold")
            if diagnostics["triangle_count"] == 0:
                issues.add("empty_mesh")
            if diagnostics["degenerate_triangle_count"] > 0:
                issues.add("degenerate_triangles")
        return {"status": status, "issues": sorted(issues)}
    except Exception as error:
        write_report(output, {"status": "failed", "message": str(error)})
        return {"status": "failed"}
