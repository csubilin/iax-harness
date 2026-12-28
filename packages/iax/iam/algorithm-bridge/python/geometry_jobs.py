"""Execute fixed IAM geometry jobs from workspace-local manifests."""

import json
import math
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

MAX_MANIFEST_BYTES = 2 * 1024 * 1024
MAX_MESHES = 128
OPERATIONS = ("contour-reconstruction", "mesh-check", "surface-change-check")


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


def surface_change_arguments(root, manifest):
    required = {"input_path", "project_revision", "from_id", "to_id", "max_cut_m3", "max_fill_m3",
                "minimum_coverage_ratio"}
    if not required <= set(manifest) or set(manifest) - required - {"resolution"}:
        raise ValueError("Provide the project, revision, both surface IDs, volume limits and minimum sample coverage.")
    project = local_file(root, manifest["input_path"])
    if project.suffix.lower() not in (".iam", ".iamh"):
        raise ValueError("Surface change checks need an IAM or IAMH project.")
    revision = manifest["project_revision"]
    if type(revision) is not int or revision < 0:
        raise ValueError("Use a non-negative project revision.")
    surface_ids = (manifest["from_id"], manifest["to_id"])
    if any(not isinstance(item, str) or not item.strip() for item in surface_ids):
        raise ValueError("Both surface IDs must be non-empty strings.")
    if surface_ids[0].strip() == surface_ids[1].strip():
        raise ValueError("Select two distinct surfaces.")
    for key in ("max_cut_m3", "max_fill_m3", "minimum_coverage_ratio"):
        value = manifest[key]
        if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
            raise ValueError(f"{key} must be a finite, non-negative number.")
    if not 0 < manifest["minimum_coverage_ratio"] <= 1:
        raise ValueError("Minimum sample coverage must be in (0, 1].")
    resolution = manifest.get("resolution", 64)
    if type(resolution) is not int or not 8 <= resolution <= 128:
        raise ValueError("Resolution must be an integer between 8 and 128.")
    return project, {**manifest, "resolution": resolution}


def surface_change_report(corpus, inputs):
    metrics = corpus["metrics"]
    cut, fill, coverage = (metrics[key] for key in ("cut_volume", "fill_volume", "coverage_ratio"))
    if not all(math.isfinite(value) and value >= 0 for value in (cut, fill, coverage)) or coverage > 1:
        raise ValueError("The surface measurement returned invalid metrics.")
    if coverage < inputs["minimum_coverage_ratio"]:
        decision = {"status": "partial", "surface_change": "insufficient_coverage"}
    else:
        cut_exceeds = cut > inputs["max_cut_m3"]
        fill_exceeds = fill > inputs["max_fill_m3"]
        decision = {
            "status": "findings" if cut_exceeds or fill_exceeds else "complete",
            "surface_change": {
                (False, False): "within_limits", (True, False): "cut_exceeds_limit",
                (False, True): "fill_exceeds_limit", (True, True): "both_exceed_limits",
            }[cut_exceeds, fill_exceeds],
        }
    return decision, {**decision, "request": inputs, "measurement": corpus}


def write_report(output, report):
    temporary = output / ".report.tmp"
    with temporary.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, ensure_ascii=False, indent=2, default=str)
        stream.write("\n")
    os.replace(temporary, output / "report.json")


def run_job(workspace, operation, run_id, library_factory, surface_measure=None):
    """Publish a completed report and its artifacts together, then return the status."""
    if str(UUID(run_id)) != run_id or operation not in OPERATIONS:
        raise ValueError("Invalid local geometry job.")
    root = Path(workspace).resolve(strict=True)
    results = local_directory(root, ".iax", "geometry-results")
    with TemporaryDirectory(prefix=f".{run_id}-", dir=results) as staging:
        output = Path(staging)
        result = run_in_directory(root, output, operation, library_factory, surface_measure)
        output.rename(results / run_id)
    return result


def run_in_directory(root, output, operation, library_factory, surface_measure):
    try:
        manifest = local_file(root, f".iax/geometry-jobs/{operation}.json")
        with manifest.open("rb") as stream:
            raw = stream.read(MAX_MANIFEST_BYTES + 1)
        if len(raw) > MAX_MANIFEST_BYTES:
            raise ValueError("The geometry job manifest exceeds 2 MiB.")
        request = json.loads(raw)
        if not isinstance(request, dict):
            raise ValueError("The geometry job manifest must be an object.")
        if operation == "contour-reconstruction":
            inputs = contour_arguments(root, request)
        elif operation == "surface-change-check":
            inputs = surface_change_arguments(root, request)
        else:
            inputs = mesh_paths(root, request)
    except (OSError, ValueError, TypeError, KeyError, RecursionError, OverflowError) as error:
        write_report(output, {"status": "needs_input", "message": str(error)})
        return {"status": "needs_input"}

    try:
        if operation == "surface-change-check":
            project, arguments = inputs
            result = surface_measure(project, arguments)
            if not result["ok"]:
                write_report(output, {"status": "needs_input", "request": arguments, "message": result["refused"]})
                return {"status": "needs_input"}
            decision, report = surface_change_report(result["corpus"], arguments)
            write_report(output, report)
            return decision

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
