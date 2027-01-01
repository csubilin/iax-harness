"""Run a local list of revision-pinned cross-domain resource checks."""

import argparse
from collections import Counter
import json
from pathlib import Path

from .project_manifest import ManifestError, _identifier, _read_json
from .project_relation import ElementReference, _RelationPair, _evaluate_relations


_INPUT_SCHEMA = "iax.element-relation-batch/1"
_OUTPUT_SCHEMA = "iax.project-element-relation-batch/1"
_RESOURCE_FIELDS = {"document", "kind", "resource", "revision"}
_PAIR_FIELDS = {"id", "left", "right"}


def _read_batch(path):
    _, batch = _read_json(path)
    if (not isinstance(batch, dict)
            or batch.keys() != {"schema", "manifest_id", "frame", "vertical_datum", "resources", "pairs"}
            or batch["schema"] != _INPUT_SCHEMA):
        raise ManifestError("Invalid element relation batch schema.")
    manifest_id = _identifier(batch["manifest_id"], "Batch manifest id")
    frame = _identifier(batch["frame"], "Batch scene frame")
    vertical_datum = _identifier(batch["vertical_datum"], "Scene vertical datum")
    if not isinstance(batch["resources"], dict) or not isinstance(batch["pairs"], list) or not batch["pairs"]:
        raise ManifestError("A batch needs named resources and at least one relation pair.")
    resources = {}
    for alias, record in batch["resources"].items():
        _identifier(alias, "Resource alias")
        if (not isinstance(record, dict) or record.keys() - {"registration_error_m"} != _RESOURCE_FIELDS
                or any(not isinstance(record[field], str) for field in _RESOURCE_FIELDS)):
            raise ManifestError(f"Invalid resource selection {alias!r}.")
        resources[alias] = ElementReference(**record)

    pairs = []
    ids = set()
    for record in batch["pairs"]:
        if (not isinstance(record, dict) or record.keys() - {"tolerance_m"} != _PAIR_FIELDS
                or any(not isinstance(record[field], str) for field in _PAIR_FIELDS)):
            raise ManifestError("Each relation pair needs an id and left and right resource aliases.")
        pair_id = _identifier(record["id"], "Relation pair id")
        if pair_id in ids:
            raise ManifestError(f"Duplicate relation pair id {pair_id!r}.")
        if record["left"] not in resources or record["right"] not in resources:
            raise ManifestError(f"Pair {pair_id!r} refers to an unknown resource alias.")
        ids.add(pair_id)
        pairs.append(_RelationPair(pair_id, record["left"], record["right"], record.get("tolerance_m", 0.0)))
    return (manifest_id, frame), vertical_datum, resources, pairs


def check_relation_batch(manifest, placements, batch):
    """Return pair summaries in request order from one local native session."""
    expected_scene, datum, resources, pairs = _read_batch(batch)
    context, selected, results = _evaluate_relations(manifest, placements, resources, pairs,
                                                     vertical_datum=datum, expected_scene=expected_scene)
    statuses = Counter(pair["relation"]["status"] for pair in results)
    return dict(schema=_OUTPUT_SCHEMA, **context, status_counts=dict(sorted(statuses.items())),
                resources=selected, pairs=results)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("placements", type=Path)
    parser.add_argument("batch", type=Path)
    args = parser.parse_args()
    try:
        result = check_relation_batch(args.manifest, args.placements, args.batch)
    except ManifestError as error:
        parser.exit(1, f"{error}\n")
    print(json.dumps(result, ensure_ascii=True, allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
