"""Execute fixed IAM geometry jobs from workspace-local manifests."""

import json
import math
import os
from pathlib import Path
from tempfile import TemporaryDirectory
from uuid import UUID

MAX_MANIFEST_BYTES = 2 * 1024 * 1024
MAX_MESHES = 128
OPERATIONS = ("contour-reconstruction", "mesh-check", "surface-change-check", "spatial-collision-check",
              "spatial-clearance-check", "regional-resource-check")
SPATIAL_MAX_OBJECTS = 512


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


def prepared_project(root, manifest):
    project = local_file(root, manifest["input_path"])
    if project.suffix.lower() not in (".iam", ".iamh"):
        raise ValueError("The task needs a saved IAM or IAMH project.")
    if not isinstance(manifest["project_id"], str) or not manifest["project_id"].strip():
        raise ValueError("Provide the saved project ID.")
    revision = manifest["project_revision"]
    if type(revision) is not int or revision < 0:
        raise ValueError("Use a non-negative project revision.")
    return project


def surface_change_arguments(root, manifest):
    required = {"input_path", "project_id", "project_revision", "from_id", "to_id", "max_cut_m3", "max_fill_m3",
                "minimum_coverage_ratio"}
    if not required <= set(manifest) or set(manifest) - required - {"resolution", "method"}:
        raise ValueError("Provide the project, revision, both surface IDs, volume limits and minimum coverage.")
    project = prepared_project(root, manifest)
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
        raise ValueError("Minimum coverage must be in (0, 1].")
    method = manifest.get("method", "sampled")
    if method == "exact-tin":
        if "resolution" in manifest:
            raise ValueError("Resolution applies to the sampled method.")
        return project, manifest
    if method != "sampled":
        raise ValueError("Use sampled or exact-tin for the surface-change method.")
    resolution = manifest.get("resolution", 64)
    if type(resolution) is not int or not 8 <= resolution <= 128:
        raise ValueError("Resolution must be an integer between 8 and 128.")
    return project, {**manifest, "resolution": resolution}


def collision_arguments(root, manifest):
    if set(manifest) != {"input_path", "project_id", "project_revision", "left", "right", "geometry_kind", "space", "tolerance_m"}:
        raise ValueError("Provide the saved project, both mesh selections, mesh kind, comparison space and tolerance.")
    project = prepared_project(root, manifest)
    if manifest["geometry_kind"] not in ("surface_mesh", "solid_mesh") or manifest["space"] not in ("xy", "xyz"):
        raise ValueError("Choose one mesh kind for both selections and compare in XY or XYZ.")
    tolerance = manifest["tolerance_m"]
    if type(tolerance) not in (int, float) or not 0 <= tolerance <= 1_000_000_000:
        raise ValueError("Use a finite, non-negative tolerance in metres within the spatial analysis range.")
    selected = set()
    for side in (manifest["left"], manifest["right"]):
        if not isinstance(side, list) or not 1 <= len(side) <= SPATIAL_MAX_OBJECTS or any(
                not isinstance(item, str) or not item.strip() for item in side):
            raise ValueError("Each selection must contain non-empty saved surface IDs.")
        if len(set(side)) != len(side):
            raise ValueError("A selection cannot contain the same surface twice.")
        selected.update(side)
    if not 2 <= len(selected) <= SPATIAL_MAX_OBJECTS:
        raise ValueError("Select at least two and at most 512 distinct surfaces across both selections.")
    return project, manifest


def clearance_arguments(root, manifest):
    required = {"input_path", "project_id", "project_revision", "centerline_id", "obstacle_point_set_id",
                "coverage", "clearance_m", "tolerance_m", "station_error_m"}
    if set(manifest) != required:
        raise ValueError("Provide the saved project, centerline, obstacle point set, segment coverage and clearance parameters.")
    project = prepared_project(root, manifest)
    for key in ("centerline_id", "obstacle_point_set_id"):
        if not isinstance(manifest[key], str) or not manifest[key].strip():
            raise ValueError(f"{key} must be a saved geometry ID.")
    coverage = manifest["coverage"]
    if not isinstance(coverage, list) or not coverage or any(type(flag) is not bool for flag in coverage):
        raise ValueError("Provide a coverage flag for each centerline segment.")
    for key in ("clearance_m", "tolerance_m", "station_error_m"):
        value = manifest[key]
        if type(value) not in (int, float) or not 0 <= value <= 1_000_000_000:
            raise ValueError(f"{key} must be a finite distance within the spatial analysis range.")
    if manifest["station_error_m"] == 0:
        raise ValueError("Station error must be positive.")
    return project, manifest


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


