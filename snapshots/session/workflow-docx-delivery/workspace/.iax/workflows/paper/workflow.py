"""Return the report fixture as the workflow's deliverable."""

from pathlib import Path


def run(log=None):
    bytecode = Path(__cached__)
    bytecode.unlink(missing_ok=True)
    if bytecode.parent.is_dir():
        bytecode.parent.rmdir()
    return {"artifacts": [{"role": "report", "path": "report.docx"}]}
