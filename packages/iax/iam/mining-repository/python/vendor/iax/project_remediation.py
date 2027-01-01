"""Track local IAX remediation items and verify closure against a revised batch."""

import argparse
from collections import Counter
from datetime import UTC, date, datetime
import json
from pathlib import Path

from .project_manifest import ManifestError, _identifier, _read_json
from .project_relation import _distance
from .project_relation_review import (
    _CLASSIFICATIONS, _CONTEXT_FIELDS, _changed_settings, _read_report, _resource_evidence,
    compare_relation_reports,
)


SCHEMA = "iax.project-remediation/1"
_PLAN_SCHEMA = "iax.project-remediation-plan/1"
_TRACKED = {"persistent_issue": "open_issue", "unresolved": "unresolved"}
_SIDES = ("left", "right")
_ITEM_FIELDS = {"id", "review_state", "state", "opened", "checks"}
_PLAN_FIELDS = {"owner", "action", "due_date"}
_EVIDENCE_FIELDS = {
    *_SIDES, "tolerance_m", "status", "category", "reason", "algorithm", "algorithm_version", "space",
}


def _summary(context, items):
    counts = Counter(item["state"] for item in items)
    return dict(schema=SCHEMA, **context, counts=dict(sorted(counts.items())), items=items)


def open_remediation(baseline, current):
    """Open items from the persistent and unresolved rows of a canonical review."""
    review = compare_relation_reports(baseline, current)
    items = [dict(id=pair["id"], review_state=pair["state"], state=_TRACKED[pair["state"]],
                  opened=pair["current"], checks=[])
             for pair in review["pairs"] if pair["state"] in _TRACKED]
    return _summary({field: review[field] for field in _CONTEXT_FIELDS}, items)


def _revisions(evidence):
    return tuple(int(evidence[side]["revision"]) for side in _SIDES)


def _check(opened, latest, observed):
    if observed is None:
        return dict(state="needs_review", reason="missing_check"), latest
    changes = sorted(set(_changed_settings(opened, observed) + _changed_settings(latest, observed)))
    if changes:
        return dict(state="needs_review", reason="changed_check", changed_settings=changes), latest
    if any(new < previous for new, previous in zip(_revisions(observed), _revisions(latest))):
        return dict(state="needs_review", reason="older_revision"), latest
    if observed["category"] is None:
        return dict(state="unresolved", reason="native_unresolved"), observed
    if observed["category"] != "separated":
        return dict(state="open_issue", reason="issue_confirmed"), observed
    if _revisions(observed) == _revisions(opened):
        return dict(state="needs_review", reason="no_revised_document"), observed
    return dict(state="closed", reason="revised_and_separated"), observed


def _validate_evidence(evidence, pair_id):
    if (not isinstance(evidence, dict) or evidence.keys() != _EVIDENCE_FIELDS
            or evidence["category"] not in (*_CLASSIFICATIONS, None)
            or (evidence["status"] == "complete") != (evidence["category"] is not None)):
        raise ManifestError("A remediation item contains invalid relation evidence.")
    _identifier(evidence["status"], "Relation status")
    _distance(evidence["tolerance_m"], "Tolerance")
    for field in ("reason", "algorithm", "space"):
        if evidence[field] is not None and not isinstance(evidence[field], str):
            raise ManifestError(f"Pair {pair_id!r} has invalid native relation evidence.")
    version = evidence["algorithm_version"]
    if version is not None and (type(version) is not int or version < 1):
        raise ManifestError(f"Pair {pair_id!r} has an invalid native algorithm version.")
    if evidence["status"] == "complete" and not all(evidence[field] for field in ("algorithm", "algorithm_version", "space")):
        raise ManifestError(f"Complete pair {pair_id!r} lacks native algorithm metadata.")
    for side in _SIDES:
        _resource_evidence(evidence[side], pair_id)


def _prepare_plan(value):
    if (not isinstance(value, dict) or value.keys() - {"due_date"} != {"owner", "action"}
            or any(not isinstance(value[field], str) or not value[field].strip() or "\0" in value[field]
                   for field in ("owner", "action"))):
        raise ManifestError("A remediation plan requires a nonempty owner and action.")
    due = value.get("due_date")
    if due is not None:
        try:
            canonical = date.fromisoformat(due).isoformat()
        except (TypeError, ValueError) as error:
            raise ManifestError("Plan due date must use YYYY-MM-DD.") from error
        if due != canonical:
            raise ManifestError("Plan due date must use YYYY-MM-DD.")
    return dict(owner=value["owner"].strip(), action=value["action"].strip(), due_date=due)


def _validate_plans(plans):
    if not isinstance(plans, list):
        raise ManifestError("Invalid remediation plan history.")
    for entry in plans:
        if not isinstance(entry, dict) or entry.keys() != {*_PLAN_FIELDS, "recorded_at"}:
            raise ManifestError("Invalid remediation plan history entry.")
        _prepare_plan({field: entry[field] for field in _PLAN_FIELDS})
        try:
            timestamp = datetime.fromisoformat(entry["recorded_at"])
        except (TypeError, ValueError) as error:
            raise ManifestError("Invalid remediation plan timestamp.") from error
        if timestamp.utcoffset() is None:
            raise ManifestError("Remediation plan timestamps must include a time zone.")