def resource_arguments(root, manifest):
    required = {"input_path", "project_id", "project_revision", "block_model_id", "region_min", "region_max",
                "grade_column_id", "cutoffs", "decision_cutoff_index", "minimum_tonnes"}
    if (not required <= set(manifest)
            or set(manifest) - required - {"mined_regions"} not in ({"density_t_m3"}, {"density_column_id"})):
        raise ValueError("Provide the saved project, model-axis region, grade and density, cutoffs and a tonnage rule.")
    project = prepared_project(root, manifest)
    for key in ("block_model_id", "grade_column_id", "density_column_id"):
        if key in manifest and (not isinstance(manifest[key], str) or not manifest[key].strip()):
            raise ValueError(f"{key} must name a saved model or attribute column.")
    def finite(value):
        return type(value) in (int, float) and math.isfinite(value)

    def valid_bounds(low, high):
        return (all(isinstance(point, list) and len(point) == 3 and all(map(finite, point)) for point in (low, high))
                and all(a < b for a, b in zip(low, high)))

    if not valid_bounds(manifest["region_min"], manifest["region_max"]):
        raise ValueError("Provide finite, strictly ordered U/V/W bounds in project source units.")
    if "mined_regions" in manifest:
        regions = manifest["mined_regions"]
        if not isinstance(regions, list) or not 1 <= len(regions) <= 128 or any(
                not isinstance(box, dict) or set(box) != {"min", "max"} or not valid_bounds(box["min"], box["max"])
                for box in regions):
            raise ValueError("Provide 1 to 128 mined boxes with finite, strictly ordered min and max U/V/W bounds.")
    cutoffs = manifest["cutoffs"]
    index = manifest["decision_cutoff_index"]
    if (not isinstance(cutoffs, list) or not 1 <= len(cutoffs) <= 64 or not all(map(finite, cutoffs))
            or cutoffs[0] < 0 or any(a >= b for a, b in zip(cutoffs, cutoffs[1:]))
            or type(index) is not int or not 0 <= index < len(cutoffs)):
        raise ValueError("Provide increasing grade cutoffs and one valid decision cutoff index.")
    for key in ("minimum_tonnes", "density_t_m3"):
        if key in manifest and (not finite(manifest[key]) or manifest[key] <= 0):
            raise ValueError(f"{key} must be positive and finite.")
    return project, manifest


def resource_report(engine, project, inputs):
    request = {key: value for key, value in inputs.items()
               if key not in ("decision_cutoff_index", "minimum_tonnes", "mined_regions")}
    request["input_path"] = str(project)
    mined_regions = inputs.get("mined_regions")
    basis = "remaining" if mined_regions is not None else "gross"

    def source_identity():
        state = project.stat()
        return (state.st_dev, state.st_ino, state.st_size, state.st_mtime_ns, state.st_ctime_ns)

    identity = source_identity() if mined_regions is not None else None

    def measure(**mask):
        report = engine.invoke("mine.block_model.regional_resources", **request, **mask)
        if identity is not None and source_identity() != identity:
            return {"status": "needs_input", "reason": "The saved project changed during resource evaluation."}
        return report

    measurement = measure()
    if mined_regions is not None and measurement["status"] == "computed":
        quantities = {}
        for name, operation in (("mined", "intersect"), ("remaining", "exclude")):
            part = measure(mask_regions=mined_regions, mask_operation=operation)
            if part["status"] != "computed":
                measurement = part
                break
            quantities[name] = {key: part[key] for key in ("total", "curve")}
        else:
            measurement = {**measurement, "depletion": {"method": "disjoint_box_partition", **quantities}}

    if measurement["status"] in ("needs_input", "failed"):
        decision = {"status": measurement["status"]}
    elif measurement["status"] == "computed":
        quantity = measurement["depletion"]["remaining"] if basis == "remaining" else measurement
        tonnes = quantity["curve"][inputs["decision_cutoff_index"]]["tonnes"]
        if not math.isfinite(tonnes) or tonnes < 0:
            raise ValueError("Regional resource evaluation returned invalid tonnage.")
        meets = tonnes >= inputs["minimum_tonnes"]
        decision = {
            "status": "complete" if meets else "findings",
            "resource_check": "meets_minimum_tonnage" if meets else "below_minimum_tonnage",
        }
    else:
        raise ValueError("Regional resource evaluation returned an unknown status.")
    return decision, {**decision, "decision_basis": basis, "request": inputs, "measurement": measurement}


def write_report(output, report):
    temporary = output / ".report.tmp"
    with temporary.open("x", encoding="utf-8") as stream:
        json.dump(report, stream, ensure_ascii=False, indent=2, default=str)
        stream.write("\n")
    os.replace(temporary, output / "report.json")


def run_job(workspace, operation, run_id, library_factory, surface_measure=None, spatial_measure=None):
    """Publish a completed report and its artifacts together, then return the status."""
    if str(UUID(run_id)) != run_id or operation not in OPERATIONS:
        raise ValueError("Invalid local geometry job.")
    root = Path(workspace).resolve(strict=True)
    results = local_directory(root, ".iax", "geometry-results")
    with TemporaryDirectory(prefix=f".{run_id}-", dir=results) as staging:
        output = Path(staging)
        result = run_in_directory(root, output, operation, run_id, library_factory, surface_measure, spatial_measure)
        output.rename(results / run_id)
    return result


def run_in_directory(root, output, operation, run_id, library_factory, surface_measure, spatial_measure):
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
        elif operation == "spatial-collision-check":
            inputs = collision_arguments(root, request)
        elif operation == "spatial-clearance-check":
            inputs = clearance_arguments(root, request)
        elif operation == "regional-resource-check":
            inputs = resource_arguments(root, request)
        else:
            inputs = mesh_paths(root, request)
    except (OSError, ValueError, TypeError, KeyError, RecursionError, OverflowError) as error:
        write_report(output, {"status": "needs_input", "message": str(error)})
        return {"status": "needs_input"}

    try:
        if operation in ("spatial-collision-check", "spatial-clearance-check"):
            projection, report = spatial_measure(*inputs, run_id, operation)
            write_report(output, report)
            return projection

        if operation == "surface-change-check":
            project, arguments = inputs
            result = surface_measure(project, arguments)
            if not result["ok"]:
                status = "failed" if result.get("status") == "failed" else "needs_input"
                report = {"status": status, "request": arguments, "message": result["refused"]}
                if "measurement" in result:
                    report["measurement"] = result["measurement"]
                write_report(output, report)
                return {"status": status}
            decision, report = surface_change_report(result["corpus"], arguments)
            write_report(output, report)
            return decision

        engine = library_factory()
        if operation == "regional-resource-check":
            decision, report = resource_report(engine, *inputs)
            write_report(output, report)
            return decision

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
