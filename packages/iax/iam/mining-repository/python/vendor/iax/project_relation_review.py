"""Compare two local cross-domain resource relation batch reports."""

import argparse
from collections import Counter
import json
from pathlib import Path

from .project_manifest import ManifestError, _identifier, _read_json, _revision_text
from .project_relation import _distance
from .project_relation_batch import _OUTPUT_SCHEMA as _BATCH_SCHEMA
from .project_scene import _coordinates


SCHEMA = "iax.project-element-relation-review/1"
_IDENTITY_FIELDS = ("document", "domain", "kind", "resource")
_RESOURCE_FIELDS = (*_IDENTITY_FIELDS, "revision", "registration_error_m", "view_to_scene")
_CLASSIFICATIONS = ("separated", "near", "point_contact", "edge_contact", "face_contact", "penetration",
                    "coincident", "contains")
_CONTEXT_FIELDS = ("manifest_id", "frame", "vertical_datum")


def _resource_evidence(resource, pair_id):
    if (not isinstance(resource, dict) or not _revision_text(resource.get("revision"))
            or any(not isinstance(resource.get(field), str) or not resource[field]
                   for field in _IDENTITY_FIELDS)):
        raise ManifestError(f"Pair {pair_id!r} refers to missing or invalid resource metadata.")
    _distance(resource.get("registration_error_m"), "Registration error")
    matrix = resource.get("view_to_scene")
    try:
        valid_matrix = _coordinates(matrix, 16) and matrix[12:] == [0, 0, 0, 1]
    except OverflowError:
        valid_matrix = False
    if not valid_matrix:
        raise ManifestError(f"Pair {pair_id!r} has an invalid placement matrix.")
    return {field: resource[field] for field in _RESOURCE_FIELDS}


def _read_report(path):
    _, report = _read_json(path)
    if (not isinstance(report, dict) or report.get("schema") != _BATCH_SCHEMA
            or not isinstance(report.get("resources"), dict)
            or not isinstance(report.get("pairs"), list) or not report["pairs"]):
        raise ManifestError("Expected an IAX batch relation report.")
    context = {field: _identifier(report.get(field), field) for field in _CONTEXT_FIELDS}
    pairs = {}
    for row in report["pairs"]:
        if not isinstance(row, dict) or not isinstance(row.get("relation"), dict):
            raise ManifestError("A batch report contains an invalid relation pair.")
        pair_id = _identifier(row.get("id"), "Relation pair id")
        if pair_id in pairs:
            raise ManifestError(f"Duplicate report pair id {pair_id!r}.")
        tolerance = row.get("tolerance_m")
        _distance(tolerance, "Tolerance")
        operands = {}
        for side in ("left", "right"):
            alias = _identifier(row.get(side), "Resource alias")
            operands[side] = _resource_evidence(report["resources"].get(alias), pair_id)

        relation = row["relation"]
        status = _identifier(relation.get("status"), "Relation status")
        conclusion = relation.get("conclusion")
        engine = {key: relation.get(key) for key in ("algorithm", "algorithm_version", "space")}
        if any(engine[key] is not None and not isinstance(engine[key], str) for key in ("algorithm", "space")):
            raise ManifestError(f"Pair {pair_id!r} has invalid native algorithm metadata.")
        version = engine["algorithm_version"]
        if version is not None and (type(version) is not int or version < 1):
            raise ManifestError(f"Pair {pair_id!r} has an invalid native algorithm version.")
        reason = relation.get("reason")
        if reason is not None and not isinstance(reason, str):
            raise ManifestError(f"Pair {pair_id!r} has an invalid native reason.")
        category = None
        if status == "complete":
            if not all(engine.values()):
                raise ManifestError(f"Complete pair {pair_id!r} lacks native algorithm metadata.")
            counts = relation.get("counts")
            if (not isinstance(counts, dict) or type(counts.get("pairs_checked")) is not int
                    or counts["pairs_checked"] != 1):
                raise ManifestError(f"Complete pair {pair_id!r} must contain one checked relation.")
            categories = [name for name in _CLASSIFICATIONS if type(counts.get(name)) is int and counts[name] == 1]
            category_counts = [counts.get(name, 0) for name in (*_CLASSIFICATIONS, "undetermined")]
            if (len(categories) != 1 or any(type(count) is not int or count not in (0, 1) for count in category_counts)
                    or counts.get("undetermined", 0) != 0 or
                    conclusion != ("no_issues" if categories[0] == "separated" else "issues_found")):
                raise ManifestError(f"Pair {pair_id!r} has an inconsistent native conclusion.")
            category = categories[0]
        pairs[pair_id] = dict(**operands, tolerance_m=tolerance, status=status, category=category,
                              reason=reason, **engine)
    if dict(Counter(pair["status"] for pair in pairs.values())) != report.get("status_counts"):
        raise ManifestError("Batch status totals do not match the relation pairs.")
    return context, pairs


def _changed_settings(before, after):
    fields = []
    for side in ("left", "right"):
        if any(before[side][field] != after[side][field] for field in _IDENTITY_FIELDS):
            fields.append(f"{side}_resource")
        for field in ("registration_error_m", "view_to_scene"):
            if before[side][field] != after[side][field]:
                fields.append(f"{side}_{field}")
    if before["tolerance_m"] != after["tolerance_m"]:
        fields.append("tolerance_m")
    for field in ("algorithm", "algorithm_version", "space"):
        if before[field] is not None and after[field] is not None and before[field] != after[field]:
            fields.append(field)
    return fields


def _review_pair(before, after, changes):
    if before is None:
        return "added_check"
    if after is None:
        return "removed_check"
    if changes:
        return "changed_check"
    if after["category"] is None:
        return "unresolved"
    if before["category"] is None:
        return "now_determined"
    was_clear = before["category"] == "separated"
    is_clear = after["category"] == "separated"
    if was_clear:
        return "still_clear" if is_clear else "new_issue"
    return "resolved_issue" if is_clear else "persistent_issue"


def compare_relation_reports(baseline, current):
    """Compare common pair IDs and avoid treating missing or changed checks as resolved."""
    old_context, old_pairs = _read_report(baseline)
    context, new_pairs = _read_report(current)
    if old_context != context:
        raise ManifestError("Reports must name the same manifest, scene frame and vertical datum.")
    pairs = []
    for pair_id in sorted(old_pairs.keys() | new_pairs.keys()):
        before, after = old_pairs.get(pair_id), new_pairs.get(pair_id)
        changes = _changed_settings(before, after) if before is not None and after is not None else []
        state = _review_pair(before, after, changes)
        pairs.append(dict(id=pair_id, state=state, changed_settings=changes, baseline=before, current=after))
    counts = Counter(pair["state"] for pair in pairs)
    return dict(schema=SCHEMA, **context, counts=dict(sorted(counts.items())), pairs=pairs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("current", type=Path)
    parser.add_argument("--html", type=Path, help="Write a standalone review page to a new local file.")
    args = parser.parse_args()
    try:
        result = compare_relation_reports(args.baseline, args.current)
        if args.html is not None:
            from .relation_review_html import render_review_html

            page = render_review_html(result)
            with args.html.open("x", encoding="utf-8") as stream:
                stream.write(page)
    except (ManifestError, OSError) as error:
        parser.exit(1, f"{error}\n")
    if args.html is not None:
        print(args.html)
    else:
        print(json.dumps(result, ensure_ascii=True, allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
