"""Read-only diagnostics for a project manifest and its referenced native resources."""

import argparse
import json
from pathlib import Path

from .project_manifest import ManifestError, inspect_resource, read_manifest
from .project_objects import _check_dependencies


DIAGNOSTICS_SCHEMA = "iax.project-diagnostics/1"


def _classify(error):
    message = str(error)
    lower = message.lower()
    if "expected revision" in lower:
        return "revision_mismatch"
    if "pinned native project identity" in lower or "pinned sheet identity" in lower or "pinned digest" in lower:
        return "identity_mismatch"
    return "unreadable"


def diagnose_project(manifest_path, *, native_dir=None):
    """Inspect each referenced document independently and report missing or mismatched resources."""
    try:
        manifest = read_manifest(manifest_path)
    except (ManifestError, OSError) as error:
        return dict(schema=DIAGNOSTICS_SCHEMA, ok=False, manifest_id=None, document_count=0,
                    documents=[], issues=[dict(code="manifest_invalid", document=None, path=None,
                                               message=str(error))])
    issues, documents = [], []
    for document in manifest.documents:
        pinned = bool(document.revision or document.digest)
        entry = dict(id=document.id, domain=document.domain, path=document.path, pinned=pinned)
        target = manifest.directory / document.path
        try:
            resolved = target.resolve(strict=True)
        except OSError:
            resolved = None
        if resolved is None:
            state, message = "missing", "The resource file is missing."
            entry["message"] = message
        elif not resolved.is_relative_to(manifest.directory) or not resolved.is_file():
            state, message = "missing", "The resource is outside the project directory or is not a file."
            entry["message"] = message
        else:
            try:
                row = inspect_resource(manifest_path, document.id, native_dir=native_dir)
            except (ManifestError, OSError) as error:
                state, message = _classify(error), str(error)
                entry["message"] = message
            else:
                state, message = "ok", None
                entry.update(project_id=row.get("project_id"), revision=row.get("revision"),
                             sheet_id=row.get("sheet_id"), digest=row.get("digest"))
        entry["state"] = state
        documents.append(entry)
        if state != "ok":
            issues.append(dict(code=state, document=document.id, path=document.path, message=message))
    if manifest.dependencies:
        try:
            _check_dependencies(manifest, native_dir)
        except (ManifestError, OSError) as error:
            issues.append(dict(code="dependency_invalid", document=None, path=None, message=str(error)))
    return dict(schema=DIAGNOSTICS_SCHEMA, ok=not issues, manifest_id=manifest.id,
                document_count=len(documents), documents=documents, issues=issues)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("manifest", type=Path)
    parser.add_argument("--native-dir", type=Path)
    args = parser.parse_args()
    try:
        report = diagnose_project(args.manifest, native_dir=args.native_dir)
        print(json.dumps(report, ensure_ascii=True, indent=2))
        if not report["ok"]:
            parser.exit(1)
    except (ManifestError, OSError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
