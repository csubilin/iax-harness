"""The IAX algorithm catalog bridge.

The C/C++ algorithms own computation; the nanobind package only discovers and
invokes them. This process reads one JSON request from Python and writes one
JSON document: `catalog` returns the compiled catalog, `invoke` runs one id.

    bridge.py catalog --domain iaa
    bridge.py invoke --domain iaa --id iaa.project.describe < arguments.json

A call the package rejects exits with its status (2 caller error, 3 refusal,
4 execution failure); a bridge or import failure exits 1. Every failure names
the cause on stderr; stdout stays empty.
"""

import argparse
import importlib
import json
import os
import sys
from pathlib import Path

DOMAINS = {
    "iaa": {
        "module": "iaa_algorithms",
        "env": "IAA_PYTHON_PACKAGE_DIR",
        "leaf": "IAA",
        "target": "IaaAlgorithmsPython",
    },
    "iac": {
        "module": "iac_algorithms",
        "env": "IAC_PYTHON_PACKAGE_DIR",
        "leaf": "IAC",
        "target": "IacAlgorithmsPython",
    },
}

PLATFORM = {"win32": "win-native", "linux": "linux-native", "darwin": "macos-native"}.get(sys.platform)


def pin_utf8():
    """Write UTF-8 whatever the caller's console code page says."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="strict")
        except (AttributeError, ValueError):
            pass


def emit(document):
    json.dump(document, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


def platform_root():
    configured = os.environ.get("IAX_PLATFORM_ROOT")
    if configured:
        return Path(configured).resolve()
    for parent in Path(__file__).resolve().parents:
        if (parent / "IAX" / "IAA" / "Host").is_dir() or (parent / "IAX" / "IAC" / "Host").is_dir():
            return parent
        if (parent / "Mining" / "Host").is_dir():
            return parent
    # Development default: the harness and IAX checkouts are siblings.
    return Path(__file__).resolve().parents[5] / "IAX"


def package_dir(domain):
    spec = DOMAINS[domain]
    module = spec["module"]
    configured = os.environ.get(spec["env"])
    if configured:
        directory = Path(configured).resolve()
        if not (directory / module / "__init__.py").is_file():
            raise RuntimeError("%s must name the directory containing %s" % (spec["env"], module))
        return directory
    root = platform_root()
    candidates = [
        root / "build" / "CMakePlatforms" / PLATFORM / "IAX" / spec["leaf"] / "Host" / "Python",
        root / "IAX" / spec["leaf"] / "Host" / "Python",
        root / spec["leaf"] / "Host" / "Python",
    ] if PLATFORM else []
    for candidate in candidates:
        if (candidate / module / "__init__.py").is_file():
            return candidate
    raise RuntimeError(
        "%s is not importable; build %s or set %s to the directory containing it"
        % (module, spec["target"], spec["env"])
    )


def library(domain):
    directory = package_dir(domain)
    sys.path.insert(0, str(directory))
    module = importlib.import_module(DOMAINS[domain]["module"])
    return module.Library()


def catalog(library_):
    value = library_.catalog
    if callable(value):
        value = value()
    if isinstance(value, dict):
        return value
    if isinstance(value, list):
        return {"algorithms": value}
    raise RuntimeError("the package catalog has an unexpected shape")


def arguments():
    raw = sys.stdin.read()
    if raw.strip() == "":
        return {}
    value = json.loads(raw)
    if not isinstance(value, dict) or not isinstance(value.get("arguments"), dict):
        raise TypeError('stdin must be a JSON object with an "arguments" object')
    return value["arguments"]


def main(argv=None):
    pin_utf8()
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    verbs = parser.add_subparsers(dest="verb", required=True)
    catalog_verb = verbs.add_parser("catalog")
    catalog_verb.add_argument("--domain", required=True, choices=sorted(DOMAINS))
    invoke_verb = verbs.add_parser("invoke")
    invoke_verb.add_argument("--domain", required=True, choices=sorted(DOMAINS))
    invoke_verb.add_argument("--id", required=True)
    options = parser.parse_args(argv)
    try:
        library_ = library(options.domain)
        if options.verb == "catalog":
            return emit(catalog(library_))
        return emit(library_.invoke(options.id, arguments()))
    except Exception as error:  # noqa: BLE001 - the status is the protocol
        status = getattr(error, "status", None)
        if status == 3:
            # A refusal is a fact about the data, not a failed call; emit it
            # as a value the model can read and adjust.
            return emit({"ok": False, "status": 3, "refused": str(error)})
        sys.stderr.write("algorithm-catalog: %s: %s\n" % (type(error).__name__, error))
        return status if status in (2, 4) else 1


if __name__ == "__main__":
    raise SystemExit(main())
