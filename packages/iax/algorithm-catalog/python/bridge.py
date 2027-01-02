"""The IAX algorithm catalog bridge.

The C/C++ algorithms own computation; the nanobind package only discovers and
invokes them. This process reads one JSON request from Python and writes one
JSON document: `catalog` returns the compiled catalog, `invoke` runs one id.

    bridge.py catalog --domain iaa
    bridge.py invoke --domain iaa --id iaa.project.describe < arguments.json
    bridge.py serve --domain iaa < requests.jsonl   # keeps handles alive

A one-shot call the package rejects exits with its status (1 caller error,
2 refusal, 5 execution failure); a bridge or import failure exits 1. Every
failure names the cause on stderr; stdout stays empty. `serve` answers one
JSON request per stdin line and writes one JSON response per stdout line, so
project handles opened by one request serve the next.
"""

import argparse
import importlib
import itertools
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
        "project": "ArchitectureProject",
    },
    "iac": {
        "module": "iac_algorithms",
        "env": "IAC_PYTHON_PACKAGE_DIR",
        "leaf": "IAC",
        "target": "IacAlgorithmsPython",
        "project": "CivilProject",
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
        if (parent / "IAX" / "IAM" / "Host").is_dir():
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
    root = platform_root()
    for shared in (root / "IAX" / "Host" / "Python",
                   Path(__file__).resolve().parents[1] / "vendor"):
        if (shared / "iax").is_dir() and str(shared) not in sys.path:
            sys.path.insert(0, str(shared))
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


def invoke_entry(library_, entry, arguments):
    """Call the entry's declared route.

    IAA/IAC publish `call_kind: direct` by default, naming a generated function
    in the package's direct module; that function takes the operation inputs as
    keyword arguments and is the native-parameter surface.  An entry that
    declares `invoke` keeps the JSON transport.
    """
    algorithm = entry["id"]
    target = entry.get("python_direct") if entry.get("call_kind") == "direct" else None
    if isinstance(target, str) and "." in target:
        module_name, _, attribute = target.rpartition(".")
        function = getattr(importlib.import_module(module_name), attribute, None)
        if function is None:
            raise RuntimeError("direct algorithm %s names a missing function %s"
                               % (algorithm, target))
        return function(**arguments)
    return library_.invoke(algorithm, arguments)


def open_handle(domain, module, handles, counter, request):
    """Open one native project handle and return its stable string id."""
    project = getattr(module, DOMAINS[domain]["project"], None)
    if project is None:
        raise RuntimeError("this package has no project handle type")
    document = request.get("document")
    if document is not None:
        opener = getattr(project, "from_document", None)
        if opener is None:
            return {"ok": False, "refused": "this domain opens project handles from a file path only"}
        handle = opener(document)
        source = None
    else:
        source = request.get("path")
        if not isinstance(source, str) or not source:
            raise TypeError("open needs a project path or document")
        handle = project.from_file(source)
    # The harness names the handle so its id survives a restart and replay;
    # a raw caller may leave it out and take the next generated id.
    identifier = request.get("handle")
    if not isinstance(identifier, str) or not identifier:
        identifier = str(next(counter))
    existing = handles.pop(identifier, None)
    if existing is not None:
        existing.close()
    handles[identifier] = handle
    return {"handle": identifier, "path": source,
            "closed": bool(getattr(handle, "closed", False))}


def handle_request(state, request):
    """Answer one serve request against the imported package and open handles."""
    library_ = state["library"]
    method = request.get("method")
    if method == "catalog":
        return catalog(library_)
    handles = state["handles"]
    if method == "handle":
        action = request.get("action")
        if action == "open":
            return open_handle(state["domain"], state["module"], handles,
                               state["counter"], request)
        identifier = str(request.get("handle", ""))
        handle = handles.get(identifier)
        if handle is None:
            return {"ok": False, "handle": identifier,
                    "refused": "handle %r is not open" % identifier}
        if action == "close":
            handle.close()
            handles.pop(identifier, None)
            return {"handle": identifier, "closed": True}
        if action == "document":
            reader = getattr(handle, "document", None)
            if reader is None:
                return {"ok": False, "handle": identifier,
                        "refused": "this domain's project handle has no document()"}
            return {"handle": identifier, "document": reader()}
        raise TypeError("handle action must be open, close or document")
    if method == "invoke":
        identifier = request.get("id")
        if not isinstance(identifier, str):
            raise TypeError("invoke needs a string id")
        arguments = request.get("arguments") or {}
        if not isinstance(arguments, dict):
            raise TypeError("invoke arguments must be an object")
        entry = library_.describe(identifier)
        handle_id = arguments.pop("$handle", None)
        if handle_id is not None:
            handle = handles.get(str(handle_id))
            if handle is None:
                return {"ok": False, "algorithm": identifier,
                        "refused": "handle %r is not open; open one with the project handle tool"
                                   % handle_id}
            if getattr(handle, "closed", False):
                return {"ok": False, "algorithm": identifier,
                        "refused": "handle %r is closed" % handle_id}
            operation = entry.get("operation")
            invoker = getattr(handle, operation, None) if isinstance(operation, str) else None
            if invoker is None:
                return {"ok": False, "algorithm": identifier,
                        "refused": "this operation does not run on a project handle"}
            return invoker(**arguments)
        return invoke_entry(library_, entry, arguments)
    raise TypeError("unknown bridge method %r" % method)


def serve(domain):
    """Answer newline-delimited requests until stdin closes.

    The package is imported once and the open handles stay in this process,
    which is what lets a handle opened by one tool call serve later calls.
    """
    library_ = library(domain)
    state = {
        "domain": domain,
        "library": library_,
        "module": sys.modules[DOMAINS[domain]["module"]],
        "handles": {},
        "counter": itertools.count(1),
    }
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            request = json.loads(line)
            if not isinstance(request, dict):
                raise TypeError("a bridge request must be a JSON object")
            response = {"ok": True, "value": handle_request(state, request)}
        except Exception as error:  # noqa: BLE001 - the status is the protocol
            status = getattr(error, "status", None)
            if status == 2:
                response = {"ok": True,
                            "value": {"ok": False, "status": 2, "refused": str(error)}}
            else:
                response = {"ok": False,
                            "status": status if status in (1, 5) else 1,
                            "error": "%s: %s" % (type(error).__name__, error)}
        try:
            sys.stdout.write(json.dumps(response, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except BrokenPipeError:
            return 0
    return 0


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
    serve_verb = verbs.add_parser("serve")
    serve_verb.add_argument("--domain", required=True, choices=sorted(DOMAINS))
    options = parser.parse_args(argv)
    try:
        if options.verb == "serve":
            return serve(options.domain)
        library_ = library(options.domain)
        if options.verb == "catalog":
            return emit(catalog(library_))
        return emit(invoke_entry(library_, library_.describe(options.id), arguments()))
    except Exception as error:  # noqa: BLE001 - the status is the protocol
        status = getattr(error, "status", None)
        if status == 2:
            # A refusal is a fact about the data, not a failed call; emit it
            # as a value the model can read and adjust.
            return emit({"ok": False, "status": 2, "refused": str(error)})
        sys.stderr.write("algorithm-catalog: %s: %s\n" % (type(error).__name__, error))
        return status if status in (1, 5) else 1


if __name__ == "__main__":
    raise SystemExit(main())
