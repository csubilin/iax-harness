"""Publish selected registered IAX geometry in one interactive native 3D view."""

import argparse
from pathlib import Path
from shutil import copyfileobj
import subprocess
from tempfile import TemporaryDirectory

from .project_manifest import ManifestError, _file_stamp, _inspect_document, _resolve_documents, _revision_text, read_manifest
from .project_relation import _KINDS
from .project_relation_batch import _read_batch
from .project_scene import _read_placements


def publish_scene_pdf(manifest_path, placements_path, batch_path, drawing_path, tool_path, output_path):
    """Write one scene annotation from the unique resources used in a local relation batch."""
    drawing = Path(drawing_path).resolve(strict=True)
    tool = Path(tool_path).resolve(strict=True)
    output = Path(output_path).absolute()
    if drawing.suffix.lower() != ".iaxp" or not drawing.is_file() or output.suffix.lower() != ".pdf":
        raise ManifestError("Provide an existing .iaxp sheet and a new .pdf destination.")
    if not tool.is_file():
        raise ManifestError("Provide the local IaxPdfTool executable.")
    if output.exists() or output.is_symlink():
        raise ManifestError("The scene PDF destination already exists.")

    manifest = read_manifest(manifest_path)
    frame, placements = _read_placements(placements_path, manifest)
    expected, vertical_datum, resources, pairs = _read_batch(batch_path)
    if expected != (manifest.id, frame):
        raise ManifestError("The batch names a different project manifest or scene frame.")
    if manifest.spatial_reference is not None and vertical_datum != manifest.spatial_reference.vertical_datum:
        raise ManifestError("The batch vertical datum must match the project spatial reference.")
    documents = {document.id: (document, path)
                 for document, path in zip(manifest.documents, _resolve_documents(manifest))}
    selected = dict.fromkeys(alias for pair in pairs for alias in (pair.left, pair.right))
    by_source = {}
    revisions = {}
    stamps = {drawing: _file_stamp(drawing)}
    for alias in selected:
        ref = resources[alias]
        if ref.document not in documents:
            raise ManifestError(f"Unknown manifest document {ref.document!r}.")
        document, target = documents[ref.document]
        if ref.kind not in _KINDS.get(document.domain, ()) or not ref.resource.strip() or "\0" in ref.resource:
            raise ManifestError(f"Resource {alias!r} is not a supported model selection.")
        if not _revision_text(ref.revision) or revisions.setdefault(ref.document, ref.revision) != ref.revision:
            raise ManifestError(f"Resource {alias!r} has an invalid or conflicting revision.")
        by_source.setdefault((ref.document, ref.kind), {})[ref.resource] = None
        if target not in stamps:
            stamps[target] = _file_stamp(target)
            if document.project_id is not None and _inspect_document(document, target)["revision"] != ref.revision:
                raise ManifestError(f"Resource {alias!r} conflicts with the pinned document revision.")

    common_args = []
    for (document_id, kind), models in by_source.items():
        _, target = documents[document_id]
        matrix = ",".join(format(value, ".17g") for value in placements[document_id])
        common_args.extend(("--3d-source", str(target), "--3d-kind", kind, "--3d-placement", matrix,
                            "--3d-revision", revisions[document_id]))
        for model in models:
            common_args.extend(("--3d-model", model))

    with TemporaryDirectory(dir=output.parent) as temporary:
        staged = Path(temporary) / "scene.pdf"
        try:
            subprocess.run([str(tool), "--export-pdf", str(drawing), "--out", str(staged),
                            "--3d-scene", *common_args], check=True, timeout=120,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8", errors="replace")
        except subprocess.CalledProcessError as error:
            raise ManifestError(f"Could not assemble the shared 3D scene. {error.stderr.strip()}") from error
        except subprocess.TimeoutExpired as error:
            raise ManifestError("The native shared 3D scene export timed out.") from error
        for source, stamp in stamps.items():
            if _file_stamp(source) != stamp:
                raise ManifestError(f"Source {source.name!r} changed during scene publication.")
        # Only publish after the native exporter and all source checks succeed.
        with staged.open("rb") as source, output.open("xb") as destination:
            try:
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
    parser.add_argument("--drawing", type=Path, required=True)
    parser.add_argument("--pdf-tool", type=Path, required=True, help="Trusted local IaxPdfTool executable.")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    try:
        output = publish_scene_pdf(args.manifest, args.placements, args.batch, args.drawing, args.pdf_tool, args.out)
    except (ManifestError, OSError) as error:
        parser.exit(1, f"{error}\n")
    print(output)


if __name__ == "__main__":
    main()