def _validate_item(item):
    if not isinstance(item, dict) or item.keys() - {"plans"} != _ITEM_FIELDS:
        raise ManifestError("Invalid remediation item.")
    pair_id = _identifier(item["id"], "Remediation item id")
    state = _TRACKED.get(_identifier(item["review_state"], "Opening review state"))
    if state is None or not isinstance(item["checks"], list):
        raise ManifestError("Invalid remediation opening state or check history.")
    opened = item["opened"]
    _validate_evidence(opened, pair_id)
    if ((state == "unresolved" and opened["category"] is not None)
            or (state == "open_issue" and opened["category"] in (None, "separated"))):
        raise ManifestError("The remediation opening state does not match its evidence.")
    latest = opened
    for check in item["checks"]:
        if not isinstance(check, dict) or "evidence" not in check:
            raise ManifestError("Invalid remediation check record.")
        evidence = check["evidence"]
        if evidence is not None:
            _validate_evidence(evidence, pair_id)
        expected, latest = _check(opened, latest, evidence)
        if check != dict(expected, evidence=evidence):
            raise ManifestError("A stored remediation result does not match its evidence.")
        state = expected["state"]
    if item["state"] != state:
        raise ManifestError("A remediation item state does not match its verification history.")
    _validate_plans(item.get("plans", []))
    return latest


def _update_item(item, latest, observed):
    if item["checks"] and item["checks"][-1]["evidence"] == observed:
        return item
    conclusion, _ = _check(item["opened"], latest, observed)
    return dict(item, state=conclusion["state"], checks=[*item["checks"], dict(conclusion, evidence=observed)])


def _read_ledger(ledger_path):
    _, ledger = _read_json(ledger_path)
    if (not isinstance(ledger, dict)
            or ledger.keys() != {"schema", *_CONTEXT_FIELDS, "counts", "items"}
            or ledger["schema"] != SCHEMA or not isinstance(ledger["items"], list)):
        raise ManifestError("Invalid remediation ledger schema.")
    context = {field: _identifier(ledger[field], field) for field in _CONTEXT_FIELDS}
    latest = {}
    for item in ledger["items"]:
        if not isinstance(item, dict):
            raise ManifestError("Invalid remediation item.")
        pair_id = _identifier(item.get("id"), "Remediation item id")
        if pair_id in latest:
            raise ManifestError(f"Duplicate remediation item id {pair_id!r}.")
        latest[pair_id] = _validate_item(item)
    if ledger["counts"] != _summary(context, ledger["items"])["counts"]:
        raise ManifestError("Remediation counts do not match the item states.")
    return context, ledger["items"], latest


def verify_remediation(ledger_path, current_batch):
    """Derive the next ledger from a new batch without modifying an earlier ledger."""
    context, entries, latest = _read_ledger(ledger_path)
    batch_context, pairs = _read_report(current_batch)
    if context != batch_context:
        raise ManifestError("The remediation ledger and batch must name the same manifest, frame and vertical datum.")
    items = [_update_item(item, latest[item["id"]], pairs.get(item["id"])) for item in entries]
    return _summary(context, items)


def plan_remediation(ledger_path, plan_path):
    """Record or revise local assignments without changing verification evidence or state."""
    context, entries, latest = _read_ledger(ledger_path)
    _, plan = _read_json(plan_path)
    if (not isinstance(plan, dict) or plan.keys() != {"schema", *_CONTEXT_FIELDS, "assignments"}
            or plan["schema"] != _PLAN_SCHEMA
            or not isinstance(plan["assignments"], dict) or not plan["assignments"]):
        raise ManifestError("Invalid remediation plan schema.")
    if context != {field: plan[field] for field in _CONTEXT_FIELDS}:
        raise ManifestError("The remediation ledger and plan must name the same manifest, frame and vertical datum.")
    assignments = {}
    for pair_id, value in plan["assignments"].items():
        if pair_id not in latest:
            raise ManifestError(f"Unknown remediation item {pair_id!r}.")
        assignments[pair_id] = _prepare_plan(value)

    now = datetime.now(UTC).isoformat(timespec="seconds")
    items = []
    for item in entries:
        assignment = assignments.get(item["id"])
        history = item.get("plans", [])
        if assignment is not None and (not history or any(history[-1][field] != assignment[field] for field in _PLAN_FIELDS)):
            item = dict(item, plans=[*history, dict(assignment, recorded_at=now)])
        items.append(item)
    return _summary(context, items)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    create = commands.add_parser("init", help="Open items from a pair of batch reports.")
    create.add_argument("baseline", type=Path)
    create.add_argument("current", type=Path)
    plan = commands.add_parser("plan", help="Assign local owners, actions and due dates.")
    plan.add_argument("ledger", type=Path)
    plan.add_argument("plan", type=Path)
    verify = commands.add_parser("verify", help="Verify an existing ledger against a revised batch report.")
    verify.add_argument("ledger", type=Path)
    verify.add_argument("current", type=Path)
    for command in (create, plan, verify):
        command.add_argument("--out", type=Path, required=True, help="New local ledger file.")
    args = parser.parse_args()
    try:
        if args.command == "init":
            result = open_remediation(args.baseline, args.current)
        elif args.command == "plan":
            result = plan_remediation(args.ledger, args.plan)
        else:
            result = verify_remediation(args.ledger, args.current)
        contents = json.dumps(result, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
        with args.out.open("x", encoding="utf-8") as stream:
            stream.write(contents)
    except (ManifestError, OSError) as error:
        parser.exit(1, f"{error}\n")
    print(args.out)


if __name__ == "__main__":
    main()
