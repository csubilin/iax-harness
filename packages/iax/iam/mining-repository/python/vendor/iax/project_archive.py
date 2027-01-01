"""Verified local project backups, integrity checks and restore for IAX manifests."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import re
import shutil

from .project_manifest import (
    ManifestError, _file_stamp, _read_json, _resolve_documents, read_manifest, inspect_manifest,
)


BACKUP_SCHEMA = "iax.project-backup/1"
VERIFICATION_SCHEMA = "iax.project-backup-verification/1"
RESTORE_SCHEMA = "iax.project-restore/1"
_METADATA = "backup.iaxbackup"
_MANIFEST = "manifest.iaxbackup"
_SHA256 = re.compile(r"[0-9a-f]{64}\Z")
_METADATA_KEYS = {"schema", "manifest", "manifest_name", "manifest_id", "manifest_sha256",
                  "documents", "total_bytes"}
_DOCUMENT_KEYS = {"id", "domain", "path", "project_id", "revision", "sheet_id", "digest", "bytes", "sha256"}


def _sha256_file(path):
    digest = sha256()
    size = 0
    with Path(path).open("rb") as stream:
        while True:
            chunk = stream.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
            size += len(chunk)
    return size, digest.hexdigest()


def _copy_file(source, destination):
    destination.parent.mkdir(parents=True, exist_ok=True)
    digest = sha256()
    size = 0
    with Path(source).open("rb") as reader, destination.open("xb") as writer:
        while True:
            chunk = reader.read(1024 * 1024)
            if not chunk:
                break
            digest.update(chunk)
            size += len(chunk)
            writer.write(chunk)
    return size, digest.hexdigest()


def _document_record(document, entry):
    return dict(
        id=document.id, domain=document.domain, path=document.path,
        project_id=document.project_id, revision=document.revision,
        sheet_id=document.sheet_id, digest=document.digest,
        bytes=entry["bytes"], sha256=entry["sha256"])


def _manifest_name(source, manifest):
    paths = {document.path.casefold() for document in manifest.documents}
    if source.suffix.lower() == ".json" and source.name.casefold() not in paths:
        return source.name
    for name in ("project.json", "iax-project.json", "restored-project.json"):
        if name.casefold() not in paths:
            return name
    raise ManifestError("The manifest does not leave a portable restore filename.")


def create_backup(manifest_path, output_directory, *, native_dir=None):
    """Copy a pinned manifest and all referenced documents into a new verified directory."""
    manifest = read_manifest(manifest_path)
    source = Path(manifest_path).resolve(strict=True)
    for document in manifest.documents:
        if document.domain == "modeler":
            if document.digest is None:
                raise ManifestError("Pin the manifest before creating a backup.")
        elif document.project_id is None or document.revision is None:
            raise ManifestError("Pin the manifest before creating a backup.")
    output = Path(output_directory).absolute()
    if output.exists() or output.is_symlink():
        raise ManifestError("Provide a new backup directory; existing directories are not overwritten.")
    targets = _resolve_documents(manifest)
    metadata = dict(
        schema=BACKUP_SCHEMA, manifest=_MANIFEST,
        manifest_name=_manifest_name(source, manifest),
        manifest_id=manifest.id, manifest_sha256="", documents=[], total_bytes=0)
    created = False
    try:
        output.mkdir(parents=True)
        created = True
        stamps = [_file_stamp(target) for target in targets]
        manifest_bytes = source.read_bytes()
        manifest_digest = sha256(manifest_bytes).hexdigest()
        (output / _MANIFEST).write_bytes(manifest_bytes)
        entries = {}
        for document, target in zip(manifest.documents, targets):
            destination = output / document.path
            if destination.resolve().parent == output.resolve() and destination.name in (_METADATA, _MANIFEST):
                raise ManifestError(f"Document {document.id!r} conflicts with the backup metadata.")
            size, digest = _copy_file(target, destination)
            entry = dict(bytes=size, sha256=digest)
            if (size, digest) != _sha256_file(target):
                raise ManifestError(f"Document {document.id!r} changed during backup.")
            entries[document.id] = entry
            metadata["documents"].append(_document_record(document, entry))
        if [_file_stamp(target) for target in targets] != stamps:
            raise ManifestError("A referenced document changed during backup.")
        restored_manifest = read_manifest(output / _MANIFEST)
        if restored_manifest.id != manifest.id:
            raise ManifestError("The copied manifest has a different project id.")
        inventory = inspect_manifest(output / _MANIFEST, native_dir=native_dir)
        for document, row in zip(manifest.documents, inventory["documents"]):
            if document.domain == "modeler":
                if row.get("digest") != document.digest:
                    raise ManifestError(f"Backup document {document.id!r} does not match its pinned digest.")
            elif row.get("revision") != document.revision or row.get("project_id") != document.project_id:
                raise ManifestError(f"Backup document {document.id!r} does not match its pinned identity.")
        metadata["manifest_sha256"] = manifest_digest
        metadata["total_bytes"] = sum(entry["bytes"] for entry in entries.values())
        (output / _METADATA).write_text(
            json.dumps(metadata, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except ManifestError:
        if created:
            shutil.rmtree(output, ignore_errors=True)
        raise
    except OSError as error:
        if created:
            shutil.rmtree(output, ignore_errors=True)
        raise ManifestError(f"Could not create the project backup: {error}") from error
    return metadata


def _verify(directory, native_dir):
    try:
        backup = Path(directory).resolve(strict=True)
    except OSError as error:
        raise ManifestError(f"Could not resolve the backup directory: {error}") from error
    if not backup.is_dir():
        raise ManifestError("The backup path is not a directory.")
    issues = []
    report = dict(schema=VERIFICATION_SCHEMA, ok=False, manifest_id=None, document_count=0,
                  total_bytes=None, revisions={}, issues=issues)
    metadata_path = backup / _METADATA
    try:
        _, metadata = _read_json(metadata_path)
    except (ManifestError, OSError) as error:
        issues.append(dict(code="metadata_invalid", message=str(error), path=_METADATA))
        return report, None, None
    if not isinstance(metadata, dict) or metadata.keys() != _METADATA_KEYS:
        issues.append(dict(code="metadata_invalid", message="Backup metadata has an unexpected shape.",
                           path=_METADATA))
        return report, None, None
    if metadata["schema"] != BACKUP_SCHEMA:
        issues.append(dict(code="metadata_invalid", message="Unsupported backup metadata schema.",
                           path=_METADATA))
        return report, None, None
    if metadata["manifest"] != _MANIFEST:
        issues.append(dict(code="metadata_invalid", message="Unexpected backup manifest path.",
                           path=_METADATA))
        return report, None, None
    manifest_name = metadata["manifest_name"]
    if (not isinstance(manifest_name, str) or not manifest_name.endswith(".json")
            or Path(manifest_name).name != manifest_name or manifest_name in (_METADATA, _MANIFEST)):
        issues.append(dict(code="metadata_invalid", message="The restore manifest name is invalid.",
                           path=_METADATA))
        return report, None, None
    if not isinstance(metadata["manifest_id"], str) or not metadata["manifest_id"]:
        issues.append(dict(code="metadata_invalid", message="The backup manifest id is invalid.",
                           path=_METADATA))
    if not isinstance(metadata["manifest_sha256"], str) or not _SHA256.fullmatch(metadata["manifest_sha256"]):
        issues.append(dict(code="metadata_invalid", message="The manifest checksum is invalid.",
                           path=_METADATA))
    documents = metadata["documents"]
    if not isinstance(documents, list) or not documents:
        issues.append(dict(code="metadata_invalid", message="Backup metadata names no documents.",
                           path=_METADATA))
        documents = []
    entries, valid_entries = {}, True
    for row in documents:
        if (not isinstance(row, dict) or row.keys() != _DOCUMENT_KEYS
                or not isinstance(row.get("id"), str) or not isinstance(row.get("domain"), str)
                or not isinstance(row.get("path"), str)
                or type(row.get("bytes")) is not int or row["bytes"] < 0
                or not isinstance(row.get("sha256"), str) or not _SHA256.fullmatch(row["sha256"])
                or any(value is not None and not isinstance(value, str)
                       for key, value in row.items() if key in ("project_id", "revision", "sheet_id", "digest"))
                or row.get("id") in entries):
            issues.append(dict(code="metadata_invalid", message="A backup document entry is invalid.",
                               path=_METADATA))
            valid_entries = False
            continue
        entries[row["id"]] = row
    if type(metadata["total_bytes"]) is not int or metadata["total_bytes"] < 0:
        issues.append(dict(code="metadata_invalid", message="The backup byte total is invalid.",
                           path=_METADATA))
        valid_entries = False
    elif valid_entries and metadata["total_bytes"] != sum(row["bytes"] for row in entries.values()):
        issues.append(dict(code="metadata_invalid", message="The backup byte total does not match its files.",
                           path=_METADATA))
    manifest_path = backup / _MANIFEST
    manifest = None
    if not manifest_path.is_file() or manifest_path.is_symlink():
        issues.append(dict(code="missing", message="The backup manifest is missing.", path=_MANIFEST))
    else:
        try:
            size, digest = _sha256_file(manifest_path)
        except OSError as error:
            issues.append(dict(code="missing", message=str(error), path=_MANIFEST))
        else:
            if isinstance(metadata["manifest_sha256"], str) and digest != metadata["manifest_sha256"]:
                issues.append(dict(code="checksum_mismatch", message="The backup manifest checksum differs.",
                                   path=_MANIFEST))
            else:
                try:
                    manifest = read_manifest(manifest_path)
                except ManifestError as error:
                    issues.append(dict(code="manifest_invalid", message=str(error), path=_MANIFEST))
                else:
                    if manifest.id != metadata["manifest_id"]:
                        issues.append(dict(code="metadata_mismatch", message="The manifest id differs.",
                                           path=_MANIFEST))
                    report["manifest_id"] = manifest.id
                    if len(manifest.documents) != len(metadata["documents"]):
                        issues.append(dict(code="metadata_mismatch",
                                           message="The manifest and metadata list different documents.",
                                           path=_MANIFEST))
                    for document in manifest.documents:
                        row = entries.get(document.id)
                        expected = dict(id=document.id, domain=document.domain, path=document.path,
                                        project_id=document.project_id, revision=document.revision,
                                        sheet_id=document.sheet_id, digest=document.digest)
                        if row is None or any(row[key] != value for key, value in expected.items()):
                            issues.append(dict(code="metadata_mismatch",
                                               message=f"Document {document.id!r} in metadata differs from the manifest.",
                                               path=document.path))
                        report["revisions"][document.id] = document.revision or document.digest
                    if metadata["manifest_name"].casefold() in {
                            document.path.casefold() for document in manifest.documents}:
                        issues.append(dict(code="metadata_invalid",
                                           message="The restore manifest name collides with a document path.",
                                           path=_METADATA))
    if manifest is not None:
        report["document_count"] = len(manifest.documents)
        report["total_bytes"] = metadata["total_bytes"]
        allowed = {_METADATA, _MANIFEST, *(document.path for document in manifest.documents)}
        for document in manifest.documents:
            row = entries.get(document.id)
            path = backup / document.path
            if path.is_symlink():
                issues.append(dict(code="path_escape", message="A backup document is a symbolic link.",
                                   path=document.path))
                continue
            try:
                resolved = path.resolve(strict=True)
            except OSError:
                issues.append(dict(code="missing", message=f"Document {document.id!r} is missing.",
                                   path=document.path))
                continue
            if not resolved.is_relative_to(backup) or not resolved.is_file():
                issues.append(dict(code="path_escape", message="A backup document escapes the backup directory.",
                                   path=document.path))
                continue
            try:
                size, digest = _sha256_file(resolved)
            except OSError as error:
                issues.append(dict(code="missing", message=str(error), path=document.path))
                continue
            if row is not None:
                if size != row["bytes"]:
                    issues.append(dict(code="size_mismatch", message=f"Document {document.id!r} size differs.",
                                       path=document.path))
                if digest != row["sha256"]:
                    issues.append(dict(code="checksum_mismatch",
                                       message=f"Document {document.id!r} checksum differs.",
                                       path=document.path))
        for item in backup.rglob("*"):
            if item.is_dir() and not item.is_symlink():
                continue
            relative = item.relative_to(backup).as_posix()
            if item.is_symlink():
                issues.append(dict(code="path_escape", message="A symbolic link is present.", path=relative))
            elif relative not in allowed:
                issues.append(dict(code="unexpected_file", message="An unexpected file is present.", path=relative))
        try:
            inventory = inspect_manifest(manifest_path, native_dir=native_dir)
        except (ManifestError, OSError) as error:
            issues.append(dict(code="native_validation", message=str(error), path=_MANIFEST))
        else:
            rows = {row.get("id"): row for row in inventory.get("documents", [])}
            for document in manifest.documents:
                row = rows.get(document.id)
                if row is None:
                    issues.append(dict(code="native_validation",
                                       message=f"Document {document.id!r} was not verified.",
                                       path=document.path))
                    continue
                if document.domain == "modeler":
                    if row.get("digest") != document.digest:
                        issues.append(dict(code="native_validation",
                                           message=f"Document {document.id!r} digest differs.",
                                           path=document.path))
                elif row.get("revision") != document.revision or row.get("project_id") != document.project_id:
                    issues.append(dict(code="native_validation",
                                       message=f"Document {document.id!r} identity or revision differs.",
                                       path=document.path))
    report["ok"] = not issues
    return report, (metadata if report["ok"] else None), manifest


def verify_backup(backup_directory, *, native_dir=None):
    """Check backup metadata, file checksums, manifest references and native identities."""
    report, _, _ = _verify(backup_directory, native_dir)
    return report


def restore_backup(backup_directory, output_directory, *, native_dir=None):
    """Restore a verified backup into a new directory and verify the restored project."""
    report, metadata, manifest = _verify(backup_directory, native_dir)
    if not report["ok"] or metadata is None or manifest is None:
        summary = "; ".join(f"{issue['code']}: {issue['message']}" for issue in report["issues"][:4])
        raise ManifestError(f"Backup verification failed: {summary}")
    backup = Path(backup_directory).resolve(strict=True)
    output = Path(output_directory).absolute()
    if output.exists() or output.is_symlink():
        raise ManifestError("Provide a new restore directory; existing directories are not overwritten.")
    created = False
    try:
        output.mkdir(parents=True)
        created = True
        manifest_destination = output / metadata["manifest_name"]
        size, digest = _copy_file(backup / _MANIFEST, manifest_destination)
        if digest != metadata["manifest_sha256"]:
            raise ManifestError("The restored manifest did not preserve its checksum.")
        restored_bytes = 0
        for document in manifest.documents:
            entry = next((row for row in metadata["documents"] if row["id"] == document.id), None)
            if entry is None:
                raise ManifestError(f"Backup metadata has no entry for {document.id!r}.")
            destination = output / document.path
            size, digest = _copy_file(backup / document.path, destination)
            if size != entry["bytes"] or digest != entry["sha256"]:
                raise ManifestError(f"Restored document {document.id!r} did not preserve its checksum.")
            restored_bytes += size
        if restored_bytes != metadata["total_bytes"]:
            raise ManifestError("The restored project byte total differs from the backup.")
        try:
            inventory = inspect_manifest(manifest_destination, native_dir=native_dir)
        except (ManifestError, OSError) as error:
            raise ManifestError(f"The restored project could not be verified: {error}") from error
        revisions = {row["id"]: row.get("revision", row.get("digest"))
                     for row in inventory.get("documents", [])}
        if revisions != report["revisions"]:
            raise ManifestError("The restored project revisions differ from the backup.")
    except ManifestError:
        if created:
            shutil.rmtree(output, ignore_errors=True)
        raise
    except OSError as error:
        if created:
            shutil.rmtree(output, ignore_errors=True)
        raise ManifestError(f"Could not restore the project backup: {error}") from error
    return dict(schema=RESTORE_SCHEMA, ok=True, manifest_id=manifest.id,
                manifest=str(manifest_destination), document_count=len(manifest.documents),
                total_bytes=metadata["total_bytes"], revisions=revisions)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    backup = commands.add_parser("backup", help="Copy a pinned project into a new verified backup directory.")
    backup.add_argument("manifest", type=Path)
    backup.add_argument("output", type=Path)
    verify = commands.add_parser("verify", help="Verify a backup directory and report diagnostics.")
    verify.add_argument("backup", type=Path)
    restore = commands.add_parser("restore", help="Restore a verified backup into a new directory.")
    restore.add_argument("backup", type=Path)
    restore.add_argument("output", type=Path)
    for command in (backup, verify, restore):
        command.add_argument("--native-dir", type=Path)
    args = parser.parse_args()
    try:
        if args.command == "backup":
            result = create_backup(args.manifest, args.output, native_dir=args.native_dir)
        elif args.command == "verify":
            result = verify_backup(args.backup, native_dir=args.native_dir)
        else:
            result = restore_backup(args.backup, args.output, native_dir=args.native_dir)
        print(json.dumps(result, ensure_ascii=True, indent=2))
        if args.command == "verify" and not result["ok"]:
            parser.exit(1)
    except (ManifestError, OSError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
