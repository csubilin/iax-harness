#!/usr/bin/env python3
"""What the AlgorithmBridge tools actually do.

The TypeScript half of this plugin spawns this program and parses one JSON
object from its stdout.  Everything that needs a library -- the algorithm
catalog, the Mining port, a generated program -- happens here, on the Python
side of a process boundary, for the reason Import's importer is a child process
too: a generated program is code nobody in this repository wrote, and a crash
in it must cost the caller a failed tool call rather than the agent's session.

    bridge.py <verb> [--option value ...]

Every verb prints exactly one JSON object and exits 0 when it produced one.
A verb that could not run at all (no library, no such verb) exits 2 with the
reason on stderr, which the TypeScript half turns into a thrown tool error --
"could not be attempted" and "ran and failed" are different answers and the
tools' exit codes are what keeps them apart.
"""

from __future__ import annotations

import argparse
import ast
import contextlib
import ctypes
import difflib
import hashlib
import importlib
import json
import math
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
import zlib
from datetime import datetime
from pathlib import Path
from xml.etree import ElementTree

if os.name == "nt":
    from ctypes import wintypes

    class _JobBasicLimit(ctypes.Structure):
        _fields_ = [
            ("PerProcessUserTimeLimit", ctypes.c_int64),
            ("PerJobUserTimeLimit", ctypes.c_int64),
            ("LimitFlags", wintypes.DWORD),
            ("MinimumWorkingSetSize", ctypes.c_size_t),
            ("MaximumWorkingSetSize", ctypes.c_size_t),
            ("ActiveProcessLimit", wintypes.DWORD),
            ("Affinity", ctypes.c_size_t),
            ("PriorityClass", wintypes.DWORD),
            ("SchedulingClass", wintypes.DWORD),
        ]

    class _JobIoCounters(ctypes.Structure):
        _fields_ = [(name, ctypes.c_uint64) for name in (
            "ReadOperationCount", "WriteOperationCount", "OtherOperationCount",
            "ReadTransferCount", "WriteTransferCount", "OtherTransferCount")]

    class _JobExtendedLimit(ctypes.Structure):
        _fields_ = [
            ("BasicLimitInformation", _JobBasicLimit),
            ("IoInfo", _JobIoCounters),
            ("ProcessMemoryLimit", ctypes.c_size_t),
            ("JobMemoryLimit", ctypes.c_size_t),
            ("PeakProcessMemoryUsed", ctypes.c_size_t),
            ("PeakJobMemoryUsed", ctypes.c_size_t),
        ]

    class _WindowsJob:
        """Own a spawned program and all of its descendants until bridge exit."""

        def __init__(self, process):
            kernel = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
            kernel.CreateJobObjectW.restype = wintypes.HANDLE
            kernel.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int,
                                                       ctypes.c_void_p, wintypes.DWORD]
            kernel.SetInformationJobObject.restype = wintypes.BOOL
            kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
            kernel.AssignProcessToJobObject.restype = wintypes.BOOL
            kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
            kernel.TerminateJobObject.restype = wintypes.BOOL
            kernel.CloseHandle.argtypes = [wintypes.HANDLE]
            kernel.CloseHandle.restype = wintypes.BOOL
            self.kernel = kernel
            self.handle = kernel.CreateJobObjectW(None, None)
            if not self.handle:
                raise ctypes.WinError(ctypes.get_last_error())
            try:
                limits = _JobExtendedLimit()
                limits.BasicLimitInformation.LimitFlags = 0x2000  # KILL_ON_JOB_CLOSE
                if not kernel.SetInformationJobObject(self.handle, 9, ctypes.byref(limits),
                                                      ctypes.sizeof(limits)):
                    raise ctypes.WinError(ctypes.get_last_error())
                if not kernel.AssignProcessToJobObject(self.handle, process._handle):
                    raise ctypes.WinError(ctypes.get_last_error())
            except BaseException:
                self.close()
                raise

        def terminate(self):
            if self.handle and not self.kernel.TerminateJobObject(self.handle, 1):
                raise ctypes.WinError(ctypes.get_last_error())

        def close(self):
            if self.handle:
                self.kernel.CloseHandle(self.handle)
                self.handle = None

# Prefer the deployment's IAX root; a checkout uses its generated native package.
PACKAGE_ROOT = Path(__file__).resolve().parents[1]

def _platform_root():
    configured = os.environ.get("IAX_PLATFORM_ROOT")
    if configured:
        return Path(configured).resolve()
    for parent in Path(__file__).resolve().parents:
        if (parent / "IAX" / "IAM" / "Algorithms").is_dir():
            return parent / "IAX"
        if (parent / "IAX" / "IAM" / "Host" / "Python").is_dir():
            return parent
    # Development default: the two checkouts are siblings.
    return Path(__file__).resolve().parents[6] / "IAX"

ROOT = _platform_root().resolve()
os.environ.setdefault("IAX_PLATFORM_ROOT", str(ROOT))
_configured_package = os.environ.get("IAM_PYTHON_PACKAGE_DIR")
_platform = {"win32": "win-native", "linux": "linux-native", "darwin": "macos-native"}.get(sys.platform)
ALGORITHMS_PYTHON = (Path(_configured_package).resolve() if _configured_package else
                     ROOT / "build" / "CMakePlatforms" / (_platform or "unsupported") / "IAX/IAM/Host/Python")
if _configured_package and not (ALGORITHMS_PYTHON / "iam_algorithms/__init__.py").is_file():
    raise RuntimeError("IAM_PYTHON_PACKAGE_DIR must name a generated IAM package; build IamAlgorithmsPython or stage_iam_python")
IAM_PYTHON = ROOT / "IAX" / "IAM" / "Host" / "Python"
SHARED_PYTHON = ROOT / "IAX" / "Host" / "Python"
VENDOR_PYTHON = PACKAGE_ROOT / "python" / "vendor"
# This ordered list is the import contract for both the bridge and the programs
# it starts. Generated build output wins in a checkout; deployments use vendor.
PYTHON_PACKAGE_PATHS = tuple(directory for directory in
                             (ALGORITHMS_PYTHON, SHARED_PYTHON, IAM_PYTHON, VENDOR_PYTHON)
                             if directory.is_dir())
# SAME RULE AS THE PYTHON PACKAGES BELOW: the checkout wins when it is there,
# and the packaged copy answers when it is not.  The first version preferred the
# copy whenever one existed, which meant an edit to a workflow's manifest was
# invisible to `iam_workflow_list` until the next build -- measured, by editing
# a workflow in the checkout and watching the catalog go on describing the old
# one.  A deployed package has no checkout, so this degrades to the copy.
# The checkout root also holds the example fixture under `Examples/`; one level
# deeper is outside `workflow_catalog`'s `*/manifest.json`, so a fresh install
# lists no platform capability.
_CHECKOUT_WORKFLOWS = ROOT / "IAX" / "IAM" / "plugin" / "Workflows"
_PACKAGED_WORKFLOWS = PACKAGE_ROOT / "workflows"
WORKFLOWS = _CHECKOUT_WORKFLOWS if _CHECKOUT_WORKFLOWS.is_dir() else _PACKAGED_WORKFLOWS

# Move these paths to the front even if PYTHONPATH already supplied them in a
# different order. The child receives the same order in child_environment().
for directory in reversed(PYTHON_PACKAGE_PATHS):
    path = str(directory)
    if path in sys.path:
        sys.path.remove(path)
    sys.path.insert(0, path)

for variable, names in (
        ("IAM_C_LIBRARY", ("IamC.dll", "libIamC.so")),
        # The shared .iaxp drafting binding (IAX/Host/Python/iax).  It is a
        # separate library from IamC for the reason its header states: writing
        # a drawing needs the Drawing/Plot closure, which the data binding
        # deliberately does not carry.
        ("IAX_DRAFT_C_LIBRARY", ("IAXDrawingDraft.dll", "libIAXDrawingDraft.so", "libIAXDrawingDraft.dylib")),
        ("IAM_DRAFT_C_LIBRARY", ("IAXDrawingDraft.dll", "libIAXDrawingDraft.so", "libIAXDrawingDraft.dylib"))):
    if variable in os.environ:
        continue
    for platform in ("win-native", "win", "linux-native", "linux", "macos-native", "macos"):
        for leaf in ("exe", "bin"):
            for name in names:
                candidate = ROOT / "build" / leaf / platform / name
                if candidate.is_file():
                    os.environ[variable] = str(candidate)
                    break
            if variable in os.environ:
                break
        if variable in os.environ:
            break

# How much of a generated program's output is kept, per stream.  Bounded for the
# reason Import bounds a vendor reader's: the producer is not this process's to
# trust with the heap, and a runaway print loop would otherwise become the tool
# result.
OUTPUT_LIMIT_BYTES = 256 * 1024
MAX_CAPTURE_BYTES = 1024 * 1024

# WHAT A RUN LEFT BEHIND.  Before these constants, `run.json` recorded fifteen
# fields and not one of them said which files the run produced: a `.iax/runs/`
# directory full of records and a workspace full of results recognised each
# other only by their timestamps, which is to say not at all.  A content hash
# is what makes "this result came from that run" answerable.
#
# The hash is bounded because a run may legitimately write a 200 MB model, and
# hashing it a second time to record that it happened would turn a fast run into
# a slow one.  Over 64 MiB the entry keeps its size and mtime, says in `note`
# why it has no hash, and the record remains honest about what it does not know.
ARTIFACT_HASH_LIMIT = 64 * 1024 * 1024
# A run that writes 200 files has said something; a run that writes 20,000 has
# written a cache, and the record is not the place to be exhaustive.  Truncation
# is counted rather than silent -- see `artifacts_truncated`.
ARTIFACT_LIMIT = 200
# Directories that are a mechanism rather than a product.  `.iax/runs` would
# make the record list its own directory; `.iax/workflows` is the user's code,
# not the run's output; `.git`, `node_modules`, `build` and `__pycache__` are
# either huge or machine-generated.  The rule is by directory NAME anywhere in
# the tree, except the two `.iax` paths, which are anchored to the workspace.
ARTIFACT_SKIP_ROOTS = (".iax/runs", ".iax/workflows")
ARTIFACT_SKIP_DIRECTORIES = (".git", "node_modules", "build", "__pycache__")


def pin_utf8():
    """Write UTF-8 and nothing else, whatever the caller's console says.

    A wire protocol whose encoding is the caller's locale is not a wire
    protocol.  Measured 2026-10-12, and this is the whole reason the function
    exists: on a machine whose console code page is 936, the harness ran

        python bridge.py mine-describe --project ... 1> _mine.json

    and the file came out in GBK, so the next program to read it as JSON got
    `UnicodeDecodeError: 'utf-8' codec can't decode byte 0xb5 in position 301`.
    The same command on a UTF-8 console wrote UTF-8.  Nothing about the request
    differed; only the caller's locale did, and a caller cannot be expected to
    know that its locale is part of this program's contract.

    `reconfigure` rather than a new writer so that the file object's buffering,
    its line discipline and any redirection already in place are kept.
    """
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="strict")
        except (AttributeError, ValueError, OSError):
            # A stream that cannot be reconfigured (already detached, or not a
            # TextIOWrapper) is left alone: writing through it is still better
            # than refusing to answer.
            pass


def emit(document):
    json.dump(document, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")
    return 0


def fail(message):
    sys.stderr.write("algorithm-bridge: %s\n" % message)
    return 2


# --------------------------------------------------------------------------
# The retrieval surface.
# --------------------------------------------------------------------------

def library():
    """The IAM algorithm library, or a refusal that names what is missing."""
    try:
        import iam_algorithms
    except ImportError as error:
        raise RuntimeError("iam_algorithms is not importable from %s: %s"
                           % (", ".join(map(str, PYTHON_PACKAGE_PATHS)), error)) from error
    return iam_algorithms.Library()


def catalog_index(library_):
    """The built-in catalog keyed by id, built from the public `algorithms` list.

    The binding's `_by_id` is private; reading it here made this bridge depend on
    an implementation detail that a packaging or naming change could remove.
    """
    return {entry["id"]: entry for entry in library_.algorithms
            if isinstance(entry, dict) and isinstance(entry.get("id"), str)}


LOCK_TIMEOUT_SECONDS = 60.0
LOCK_STALE_SECONDS = 3600.0


def _lock_started(lock):
    """When the lock was taken, for stale detection; None when unreadable."""
    try:
        owner = json.loads((lock / "owner.json").read_text(encoding="utf-8"))
        started = owner.get("started") if isinstance(owner, dict) else None
        if isinstance(started, (int, float)):
            return float(started)
    except (OSError, ValueError):
        pass
    try:
        return lock.stat().st_mtime
    except OSError:
        return None


@contextlib.contextmanager
def workspace_lock(workspace, purpose, timeout=LOCK_TIMEOUT_SECONDS):
    """One capability transaction at a time in a workspace.

    The lock is a directory created with `mkdir`, which is atomic on the same
    filesystem for both Python and the publisher's Node process.  The owner file
    is diagnostic: a live owner is never asked to leave, and a lock older than
    `LOCK_STALE_SECONDS` is assumed to belong to a process that died.  The
    timeout is short because freeze is a small write and publish is a copy;
    waiting forever would hide the conflict.
    """
    root = Path(workspace).resolve()
    locks = (root / ".iax" / "locks").resolve()
    if not locks.is_relative_to(root):
        raise RuntimeError("the lock directory escapes the workspace")
    try:
        locks.mkdir(parents=True, exist_ok=True)
    except OSError as error:
        raise RuntimeError("could not create the workspace lock directory: %s" % error) from error
    lock = locks / "workspace.lock"
    deadline = time.monotonic() + timeout
    while True:
        try:
            lock.mkdir()
            break
        except FileExistsError:
            started = _lock_started(lock)
            if started is not None and time.time() - started > LOCK_STALE_SECONDS:
                shutil.rmtree(lock, ignore_errors=True)
                continue
            if time.monotonic() >= deadline:
                raise RuntimeError(
                    "another capability operation is running in this workspace (lock: %s); "
                    "wait for it or remove the lock if no other session is active" % lock)
            time.sleep(0.1)
        except OSError as error:
            raise RuntimeError("could not take the workspace lock: %s" % error) from error
    try:
        try:
            (lock / "owner.json").write_text(json.dumps({
                "pid": os.getpid(), "purpose": purpose, "started": time.time(),
            }), encoding="utf-8")
        except OSError:
            pass
        yield
    finally:
        shutil.rmtree(lock, ignore_errors=True)


def algorithm_environment():
    """The catalog version, ABI and provider libraries this process loaded.

    Read from the library rather than from the environment, because the
    environment says what was asked for and the library says what was there: a
    path that did not load is the difference between a result that is
    reproducible elsewhere and one that is not.

    A MALFORMED OVERRIDE IS RECORDED, NOT RAISED.  `record_run` treats its own
    failures as a note beside a finished run; an invalid
    `IAM_ALGORITHM_USER_IMPLEMENTATIONS` must not turn a successful program into
    a failed tool call.  The three version fields are the ones the result and
    lock are audited against; `catalog_version` stays for the older readers.
    """
    try:
        catalog = library()
    except Exception as error:           # noqa: BLE001 - a record is not worth failing a run
        return {"catalog": None, "algorithm": None, "abi": None,
                "catalog_version": None, "providers": [],
                "user_implementations": {}, "versions_error": str(error)}

    versions = {
        "catalog": getattr(catalog, "catalog_version", None),
        "algorithm": getattr(catalog, "algorithm_version", None),
        "abi": getattr(catalog, "abi_version", None),
    }
    versions["catalog_version"] = versions["catalog"]

    providers_error = None
    try:
        providers = list(catalog.provider_names())
    except Exception as error:           # noqa: BLE001 - the versions still matter
        providers = []
        providers_error = str(error)

    selected_error = None
    raw = os.environ.get("IAM_ALGORITHM_USER_IMPLEMENTATIONS", "")
    selected = {}
    for row in raw.split(";"):
        if not row.strip():
            continue
        identifier, equals, target = row.partition("=")
        provider, slash, implementation = target.partition("/")
        if not equals or not slash:
            selected_error = ("IAM_ALGORITHM_USER_IMPLEMENTATIONS must be "
                              "id=provider/implementation;...")
            selected = {}
            break
        selected[identifier] = "%s/%s" % (provider, implementation)

    result = {**versions, "providers": providers, "user_implementations": selected}
    if providers_error is not None:
        result["providers_error"] = providers_error
    if selected_error is not None:
        result["user_implementations_error"] = selected_error
    return result


def workspace_algorithms(workspace):
    """The valid user algorithms and the entries that could not be read.

    ONE BAD MANIFEST IS NOT THE WHOLE DIRECTORY.  A user algorithm is data the
    user edits; a typo in one `manifest.json` must not make every other
    workspace algorithm undiscoverable.  The invalid entries travel beside the
    valid ones so the caller can name the file that needs attention.
    """
    if not workspace:
        return [], []
    root = Path(workspace).resolve()
    directory = (root / ".iax" / "algorithms").resolve()
    if not directory.is_relative_to(root):
        raise RuntimeError("the algorithm directory escapes the workspace")
    found, errors = [], []
    for path in sorted(directory.glob("*/manifest.json")):
        try:
            folder = path.parent.resolve()
            code = folder / "algorithm.py"
            if (not folder.is_relative_to(directory) or not path.resolve().is_relative_to(folder)
                    or not code.is_file() or not code.resolve().is_relative_to(folder)):
                errors.append({"path": str(path), "error": "no local algorithm.py"})
                continue
            manifest = json.loads(path.read_text(encoding="utf-8"))
            if not isinstance(manifest, dict):
                raise RuntimeError("manifest is not a JSON object")
            identifier = manifest.get("id")
            if not isinstance(identifier, str) or not re.fullmatch(r"[\w][\w.-]{0,119}", identifier):
                raise RuntimeError("invalid user algorithm id")
            if not isinstance(manifest.get("operation"), str) or not manifest["operation"]:
                raise RuntimeError("user algorithm %s needs an operation" % identifier)
            if not isinstance(manifest.get("title"), str) or not manifest["title"]:
                raise RuntimeError("user algorithm %s needs a title" % identifier)
            if not isinstance(manifest.get("inputs"), list) or any(
                    not isinstance(item, dict) or not isinstance(item.get("name"), str)
                    for item in manifest["inputs"]):
                raise RuntimeError("user algorithm %s needs named inputs" % identifier)
            if not isinstance(manifest.get("result_schema"), dict):
                raise RuntimeError("user algorithm %s needs a JSON result_schema" % identifier)
            found.append({**manifest, "id": identifier, "backend": "workspace",
                          "algorithm_source": "workspace", "directory": str(folder), "entry": "algorithm.py",
                          "source_sha256": hashlib.sha256(code.read_bytes()).hexdigest()})
        except (OSError, ValueError, RuntimeError) as error:
            errors.append({"path": str(path), "error": str(error)})
    seen = set()
    valid = []
    for entry in found:
        if entry["id"] in seen:
            errors.append({"path": entry["directory"],
                           "error": "duplicate user algorithm id %r" % entry["id"]})
            continue
        seen.add(entry["id"])
        valid.append(entry)
    return valid, errors


def _remove_builtin_collisions(native, entries, errors):
    """A user algorithm may not shadow a built-in id; drop it with a reason.

    The built-in wins because its id is what existing programs address.  The
    collision is reported beside the remaining workspace algorithms instead of
    failing the whole search, describe or run.
    """
    collisions = {entry["id"] for entry in native.algorithms} & {entry["id"] for entry in entries}
    if not collisions:
        return entries
    kept = []
    for entry in entries:
        if entry["id"] in collisions:
            errors.append({"path": entry.get("directory"),
                           "error": "id collides with built-in %r" % entry["id"]})
        else:
            kept.append(entry)
    return kept


# How long a search result's one-line brief may be, in characters.
#
# 160 is measured rather than chosen: across the 132 built-in entries the first
# sentence runs to 86 characters at the median and 208 at the longest, so this
# bounds the worst case without cutting the ordinary one.
BRIEF_LIMIT = 160


def summary_brief(summary):
    """One line of a catalog summary, for a search result.

    WHY A SEARCH RESULT CARRIES PROSE WHEN THE REST OF IT IS DELIBERATELY BARE.
    An entry identified by `geometry.boolean.difference` and the title "Mesh
    boolean difference" says what the algorithm is called and not what it does,
    so the answer to "is there anything here for this problem" comes back thin.
    A thin answer is one a model goes elsewhere to check -- and somewhere else is
    the repository's C++, which is the wrong place twice over: it describes the
    availability of some build rather than of this session, and it is not
    something a session can call. With the brief, a search that returns nothing
    for a problem IS the catalog's answer that it has nothing, which is the
    conclusion the model was after.

    The FIRST SENTENCE, not a fixed number of characters: the declarations are
    written to answer in their opening sentence, and a character cut lands
    mid-clause on exactly the entries that took the trouble to explain
    themselves. `BRIEF_LIMIT` is the backstop for the few that do not stop.
    """
    if not isinstance(summary, str):
        return None
    text = summary.strip()
    if not text:
        return None
    # A sentence ends at `.`, `!` or `?` followed by whitespace and something
    # that opens a new one. Decimals ("1.5 m") and lower-case abbreviations
    # ("e.g. this") do not match, which is what keeps them inside their sentence.
    # The match is the whitespace run, so it STARTS just past the sentence's own
    # full stop -- which is where the slice ends. Taking one more character would
    # keep the separating space and make every brief end in whitespace.
    end = re.search(r"(?<=[.!?])\s+(?=[A-Z(])", text)
    if end:
        text = text[:end.start()]
    if len(text) > BRIEF_LIMIT:
        cut = text.rfind(" ", 0, BRIEF_LIMIT)
        text = text[:cut if cut > 0 else BRIEF_LIMIT].rstrip() + "…"
    return text


def _entry_matches(entry, query):
    """Whether an entry carries every word of `query`.

    The same rule `Library.discover` applies to built-ins, repeated here for
    workspace entries so one search does not answer two different questions.
    """
    tokens = (query or "").casefold().split()
    text = json.dumps(entry, ensure_ascii=False).casefold()
    return all(token in text for token in tokens)


# The `operation` value that asks for the whole catalog instead of one family.
WHOLE_CATALOG = "*"


def _operation_index(native, user_entries, options):
    """The catalog as a table of contents: one row per operation family.

    WHY THIS IS THE EMPTY-QUERY ANSWER.  Listing every entry costs about 100 KB
    -- roughly twenty-five thousand tokens -- to answer a question a caller
    usually has not asked yet: "what is in here".  The index is about fourteen
    kilobytes, names every family once with its entry count and backends, and
    turns the next call into `operation: "<family>"`.  The whole list stays
    reachable with
    `operation: "*"`, because a caller that really does want it should not have
    to make a hundred calls to assemble it.
    """
    entries = [entry for entry in native.algorithms
               if not options.backend or entry["backend"] == options.backend]
    for entry in user_entries:
        if options.backend and options.backend != "workspace":
            continue
        entries.append(entry)
    families = {}
    for entry in entries:
        operation = entry.get("operation", "")
        row = families.get(operation)
        if row is None:
            row = families[operation] = {"operation": operation,
                                         "entry_count": 0, "backends": []}
        row["entry_count"] += 1
        if entry["backend"] not in row["backends"]:
            row["backends"].append(entry["backend"])
    rows = [families[operation] for operation in sorted(families)]
    return {"query": options.query, "backend": options.backend,
            "operations": rows, "operation_count": len(rows),
            "entry_count": len(entries),
            "hint": "Pass operation=<family> to list one family's entries; "
                    "operation=\"*\" returns every entry."}


def verb_search(options):
    """Short entries grouped by operation family.

    Grouped and short, because the model's first question is "what can this
    platform do about booleans", not "show me the third variant's preconditions".
    A full contract is one `describe` away, and paying for sixteen of them to
    answer a question about one family is how a tool result becomes a context
    problem.

    An empty query with no operation is the table of contents rather than the
    catalog: one row per family, which is the cheap way to ask what exists.
    """
    native = library()
    user_entries, user_errors = workspace_algorithms(options.workspace)
    user_entries = _remove_builtin_collisions(native, user_entries, user_errors)
    query = options.query or ""
    operation = (options.operation or "").strip()
    if not query and not operation:
        index = _operation_index(native, user_entries, options)
        if user_errors:
            index["workspace_errors"] = user_errors
        return index
    entries = native.discover(query or None, backend=options.backend)
    if operation and operation != WHOLE_CATALOG:
        entries = [entry for entry in entries
                   if entry.get("operation", "").casefold() == operation.casefold()]
    for entry in user_entries:
        if options.backend and options.backend != "workspace":
            continue
        if (operation and operation != WHOLE_CATALOG
                and entry.get("operation", "").casefold() != operation.casefold()):
            continue
        if query and not _entry_matches(entry, query):
            continue
        entries.append(entry)
    families = {}
    for entry in entries:
        families.setdefault(entry["operation"], []).append({
            "id": entry["id"], "backend": entry["backend"],
            "variant": entry.get("variant"), "title": entry.get("title"),
            "brief": summary_brief(entry.get("summary")),
            # The one-line Chinese phrase every declaration carries.  It is
            # what a Chinese query matched, so returning it turns a hit into
            # something the caller can confirm without opening the contract.
            "route": entry.get("route"),
            # The selection claim is one word per field, and it belongs where
            # the choice is made rather than one describe call per candidate.
            # "unknown" is a stated fact: nobody has established it.
            "select": entry.get("select"),
            "python_return": entry.get("python_return"),
            "call_kind": ("workspace" if entry.get("algorithm_source") == "workspace"
                          else entry["call_kind"]),
            # Some invoke entries retain a direct compatibility alias. Search
            # advertises the primary call_kind route only; exposing the alias
            # here gives generated callers two conflicting entry points.
            "python_direct": (entry.get("python_direct")
                              if entry.get("call_kind") == "direct" else None),
            # One harness tool runs both kinds: a built-in in-process, a
            # workspace algorithm in the configured runner.  A built-in that
            # cannot take or return JSON is composed in iam_program_run; a
            # native return already refuses with that tool named.
            "execution": "iam_algorithm_run",
            "algorithm_source": entry.get("algorithm_source", "builtin"),
        })
    # A QUERY'S ORDER IS ITS ANSWER.  `discover` ranks entries by where the
    # words hit, so with a query the families are emitted in that order and the
    # best family is first.  An empty query is browsing rather than searching,
    # and keeps the stable alphabetical order a caller can navigate.
    ordered = list(families.items()) if options.query else sorted(families.items())
    result = {"query": options.query, "backend": options.backend,
              "operation": operation or None,
              "families": [{"operation": family, "entries": variants}
                           for family, variants in ordered],
              "entry_count": len(entries)}
    if operation and operation != WHOLE_CATALOG and not entries and not query:
        result["hint"] = ("No operation family by that name; omit operation to get "
                          "the family index.")
    if user_errors:
        result["workspace_errors"] = user_errors
    return result


CORPUS_SCHEMA = "iax.model-corpus/1"
CORPUS_TEXT_MAX = 500
CORPUS_ITEMS_MAX = 50
CORPUS_METRICS_DEPTH = 4
CORPUS_METRICS_KEYS = 32


def _corpus_path(value, path):
    """Resolve a dotted field path (with optional list indexes) inside a value."""
    if not isinstance(path, str) or not path:
        return None
    current = value
    for segment in path.split("."):
        if isinstance(current, dict):
            if segment not in current:
                return None
            current = current[segment]
        elif isinstance(current, list) and segment.isdigit():
            index = int(segment)
            if index >= len(current):
                return None
            current = current[index]
        else:
            return None
    return current


def _corpus_text(value, state, limit=CORPUS_TEXT_MAX):
    if len(value) > limit:
        state["truncated"] = True
        return value[:limit]
    return value


def _corpus_value(value, depth, state):
    """Bounded scalar digest: arrays become {length}, deep objects are clipped."""
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return _corpus_text(value, state)
    if isinstance(value, list):
        state["truncated"] = True
        return {"length": len(value)}
    if isinstance(value, dict):
        if depth >= CORPUS_METRICS_DEPTH:
            state["truncated"] = True
            return "[object]"
        result = {}
        items = list(value.items())
        for key, item in items[:CORPUS_METRICS_KEYS]:
            if not isinstance(key, str) or not key or len(key) > 80:
                continue
            result[key[:80]] = _corpus_value(item, depth + 1, state)
        if len(items) > CORPUS_METRICS_KEYS:
            state["truncated"] = True
        return result
    return None


# Derived counts have a fixed meaning across algorithms, capabilities and programs.
# Values, labels and diagnostics require a tool-specific projection.
CORPUS_COUNT_FIELDS = frozenset({
    "checked_count", "failed_count", "feature_count", "passed_count", "row_count", "total_count",
    "triangle_count", "vertex_count", "warning_count",
})


def project_corpus(source, spec, kind, identifier, version=None):
    """Project designated counts and aggregate list lengths into the model corpus."""
    source_obj = source if isinstance(source, dict) else {}
    spec_obj = spec if isinstance(spec, dict) else {}
    metrics_source = _corpus_path(source_obj, spec_obj.get("metrics")) if spec_obj else source_obj
    metrics = {
        key: value for key, value in (metrics_source.items() if isinstance(metrics_source, dict) else [])
        if key in CORPUS_COUNT_FIELDS and type(value) is int and 0 <= value <= 1_000_000_000
    }
    for field, counter in (("findings", "finding_count"), ("warnings", "warning_count"), ("artifacts", "artifact_count")):
        default = source_obj.get(field)
        if field == "findings" and default is None:
            default = source_obj.get("verdicts")
        items = _corpus_path(source_obj, spec_obj.get(field)) if spec_obj else default
        if isinstance(items, list):
            metrics[counter] = len(items)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": kind, "id": str(identifier)[:200],
                   **({"version": str(version)[:80]} if isinstance(version, str) and version else {})},
        "summary": "The local operation completed. See its local results for details.",
    }
    if metrics:
        corpus["metrics"] = metrics
    return corpus


def mine_describe_corpus(document):
    """Project a mine description into the model corpus: names, columns, counts only."""
    state = {"truncated": False}
    features = document.get("features") if isinstance(document.get("features"), list) else []
    findings = []
    for item in features[:CORPUS_ITEMS_MAX]:
        if not isinstance(item, dict):
            continue
        item_id = item.get("id")
        line = "%s (id %s)" % (item.get("name") or "?", "?" if item_id is None else item_id)
        surface = item.get("surface")
        if isinstance(surface, dict):
            line += " [mesh: %s vertices, %s triangles]" % (surface.get("vertices"), surface.get("triangles"))
        findings.append(_corpus_text(line, state))
    if len(features) > CORPUS_ITEMS_MAX:
        state["truncated"] = True
    models = document.get("block_models") if isinstance(document.get("block_models"), list) else []
    for model in models:
        if not isinstance(model, dict):
            continue
        model_id = model.get("id") or "?"
        for column in model.get("columns") if isinstance(model.get("columns"), list) else []:
            if len(findings) >= CORPUS_ITEMS_MAX:
                state["truncated"] = True
                break
            if not isinstance(column, dict):
                continue
            line = "%s: field %s (%s, unit %s, numeric=%s, values=%s)" % (
                model_id, column.get("field_name") or column.get("field_id") or "?",
                column.get("value_type") or "?", column.get("field_unit") or "?",
                column.get("numeric"), column.get("values"))
            findings.append(_corpus_text(line, state))
    metrics = {}
    for key in ("feature_count", "offset", "next_offset"):
        if isinstance(document.get(key), (int, float)) and not isinstance(document.get(key), bool):
            metrics[key] = document.get(key)
    counts = document.get("counts")
    if isinstance(counts, dict):
        digest = _corpus_value(counts, 0, state)
        if isinstance(digest, dict) and digest:
            metrics["counts"] = digest
    if models:
        metrics["block_model_count"] = len(models)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_mine_describe"},
        "summary": "Mining project has %s feature(s) and %s block model(s); page offset %s." % (
            document.get("feature_count"), len(models), document.get("offset")),
    }
    if metrics:
        corpus["metrics"] = metrics
    if findings:
        corpus["findings"] = findings
    if state["truncated"]:
        corpus["truncated"] = True
    return corpus


def program_run_corpus(outcome):
    """Project one generated-program outcome into the model corpus."""
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "program", "id": "iam_program_run"},
    }
    if outcome.get("ok") is True:
        stdout = outcome.get("stdout") if isinstance(outcome.get("stdout"), str) else ""
        try:
            parsed = json.loads(stdout)
        except (TypeError, ValueError):
            parsed = None
        if parsed is not None:
            return project_corpus(parsed, None, "program", "iam_program_run")
        corpus["summary"] = "Program completed locally. Print one JSON object to return structured metrics and findings."
        corpus["warnings"] = ["The program did not print a structured summary."]
        return corpus
    corpus["summary"] = "Program failed with exit code %s." % (outcome.get("exit_code"),)
    metrics = {}
    exit_code = outcome.get("exit_code")
    if isinstance(exit_code, (int, float)) and not isinstance(exit_code, bool):
        metrics["exit_code"] = exit_code
    if outcome.get("timeout") is True:
        metrics["timeout"] = True
    if metrics:
        corpus["metrics"] = metrics
    stderr = outcome.get("stderr") if isinstance(outcome.get("stderr"), str) else ""
    if stderr.strip():
        corpus["warnings"] = ["The program reported a diagnostic. Check the local run record if available."]
    return corpus


# --------------------------------------------------------------------------
# Project analysis: object queries, local measurements and result drill-down.
# --------------------------------------------------------------------------

LOCAL_RESULT_SCHEMA = "iax.local-result/1"
LOCAL_RESULT_ID = re.compile(r"^[0-9a-f]{16}$")
RESULT_RECORDS_MAX = 5000
PROFILE_MAX_VALUES = 2_000_000
MEASURE_MAX_POINTS = 250_000
MEASURE_MAX_SEGMENTS = 250_000
MEASURE_MAX_TRIANGLES = 250_000
SURFACE_DIFF_MAX_TRIANGLES = 200_000
PROJECT_KINDS = (
    "feature", "surface", "grid_surface", "polyline_3d", "line_set",
    "point_set", "network", "block_model", "cross_section", "composite",
)


def _open_project(project):
    import iam
    return iam.open(project)


def _kind_type(iam, kind):
    a = iam._abi
    return {
        "feature": a.ELEMENT_FEATURE,
        "surface": a.ELEMENT_SURFACE,
        "grid_surface": a.ELEMENT_GRID_SURFACE,
        "polyline_3d": a.ELEMENT_POLYLINE_3D,
        "line_set": a.ELEMENT_LINE_SET,
        "point_set": a.ELEMENT_POINT_SET,
        "network": a.ELEMENT_NETWORK,
        "block_model": a.ELEMENT_BLOCK_MODEL,
        "cross_section": a.ELEMENT_CROSS_SECTION,
        "composite": a.ELEMENT_COMPOSITE,
    }[kind]


def _copydict(value):
    return dict(value) if isinstance(value, dict) else {}


def _clip(value, limit):
    text = value if isinstance(value, str) else str(value)
    return text if len(text) <= limit else text[:limit]


def _clean_scalar(value, depth=0):
    if value is None:
        return None
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        if isinstance(value, float) and not math.isfinite(value):
            return None
        return value
    if isinstance(value, str):
        return _clip(value, 500)
    if isinstance(value, dict) and depth < 4:
        out = {}
        for key, item in list(value.items())[:32]:
            if isinstance(key, str) and 0 < len(key) <= 80:
                cleaned = _clean_scalar(item, depth + 1)
                if cleaned is not None or item is None:
                    out[key[:80]] = cleaned
        return out
    return None


def _project_envelope(port, iam, algorithm, parameters=None, coverage=None, quality=None, units=None):
    envelope = {"algorithm": algorithm}
    for key, value in (("parameters", parameters), ("coverage", coverage),
                       ("quality", quality), ("units", units)):
        if not isinstance(value, dict):
            continue
        cleaned = _clean_scalar(value)
        if isinstance(cleaned, dict) and cleaned:
            envelope[key] = cleaned
    try:
        frame = port.coordinate_frame
        if isinstance(frame, str) and frame:
            envelope["coordinate_frame"] = _clip(frame, 200)
    except Exception:
        pass
    try:
        revision = port.revision
        if isinstance(revision, bool):
            pass
        elif isinstance(revision, (int, float)):
            if isinstance(revision, float) and revision.is_integer():
                revision = int(revision)
            if isinstance(revision, (int, float)) and math.isfinite(revision):
                envelope["project_revision"] = revision
        elif isinstance(revision, str) and revision:
            envelope["project_revision"] = _clip(revision, 80)
    except Exception:
        pass
    crs = {}
    try:
        info = port.coordinate_frame_info()
        epsg = getattr(info, "epsg", None)
        if isinstance(epsg, int) and not isinstance(epsg, bool) and epsg > 0:
            crs["epsg"] = epsg
        located = getattr(info, "located", None)
        if located is not None:
            crs["located"] = bool(located)
        scale = getattr(info, "metres_per_unit", None)
        if isinstance(scale, (int, float)) and not isinstance(scale, bool) and math.isfinite(scale) and scale > 0:
            crs["metres_per_unit"] = float(scale)
    except Exception:
        pass
    try:
        datum = port.coordinate_frame_string(iam._abi.FRAME_VERTICAL_DATUM)
        if isinstance(datum, str) and datum and datum != "Unknown":
            crs["vertical_datum"] = _clip(datum, 80)
    except Exception:
        pass
    if crs:
        envelope["crs"] = crs
    return envelope


def _result_store_root(workspace):
    root = Path(workspace).resolve()
    results = (root / ".iax" / "results").resolve()
    if not results.is_relative_to(root):
        raise RuntimeError("the result directory escapes the workspace")
    return results


def _store_local_result(workspace, corpus, records=None):
    if not workspace:
        return None
    results = _result_store_root(workspace)
    results.mkdir(parents=True, exist_ok=True)
    result_id = None
    for _ in range(16):
        candidate = hashlib.sha256(
            os.urandom(16) + str(time.time_ns()).encode("ascii")).hexdigest()[:16]
        if not (results / (candidate + ".json")).exists():
            result_id = candidate
            break
    if result_id is None:
        raise RuntimeError("could not allocate a local result identifier")
    artifacts = corpus.get("artifacts")
    if not isinstance(artifacts, list):
        artifacts = []
    if len(artifacts) < CORPUS_ITEMS_MAX:
        artifacts.append({"id": result_id, "role": "result"})
    corpus["artifacts"] = artifacts
    context = corpus.get("context") if isinstance(corpus.get("context"), dict) else {}
    context["result_id"] = result_id
    corpus["context"] = context
    payload = {"schema": LOCAL_RESULT_SCHEMA, "id": result_id, "corpus": corpus}
    if records is not None:
        if len(records) > RESULT_RECORDS_MAX:
            payload["records_truncated"] = len(records) - RESULT_RECORDS_MAX
    if records is not None:
        payload["records"] = list(records[:RESULT_RECORDS_MAX])
    (results / (result_id + ".json")).write_text(
        json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return result_id


def _json_request(options):
    if not options.arguments:
        return {}, None
    try:
        value = json.loads(options.arguments)
    except (TypeError, ValueError) as error:
        return None, "arguments must be valid JSON: %s" % error
    if not isinstance(value, dict):
        return None, "arguments must be a JSON object"
    return value, None


def _number(value, name, *, integer=False, minimum=None, maximum=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("%s must be a number" % name)
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError("%s must be finite" % name)
    if integer and (isinstance(value, float) and not value.is_integer()):
        raise ValueError("%s must be an integer" % name)
    if integer:
        value = int(value)
    if minimum is not None and value < minimum:
        raise ValueError("%s must be at least %s" % (name, minimum))
    if maximum is not None and value > maximum:
        raise ValueError("%s must be at most %s" % (name, maximum))
    return value


def _xyz(value, default=(0.0, 0.0, 0.0)):
    if isinstance(value, dict):
        return (float(value.get("x", 0.0)), float(value.get("y", 0.0)),
                float(value.get("z", 0.0)))
    if isinstance(value, (list, tuple)) and len(value) >= 3:
        return (float(value[0]), float(value[1]), float(value[2]))
    return default


def _bounds_of_points(points):
    first = None
    minx = miny = minz = math.inf
    maxx = maxy = maxz = -math.inf
    for point in points:
        if not isinstance(point, (list, tuple)) or len(point) < 3:
            continue
        x, y, z = float(point[0]), float(point[1]), float(point[2])
        if not (math.isfinite(x) and math.isfinite(y) and math.isfinite(z)):
            continue
        first = True
        minx = min(minx, x); miny = min(miny, y); minz = min(minz, z)
        maxx = max(maxx, x); maxy = max(maxy, y); maxz = max(maxz, z)
    if first is None:
        return None
    return (minx, miny, minz, maxx, maxy, maxz)


def _merge_bounds(first, second):
    if first is None:
        return second
    if second is None:
        return first
    return (min(first[0], second[0]), min(first[1], second[1]),
            min(first[2], second[2]), max(first[3], second[3]),
            max(first[4], second[4]), max(first[5], second[5]))


def _point_bounds(point):
    x, y, z = float(point[0]), float(point[1]), float(point[2])
    return (x, y, z, x, y, z)


def _box_intersects(first, second):
    return not (first[3] < second[0] or second[3] < first[0]
                or first[4] < second[1] or second[4] < first[1]
                or first[5] < second[2] or second[5] < first[2])


def _box_sphere_intersects(box, center, radius):
    dx = max(box[0] - center[0], 0.0, center[0] - box[3])
    dy = max(box[1] - center[1], 0.0, center[1] - box[4])
    dz = max(box[2] - center[2], 0.0, center[2] - box[5])
    return dx * dx + dy * dy + dz * dz <= radius * radius


def _grid_geometry(resource, transform=None):
    origin = _xyz(resource.get("origin") if isinstance(resource, dict) else None)
    spacing_x = resource.get("spacing_x") if isinstance(resource, dict) else None
    spacing_y = resource.get("spacing_y") if isinstance(resource, dict) else None
    width = resource.get("width") if isinstance(resource, dict) else None
    height = resource.get("height") if isinstance(resource, dict) else None
    elevations = resource.get("elevations") if isinstance(resource, dict) else None
    try:
        spacing_x = float(spacing_x)
        spacing_y = float(spacing_y)
        width = int(width or 0)
        height = int(height or 0)
    except (TypeError, ValueError):
        return [], []
    if not (math.isfinite(spacing_x) and math.isfinite(spacing_y)
            and spacing_x > 0 and spacing_y > 0):
        return [], []
    rows = []
    if isinstance(elevations, list) and elevations and isinstance(elevations[0], (list, tuple)):
        rows = list(elevations)
        height = len(rows)
        width = len(rows[0]) if rows else 0
    elif isinstance(elevations, list) and width > 0 and height > 0 and len(elevations) >= width * height:
        row_count = height
        rows = [elevations[row * width:(row + 1) * width] for row in range(row_count)]
    if width < 2 or height < 2 or len(rows) != height or any(len(row) != width for row in rows):
        return [], []

    def usable(value):
        return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value))

    def point(row, column, value):
        local = (origin[0] + spacing_x * column, origin[1] + spacing_y * row,
                 origin[2] + float(value))
        return transform(local) if transform is not None else local

    points = []
    for row in range(height):
        for column in range(width):
            value = rows[row][column]
            if usable(value):
                points.append(point(row, column, value))
    triangles = []
    for row in range(height - 1):
        for column in range(width - 1):
            values = (rows[row][column], rows[row][column + 1],
                      rows[row + 1][column], rows[row + 1][column + 1])
            if not all(usable(value) for value in values):
                continue
            corner = point(row, column, values[0])
            right = point(row, column + 1, values[1])
            down = point(row + 1, column, values[2])
            diagonal = point(row + 1, column + 1, values[3])
            triangles.append((corner, right, diagonal))
            triangles.append((corner, diagonal, down))
    return points, triangles


class _ProjectView:
    def __init__(self, port, iam):
        self.port = port
        self.iam = iam
        self.a = iam._abi
        self._ids = {}
        self._names = {}
        self._metadata = None
        self._bounds = {}
        self._fields = None
        self._attr_fields = None
        self._geometry_sets = {}
        self._transform = None

    def raw_ids(self, type_const):
        key = ("raw", type_const)
        if key not in self._ids:
            try:
                self._ids[key] = list(self.port.ids(type_const))
            except Exception:
                self._ids[key] = []
        return self._ids[key]

    def ids(self, kind):
        key = ("kind", kind)
        if key not in self._ids:
            self._ids[key] = self.raw_ids(_kind_type(self.iam, kind))
        return self._ids[key]

    def names(self, kind):
        if kind not in self._names:
            try:
                values = self.port.element_strings(_kind_type(self.iam, kind))
            except Exception:
                values = []
            self._names[kind] = list(values)
        return self._names[kind]

    def metadata(self):
        if self._metadata is None:
            try:
                values = self.port.element_strings(self.a.ELEMENT_FEATURE, self.a.ELEMENT_METADATA)
            except Exception:
                values = []
            self._metadata = list(values)
        return self._metadata

    def fields(self):
        if self._fields is None:
            items = []
            for field_id in self.raw_ids(self.a.ELEMENT_FIELD):
                try:
                    field = self.port.field(field_id)
                except Exception:
                    continue
                if isinstance(field, dict):
                    items.append(field)
            self._fields = items
        return self._fields

    def attribute_columns(self):
        if self._attr_fields is None:
            rows = []
            for column_id in self.raw_ids(self.a.ELEMENT_ATTRIBUTE):
                try:
                    field_id = self.port.attribute_field_id(column_id)
                except Exception:
                    continue
                try:
                    element_id = self.port.attribute_element_id(column_id)
                except Exception:
                    element_id = ""
                try:
                    geometry_id = self.port.attribute_geometry_id(column_id)
                except Exception:
                    geometry_id = ""
                rows.append((column_id, field_id, element_id, geometry_id))
            self._attr_fields = rows
        return self._attr_fields

    def columns_for_fields(self, field_ids):
        return [(column_id, field_id) for column_id, field_id, _element_id, _geometry_id
                in self.attribute_columns() if field_id in field_ids]

    def column_values_by_element(self, field_ids, element_ids=None):
        values_by_element = {}
        for column_id, _field_id in self.columns_for_fields(field_ids):
            try:
                element_id = self.port.attribute_element_id(column_id)
                if element_ids is not None and element_id not in element_ids:
                    continue
                values = self.port.attribute_values(column_id)
            except Exception:
                continue
            if not isinstance(element_id, str) or not isinstance(values, (list, tuple)):
                continue
            values_by_element.setdefault(element_id, []).extend(values)
        return values_by_element

    def point_transform(self):
        if self._transform is None:
            transform = None
            try:
                info = self.port.coordinate_frame_info()
                scale = getattr(info, "metres_per_unit", 1.0)
                yaw = getattr(info, "yaw_degrees", 0.0)
                origin = getattr(info, "origin_metres", None)
                if isinstance(scale, bool) or not isinstance(scale, (int, float)) or not math.isfinite(scale) or scale <= 0:
                    scale = 1.0
                if isinstance(yaw, bool) or not isinstance(yaw, (int, float)) or not math.isfinite(yaw):
                    yaw = 0.0
                origin_values = None
                if origin is not None:
                    try:
                        origin_values = (float(origin[0]), float(origin[1]), float(origin[2]))
                    except (TypeError, ValueError, IndexError, KeyError):
                        origin_values = None
                if origin_values is not None and all(math.isfinite(value) for value in origin_values):
                    ox, oy, oz = origin_values
                    angle = math.radians(float(yaw))
                    cos_angle, sin_angle = math.cos(angle), math.sin(angle)

                    def transform(point):
                        x, y, z = point
                        return (ox + scale * (cos_angle * x - sin_angle * y),
                                oy + scale * (sin_angle * x + cos_angle * y),
                                oz + scale * z)
                    transform = transform
            except Exception:
                transform = None
            self._transform = transform
        return self._transform

    def resolve_geometry_id(self, geometry_id):
        for kind in ("surface", "grid_surface", "polyline_3d", "line_set",
                     "point_set", "network", "cross_section", "composite"):
            if kind not in self._geometry_sets:
                self._geometry_sets[kind] = set(self.ids(kind))
            if geometry_id in self._geometry_sets[kind]:
                return kind, geometry_id
        return None

    def name_of(self, kind, element_id):
        if kind == "feature":
            ids = self.ids("feature")
            try:
                index = ids.index(element_id)
                names = self.names("feature")
                if index < len(names):
                    return names[index]
            except ValueError:
                pass
        try:
            return self.port.element_name(element_id)
        except Exception:
            return ""

    def geometry_bounds(self, kind, geometry_id):
        key = (kind, geometry_id)
        if key in self._bounds:
            return self._bounds[key]
        value = self._compute_geometry_bounds(kind, geometry_id)
        self._bounds[key] = value
        return value

    def _paged_surface_vertices(self, geometry_id):
        points = []
        offset = 0
        while True:
            rows, total = self.port.surface_vertices_page(geometry_id, offset, 4096, True)
            if not rows:
                break
            points.extend(tuple(float(c) for c in p) for p in rows)
            offset += len(rows)
            if total is not None and offset >= total:
                break
            if len(points) > MEASURE_MAX_POINTS:
                raise ValueError("surface has too many vertices for local measurement")
        return points

    def _paged_surface_triangles(self, geometry_id):
        rows = []
        offset = 0
        while True:
            page, total = self.port.surface_triangles_page(geometry_id, offset, 4096)
            if not page:
                break
            rows.extend(page)
            offset += len(page)
            if total is not None and offset >= total:
                break
            if len(rows) > MEASURE_MAX_TRIANGLES:
                raise ValueError("surface has too many triangles for local measurement")
        return rows

    def _compute_geometry_bounds(self, kind, geometry_id):
        try:
            if kind in ("point_set", "polyline_3d", "line_set", "network", "cross_section"):
                return _bounds_of_points(self.port.read_points(_kind_type(self.iam, kind), geometry_id, True))
            if kind == "surface":
                bounds = None
                offset = 0
                while True:
                    rows, total = self.port.surface_vertices_page(geometry_id, offset, 4096, True)
                    if not rows:
                        break
                    for point in rows:
                        bounds = _merge_bounds(bounds, _point_bounds(point))
                    offset += len(rows)
                    if total is not None and offset >= total:
                        break
                    if offset > MEASURE_MAX_POINTS:
                        break
                return bounds
            if kind == "grid_surface":
                resource = self.port.resource(self.a.RESOURCE_GRID_SURFACE, geometry_id)
                points, _triangles = _grid_geometry(resource, self.point_transform())
                return _bounds_of_points(points)
            if kind == "block_model":
                resource = self.port.resource(self.a.RESOURCE_BLOCK_MODEL, geometry_id)
                return self._block_model_bounds(resource)
            if kind == "feature":
                bounds = None
                for child_id in self.port.element_geometry_ids(geometry_id):
                    resolved = self.resolve_geometry_id(str(child_id))
                    if resolved is not None:
                        bounds = _merge_bounds(bounds, self.geometry_bounds(*resolved))
                return bounds
            if kind == "composite":
                resource = self.port.resource(self.a.RESOURCE_COMPOSITE, geometry_id)
                bounds = None
                for child in resource.get("geometry_ids", []) if isinstance(resource, dict) else []:
                    resolved = self.resolve_geometry_id(str(child))
                    if resolved is not None:
                        bounds = _merge_bounds(bounds, self.geometry_bounds(*resolved))
                return bounds
        except Exception:
            return None
        return None

    def _block_model_bounds(self, resource):
        if not isinstance(resource, dict):
            return None
        origin = _xyz(resource.get("origin"))
        size = _xyz(resource.get("block_size"))
        counts = (int(resource.get("count_x", 0) or 0), int(resource.get("count_y", 0) or 0),
                  int(resource.get("count_z", 0) or 0))
        axes = (_xyz(resource.get("u_axis"), (1.0, 0.0, 0.0)),
                _xyz(resource.get("v_axis"), (0.0, 1.0, 0.0)),
                _xyz(resource.get("w_axis"), (0.0, 0.0, 1.0)))
        extents = tuple(counts[index] * size[index] for index in range(3))
        if any(extent <= 0 for extent in extents):
            if isinstance(resource.get("u_cell_sizes"), list):
                xs = sum(float(v) for v in resource.get("u_cell_sizes", []) if isinstance(v, (int, float)))
                ys = sum(float(v) for v in resource.get("v_cell_sizes", []) if isinstance(v, (int, float)))
                zs = sum(float(v) for v in resource.get("w_cell_sizes", []) if isinstance(v, (int, float)))
                extents = (xs, ys, zs)
            else:
                return None
        if any(extent <= 0 or not math.isfinite(extent) for extent in extents):
            return None
        bounds = None
        transform = self.point_transform()
        for i in (0, 1):
            for j in (0, 1):
                for k in (0, 1):
                    point = tuple(
                        origin[axis] + i * extents[0] * axes[0][axis]
                        + j * extents[1] * axes[1][axis] + k * extents[2] * axes[2][axis]
                        for axis in range(3))
                    if transform is not None:
                        point = transform(point)
                    bounds = _merge_bounds(bounds, _point_bounds(point))
        return bounds

    def element_bounds(self, kind, element_id):
        key = ("element", kind, element_id)
        if key in self._bounds:
            return self._bounds[key]
        if kind == "feature":
            bounds = None
            try:
                for geometry_id in self.port.element_geometry_ids(element_id):
                    resolved = self.resolve_geometry_id(str(geometry_id))
                    if resolved is not None:
                        bounds = _merge_bounds(bounds, self.geometry_bounds(*resolved))
            except Exception:
                bounds = None
        else:
            bounds = self.geometry_bounds(kind, element_id)
        self._bounds[key] = bounds
        return bounds

    def resolve_ref(self, ref_id):
        features = set(self.ids("feature"))
        if ref_id in features:
            try:
                geometry_ids = [str(value) for value in self.port.element_geometry_ids(ref_id)]
            except Exception:
                geometry_ids = []
            return {"kind": "feature", "id": ref_id, "geometry_ids": geometry_ids,
                    "name": self.name_of("feature", ref_id)}
        resolved = self.resolve_geometry_id(ref_id)
        if resolved is None:
            return None
        kind, geometry_id = resolved
        return {"kind": kind, "id": geometry_id, "geometry_ids": [geometry_id],
                "name": self.name_of(kind, geometry_id)}

    def geometry_primitives(self, kind, geometry_id):
        empty = {"points": [], "segments": [], "triangles": []}
        if kind == "surface":
            points = self._paged_surface_vertices(geometry_id)
            indices = self._paged_surface_triangles(geometry_id)
            triangles = []
            for index in indices:
                if isinstance(index, (list, tuple)) and len(index) == 3:
                    i, j, k = (int(value) for value in index)
                    if 0 <= i < len(points) and 0 <= j < len(points) and 0 <= k < len(points):
                        triangles.append((points[i], points[j], points[k]))
            return {"points": points, "segments": [], "triangles": triangles}
        if kind == "grid_surface":
            resource = self.port.resource(self.a.RESOURCE_GRID_SURFACE, geometry_id)
            points, triangles = _grid_geometry(resource, self.point_transform())
            return {"points": points, "segments": [], "triangles": triangles}
        if kind == "point_set":
            points = [tuple(float(c) for c in p) for p in self.port.read_points(
                _kind_type(self.iam, kind), geometry_id, True)]
            return {"points": points, "segments": [], "triangles": []}
        if kind == "polyline_3d":
            points = [tuple(float(c) for c in p) for p in self.port.read_points(
                _kind_type(self.iam, kind), geometry_id, True)]
            closed = False
            try:
                resource = self.port.resource(self.a.RESOURCE_POLYLINE_3D, geometry_id)
                closed = isinstance(resource, dict) and resource.get("closed") is True
            except Exception:
                pass
            segments = [(points[index], points[index + 1]) for index in range(len(points) - 1)]
            if closed and len(points) > 2:
                segments.append((points[-1], points[0]))
            return {"points": points, "segments": segments, "triangles": []}
        if kind == "line_set":
            points = [tuple(float(c) for c in p) for p in self.port.read_points(
                _kind_type(self.iam, kind), geometry_id, True)]
            segments = []
            for pair in self.port.line_set_segments(geometry_id):
                if len(pair) >= 2:
                    first, second = int(pair[0]), int(pair[1])
                    if 0 <= first < len(points) and 0 <= second < len(points):
                        segments.append((points[first], points[second]))
            return {"points": points, "segments": segments, "triangles": []}
        if kind == "network":
            resource = self.port.resource(self.a.RESOURCE_LINE_NETWORK, geometry_id)
            if not isinstance(resource, dict):
                return empty
            points = [_xyz(point) for point in resource.get("vertices", [])]
            segments = []
            for pair in resource.get("segments", []):
                if isinstance(pair, dict):
                    first, second = pair.get("first"), pair.get("second")
                elif isinstance(pair, (list, tuple)) and len(pair) >= 2:
                    first, second = pair[0], pair[1]
                else:
                    continue
                if isinstance(first, int) and isinstance(second, int) \
                        and 0 <= first < len(points) and 0 <= second < len(points):
                    segments.append((points[first], points[second]))
            return {"points": points, "segments": segments, "triangles": []}
        if kind == "cross_section":
            points = [tuple(float(c) for c in p) for p in self.port.read_points(
                _kind_type(self.iam, kind), geometry_id, True)]
            if len(points) < 3:
                return {"points": points, "segments": [], "triangles": []}
            segments = [(points[index], points[(index + 1) % len(points)])
                        for index in range(len(points))]
            return {"points": points, "segments": segments, "triangles": []}
        return empty


def _load_object(view, ref_id):
    if not isinstance(ref_id, str) or not ref_id.strip():
        raise LookupError("object id must be a non-empty string")
    if ref_id.strip() in set(view.ids("block_model")):
        raise LookupError("block model %r is a volume resource; use project query or profile, or measure its surface geometry" % ref_id.strip())
    resolved = view.resolve_ref(ref_id.strip())
    if resolved is None:
        raise LookupError("no project object with id %r" % ref_id)
    merged = {"points": [], "segments": [], "triangles": []}
    seen = set()
    if resolved["kind"] == "feature":
        references = []
        for geometry_id in resolved["geometry_ids"]:
            item = view.resolve_geometry_id(geometry_id)
            if item is not None:
                references.append(item)
    else:
        references = [(resolved["kind"], resolved["id"])]
    for kind, geometry_id in references:
        if (kind, geometry_id) in seen:
            continue
        seen.add((kind, geometry_id))
        primitives = view.geometry_primitives(kind, geometry_id)
        for key in merged:
            merged[key].extend(primitives[key])
    if not any(merged.values()):
        raise LookupError("object %r has no supported geometry" % ref_id)
    return {"ref": resolved, **merged}


def _native_algorithm_function(name):
    try:
        import iam_algorithms as native_algorithms
        function = getattr(native_algorithms, name, None)
        return function if callable(function) else None
    except Exception:
        return None


def _flat_point_values(points):
    return [float(value) for point in points for value in point[:3]]


def _flat_segment_values(segments):
    return [float(value) for segment in segments for point in segment for value in point[:3]]


def _flat_triangle_values(triangles):
    return [float(value) for triangle in triangles for point in triangle for value in point[:3]]


def _flat_primitive_object(obj):
    return (_flat_point_values(obj["points"]), _flat_segment_values(obj["segments"]),
            _flat_triangle_values(obj["triangles"]))


def _native_primitive_distance_flat(first_flat, second_flat, tolerance):
    function = _native_algorithm_function("primitive_distance")
    if function is None:
        return None
    try:
        value = function(first_flat[0], first_flat[1], first_flat[2],
                         second_flat[0], second_flat[1], second_flat[2],
                         tolerance=float(tolerance))
        if not isinstance(value, dict) or "distance" not in value:
            return None
        return {
            "distance": float(value["distance"]),
            "intersects": bool(value.get("intersects")),
            "from_primitive": str(value.get("from_primitive") or ""),
            "to_primitive": str(value.get("to_primitive") or ""),
        }
    except Exception:
        return None


def _native_primitive_distance(first, second, tolerance):
    return _native_primitive_distance_flat(_flat_primitive_object(first),
                                           _flat_primitive_object(second), tolerance)


def _native_surface_difference(first_triangles, second_triangles, resolution):
    function = _native_algorithm_function("surface_difference")
    if function is None:
        return None
    try:
        value = function(_flat_triangle_values(first_triangles),
                         _flat_triangle_values(second_triangles), resolution=int(resolution))
        if not isinstance(value, dict) or "matched_samples" not in value:
            return None
        return value
    except Exception:
        return None


def _native_section_summary(obj, origin, normal, tolerance):
    function = _native_algorithm_function("section_summary")
    if function is None:
        return None
    try:
        value = function(_flat_point_values(obj["points"]), _flat_segment_values(obj["segments"]),
                         _flat_triangle_values(obj["triangles"]),
                         [float(value) for value in origin[:3]],
                         [float(value) for value in normal[:3]], tolerance=float(tolerance))
        if not isinstance(value, dict) or "segments" not in value:
            return None
        return value
    except Exception:
        return None


def _native_corridor_summary(centerline, obstacle, cross_section_area, influence_radius,
                             step, tolerance, has_obstacle):
    function = _native_algorithm_function("corridor_summary")
    if function is None:
        return None
    try:
        obstacle_flat = _flat_primitive_object(obstacle) if obstacle is not None else ([], [], [])
        value = function(_flat_point_values(centerline["points"]),
                         _flat_segment_values(centerline["segments"]),
                         obstacle_flat[0], obstacle_flat[1], obstacle_flat[2],
                         float(cross_section_area), float(influence_radius),
                         step=float(step), tolerance=float(tolerance),
                         has_obstacle=bool(has_obstacle))
        if not isinstance(value, dict) or "centerline_length" not in value:
            return None
        return value
    except Exception:
        return None


def _v_sub(first, second):
    return (first[0] - second[0], first[1] - second[1], first[2] - second[2])


def _v_add(first, second):
    return (first[0] + second[0], first[1] + second[1], first[2] + second[2])


def _v_mul(vector, scale):
    return (vector[0] * scale, vector[1] * scale, vector[2] * scale)


def _v_dot(first, second):
    return first[0] * second[0] + first[1] * second[1] + first[2] * second[2]


def _v_cross(first, second):
    return (first[1] * second[2] - first[2] * second[1],
            first[2] * second[0] - first[0] * second[2],
            first[0] * second[1] - first[1] * second[0])


def _v_length(vector):
    return math.sqrt(_v_dot(vector, vector))


def _v_distance(first, second):
    return _v_length(_v_sub(first, second))


def _clamp(value, low, high):
    return low if value < low else high if value > high else value


def _point_segment_closest(point, start, end):
    segment = _v_sub(end, start)
    length2 = _v_dot(segment, segment)
    if length2 <= 1e-24:
        return start
    parameter = _clamp(_v_dot(_v_sub(point, start), segment) / length2, 0.0, 1.0)
    return _v_add(start, _v_mul(segment, parameter))


def _segment_segment_closest(first_start, first_end, second_start, second_end):
    u = _v_sub(first_end, first_start)
    v = _v_sub(second_end, second_start)
    w = _v_sub(first_start, second_start)
    a = _v_dot(u, u)
    b = _v_dot(u, v)
    c = _v_dot(v, v)
    d = _v_dot(u, w)
    e = _v_dot(v, w)
    if a <= 1e-24 and c <= 1e-24:
        return _v_distance(first_start, second_start)
    if a <= 1e-24:
        second_point = _point_segment_closest(first_start, second_start, second_end)
        return _v_distance(first_start, second_point)
    if c <= 1e-24:
        first_point = _point_segment_closest(second_start, first_start, first_end)
        return _v_distance(first_point, second_start)
    determinant = a * c - b * b
    s_numerator = s_denominator = determinant
    t_numerator = t_denominator = determinant
    if determinant <= 1e-24:
        s_numerator = 0.0
        s_denominator = 1.0
        t_numerator = e
        t_denominator = c
    else:
        s_numerator = b * e - c * d
        t_numerator = a * e - b * d
        if s_numerator < 0.0:
            s_numerator = 0.0
            t_numerator = e
            t_denominator = c
        elif s_numerator > s_denominator:
            s_numerator = s_denominator
            t_numerator = e + b
            t_denominator = c
    if t_numerator < 0.0:
        t_numerator = 0.0
        if -d < 0.0:
            s_numerator = 0.0
        elif -d > a:
            s_numerator = s_denominator
        else:
            s_numerator = -d
            s_denominator = a
    elif t_numerator > t_denominator:
        t_numerator = t_denominator
        if -d + b < 0.0:
            s_numerator = 0.0
        elif -d + b > a:
            s_numerator = s_denominator
        else:
            s_numerator = -d + b
            s_denominator = a
    s = 0.0 if abs(s_numerator) <= 1e-24 else s_numerator / s_denominator
    t = 0.0 if abs(t_numerator) <= 1e-24 else t_numerator / t_denominator
    first_point = _v_add(first_start, _v_mul(u, s))
    second_point = _v_add(second_start, _v_mul(v, t))
    return _v_distance(first_point, second_point)


def _closest_point_on_triangle(point, a, b, c):
    ab = _v_sub(b, a)
    ac = _v_sub(c, a)
    ap = _v_sub(point, a)
    d1 = _v_dot(ab, ap)
    d2 = _v_dot(ac, ap)
    if d1 <= 0.0 and d2 <= 0.0:
        return a
    bp = _v_sub(point, b)
    d3 = _v_dot(ab, bp)
    d4 = _v_dot(ac, bp)
    if d3 >= 0.0 and d4 <= d3:
        return b
    vc = d1 * d4 - d3 * d2
    if vc <= 0.0 and d1 >= 0.0 and d3 <= 0.0:
        denominator = d1 - d3
        return _v_add(a, _v_mul(ab, 0.0 if denominator == 0.0 else d1 / denominator))
    cp = _v_sub(point, c)
    d5 = _v_dot(ab, cp)
    d6 = _v_dot(ac, cp)
    if d6 >= 0.0 and d5 <= d6:
        return c
    vb = d5 * d2 - d1 * d6
    if vb <= 0.0 and d2 >= 0.0 and d6 <= 0.0:
        denominator = d2 - d6
        return _v_add(a, _v_mul(ac, 0.0 if denominator == 0.0 else d2 / denominator))
    va = d3 * d6 - d5 * d4
    if va <= 0.0 and (d4 - d3) >= 0.0 and (d5 - d6) >= 0.0:
        denominator = (d4 - d3) + (d5 - d6)
        weight = 0.0 if denominator == 0.0 else (d4 - d3) / denominator
        return _v_add(b, _v_mul(_v_sub(c, b), weight))
    denominator = va + vb + vc
    if denominator == 0.0:
        return a
    return _v_add(a, _v_add(_v_mul(ab, vb / denominator), _v_mul(ac, vc / denominator)))


def _point_triangle_distance(point, a, b, c):
    return _v_distance(point, _closest_point_on_triangle(point, a, b, c))


def _segment_intersects_triangle(start, end, a, b, c):
    direction = _v_sub(end, start)
    edge1 = _v_sub(b, a)
    edge2 = _v_sub(c, a)
    h = _v_cross(direction, edge2)
    determinant = _v_dot(edge1, h)
    if abs(determinant) <= 1e-12:
        if _point_triangle_distance(start, a, b, c) <= 1e-9:
            return True
        if _point_triangle_distance(end, a, b, c) <= 1e-9:
            return True
        for first, second in ((a, b), (b, c), (c, a)):
            if _segment_segment_closest(start, end, first, second) <= 1e-9:
                return True
        return False
    inverse = 1.0 / determinant
    s = _v_sub(start, a)
    u = _v_dot(s, h) * inverse
    if u < -1e-9 or u > 1.0 + 1e-9:
        return False
    q = _v_cross(s, edge1)
    v = _v_dot(direction, q) * inverse
    if v < -1e-9 or u + v > 1.0 + 1e-9:
        return False
    t = _v_dot(edge2, q) * inverse
    return -1e-9 <= t <= 1.0 + 1e-9


def _triangle_triangle_distance(first, second):
    a, b, c = first
    d, e, f = second
    for start, end in ((a, b), (b, c), (c, a)):
        if _segment_intersects_triangle(start, end, d, e, f):
            return 0.0
    for start, end in ((d, e), (e, f), (f, d)):
        if _segment_intersects_triangle(start, end, a, b, c):
            return 0.0
    best = math.inf
    for vertex in (a, b, c):
        best = min(best, _point_triangle_distance(vertex, d, e, f))
    for vertex in (d, e, f):
        best = min(best, _point_triangle_distance(vertex, a, b, c))
    for first_edge in ((a, b), (b, c), (c, a)):
        for second_edge in ((d, e), (e, f), (f, d)):
            best = min(best, _segment_segment_closest(*first_edge, *second_edge))
    return best


def _primitive_distance(first, second):
    first_kind, first_data = first
    second_kind, second_data = second
    if first_kind == "point" and second_kind == "point":
        return _v_distance(first_data, second_data)
    if first_kind == "point" and second_kind == "segment":
        return _v_distance(first_data, _point_segment_closest(first_data, *second_data))
    if first_kind == "segment" and second_kind == "point":
        return _v_distance(_point_segment_closest(second_data, *first_data), second_data)
    if first_kind == "segment" and second_kind == "segment":
        return _segment_segment_closest(*first_data, *second_data)
    if first_kind == "point" and second_kind == "triangle":
        return _point_triangle_distance(first_data, *second_data)
    if first_kind == "triangle" and second_kind == "point":
        return _point_triangle_distance(second_data, *first_data)
    if first_kind == "segment" and second_kind == "triangle":
        start, end = first_data
        a, b, c = second_data
        if _segment_intersects_triangle(start, end, a, b, c):
            return 0.0
        return min(_point_triangle_distance(start, a, b, c),
                   _point_triangle_distance(end, a, b, c),
                   *(_segment_segment_closest(start, end, edge_a, edge_b)
                     for edge_a, edge_b in ((a, b), (b, c), (c, a))))
    if first_kind == "triangle" and second_kind == "segment":
        return _primitive_distance(second, first)
    if first_kind == "triangle" and second_kind == "triangle":
        return _triangle_triangle_distance(first_data, second_data)
    return math.inf


def _primitive_box(kind, data):
    if kind == "point":
        return _point_bounds(data)
    if kind == "segment":
        return _merge_bounds(_point_bounds(data[0]), _point_bounds(data[1]))
    return _merge_bounds(_merge_bounds(_point_bounds(data[0]), _point_bounds(data[1])),
                         _point_bounds(data[2]))


def _box_distance(first, second):
    dx = max(first[0] - second[3], second[0] - first[3], 0.0)
    dy = max(first[1] - second[4], second[1] - first[4], 0.0)
    dz = max(first[2] - second[5], second[2] - first[5], 0.0)
    return math.sqrt(dx * dx + dy * dy + dz * dz)


def _box_diagonal(box):
    dx = box[3] - box[0]
    dy = box[4] - box[1]
    dz = box[5] - box[2]
    return dx * dx + dy * dy + dz * dz


def _build_primitive_tree(primitives):
    items = [(_primitive_box(kind, data), (kind, data)) for kind, data in primitives]

    def build(subset):
        box = subset[0][0]
        for item_box, _ in subset[1:]:
            box = _merge_bounds(box, item_box)
        if len(subset) <= 8:
            return {"box": box, "items": subset}
        axis = max(range(3), key=lambda index: box[3 + index] - box[index])
        subset.sort(key=lambda item: (item[0][axis] + item[0][3 + axis]) * 0.5)
        middle = len(subset) // 2
        left = build(subset[:middle])
        right = build(subset[middle:])
        return {"box": box, "left": left, "right": right}

    return build(items)


def _tree_distance(first_tree, second_tree):
    best = math.inf
    best_kinds = ("", "")
    stack = [(first_tree, second_tree)]
    while stack:
        first, second = stack.pop()
        if _box_distance(first["box"], second["box"]) >= best:
            continue
        first_items = first.get("items")
        second_items = second.get("items")
        if first_items is not None and second_items is not None:
            for first_box, first_primitive in first_items:
                for second_box, second_primitive in second_items:
                    if _box_distance(first_box, second_box) >= best:
                        continue
                    distance = _primitive_distance(first_primitive, second_primitive)
                    if distance < best:
                        best = distance
                        best_kinds = (first_primitive[0], second_primitive[0])
                        if best <= 0.0:
                            return 0.0, best_kinds
            continue
        children = []
        if first_items is None and second_items is None:
            if _box_diagonal(first["box"]) >= _box_diagonal(second["box"]):
                for child in (first["left"], first["right"]):
                    if _box_distance(child["box"], second["box"]) < best:
                        children.append((child, second))
            else:
                for child in (second["left"], second["right"]):
                    if _box_distance(first["box"], child["box"]) < best:
                        children.append((first, child))
        elif first_items is None:
            for child in (first["left"], first["right"]):
                if _box_distance(child["box"], second["box"]) < best:
                    children.append((child, second))
        else:
            for child in (second["left"], second["right"]):
                if _box_distance(first["box"], child["box"]) < best:
                    children.append((first, child))
        children.sort(key=lambda pair: _box_distance(pair[0]["box"], pair[1]["box"]), reverse=True)
        stack.extend(children)
    return best, best_kinds


def _object_primitives(obj, label):
    triangles = obj["triangles"]
    segments = obj["segments"]
    points = obj["points"]
    if len(triangles) > MEASURE_MAX_TRIANGLES:
        raise ValueError("%s has too many triangles for exact measurement (%d)"
                         % (label, len(triangles)))
    if len(segments) > MEASURE_MAX_SEGMENTS or len(points) > MEASURE_MAX_POINTS:
        raise ValueError("%s has too many geometry primitives for local measurement" % label)
    primitives = [("point", point) for point in points]
    primitives.extend(("segment", segment) for segment in segments)
    primitives.extend(("triangle", triangle) for triangle in triangles)
    return primitives


def _field_condition_matches(value, condition):
    equals = condition.get("equals")
    has_equals = condition.get("has_equals", False)
    minimum = condition.get("minimum")
    maximum = condition.get("maximum")
    if has_equals:
        if isinstance(equals, bool) or isinstance(value, bool):
            return isinstance(value, bool) and isinstance(equals, bool) and value == equals
        if isinstance(value, (int, float)) and isinstance(equals, (int, float)):
            return float(value) == float(equals)
        return str(value).casefold() == str(equals).casefold()
    if minimum is not None or maximum is not None:
        if not isinstance(value, (int, float)) or isinstance(value, bool):
            return False
        number = float(value)
        if not math.isfinite(number):
            return False
        if minimum is not None and number < minimum:
            return False
        if maximum is not None and number > maximum:
            return False
        return True
    return value is not None


def _quantile(sorted_values, probability):
    if not sorted_values:
        return None
    position = (len(sorted_values) - 1) * probability
    low = int(math.floor(position))
    high = int(math.ceil(position))
    if low == high:
        return float(sorted_values[low])
    weight = position - low
    return float(sorted_values[low] * (1.0 - weight) + sorted_values[high] * weight)


def _round(value, digits=6):
    if value is None:
        return None
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return value
    if not math.isfinite(float(value)):
        return None
    return round(float(value), digits)


def _project_overview(view, workspace):
    port = view.port
    iam = view.iam
    counts = {kind: len(view.ids(kind)) for kind in PROJECT_KINDS}
    counts["field"] = len(view.raw_ids(view.a.ELEMENT_FIELD))
    counts["attribute"] = len(view.raw_ids(view.a.ELEMENT_ATTRIBUTE))
    fields = view.fields()
    state = {"truncated": False}
    findings = []
    try:
        frame = port.coordinate_frame
    except Exception:
        frame = None
    findings.append(_corpus_text("frame: %s" % (frame or "unknown"), state))
    findings.append(_corpus_text(
        "elements: " + ", ".join("%s=%d" % (kind, counts[kind]) for kind in PROJECT_KINDS
                                  if counts[kind] > 0), state))
    findings.append(_corpus_text("fields: %d, attributes: %d" % (counts["field"], counts["attribute"]), state))
    shown = 0
    for field in fields:
        if len(findings) >= CORPUS_ITEMS_MAX:
            state["truncated"] = True
            break
        fid = field.get("id") or ""
        name = field.get("name") or "?"
        unit = field.get("unit") or ""
        value_type = field.get("value_type") or "unknown"
        numeric = bool(field.get("numeric"))
        line = "field %s (%s, unit %s, numeric=%s, id %s)" % (
            _clip(name, 120), value_type, _clip(unit, 40), numeric, _clip(fid, 100))
        findings.append(_corpus_text(line, state))
        shown += 1
    if shown < len(fields):
        state["truncated"] = True
    metrics = {"counts": counts, "field_count": len(fields)}
    context = _project_envelope(
        port, iam, "iam_project_query",
        parameters={"mode": "overview"},
        coverage={"complete": True},
        quality={"deterministic": True},
        units={"length": "m"},
    )
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_project_query"},
        "summary": "Project overview: %d feature(s), %d surface(s), %d block model(s), %d field(s)." % (
            counts["feature"], counts["surface"], counts["block_model"], counts["field"]),
        "metrics": metrics,
        "findings": findings,
        "context": context,
    }
    if state["truncated"]:
        corpus["truncated"] = True
    _store_local_result(workspace, corpus)
    return {"ok": True, "corpus": corpus}


def _project_elements(view, workspace, args):
    kind = args.get("kind") or "feature"
    if not isinstance(kind, str) or (kind != "all" and kind not in PROJECT_KINDS):
        return {"ok": False, "refused": "kind must be 'all' or one of: " + ", ".join(PROJECT_KINDS)}
    try:
        offset = _number(args.get("offset", 0), "offset", integer=True, minimum=0)
        limit = _number(args.get("limit", 50), "limit", integer=True, minimum=1, maximum=200)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    name_contains = args.get("name_contains")
    metadata_contains = args.get("metadata_contains")
    if name_contains is not None and not isinstance(name_contains, str):
        return {"ok": False, "refused": "name_contains must be a string"}
    if metadata_contains is not None and not isinstance(metadata_contains, str):
        return {"ok": False, "refused": "metadata_contains must be a string"}
    name_key = name_contains.casefold() if isinstance(name_contains, str) and name_contains else None
    metadata_key = metadata_contains.casefold() if isinstance(metadata_contains, str) and metadata_contains else None
    kinds = PROJECT_KINDS if kind == "all" else (kind,)

    field_target = args.get("field")
    condition = {}
    field_ids = None
    field_values = {}
    if field_target is not None:
        if not isinstance(field_target, str) or not field_target.strip():
            return {"ok": False, "refused": "field must be a non-empty field id or name"}
        fields = view.fields()
        matched = [field for field in fields
                   if str(field.get("id", "")).casefold() == field_target.strip().casefold()
                   or str(field.get("name", "")).casefold() == field_target.strip().casefold()]
        if not matched:
            names = sorted({str(field.get("name") or field.get("id")) for field in fields})[:12]
            return {"ok": False, "refused": "no field named %r; available fields: %s"
                    % (field_target, ", ".join(names) or "none")}
        field_ids = {str(field.get("id")) for field in matched}
        try:
            if "field_equals" in args:
                equals = args.get("field_equals")
                if not isinstance(equals, (str, int, float, bool)):
                    return {"ok": False, "refused": "field_equals must be a scalar value"}
                condition["has_equals"] = True
                condition["equals"] = equals
            if args.get("field_min") is not None:
                condition["minimum"] = _number(args.get("field_min"), "field_min")
            if args.get("field_max") is not None:
                condition["maximum"] = _number(args.get("field_max"), "field_max")
        except ValueError as error:
            return {"ok": False, "refused": str(error)}
        candidate_ids = {element_id for current_kind in kinds for element_id in view.ids(current_kind)}
        field_values = view.column_values_by_element(field_ids, candidate_ids)

    bbox = None
    if args.get("bbox") is not None:
        raw = args.get("bbox")
        if not isinstance(raw, (list, tuple)) or len(raw) != 6:
            return {"ok": False, "refused": "bbox must be [minX, minY, minZ, maxX, maxY, maxZ]"}
        try:
            values = [_number(value, "bbox") for value in raw]
        except ValueError as error:
            return {"ok": False, "refused": str(error)}
        if values[0] > values[3] or values[1] > values[4] or values[2] > values[5]:
            return {"ok": False, "refused": "bbox minimums must not exceed maximums"}
        bbox = (values[0], values[1], values[2], values[3], values[4], values[5])
    sphere = None
    if args.get("sphere") is not None:
        raw = args.get("sphere")
        if not isinstance(raw, dict):
            return {"ok": False, "refused": "sphere must be an object with center and radius"}
        center = raw.get("center")
        try:
            radius = _number(raw.get("radius"), "sphere.radius", minimum=0.0)
            if not isinstance(center, (list, tuple)) or len(center) != 3:
                raise ValueError("sphere.center must be [x, y, z]")
            center = tuple(_number(value, "sphere.center") for value in center)
        except ValueError as error:
            return {"ok": False, "refused": str(error)}
        sphere = (center, radius)
    spatial = bbox is not None or sphere is not None

    rows = []
    scanned = 0
    for current_kind in kinds:
        ids = view.ids(current_kind)
        names = view.names(current_kind)
        metadata = view.metadata() if current_kind == "feature" else []
        for index, element_id in enumerate(ids):
            scanned += 1
            name = names[index] if index < len(names) else ""
            if name_key is not None and name_key not in name.casefold():
                continue
            if current_kind == "feature":
                meta = metadata[index] if index < len(metadata) else ""
                if metadata_key is not None and metadata_key not in meta.casefold():
                    continue
            elif metadata_key is not None:
                continue
            else:
                meta = ""
            if field_ids is not None:
                values = field_values.get(element_id, [])
                if not values or not any(_field_condition_matches(value, condition) for value in values):
                    continue
            if spatial:
                bounds = view.element_bounds(current_kind, element_id)
                if bounds is None:
                    continue
                if bbox is not None and not _box_intersects(bounds, bbox):
                    continue
                if sphere is not None and not _box_sphere_intersects(bounds, sphere[0], sphere[1]):
                    continue
            row = {"kind": current_kind, "id": element_id}
            if name:
                row["name"] = _clip(name, 200)
            rows.append(row)
    matched = len(rows)
    page = rows[offset:offset + limit]
    metrics = {"scanned": scanned, "matched": matched, "returned": len(page), "offset": offset}
    if offset + len(page) < matched:
        metrics["next_offset"] = offset + len(page)
    state = {"truncated": False}
    findings = []
    for row in page:
        cleaned = {key: _clean_scalar(value) for key, value in row.items()}
        cleaned = {key: value for key, value in cleaned.items() if value is not None}
        findings.append(cleaned)
    warnings = []
    if spatial:
        warnings.append("Spatial filters match object bounds; use iam_geometry_measure for exact clearance.")
    if matched > RESULT_RECORDS_MAX:
        warnings.append("The local result keeps the first %d matched rows; narrow the query for more."
                        % RESULT_RECORDS_MAX)
    parameters = {
        "mode": "elements",
        "kind": kind,
        "offset": offset,
        "limit": limit,
        "name_filter": name_key is not None,
        "metadata_filter": metadata_key is not None,
        "field": _clip(field_target.strip(), 100) if isinstance(field_target, str) else "",
        "spatial": "bbox" if bbox is not None else "sphere" if sphere is not None else "none",
    }
    quality = {"deterministic": True}
    if spatial:
        quality = {"deterministic": True, "approximate": True, "method": "bounds_intersection"}
    context = _project_envelope(
        view.port, view.iam, "iam_project_query",
        parameters=parameters,
        coverage={"scanned": scanned, "matched": matched, "returned": len(page),
                  "complete": offset + len(page) >= matched},
        quality=quality,
    )
    summary = "Project query (%s) matched %d of %d object(s); returned %d starting at offset %d." % (
        kind, matched, scanned, len(page), offset)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_project_query"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "findings": findings,
        "context": context,
    }
    if warnings:
        corpus["warnings"] = warnings
    _store_local_result(workspace, corpus, rows)
    return {"ok": True, "corpus": corpus}


def _project_profile(view, workspace, args):
    target = args.get("field")
    if not isinstance(target, str) or not target.strip():
        return {"ok": False, "refused": "profile needs a field id or name"}
    fields = view.fields()
    matched = [field for field in fields
               if str(field.get("id", "")).casefold() == target.strip().casefold()
               or str(field.get("name", "")).casefold() == target.strip().casefold()]
    if not matched:
        names = sorted({str(field.get("name") or field.get("id")) for field in fields})[:12]
        return {"ok": False, "refused": "no field named %r; available fields: %s"
                % (target, ", ".join(names) or "none")}
    field_ids = {str(field.get("id")) for field in matched}
    columns = view.columns_for_fields(field_ids)
    total_values = 0
    for column_id, _field_id in columns:
        try:
            info = view.port.attribute_info(column_id)
            count = getattr(info, "value_count", 0)
            if isinstance(count, int) and not isinstance(count, bool) and count > 0:
                total_values += count
        except Exception:
            pass
    stride = 1 if total_values <= PROFILE_MAX_VALUES else int(
        math.ceil(total_values / float(PROFILE_MAX_VALUES)))
    numeric = []
    text_counts = {}
    null_count = 0
    other_count = 0
    read_values = 0
    index = 0
    for column_id, _field_id in columns:
        try:
            values = view.port.attribute_values(column_id)
        except Exception:
            continue
        if not isinstance(values, (list, tuple)):
            continue
        for value in values:
            if stride > 1 and index % stride != 0:
                index += 1
                continue
            index += 1
            read_values += 1
            if value is None:
                null_count += 1
                continue
            if isinstance(value, bool):
                key = "true" if value else "false"
                text_counts[key] = text_counts.get(key, 0) + 1
            elif isinstance(value, (int, float)):
                number = float(value)
                if math.isfinite(number):
                    numeric.append(number)
            elif isinstance(value, str):
                key = _clip(value, 120)
                text_counts[key] = text_counts.get(key, 0) + 1
            else:
                other_count += 1
    sampled = stride > 1
    state = {"truncated": False}
    findings = []
    metrics = {
        "columns": len(columns),
        "sampled_values": read_values,
        "null_count": null_count,
        "numeric_count": len(numeric),
        "text_count": sum(text_counts.values()),
        "other_count": other_count,
    }
    if sampled:
        metrics["sample_stride"] = stride
    if numeric:
        numeric.sort()
        count = len(numeric)
        mean = sum(numeric) / count
        variance = sum((value - mean) ** 2 for value in numeric) / count
        quantiles = {name: _quantile(numeric, probability)
                     for name, probability in (("q05", 0.05), ("q25", 0.25),
                                               ("q50", 0.50), ("q75", 0.75), ("q95", 0.95))}
        metrics.update({
            "min": _round(numeric[0]),
            "max": _round(numeric[-1]),
            "mean": _round(mean),
            "stddev": _round(math.sqrt(variance)),
        })
        for name, value in quantiles.items():
            metrics[name] = _round(value)
        for name, value in quantiles.items():
            findings.append({"statistic": name, "value": _round(value)})
        low, high = numeric[0], numeric[-1]
        if low == high:
            findings.append({"statistic": "histogram", "low": _round(low),
                             "high": _round(high), "count": count})
        else:
            bins = 8
            counts = [0] * bins
            width = (high - low) / bins
            for value in numeric:
                slot = int((value - low) / width)
                if slot >= bins:
                    slot = bins - 1
                if slot < 0:
                    slot = 0
                counts[slot] += 1
            for slot, amount in enumerate(counts):
                bin_low = low + width * slot
                bin_high = low + width * (slot + 1)
                findings.append({"statistic": "histogram", "low": _round(bin_low),
                                 "high": _round(bin_high), "count": amount})
    if text_counts:
        metrics["distinct_count"] = len(text_counts)
        top = sorted(text_counts.items(), key=lambda item: (-item[1], item[0]))[:20]
        for value, amount in top:
            findings.append({"value": _clip(value, 120), "count": amount})
    first = matched[0]
    field_name = first.get("name") or first.get("id") or target
    field_type = first.get("value_type") or "unknown"
    field_unit = first.get("unit") or ""
    if field_unit and str(field_unit) not in ("1",):
        units = {"field": _clip(str(field_unit), 40)}
    else:
        units = None
    parameters = {"mode": "profile", "field": _clip(str(field_name), 100),
                  "matched_fields": len(matched)}
    coverage = {"columns": len(columns), "total_values": total_values,
                "sampled_values": read_values, "complete": not sampled}
    quality = {"deterministic": True, "method": "full_column_scan" if not sampled else "strided_column_sample"}
    context = _project_envelope(
        view.port, view.iam, "iam_project_query",
        parameters=parameters, coverage=coverage, quality=quality, units=units,
    )
    summary = "Field %s (%s%s) has %d non-null value(s), %d null, across %d column(s)." % (
        field_name, field_type, (", unit " + str(field_unit)) if field_unit else "",
        len(numeric) + sum(text_counts.values()) + other_count, null_count, len(columns))
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_project_query"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "findings": findings[:CORPUS_ITEMS_MAX],
        "context": context,
    }
    if sampled:
        corpus["warnings"] = [
            "Values were sampled with stride %d; counts are estimates over %d of %d values."
            % (stride, read_values, total_values)]
        corpus["truncated"] = True
    elif len(findings) > CORPUS_ITEMS_MAX:
        corpus["truncated"] = True
    _store_local_result(workspace, corpus)
    return {"ok": True, "corpus": corpus}


def verb_project_query(options):
    args, error = _json_request(options)
    if error is not None:
        raise RuntimeError(error)
    mode = args.get("mode") or "overview"
    if mode not in ("overview", "elements", "profile"):
        return {"ok": False, "refused": "mode must be overview, elements or profile"}
    try:
        with _open_project(options.project) as port:
            view = _ProjectView(port, __import__("iam"))
            key = _cache_key(options.project, port, "project-query", args)
            cached = _cache_read(options.workspace, key)
            if cached is not None:
                return cached
            if mode == "overview":
                result = _project_overview(view, options.workspace)
            elif mode == "elements":
                result = _project_elements(view, options.workspace, args)
            else:
                result = _project_profile(view, options.workspace, args)
            return _cache_store(options.workspace, key, result)
    except Exception as error:
        if isinstance(error, (LookupError, OSError, ValueError)):
            return {"ok": False, "refused": str(error)}
        raise


def _measure_distance(view, workspace, args):
    from_id = args.get("from_id")
    to_id = args.get("to_id")
    if not isinstance(from_id, str) or not from_id.strip():
        return {"ok": False, "refused": "distance needs a non-empty from_id"}
    if not isinstance(to_id, str) or not to_id.strip():
        return {"ok": False, "refused": "distance needs a non-empty to_id"}
    try:
        tolerance = _number(args.get("tolerance", 1e-6), "tolerance", minimum=0.0)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    try:
        first = _load_object(view, from_id.strip())
        second = _load_object(view, to_id.strip())
        first_primitives = _object_primitives(first, "from_id")
        second_primitives = _object_primitives(second, "to_id")
    except (LookupError, ValueError) as error:
        return {"ok": False, "refused": str(error)}
    native = _native_primitive_distance(first, second, tolerance)
    if native is not None:
        distance = native["distance"]
        kinds = (native["from_primitive"], native["to_primitive"])
    else:
        first_tree = _build_primitive_tree(first_primitives)
        second_tree = _build_primitive_tree(second_primitives)
        distance, kinds = _tree_distance(first_tree, second_tree)
    if not math.isfinite(distance):
        return {"ok": False, "refused": "the object distance could not be computed"}
    intersects = distance <= tolerance
    metrics = {
        "distance": _round(distance),
        "intersects": bool(intersects),
        "from_primitive_count": len(first_primitives),
        "to_primitive_count": len(second_primitives),
    }
    if kinds[0]:
        metrics["nearest_from_primitive"] = kinds[0]
        metrics["nearest_to_primitive"] = kinds[1]
    summary = "Minimum distance between %s and %s is %.6g m%s." % (
        from_id.strip(), to_id.strip(), distance,
        " (within tolerance)" if intersects else "")
    context = _project_envelope(
        view.port, view.iam, "iam_geometry_measure",
        parameters={"operation": "distance", "from_id": _clip(from_id.strip(), 120),
                    "to_id": _clip(to_id.strip(), 120), "tolerance": tolerance},
        coverage={"from_primitives": len(first_primitives), "to_primitives": len(second_primitives)},
        quality={"deterministic": True, "method": "exact_primitive_distance"},
        units={"length": "m"},
    )
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_geometry_measure"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "context": context,
    }
    _store_local_result(workspace, corpus)
    return {"ok": True, "corpus": corpus}


def _surface_triangles_for_difference(obj, label):
    triangles = obj["triangles"]
    if not triangles:
        raise ValueError("%s must name a triangulated or grid surface" % label)
    if len(triangles) > SURFACE_DIFF_MAX_TRIANGLES:
        raise ValueError("%s has too many triangles for surface difference" % label)
    return triangles


def _triangle_xy_bounds(triangles):
    bounds = None
    for a, b, c in triangles:
        for point in (a, b, c):
            bounds = _merge_bounds(bounds, _point_bounds(point))
    return bounds


def _build_xy_index(triangles, bounds, resolution):
    xmin, ymin, _zmin, xmax, ymax, _zmax = bounds
    dx = (xmax - xmin) / resolution
    dy = (ymax - ymin) / resolution
    buckets = {}
    ignored = 0
    for triangle in triangles:
        a, b, c = triangle
        area2 = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
        if abs(area2) <= 1e-18:
            ignored += 1
            continue
        xs = (a[0], b[0], c[0])
        ys = (a[1], b[1], c[1])
        tminx, tmaxx = min(xs), max(xs)
        tminy, tmaxy = min(ys), max(ys)
        if tmaxx < xmin or tminx > xmax or tmaxy < ymin or tminy > ymax:
            continue
        i0 = max(0, min(resolution - 1, int((tminx - xmin) / dx)))
        i1 = max(0, min(resolution - 1, int((tmaxx - xmin) / dx)))
        j0 = max(0, min(resolution - 1, int((tminy - ymin) / dy)))
        j1 = max(0, min(resolution - 1, int((tmaxy - ymin) / dy)))
        for i in range(i0, i1 + 1):
            for j in range(j0, j1 + 1):
                buckets.setdefault((i, j), []).append(triangle)
    return {"buckets": buckets, "dx": dx, "dy": dy, "xmin": xmin, "ymin": ymin}, ignored


def _triangle_z_at(triangle, x, y):
    a, b, c = triangle
    denominator = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1])
    if abs(denominator) <= 1e-18:
        return None
    l1 = ((b[1] - c[1]) * (x - c[0]) + (c[0] - b[0]) * (y - c[1])) / denominator
    l2 = ((c[1] - a[1]) * (x - c[0]) + (a[0] - c[0]) * (y - c[1])) / denominator
    l3 = 1.0 - l1 - l2
    if l1 < -1e-9 or l2 < -1e-9 or l3 < -1e-9:
        return None
    return l1 * a[2] + l2 * b[2] + l3 * c[2]


def _z_at(index, x, y, i, j):
    best = None
    for triangle in index["buckets"].get((i, j), []):
        value = _triangle_z_at(triangle, x, y)
        if value is not None and (best is None or value > best):
            best = value
    return best


def _measure_surface_difference(view, workspace, args):
    from_id = args.get("from_id")
    to_id = args.get("to_id")
    if not isinstance(from_id, str) or not from_id.strip():
        return {"ok": False, "refused": "surface-difference needs a non-empty from_id"}
    if not isinstance(to_id, str) or not to_id.strip():
        return {"ok": False, "refused": "surface-difference needs a non-empty to_id"}
    try:
        resolution = _number(args.get("resolution", 64), "resolution",
                             integer=True, minimum=8, maximum=128)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    try:
        first = _load_object(view, from_id.strip())
        second = _load_object(view, to_id.strip())
        first_triangles = _surface_triangles_for_difference(first, "from_id")
        second_triangles = _surface_triangles_for_difference(second, "to_id")
    except (LookupError, ValueError) as error:
        return {"ok": False, "refused": str(error)}
    first_bounds = _triangle_xy_bounds(first_triangles)
    second_bounds = _triangle_xy_bounds(second_triangles)
    if first_bounds is None or second_bounds is None:
        return {"ok": False, "refused": "the surfaces have no usable triangles"}
    overlap = (max(first_bounds[0], second_bounds[0]), max(first_bounds[1], second_bounds[1]),
               min(first_bounds[3], second_bounds[3]), min(first_bounds[4], second_bounds[4]))
    if overlap[2] <= overlap[0] or overlap[3] <= overlap[1]:
        return {"ok": False, "refused": "the two surfaces do not overlap in XY"}
    native = _native_surface_difference(first_triangles, second_triangles, resolution)
    if native is not None:
        matched = int(native["matched_samples"])
        total = int(native["total_samples"])
        coverage = float(native["coverage_ratio"])
        cut_volume = float(native["cut_volume"])
        fill_volume = float(native["fill_volume"])
        ignored = int(native.get("vertical_triangles_ignored", 0))
        metrics = {
            "cut_volume": _round(cut_volume),
            "fill_volume": _round(fill_volume),
            "net_volume": _round(float(native["net_volume"])),
            "overlap_area": _round(float(native["overlap_area"])),
            "thickness_min": _round(float(native["thickness_min"])),
            "thickness_max": _round(float(native["thickness_max"])),
            "thickness_mean": _round(float(native["thickness_mean"])),
            "thickness_p05": _round(float(native["thickness_p05"])),
            "thickness_p50": _round(float(native["thickness_p50"])),
            "thickness_p95": _round(float(native["thickness_p95"])),
            "matched_samples": matched,
            "total_samples": total,
            "coverage_ratio": _round(coverage),
        }
    else:
        index_bounds = (overlap[0], overlap[1], 0.0, overlap[2], overlap[3], 0.0)
        first_index, ignored_first = _build_xy_index(first_triangles, index_bounds, resolution)
        second_index, ignored_second = _build_xy_index(second_triangles, index_bounds, resolution)
        ignored = ignored_first + ignored_second
        dx = first_index["dx"]
        dy = first_index["dy"]
        cell_area = dx * dy
        thickness = []
        cut_volume = 0.0
        fill_volume = 0.0
        matched = 0
        total = resolution * resolution
        for i in range(resolution):
            x = overlap[0] + (i + 0.5) * dx
            for j in range(resolution):
                y = overlap[1] + (j + 0.5) * dy
                z_first = _z_at(first_index, x, y, i, j)
                if z_first is None:
                    continue
                z_second = _z_at(second_index, x, y, i, j)
                if z_second is None:
                    continue
                matched += 1
                difference = z_first - z_second
                thickness.append(difference)
                if difference > 0.0:
                    cut_volume += difference * cell_area
                elif difference < 0.0:
                    fill_volume += -difference * cell_area
        if matched == 0:
            return {"ok": False, "refused": "the two surfaces have no overlapping sample coverage"}
        thickness.sort()
        coverage = matched / float(total)
        metrics = {
            "cut_volume": _round(cut_volume),
            "fill_volume": _round(fill_volume),
            "net_volume": _round(cut_volume - fill_volume),
            "overlap_area": _round(matched * cell_area),
            "thickness_min": _round(thickness[0]),
            "thickness_max": _round(thickness[-1]),
            "thickness_mean": _round(sum(thickness) / matched),
            "thickness_p05": _round(_quantile(thickness, 0.05)),
            "thickness_p50": _round(_quantile(thickness, 0.50)),
            "thickness_p95": _round(_quantile(thickness, 0.95)),
            "matched_samples": matched,
            "total_samples": total,
            "coverage_ratio": _round(coverage),
        }
    cell_area = ((overlap[2] - overlap[0]) / resolution) * ((overlap[3] - overlap[1]) / resolution)
    warnings = []
    if ignored:
        warnings.append("Ignored %d vertical or degenerate XY triangle(s)." % ignored)
    if coverage < 0.95:
        warnings.append("Some sample points fell on only one surface; volumes cover matched samples only.")
    summary = (
        "Surface difference (positive where %s is above %s): cut %.6g m3, fill %.6g m3, "
        "net %.6g m3 over %.6g m2 (coverage %.2f)."
        % (from_id.strip(), to_id.strip(), cut_volume, fill_volume,
           cut_volume - fill_volume, matched * cell_area, coverage))
    context = _project_envelope(
        view.port, view.iam, "iam_geometry_measure",
        parameters={"operation": "surface-difference", "from_id": _clip(from_id.strip(), 120),
                    "to_id": _clip(to_id.strip(), 120), "resolution": resolution},
        coverage={"matched_samples": matched, "total_samples": total,
                  "coverage_ratio": _round(coverage)},
        quality={"deterministic": True, "approximate": True,
                 "method": "vertical_heightfield_sampling", "resolution": resolution},
        units={"length": "m", "area": "m2", "volume": "m3"},
    )
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_geometry_measure"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "context": context,
    }
    if warnings:
        corpus["warnings"] = warnings
    _store_local_result(workspace, corpus)
    return {"ok": True, "corpus": corpus}


def verb_geometry_measure(options):
    args, error = _json_request(options)
    if error is not None:
        raise RuntimeError(error)
    operation = args.get("operation")
    if operation not in ("distance", "surface-difference", "clearance",
                         "section-summary", "corridor-summary", "registration", "sensitivity"):
        return {"ok": False, "refused": "operation must be distance, surface-difference, clearance, section-summary, corridor-summary, registration or sensitivity"}
    try:
        with _open_project(options.project) as port:
            view = _ProjectView(port, __import__("iam"))
            key = _cache_key(options.project, port, "geometry-measure", args)
            cached = _cache_read(options.workspace, key)
            if cached is not None:
                return cached
            if operation == "distance":
                result = _measure_distance(view, options.workspace, args)
            elif operation == "surface-difference":
                result = _measure_surface_difference(view, options.workspace, args)
            elif operation == "clearance":
                result = _measure_clearance(view, options.workspace, args)
            elif operation == "section-summary":
                result = _measure_section_summary(view, options.workspace, args)
            elif operation == "corridor-summary":
                result = _measure_corridor_summary(view, options.workspace, args)
            elif operation == "registration":
                result = _measure_registration(view, options.workspace, args)
            else:
                result = _measure_sensitivity(view, options.workspace, args)
            return _cache_store(options.workspace, key, result)
    except Exception as error:
        if isinstance(error, (LookupError, OSError, ValueError)):
            return {"ok": False, "refused": str(error)}
        raise


def _result_field(item, field):
    if not field:
        return item
    if isinstance(item, str) and field in ("text", "value"):
        return item
    current = item
    for segment in field.split("."):
        if isinstance(current, dict) and segment in current:
            current = current[segment]
        else:
            return None
    return current


def _scalar_equal(first, second):
    if isinstance(first, bool) or isinstance(second, bool):
        return isinstance(first, bool) and isinstance(second, bool) and first == second
    if isinstance(first, (int, float)) and isinstance(second, (int, float)):
        return float(first) == float(second)
    return str(first).casefold() == str(second).casefold()


def _result_condition_matches(item, condition):
    field = condition.get("field")
    operation = condition.get("op", "eq")
    expected = condition.get("value")
    value = _result_field(item, field)
    if operation == "contains":
        if value is None or expected is None:
            return False
        haystack = value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        return str(expected).casefold() in haystack.casefold()
    if operation == "eq":
        return _scalar_equal(value, expected)
    if operation == "ne":
        return not _scalar_equal(value, expected)
    if value is None:
        return False
    try:
        left = float(value)
        right = float(expected)
    except (TypeError, ValueError):
        left = str(value).casefold()
        right = str(expected).casefold()
    if operation == "gt":
        return left > right
    if operation == "gte":
        return left >= right
    if operation == "lt":
        return left < right
    if operation == "lte":
        return left <= right
    return False


def _result_sort_key(field):
    def key(item):
        value = _result_field(item, field)
        if value is None:
            return (2, "")
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return (0, float(value))
        return (1, str(value).casefold())
    return key


def _result_statistics(items, field):
    values = []
    for item in items:
        value = _result_field(item, field)
        if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value)):
            values.append(float(value))
    if not values:
        return {"count": 0}
    values.sort()
    return {
        "count": len(values),
        "min": _round(values[0]),
        "max": _round(values[-1]),
        "sum": _round(sum(values)),
        "mean": _round(sum(values) / len(values)),
        "p50": _round(_quantile(values, 0.5)),
    }


def _bound_result_corpus(corpus, limit=6000):
    def size():
        return len(json.dumps(corpus, ensure_ascii=False).encode("utf-8"))
    if size() <= limit:
        return corpus
    corpus["truncated"] = True
    for key in ("findings", "warnings", "artifacts"):
        items = corpus.get(key)
        if not isinstance(items, list):
            continue
        while items and size() > limit:
            items.pop()
    if size() > limit and isinstance(corpus.get("metrics"), dict):
        for key in list(corpus["metrics"].keys()):
            if size() <= limit:
                break
            if key in ("matched", "returned", "offset", "next_offset", "groups"):
                continue
            corpus["metrics"].pop(key, None)
    if size() > limit and isinstance(corpus.get("summary"), str):
        corpus["summary"] = corpus["summary"][:200]
    return corpus


def _result_query_load(workspace, result_id):
    if not workspace:
        return None, "A workspace is needed to read local results."
    if not isinstance(result_id, str) or not LOCAL_RESULT_ID.fullmatch(result_id):
        return None, "result_id must be a result artifact id from an earlier analysis"
    try:
        results = _result_store_root(workspace)
    except Exception as error:
        return None, str(error)
    target = (results / (result_id + ".json")).resolve()
    if not target.is_relative_to(results):
        return None, "result_id escapes the local result store"
    if not target.is_file():
        return None, "no local result named %s" % result_id
    try:
        payload = json.loads(target.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None, "local result %s could not be read" % result_id
    if not isinstance(payload, dict) or payload.get("schema") != LOCAL_RESULT_SCHEMA \
            or not isinstance(payload.get("corpus"), dict):
        return None, "local result %s is not a valid result record" % result_id
    return payload, None


def verb_result_query(options):
    args, error = _json_request(options)
    if error is not None:
        raise RuntimeError(error)
    result_id = args.get("result_id")
    payload, error = _result_query_load(options.workspace, result_id)
    if error is not None:
        return {"ok": False, "refused": error}
    section = args.get("section") or "findings"
    if section not in ("findings", "warnings", "metrics", "summary", "all"):
        return {"ok": False, "refused": "section must be findings, warnings, metrics, summary or all"}
    filter_text = args.get("filter")
    if filter_text is not None and not isinstance(filter_text, str):
        return {"ok": False, "refused": "filter must be a string"}
    where = args.get("where") or []
    if not isinstance(where, list) or len(where) > 16:
        return {"ok": False, "refused": "where must be a list of at most 16 conditions"}
    conditions = []
    for condition in where:
        if not isinstance(condition, dict):
            return {"ok": False, "refused": "each where condition must be an object"}
        field = condition.get("field")
        operation = condition.get("op", "eq")
        expected = condition.get("value")
        if not isinstance(field, str) or not field:
            return {"ok": False, "refused": "where.field must be a non-empty string"}
        if operation not in ("eq", "ne", "gt", "gte", "lt", "lte", "contains"):
            return {"ok": False, "refused": "where.op must be eq, ne, gt, gte, lt, lte or contains"}
        if not isinstance(expected, (str, int, float, bool)) and expected is not None:
            return {"ok": False, "refused": "where.value must be a scalar"}
        conditions.append({"field": field, "op": operation, "value": expected})
    sort_field = args.get("sort")
    if sort_field is not None and (not isinstance(sort_field, str) or not sort_field):
        return {"ok": False, "refused": "sort must be a non-empty field path"}
    descending = args.get("descending", False)
    if not isinstance(descending, bool):
        return {"ok": False, "refused": "descending must be a boolean"}
    aggregate_field = args.get("aggregate_field")
    group_by = args.get("group_by")
    for name, value in (("aggregate_field", aggregate_field), ("group_by", group_by)):
        if value is not None and (not isinstance(value, str) or not value):
            return {"ok": False, "refused": "%s must be a non-empty field path" % name}
    try:
        offset = _number(args.get("offset", 0), "offset", integer=True, minimum=0)
        limit = _number(args.get("limit", 10), "limit", integer=True, minimum=1, maximum=10)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    local = payload["corpus"]
    local_metrics = _copydict(local.get("metrics"))
    local_warnings = local.get("warnings") if isinstance(local.get("warnings"), list) else []
    local_findings = payload.get("records") if isinstance(payload.get("records"), list) else (
        local.get("findings") if isinstance(local.get("findings"), list) else [])
    parameters = {
        "section": section, "offset": offset, "limit": limit,
        "filtered": bool(filter_text), "where_conditions": len(conditions),
        "sort": _clip(sort_field or "", 80), "descending": descending,
        "aggregate_field": _clip(aggregate_field or "", 80),
        "group_by": _clip(group_by or "", 80),
    }
    context = {
        "algorithm": "iam_result_query",
        "result_id": result_id,
        "parameters": parameters,
        "quality": {"deterministic": True},
    }

    if section in ("metrics", "summary"):
        if section == "metrics":
            corpus = {
                "schema": CORPUS_SCHEMA,
                "source": {"kind": "tool", "id": "iam_result_query"},
                "summary": "Result %s metrics." % result_id,
                "metrics": local_metrics,
                "context": context,
            }
        else:
            corpus = {
                "schema": CORPUS_SCHEMA,
                "source": {"kind": "tool", "id": "iam_result_query"},
                "summary": _clip(local.get("summary") or "Local result %s." % result_id, 2000),
                "context": context,
            }
        context["coverage"] = {"complete": True}
        return {"ok": True, "corpus": _bound_result_corpus(corpus)}

    source = local_warnings if section == "warnings" else local_findings
    if section == "all":
        source = local_findings
    filtered = []
    filter_key = filter_text.casefold() if isinstance(filter_text, str) and filter_text else None
    for item in source:
        if filter_key is not None:
            haystack = json.dumps(item, ensure_ascii=False, sort_keys=True).casefold()
            if filter_key not in haystack:
                continue
        if conditions and not all(_result_condition_matches(item, condition) for condition in conditions):
            continue
        filtered.append(item)

    findings = []
    metrics = {"total": len(source), "matched": len(filtered), "offset": offset}
    warnings = []
    if group_by is not None:
        groups = {}
        for item in filtered:
            raw_key = _result_field(item, group_by)
            if isinstance(raw_key, (str, int, float, bool)) and raw_key is not None:
                value = raw_key
            else:
                value = _clip(json.dumps(raw_key, ensure_ascii=False) if raw_key is not None else "none", 120)
            slot = repr(value)
            if slot not in groups:
                groups[slot] = {"value": value, "items": []}
            groups[slot]["items"].append(item)
        rows = []
        for entry in groups.values():
            items = entry["items"]
            row = {"group": entry["value"], "count": len(items)}
            if aggregate_field is not None:
                stats = _result_statistics(items, aggregate_field)
                for key in ("count", "min", "max", "sum", "mean", "p50"):
                    if key in stats and key != "count":
                        row[key] = stats[key]
                row["numeric_count"] = stats.get("count", 0)
            rows.append(row)
        if sort_field is not None:
            rows.sort(key=_result_sort_key(sort_field), reverse=descending)
        else:
            rows.sort(key=lambda row: (-row["count"], str(row["group"]).casefold()))
        matched = len(rows)
        page = rows[offset:offset + limit]
        metrics["matched"] = len(filtered)
        metrics["groups"] = matched
        metrics["returned"] = len(page)
        if offset + len(page) < matched:
            metrics["next_offset"] = offset + len(page)
        findings = [_clean_scalar(row) for row in page]
        summary = "Result %s: %d group(s) over %d matched record(s); returned %d." % (
            result_id, matched, len(filtered), len(page))
    elif aggregate_field is not None:
        stats = _result_statistics(filtered, aggregate_field)
        metrics["returned"] = 0
        metrics["aggregate"] = stats
        summary = "Result %s: aggregate of %s over %d matched record(s)." % (
            result_id, aggregate_field, len(filtered))
    else:
        if sort_field is not None:
            filtered.sort(key=_result_sort_key(sort_field), reverse=descending)
        matched = len(filtered)
        page = filtered[offset:offset + limit]
        metrics["returned"] = len(page)
        if offset + len(page) < matched:
            metrics["next_offset"] = offset + len(page)
        findings = [item if isinstance(item, str) else _clean_scalar(item) for item in page]
        summary = "Result %s: %d of %d record(s) matched; returned %d starting at offset %d." % (
            result_id, matched, len(source), len(page), offset)
    coverage_matched = metrics.get("matched", len(filtered))
    if group_by is not None:
        coverage_matched = metrics.get("groups", 0)
    context["coverage"] = {"total": len(source), "matched": coverage_matched,
                           "returned": metrics.get("returned", 0),
                           "complete": offset + metrics.get("returned", 0) >= coverage_matched}
    if section == "all":
        metrics["source_metrics"] = local_metrics
        if local_warnings:
            warnings.extend(local_warnings[:10])
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_result_query"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "context": context,
    }
    if findings:
        corpus["findings"] = [item for item in findings if item is not None]
    if warnings:
        corpus["warnings"] = warnings
    return {"ok": True, "corpus": _bound_result_corpus(corpus)}


# --------------------------------------------------------------------------
# P1 analysis: block models, drillholes and section/corridor summaries.
# --------------------------------------------------------------------------

BLOCK_MODEL_MAX_CELLS = 2_500_000
BLOCK_MODEL_SPATIAL_MAX_CELLS = 200_000
MAX_BLOCK_GROUPS = 50
MAX_DRILL_COMPOSITES = 5000


def _spatial_filters(args):
    bbox = None
    sphere = None
    if args.get("bbox") is not None:
        raw = args.get("bbox")
        if not isinstance(raw, (list, tuple)) or len(raw) != 6:
            raise ValueError("bbox must be [minX, minY, minZ, maxX, maxY, maxZ]")
        values = [_number(value, "bbox") for value in raw]
        if values[0] > values[3] or values[1] > values[4] or values[2] > values[5]:
            raise ValueError("bbox minimums must not exceed maximums")
        bbox = (values[0], values[1], values[2], values[3], values[4], values[5])
    if args.get("sphere") is not None:
        raw = args.get("sphere")
        if not isinstance(raw, dict):
            raise ValueError("sphere must be an object with center and radius")
        center = raw.get("center")
        radius = _number(raw.get("radius"), "sphere.radius", minimum=0.0)
        if not isinstance(center, (list, tuple)) or len(center) != 3:
            raise ValueError("sphere.center must be [x, y, z]")
        sphere = (tuple(_number(value, "sphere.center") for value in center), radius)
    return bbox, sphere


def _find_field(view, target, fields=None):
    if not isinstance(target, str) or not target.strip():
        raise ValueError("field must be a non-empty field id or name")
    fields = fields if fields is not None else view.fields()
    key = target.strip().casefold()
    matched = [field for field in fields if str(field.get("id", "")).casefold() == key]
    if not matched:
        matched = [field for field in fields if str(field.get("name", "")).casefold() == key]
    if not matched:
        names = sorted({str(field.get("name") or field.get("id")) for field in fields})[:12]
        raise ValueError("no field named %r; available fields: %s" % (target, ", ".join(names) or "none"))
    return matched


def _field_display(field):
    return _clip(str(field.get("name") or field.get("id") or "?"), 120)


def _field_unit(field):
    unit = field.get("unit") if isinstance(field, dict) else None
    return _clip(str(unit), 40) if isinstance(unit, str) and unit else ""


def _cell_condition_matches(value, operation, expected):
    if operation == "eq":
        return _scalar_equal(value, expected)
    if operation == "ne":
        return not _scalar_equal(value, expected)
    if operation == "contains":
        if value is None or expected is None:
            return False
        return str(expected).casefold() in str(value).casefold()
    if value is None:
        return False
    try:
        left = float(value)
        right = float(expected)
    except (TypeError, ValueError):
        left = str(value).casefold()
        right = str(expected).casefold()
    if operation == "gt":
        return left > right
    if operation == "gte":
        return left >= right
    if operation == "lt":
        return left < right
    if operation == "lte":
        return left <= right
    return False


def _block_model_columns(view, model_id):
    result = []
    seen = set()
    for column_id, field_id, element_id, geometry_id in view.attribute_columns():
        if geometry_id == model_id or element_id == model_id:
            if column_id not in seen:
                seen.add(column_id)
                result.append((column_id, field_id))
                continue
        try:
            if element_id and model_id.split("-dimine-")[0] in column_id:
                if column_id not in seen:
                    seen.add(column_id)
                    result.append((column_id, field_id))
        except Exception:
            pass
    return result


def _read_leaf_volumes(port, model_id, cell_count):
    values = []
    offset = 0
    while offset < cell_count:
        page = port.block_leaf_volumes(model_id, offset, min(4096, cell_count - offset))
        if not page:
            break
        values.extend(float(value) for value in page)
        offset += len(page)
    return values


def _read_column_values(view, column_id):
    try:
        values = view.port.attribute_values(column_id)
    except Exception:
        return []
    return list(values) if isinstance(values, (list, tuple)) else []


def _block_model_field_columns(view, model_id):
    columns = _block_model_columns(view, model_id)
    fields = view.fields()
    by_id = {str(field.get("id")): field for field in fields if field.get("id") is not None}
    mapping = {}
    for column_id, field_id in columns:
        if field_id in mapping:
            continue
        field = by_id.get(field_id)
        if field is None:
            field = {"id": field_id, "name": field_id, "unit": "", "value_type": "unknown",
                     "numeric": False}
            by_id[field_id] = field
            fields = fields + [field]
        mapping[field_id] = (column_id, field)
    return columns, mapping, fields


def _block_model_aggregate(view, workspace, args):
    model_id = args.get("block_model")
    if not isinstance(model_id, str) or not model_id.strip():
        return {"ok": False, "refused": "aggregate needs a block_model id"}
    model_id = model_id.strip()
    available = list(view.ids("block_model"))
    if model_id not in available:
        return {"ok": False, "refused": "no block model with id %r; available: %s"
                % (model_id, ", ".join(available) or "none")}
    try:
        cell_count = int(view.port.block_model_cell_count(model_id))
    except Exception as error:
        return {"ok": False, "refused": "reading block model cells failed: %s" % error}
    if cell_count <= 0:
        return {"ok": False, "refused": "block model %r has no active cells" % model_id}
    if cell_count > BLOCK_MODEL_MAX_CELLS:
        return {"ok": False, "refused": "block model has %d cells, above the %d cell analysis limit"
                % (cell_count, BLOCK_MODEL_MAX_CELLS)}
    columns, field_columns, fields = _block_model_field_columns(view, model_id)
    if not field_columns:
        return {"ok": False, "refused": "block model %r exposes no attribute columns" % model_id}
    try:
        bbox, sphere = _spatial_filters(args)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    if (bbox is not None or sphere is not None) and cell_count > BLOCK_MODEL_SPATIAL_MAX_CELLS:
        return {"ok": False, "refused": "spatial cell filtering is limited to %d cells; this model has %d"
                % (BLOCK_MODEL_SPATIAL_MAX_CELLS, cell_count)}

    try:
        group_field = None
        if args.get("group_by") is not None:
            matches = _find_field(view, args.get("group_by"), fields)
            if len(matches) > 1:
                return {"ok": False, "refused": "group_by %r matches more than one field; use its id"
                        % args.get("group_by")}
            group_field = matches[0]
            if str(group_field.get("id")) not in field_columns:
                return {"ok": False, "refused": "group_by field %r is not a column of block model %r"
                        % (_field_display(group_field), model_id)}
    except ValueError as error:
        return {"ok": False, "refused": str(error)}

    requested_fields = args.get("fields")
    aggregate_fields = []
    if requested_fields is not None:
        if not isinstance(requested_fields, list) or not requested_fields:
            return {"ok": False, "refused": "fields must be a non-empty list of field ids or names"}
        for target in requested_fields:
            try:
                matches = _find_field(view, target, fields)
            except ValueError as error:
                return {"ok": False, "refused": str(error)}
            if len(matches) > 1:
                return {"ok": False, "refused": "field %r matches more than one field; use its id" % target}
            field = matches[0]
            if str(field.get("id")) not in field_columns:
                return {"ok": False, "refused": "field %r is not a column of block model %r"
                        % (_field_display(field), model_id)}
            if field.get("numeric") is False:
                return {"ok": False, "refused": "field %r is not numeric" % _field_display(field)}
            aggregate_fields.append(field)
    else:
        for column_id, field_id in columns:
            column, field = field_columns[field_id]
            if field.get("numeric") is False:
                continue
            if group_field is not None and str(field.get("id")) == str(group_field.get("id")):
                continue
            aggregate_fields.append(field)
        if not aggregate_fields:
            return {"ok": False, "refused": "block model has no numeric columns to aggregate"}
    if not aggregate_fields:
        return {"ok": False, "refused": "no numeric fields selected for aggregation"}

    try:
        density = None
        if args.get("density") is not None:
            density = _number(args.get("density"), "density")
            if density <= 0:
                raise ValueError("density must be positive")
        top_k = _number(args.get("top_k", 0), "top_k", integer=True, minimum=0, maximum=20)
        histogram_bins = _number(args.get("histogram_bins", 0), "histogram_bins",
                                 integer=True, minimum=0, maximum=16)
        offset = _number(args.get("offset", 0), "offset", integer=True, minimum=0)
        limit = _number(args.get("limit", 50), "limit", integer=True, minimum=1, maximum=200)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    top_field = None
    if top_k > 0:
        if args.get("top_field") is not None:
            try:
                matches = _find_field(view, args.get("top_field"), fields)
            except ValueError as error:
                return {"ok": False, "refused": str(error)}
            if len(matches) > 1:
                return {"ok": False, "refused": "top_field %r matches more than one field" % args.get("top_field")}
            top_field = matches[0]
            if str(top_field.get("id")) not in field_columns:
                return {"ok": False, "refused": "top_field is not a column of block model %r" % model_id}
        else:
            top_field = aggregate_fields[0]

    filters = args.get("filters") or []
    if not isinstance(filters, list) or len(filters) > 16:
        return {"ok": False, "refused": "filters must be a list of at most 16 conditions"}
    filter_specs = []
    for condition in filters:
        if not isinstance(condition, dict):
            return {"ok": False, "refused": "each filter must be an object"}
        try:
            matches = _find_field(view, condition.get("field"), fields)
        except ValueError as error:
            return {"ok": False, "refused": str(error)}
        if len(matches) > 1:
            return {"ok": False, "refused": "filter field %r matches more than one field" % condition.get("field")}
        field = matches[0]
        if str(field.get("id")) not in field_columns:
            return {"ok": False, "refused": "filter field %r is not a column of block model %r"
                    % (_field_display(field), model_id)}
        operation = condition.get("op", "eq")
        if operation not in ("eq", "ne", "gt", "gte", "lt", "lte", "contains"):
            return {"ok": False, "refused": "filter op must be eq, ne, gt, gte, lt, lte or contains"}
        expected = condition.get("value")
        if not isinstance(expected, (str, int, float, bool)) and expected is not None:
            return {"ok": False, "refused": "filter value must be a scalar"}
        filter_specs.append((field_columns[str(field.get("id"))][0], operation, expected))

    volumes = _read_leaf_volumes(view.port, model_id, cell_count)
    if len(volumes) != cell_count:
        return {"ok": False, "refused": "block model leaf volume count (%d) does not match cell count (%d)"
                % (len(volumes), cell_count)}
    mask = bytearray(b"\x01") * cell_count
    for column_id, operation, expected in filter_specs:
        values = _read_column_values(view, column_id)
        for index in range(cell_count):
            if not mask[index]:
                continue
            value = values[index] if index < len(values) else None
            if not _cell_condition_matches(value, operation, expected):
                mask[index] = 0
    if bbox is not None or sphere is not None:
        for index in range(cell_count):
            if not mask[index]:
                continue
            try:
                center = view.port.block_cell_center(model_id, index, True)
            except Exception as error:
                return {"ok": False, "refused": "reading cell center failed: %s" % error}
            x, y, z = float(center[0]), float(center[1]), float(center[2])
            if bbox is not None and not (bbox[0] <= x <= bbox[3] and bbox[1] <= y <= bbox[4]
                                         and bbox[2] <= z <= bbox[5]):
                mask[index] = 0
                continue
            if sphere is not None:
                cx, cy, cz = sphere[0]
                dx, dy, dz = x - cx, y - cy, z - cz
                if dx * dx + dy * dy + dz * dz > sphere[1] * sphere[1]:
                    mask[index] = 0

    group_labels = []
    group_ids = {}
    cell_group = [-1] * cell_count
    group_values = None
    if group_field is not None:
        group_values = _read_column_values(view, field_columns[str(group_field.get("id"))][0])
    for index in range(cell_count):
        if not mask[index]:
            continue
        raw = group_values[index] if group_values is not None and index < len(group_values) else None
        if group_values is None:
            slot_key = "all"
            label = "all"
        elif raw is None:
            slot_key = "null"
            label = "null"
        elif isinstance(raw, (str, int, float, bool)):
            slot_key = repr(raw)
            label = _clip(raw, 120) if isinstance(raw, str) else raw
        else:
            slot_key = repr(raw)
            label = _clip(str(raw), 120)
        if slot_key not in group_ids:
            if len(group_labels) >= MAX_BLOCK_GROUPS:
                return {"ok": False, "refused": "group_by produced more than %d groups; add filters or choose a lower-cardinality field"
                        % MAX_BLOCK_GROUPS}
            group_ids[slot_key] = len(group_labels)
            group_labels.append(label)
        cell_group[index] = group_ids[slot_key]
    group_count = len(group_labels)
    matched_cells = sum(1 for value in mask if value)
    group_cell_counts = [0] * group_count
    group_volumes = [0.0] * group_count
    total_volume = 0.0
    for index in range(cell_count):
        group_index = cell_group[index]
        if group_index < 0:
            continue
        group_cell_counts[group_index] += 1
        group_volumes[group_index] += volumes[index]
        total_volume += volumes[index]

    records = []
    for field in aggregate_fields:
        field_id = str(field.get("id"))
        column_id = field_columns[field_id][0]
        values = _read_column_values(view, column_id)
        buckets = [[] for _ in range(group_count)]
        sums = [0.0] * group_count
        squares = [0.0] * group_count
        weighted_sums = [0.0] * group_count
        weighted_volumes = [0.0] * group_count
        nulls = [0] * group_count
        for index in range(cell_count):
            group_index = cell_group[index]
            if group_index < 0:
                continue
            value = values[index] if index < len(values) else None
            if value is None:
                nulls[group_index] += 1
                continue
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                continue
            number = float(value)
            if not math.isfinite(number):
                continue
            buckets[group_index].append(number)
            sums[group_index] += number
            squares[group_index] += number * number
            weighted_sums[group_index] += volumes[index] * number
            weighted_volumes[group_index] += volumes[index]
        field_name = _field_display(field)
        for group_index, group_label in enumerate(group_labels):
            numbers = buckets[group_index]
            numbers.sort()
            count = len(numbers)
            record = {
                "group": group_label,
                "field": field_name,
                "cells": group_cell_counts[group_index],
                "volume": _round(group_volumes[group_index]),
                "numeric_count": count,
                "null_count": nulls[group_index],
            }
            if count > 0:
                mean = sums[group_index] / count
                record.update({
                    "mean": _round(mean),
                    "weighted_mean": _round(weighted_sums[group_index] / weighted_volumes[group_index])
                    if weighted_volumes[group_index] > 0 else None,
                    "min": _round(numbers[0]),
                    "max": _round(numbers[-1]),
                    "stddev": _round(math.sqrt(max(0.0, squares[group_index] / count - mean * mean))),
                    "p05": _round(_quantile(numbers, 0.05)),
                    "p50": _round(_quantile(numbers, 0.50)),
                    "p95": _round(_quantile(numbers, 0.95)),
                })
            if density is not None:
                record["tonnage"] = _round(group_volumes[group_index] * density)
                record["metal"] = _round(weighted_sums[group_index] * density) if count > 0 else None
            records.append({key: value for key, value in record.items() if value is not None})
            if histogram_bins > 0 and count > 0:
                low, high = numbers[0], numbers[-1]
                if low == high:
                    records.append({"kind": "histogram", "group": group_label, "field": field_name,
                                    "low": _round(low), "high": _round(high), "count": count})
                else:
                    width = (high - low) / histogram_bins
                    counts = [0] * histogram_bins
                    for number in numbers:
                        slot = int((number - low) / width)
                        slot = histogram_bins - 1 if slot >= histogram_bins else max(0, slot)
                        counts[slot] += 1
                    for slot, amount in enumerate(counts):
                        records.append({
                            "kind": "histogram", "group": group_label, "field": field_name,
                            "low": _round(low + width * slot),
                            "high": _round(low + width * (slot + 1)),
                            "count": amount,
                        })
        if top_k > 0 and str(top_field.get("id")) == field_id:
            scored = []
            for index in range(cell_count):
                if cell_group[index] < 0:
                    continue
                value = values[index] if index < len(values) else None
                if isinstance(value, bool) or not isinstance(value, (int, float)):
                    continue
                if math.isfinite(float(value)):
                    scored.append((float(value), index))
            scored.sort(key=lambda item: (-item[0], item[1]))
            for value, index in scored[:top_k]:
                group_index = cell_group[index]
                records.append({
                    "kind": "top_cell", "cell_index": index, "field": field_name,
                    "value": _round(value), "volume": _round(volumes[index]),
                    "group": group_labels[group_index],
                })
    all_findings = records
    total_records = len(all_findings)
    findings = all_findings[offset:offset + limit][:CORPUS_ITEMS_MAX]
    warnings = []
    if total_records > CORPUS_ITEMS_MAX:
        warnings.append("Findings show at most %d records; use the result reference to page all %d records."
                        % (CORPUS_ITEMS_MAX, total_records))
    if matched_cells == 0:
        warnings.append("No block model cells matched the filters.")
    metrics = {
        "cells": cell_count,
        "matched_cells": matched_cells,
        "groups": group_count,
        "fields": len(aggregate_fields),
        "volume": _round(total_volume),
    }
    if density is not None:
        metrics["tonnage"] = _round(total_volume * density)
    if offset + len(findings) < total_records:
        metrics["next_offset"] = offset + len(findings)
    field_units = {}
    for field in aggregate_fields:
        unit = _field_unit(field)
        if unit and unit != "1":
            field_units[_field_display(field)] = unit
    units = {"length": "m", "volume": "m3"}
    if density is not None:
        units["mass"] = "t"
    if field_units:
        units["fields"] = field_units
    parameters = {
        "mode": "aggregate",
        "block_model": _clip(model_id, 120),
        "group_by": _field_display(group_field) if group_field is not None else "",
        "fields": _clip(",".join(_field_display(field) for field in aggregate_fields), 200),
        "filters": len(filter_specs),
        "spatial": "bbox" if bbox is not None else "sphere" if sphere is not None else "none",
        "top_k": top_k,
    }
    if density is not None:
        parameters["density"] = density
    context = _project_envelope(
        view.port, view.iam, "iam_block_model_query",
        parameters=parameters,
        coverage={"cells": cell_count, "matched_cells": matched_cells,
                  "groups": group_count, "complete": True},
        quality={"deterministic": True, "method": "leaf_cell_scan"},
        units=units,
    )
    summary = "Block model %s: %d of %d cell(s) in %d group(s); volume %.6g m3." % (
        model_id, matched_cells, cell_count, group_count, total_volume)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_block_model_query"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "findings": findings,
        "context": context,
    }
    if warnings:
        corpus["warnings"] = warnings
    if total_records > len(findings):
        corpus["truncated"] = True
    _store_local_result(workspace, corpus, all_findings)
    return {"ok": True, "corpus": corpus}


def _block_model_layout(resource):
    if not isinstance(resource, dict):
        return None
    keys = ("origin", "block_size", "count_x", "count_y", "count_z", "u_axis", "v_axis", "w_axis",
            "u_cell_sizes", "v_cell_sizes", "w_cell_sizes")
    value = {}
    for key in keys:
        if key in resource:
            value[key] = resource[key]
    return json.dumps(value, sort_keys=True, ensure_ascii=False)


def _block_model_diff(view, workspace, args):
    model_id = args.get("block_model")
    other_path = args.get("other_project")
    if not isinstance(model_id, str) or not model_id.strip():
        return {"ok": False, "refused": "diff needs a block_model id"}
    if not isinstance(other_path, str) or not other_path.strip():
        return {"ok": False, "refused": "diff needs other_project"}
    model_id = model_id.strip()
    other_path = other_path.strip()
    if model_id not in view.ids("block_model"):
        return {"ok": False, "refused": "no block model with id %r in the first project" % model_id}
    try:
        tolerance = _number(args.get("tolerance", 0.0), "tolerance", minimum=0.0)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    try:
        with _open_project(other_path) as other_port:
            other_view = _ProjectView(other_port, view.iam)
            if model_id not in other_view.ids("block_model"):
                available = list(other_view.ids("block_model"))
                return {"ok": False, "refused": "no block model with id %r in the second project; available: %s"
                        % (model_id, ", ".join(available) or "none")}
            layout_a = _block_model_layout(view.port.resource(view.a.RESOURCE_BLOCK_MODEL, model_id))
            layout_b = _block_model_layout(other_view.port.resource(view.a.RESOURCE_BLOCK_MODEL, model_id))
            if layout_a != layout_b:
                return {"ok": False, "refused": "the two block model layouts differ; diff requires aligned cells"}
            cell_count = int(view.port.block_model_cell_count(model_id))
            other_cells = int(other_view.port.block_model_cell_count(model_id))
            if cell_count != other_cells:
                return {"ok": False, "refused": "block model cell counts differ (%d vs %d)" % (cell_count, other_cells)}
            if cell_count <= 0:
                return {"ok": False, "refused": "block model has no active cells"}
            if cell_count > BLOCK_MODEL_MAX_CELLS:
                return {"ok": False, "refused": "block model has %d cells, above the %d cell analysis limit"
                        % (cell_count, BLOCK_MODEL_MAX_CELLS)}
            _, mapping_a, fields_a = _block_model_field_columns(view, model_id)
            _, mapping_b, fields_b = _block_model_field_columns(other_view, model_id)
            volumes_a = _read_leaf_volumes(view.port, model_id, cell_count)
            volumes_b = _read_leaf_volumes(other_view.port, model_id, cell_count)
            if len(volumes_a) != cell_count or len(volumes_b) != cell_count:
                return {"ok": False, "refused": "leaf volume counts do not match cell count"}
            targets = args.get("fields")
            pairs = []
            warnings = []
            if targets is not None:
                if not isinstance(targets, list) or not targets:
                    return {"ok": False, "refused": "fields must be a non-empty list"}
                for target in targets:
                    try:
                        match_a = _find_field(view, target, fields_a)
                        match_b = _find_field(other_view, target, fields_b)
                    except ValueError as error:
                        return {"ok": False, "refused": str(error)}
                    if len(match_a) > 1 or len(match_b) > 1:
                        return {"ok": False, "refused": "field %r is ambiguous; use its id" % target}
                    field_a, field_b = match_a[0], match_b[0]
                    if str(field_a.get("id")) not in mapping_a or str(field_b.get("id")) not in mapping_b:
                        return {"ok": False, "refused": "field %r is not a column of both models" % target}
                    pairs.append((field_a, field_b))
            else:
                by_name_b = {str(field.get("name") or field.get("id")).casefold(): field
                             for _column_id, field in mapping_b.values()}
                for field_a in mapping_a.values():
                    if field_a.get("numeric") is False:
                        continue
                    field_b = mapping_b.get(str(field_a.get("id")))[1] \
                        if str(field_a.get("id")) in mapping_b else by_name_b.get(
                            str(field_a.get("name") or field_a.get("id")).casefold())
                    if field_b is None:
                        warnings.append("Field %s is not present in the second project." % _field_display(field_a))
                        continue
                    pairs.append((field_a, field_b))
            if not pairs:
                return {"ok": False, "refused": "no common numeric fields to compare"}
            changed_any = bytearray(cell_count)
            records = []
            for field_a, field_b in pairs:
                values_a = _read_column_values(view, mapping_a[str(field_a.get("id"))][0])
                values_b = _read_column_values(other_view, mapping_b[str(field_b.get("id"))][0])
                pairs_count = 0
                changed = 0
                missing_a = 0
                missing_b = 0
                delta_sum = 0.0
                delta_min = None
                delta_max = None
                weighted_sum = 0.0
                weighted_volume = 0.0
                for index in range(cell_count):
                    value_a = values_a[index] if index < len(values_a) else None
                    value_b = values_b[index] if index < len(values_b) else None
                    valid_a = isinstance(value_a, (int, float)) and not isinstance(value_a, bool)
                    valid_b = isinstance(value_b, (int, float)) and not isinstance(value_b, bool)
                    if not valid_a and not valid_b:
                        continue
                    if not valid_a:
                        missing_a += 1
                        continue
                    if not valid_b:
                        missing_b += 1
                        continue
                    number_a, number_b = float(value_a), float(value_b)
                    if not (math.isfinite(number_a) and math.isfinite(number_b)):
                        continue
                    pairs_count += 1
                    delta = number_b - number_a
                    delta_sum += delta
                    weighted_sum += volumes_b[index] * delta
                    weighted_volume += volumes_b[index]
                    delta_min = delta if delta_min is None else min(delta_min, delta)
                    delta_max = delta if delta_max is None else max(delta_max, delta)
                    if abs(delta) > tolerance:
                        changed += 1
                        changed_any[index] = 1
                record = {
                    "kind": "field_diff",
                    "field": _field_display(field_a),
                    "cells_compared": pairs_count,
                    "changed": changed,
                    "missing_in_first": missing_a,
                    "missing_in_second": missing_b,
                    "mean_delta": _round(delta_sum / pairs_count) if pairs_count else None,
                    "weighted_mean_delta": _round(weighted_sum / weighted_volume) if weighted_volume > 0 else None,
                    "min_delta": _round(delta_min),
                    "max_delta": _round(delta_max),
                }
                records.append({key: value for key, value in record.items() if value is not None})
            volume_current = sum(volumes_a)
            volume_other = sum(volumes_b)
            changed_cells = sum(1 for value in changed_any if value)
            metrics = {
                "cells_current": cell_count,
                "cells_other": other_cells,
                "changed_cells": changed_cells,
                "fields_compared": len(pairs),
                "volume_current": _round(volume_current),
                "volume_other": _round(volume_other),
                "volume_delta": _round(volume_other - volume_current),
            }
            context = _project_envelope(
                view.port, view.iam, "iam_block_model_query",
                parameters={"mode": "diff", "block_model": _clip(model_id, 120),
                            "fields": len(pairs), "tolerance": tolerance},
                coverage={"cells": cell_count, "cells_compared": cell_count,
                          "changed_cells": changed_cells, "complete": True},
                quality={"deterministic": True, "method": "aligned_cell_diff"},
                units={"length": "m", "volume": "m3"},
            )
            context["other_project_revision"] = None
            try:
                context["other_project_revision"] = other_view.port.revision
            except Exception:
                context.pop("other_project_revision", None)
            summary = "Block model %s diff over %d cell(s): %d changed cell(s); fields compared %d." % (
                model_id, cell_count, changed_cells, len(pairs))
            corpus = {
                "schema": CORPUS_SCHEMA,
                "source": {"kind": "tool", "id": "iam_block_model_query"},
                "summary": _clip(summary, 2000),
                "metrics": metrics,
                "findings": records[:CORPUS_ITEMS_MAX],
                "context": context,
            }
            if warnings:
                corpus["warnings"] = warnings[:CORPUS_ITEMS_MAX]
            if len(records) > CORPUS_ITEMS_MAX:
                corpus["truncated"] = True
            _store_local_result(workspace, corpus, records)
            return {"ok": True, "corpus": corpus}
    except Exception as error:
        if isinstance(error, (LookupError, OSError, ValueError)):
            return {"ok": False, "refused": str(error)}
        raise


def verb_block_model_query(options):
    args, error = _json_request(options)
    if error is not None:
        raise RuntimeError(error)
    operation = args.get("operation")
    if operation not in ("aggregate", "diff"):
        return {"ok": False, "refused": "operation must be aggregate or diff"}
    try:
        with _open_project(options.project) as port:
            view = _ProjectView(port, __import__("iam"))
            extras = [args.get("other_project")] if isinstance(args.get("other_project"), str) else []
            key = _cache_key(options.project, port, "block-model-query", args, extras)
            cached = _cache_read(options.workspace, key)
            if cached is not None:
                return cached
            if operation == "aggregate":
                result = _block_model_aggregate(view, options.workspace, args)
            else:
                result = _block_model_diff(view, options.workspace, args)
            return _cache_store(options.workspace, key, result)
    except Exception as error:
        if isinstance(error, (LookupError, OSError, ValueError)):
            return {"ok": False, "refused": str(error)}
        raise


# --------------------------------------------------------------------------
# Drillhole summaries, QA, interval queries and compositing.
# --------------------------------------------------------------------------

def _drill_field_role(field):
    field_id = str(field.get("id") or "")
    name = str(field.get("name") or "")
    key = (field_id + "|" + name).casefold()
    if "interval.from" in key:
        return "from"
    if "interval.to" in key:
        return "to"
    if "interval.kind" in key:
        return "kind"
    if "sample.number" in key:
        return "sample_number"
    if "lithology.rock" in key:
        return "rock"
    match = re.search(r"component\.([^/|\s]+)", field_id, re.IGNORECASE)
    if match is None:
        match = re.search(r"component\.([^/|\s]+)", name, re.IGNORECASE)
    if match is not None:
        label = name.strip() if name.strip() and not name.casefold().startswith("component.") else match.group(1)
        return "component:" + _clip(label or match.group(1), 80)
    return None


def _drill_interval_set(view, geometry_id, columns, field_by_id):
    froms = []
    tos = []
    components = {}
    sample_numbers = None
    rocks = None
    kind_values = None
    rock_field = None
    for column_id, field_id, _element_id in columns:
        field = field_by_id.get(field_id) or {"id": field_id, "name": field_id}
        role = _drill_field_role(field)
        if role is None:
            continue
        try:
            values = view.port.attribute_values(column_id)
        except Exception:
            continue
        if not isinstance(values, (list, tuple)):
            continue
        values = list(values)
        if role == "from":
            froms = values
        elif role == "to":
            tos = values
        elif role == "sample_number":
            sample_numbers = values
        elif role == "rock":
            rocks = values
            rock_field = field
        elif role == "kind":
            kind_values = values
        elif role.startswith("component:"):
            components[role[len("component:"):]] = values
    count = min(len(froms), len(tos))
    if count == 0:
        return None
    froms = froms[:count]
    tos = tos[:count]
    for name, values in list(components.items()):
        components[name] = (values + [None] * count)[:count]
    if sample_numbers is not None:
        sample_numbers = (sample_numbers + [None] * count)[:count]
    if rocks is not None:
        rocks = (rocks + [None] * count)[:count]
    if kind_values is not None:
        kind_values = (kind_values + [None] * count)[:count]
        first_kind = next((value for value in kind_values if value is not None), None)
        if first_kind == 2:
            kind = "lithology"
        elif first_kind == 1:
            kind = "sample"
        else:
            kind = "lithology" if rocks is not None else "sample"
    elif rocks is not None:
        kind = "lithology"
    else:
        kind = "sample" if (components or sample_numbers is not None) else "sample"
    return {
        "geometry_id": geometry_id,
        "kind": kind,
        "from": froms,
        "to": tos,
        "components": components,
        "sample_numbers": sample_numbers,
        "rocks": rocks,
        "rock_field": rock_field,
    }


def _drill_holes(view):
    fields = view.fields()
    field_by_id = {str(field.get("id")): field for field in fields if field.get("id") is not None}
    columns_by_geometry = {}
    element_columns = {}
    for column_id, field_id, element_id, geometry_id in view.attribute_columns():
        if geometry_id:
            columns_by_geometry.setdefault(geometry_id, []).append((column_id, field_id, element_id))
        if element_id:
            element_columns.setdefault(element_id, []).append((column_id, field_id, element_id))
    holes = []
    for feature_id in view.ids("feature"):
        try:
            geometry_ids = [str(value) for value in view.port.element_geometry_ids(feature_id)]
        except Exception:
            geometry_ids = []
        if not geometry_ids:
            continue
        traces = []
        interval_sets = []
        trace_fields = False
        for geometry_id in geometry_ids:
            resolved = view.resolve_geometry_id(geometry_id)
            if resolved is None:
                continue
            kind, _ = resolved
            if kind == "polyline_3d":
                traces.append(geometry_id)
                for _column_id, field_id, _element_id in columns_by_geometry.get(geometry_id, []):
                    field = field_by_id.get(field_id) or {"id": field_id}
                    if "drill." in str(field.get("id") or field.get("name") or "").casefold():
                        trace_fields = True
            elif kind == "line_set":
                interval_set = _drill_interval_set(
                    view, geometry_id, columns_by_geometry.get(geometry_id, []), field_by_id)
                if interval_set is not None:
                    interval_sets.append(interval_set)
        element_is_hole = False
        for _column_id, field_id, _element_id in element_columns.get(feature_id, []):
            field = field_by_id.get(field_id) or {"id": field_id}
            if "drill." in str(field.get("id") or field.get("name") or "").casefold():
                element_is_hole = True
                break
        if not interval_sets and not (traces and (trace_fields or element_is_hole)):
            continue
        trace_length = 0.0
        for trace_id in traces:
            try:
                points = view.port.read_points(_kind_type(view.iam, "polyline_3d"), trace_id, True)
            except Exception:
                points = []
            length = 0.0
            for index in range(len(points) - 1):
                try:
                    length += _v_distance(tuple(float(v) for v in points[index]),
                                          tuple(float(v) for v in points[index + 1]))
                except (TypeError, ValueError):
                    pass
            trace_length = max(trace_length, length)
        holes.append({
            "id": feature_id,
            "name": view.name_of("feature", feature_id),
            "traces": traces,
            "trace_length": trace_length,
            "intervals": interval_sets,
        })
    return holes


def _select_holes(holes, target):
    if target is None:
        return holes
    if not isinstance(target, str) or not target.strip():
        raise ValueError("hole must be a non-empty id or name")
    key = target.strip().casefold()
    selected = [hole for hole in holes
                if hole["id"].casefold() == key or str(hole["name"]).casefold() == key]
    if not selected:
        return []
    return selected


def _categories_for_field(view, field_id):
    if not field_id:
        return {}
    try:
        resource = view.port.resource(view.a.RESOURCE_FIELD, field_id)
    except Exception:
        return {}
    if not isinstance(resource, dict):
        return {}
    categories = resource.get("categories")
    if not isinstance(categories, list):
        return {}
    mapping = {}
    for entry in categories:
        if isinstance(entry, dict) and "value" in entry:
            name = entry.get("name")
            if isinstance(name, str) and name:
                mapping[name.casefold()] = entry.get("value")
            mapping[str(entry.get("value")).casefold()] = entry.get("value")
    return mapping


def _rock_matches(value, target, categories):
    if value is None:
        return False
    if isinstance(target, str):
        key = target.strip().casefold()
        if key in categories:
            candidate = categories[key]
            if _scalar_equal(value, candidate):
                return True
        return str(value).casefold() == key
    return _scalar_equal(value, target)


def _drill_summary(view, workspace, args):
    holes = _drill_holes(view)
    try:
        holes = _select_holes(holes, args.get("hole"))
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    try:
        offset = _number(args.get("offset", 0), "offset", integer=True, minimum=0)
        limit = _number(args.get("limit", 50), "limit", integer=True, minimum=1, maximum=200)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    records = []
    sample_intervals = 0
    lithology_intervals = 0
    total_sample_length = 0.0
    total_lithology_length = 0.0
    components = set()
    for hole in holes:
        hole_records = {
            "hole": hole["id"],
            "name": _clip(str(hole["name"] or ""), 120),
            "trace_length": _round(hole["trace_length"]),
            "sample_intervals": 0,
            "lithology_intervals": 0,
            "sample_length": 0.0,
        }
        for interval_set in hole["intervals"]:
            intervals = interval_set["from"]
            count = len(intervals)
            length = 0.0
            for index in range(count):
                try:
                    start = float(interval_set["from"][index])
                    end = float(interval_set["to"][index])
                    if math.isfinite(start) and math.isfinite(end) and end > start:
                        length += end - start
                except (TypeError, ValueError):
                    pass
            if interval_set["kind"] == "lithology":
                lithology_intervals += count
                total_lithology_length += length
                hole_records["lithology_intervals"] += count
            else:
                sample_intervals += count
                total_sample_length += length
                hole_records["sample_intervals"] += count
                hole_records["sample_length"] += length
                components.update(interval_set["components"].keys())
        hole_records["sample_length"] = _round(hole_records["sample_length"])
        records.append({key: value for key, value in hole_records.items() if value not in (None, "")})
    findings = records[offset:offset + limit][:CORPUS_ITEMS_MAX]
    metrics = {
        "holes": len(holes),
        "traces": sum(len(hole["traces"]) for hole in holes),
        "sample_intervals": sample_intervals,
        "lithology_intervals": lithology_intervals,
        "total_sample_length": _round(total_sample_length),
        "total_lithology_length": _round(total_lithology_length),
        "component_count": len(components),
    }
    if offset + len(findings) < len(records):
        metrics["next_offset"] = offset + len(findings)
    context = _project_envelope(
        view.port, view.iam, "iam_drillhole_query",
        parameters={"mode": "summary", "hole_filter": bool(args.get("hole")),
                    "offset": offset, "limit": limit},
        coverage={"holes": len(holes), "returned": len(findings), "complete": offset + len(findings) >= len(holes)},
        quality={"deterministic": True, "method": "stored_interval_scan"},
        units={"length": "m"},
    )
    summary = "Drillhole summary: %d hole(s), %d sample interval(s), %d lithology interval(s)." % (
        len(holes), sample_intervals, lithology_intervals)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_drillhole_query"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "findings": findings,
        "context": context,
    }
    if len(records) > len(findings):
        corpus["truncated"] = True
        corpus["warnings"] = ["Findings show at most %d holes; use the result reference to page all %d."
                              % (CORPUS_ITEMS_MAX, len(records))]
    _store_local_result(workspace, corpus, records)
    return {"ok": True, "corpus": corpus}


def _drill_qa(view, workspace, args):
    holes = _drill_holes(view)
    try:
        holes = _select_holes(holes, args.get("hole"))
        tolerance = _number(args.get("tolerance", 1e-6), "tolerance", minimum=0.0)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    issues = []
    issue_counts = {}
    total_gap_length = 0.0
    total_overlap_length = 0.0
    interval_sets_checked = 0
    intervals_checked = 0

    def add_issue(hole_id, code, count=1, kind=None, field=None):
        if count <= 0:
            return
        issue_counts[code] = issue_counts.get(code, 0) + count
        record = {"hole": hole_id, "code": code, "count": count}
        if kind is not None:
            record["kind"] = kind
        if field is not None:
            record["field"] = field
        issues.append(record)

    for hole in holes:
        if not hole["traces"]:
            add_issue(hole["id"], "missing_trace")
        for trace_id in hole["traces"]:
            try:
                deviation = view.port.drill_hole_trace_deviation(trace_id)
            except Exception:
                deviation = None
            if isinstance(deviation, (int, float)) and not isinstance(deviation, bool) \
                    and math.isfinite(float(deviation)) and float(deviation) > tolerance:
                add_issue(hole["id"], "trace_deviation", kind="trace")
        if not hole["intervals"]:
            add_issue(hole["id"], "missing_intervals")
        for interval_set in hole["intervals"]:
            interval_sets_checked += 1
            froms = interval_set["from"]
            tos = interval_set["to"]
            count = len(froms)
            intervals_checked += count
            try:
                deviation = view.port.drill_hole_intervals_deviation(interval_set["geometry_id"])
            except Exception:
                deviation = None
            if isinstance(deviation, (int, float)) and not isinstance(deviation, bool) \
                    and math.isfinite(float(deviation)) and float(deviation) > tolerance:
                add_issue(hole["id"], "interval_deviation", kind=interval_set["kind"])
            valid = []
            invalid = 0
            beyond_trace = 0
            for index in range(count):
                try:
                    start = float(froms[index])
                    end = float(tos[index])
                except (TypeError, ValueError):
                    invalid += 1
                    continue
                if not (math.isfinite(start) and math.isfinite(end)) or start < 0 or end <= start:
                    invalid += 1
                    continue
                if hole["trace_length"] > 0 and end > hole["trace_length"] + tolerance:
                    beyond_trace += 1
                valid.append((start, end))
            add_issue(hole["id"], "invalid_interval", invalid, kind=interval_set["kind"])
            add_issue(hole["id"], "beyond_trace", beyond_trace, kind=interval_set["kind"])
            valid.sort()
            overlaps = 0
            overlap_length = 0.0
            gaps = 0
            for index in range(1, len(valid)):
                previous_end = valid[index - 1][1]
                start, end = valid[index]
                if start < previous_end - tolerance:
                    overlaps += 1
                    overlap_length += min(previous_end, end) - start
                elif start > previous_end + tolerance:
                    gaps += 1
                    total_gap_length += start - previous_end
            add_issue(hole["id"], "interval_overlap", overlaps, kind=interval_set["kind"])
            total_overlap_length += overlap_length
            add_issue(hole["id"], "interval_gap", gaps, kind=interval_set["kind"])
            if interval_set["kind"] == "sample":
                numbers = interval_set.get("sample_numbers")
                if numbers is not None:
                    counts = {}
                    for value in numbers:
                        if value is None or str(value).strip() == "":
                            continue
                        key = str(value)
                        counts[key] = counts.get(key, 0) + 1
                    duplicates = sum(amount - 1 for amount in counts.values() if amount > 1)
                    add_issue(hole["id"], "duplicate_sample_number", duplicates, kind="sample")
            for component_name, values in interval_set["components"].items():
                missing = sum(1 for value in values if value is None)
                add_issue(hole["id"], "missing_component_value", missing,
                          kind=interval_set["kind"], field=_clip(component_name, 80))
    findings = issues[:CORPUS_ITEMS_MAX]
    metrics = {
        "holes_checked": len(holes),
        "interval_sets_checked": interval_sets_checked,
        "intervals_checked": intervals_checked,
        "issue_count": sum(issue_counts.values()),
        "issue_types": len(issue_counts),
        "total_gap_length": _round(total_gap_length),
        "total_overlap_length": _round(total_overlap_length),
    }
    if issue_counts:
        metrics["issue_counts"] = issue_counts
    context = _project_envelope(
        view.port, view.iam, "iam_drillhole_query",
        parameters={"mode": "qa", "hole_filter": bool(args.get("hole")), "tolerance": tolerance},
        coverage={"holes_checked": len(holes), "interval_sets_checked": interval_sets_checked,
                  "complete": True},
        quality={"deterministic": True, "method": "stored_interval_qc"},
        units={"length": "m"},
    )
    summary = "Drillhole QA checked %d hole(s): %d issue(s) across %d type(s)." % (
        len(holes), metrics["issue_count"], len(issue_counts))
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_drillhole_query"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "context": context,
    }
    if findings:
        corpus["findings"] = findings
    if len(issues) > len(findings):
        corpus["truncated"] = True
        corpus["warnings"] = ["Findings show the first %d issues; use the result reference for the rest."
                              % len(findings)]
    _store_local_result(workspace, corpus, issues)
    return {"ok": True, "corpus": corpus}


def _drill_interval_records(view, holes, args, workspace, mode):
    kind_filter = args.get("kind") or "all"
    if kind_filter not in ("all", "sample", "lithology"):
        return None, "kind must be all, sample or lithology"
    component_target = args.get("component")
    try:
        from_depth = _number(args["from_depth"], "from_depth") if args.get("from_depth") is not None else None
        to_depth = _number(args["to_depth"], "to_depth") if args.get("to_depth") is not None else None
        min_value = _number(args["min_value"], "min_value") if args.get("min_value") is not None else None
        max_value = _number(args["max_value"], "max_value") if args.get("max_value") is not None else None
    except ValueError as error:
        return None, str(error)
    if from_depth is not None and to_depth is not None and to_depth <= from_depth:
        return None, "to_depth must be greater than from_depth"
    if (min_value is not None or max_value is not None) and component_target is None:
        return None, "min_value and max_value require component"
    available_components = sorted({name for hole in holes for interval_set in hole["intervals"]
                                   for name in interval_set["components"]})
    component_key = None
    if component_target is not None:
        if not isinstance(component_target, str) or not component_target.strip():
            return None, "component must name a component field or label"
        key = component_target.strip().casefold()
        matches = [name for name in available_components if name.casefold() == key]
        if not matches:
            return None, "no component named %r; available components: %s" % (
                component_target, ", ".join(available_components) or "none")
        component_key = matches[0]
    lithology_target = args.get("lithology")
    records = []
    matched_intervals = 0
    for hole in holes:
        lithology_ranges = None
        if lithology_target is not None:
            ranges = []
            for interval_set in hole["intervals"]:
                if interval_set["kind"] != "lithology":
                    continue
                categories = _categories_for_field(
                    view, str((interval_set.get("rock_field") or {}).get("id") or ""))
                for index, rock in enumerate(interval_set.get("rocks") or []):
                    if _rock_matches(rock, lithology_target, categories):
                        try:
                            start = float(interval_set["from"][index])
                            end = float(interval_set["to"][index])
                        except (TypeError, ValueError, IndexError):
                            continue
                        if math.isfinite(start) and math.isfinite(end) and end > start:
                            ranges.append((start, end))
            lithology_ranges = ranges
        for interval_set in hole["intervals"]:
            if kind_filter != "all" and interval_set["kind"] != kind_filter:
                continue
            values = interval_set["components"].get(component_key) if component_key else None
            for index in range(len(interval_set["from"])):
                try:
                    start = float(interval_set["from"][index])
                    end = float(interval_set["to"][index])
                except (TypeError, ValueError, IndexError):
                    continue
                if not (math.isfinite(start) and math.isfinite(end)) or end <= start:
                    continue
                if from_depth is not None and end < from_depth:
                    continue
                if to_depth is not None and start > to_depth:
                    continue
                if lithology_ranges is not None:
                    if not lithology_ranges or not any(
                            min(end, range_end) - max(start, range_start) > 0
                            for range_start, range_end in lithology_ranges):
                        continue
                value = values[index] if values is not None and index < len(values) else None
                if min_value is not None or max_value is not None:
                    if isinstance(value, bool) or not isinstance(value, (int, float)):
                        continue
                    number = float(value)
                    if not math.isfinite(number):
                        continue
                    if min_value is not None and number < min_value:
                        continue
                    if max_value is not None and number > max_value:
                        continue
                matched_intervals += 1
                record = {
                    "hole": hole["id"],
                    "kind": interval_set["kind"],
                    "from": _round(start),
                    "to": _round(end),
                    "length": _round(end - start),
                }
                if component_key is not None:
                    record["component"] = component_key
                    if isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value)):
                        record["value"] = _round(value)
                if interval_set["kind"] == "sample" and interval_set.get("sample_numbers") is not None:
                    number = interval_set["sample_numbers"][index]
                    if number is not None:
                        record["sample_number"] = _clip(str(number), 60)
                if interval_set["kind"] == "lithology" and interval_set.get("rocks") is not None:
                    rock = interval_set["rocks"][index]
                    if rock is not None:
                        record["rock"] = _clip(str(rock), 80)
                records.append({key: item for key, item in record.items() if item is not None})
    return {
        "records": records,
        "matched_intervals": matched_intervals,
        "component": component_key,
        "from_depth": from_depth,
        "to_depth": to_depth,
        "lithology": lithology_target,
        "kind": kind_filter,
        "available_components": available_components,
    }, None


def _drill_intervals(view, workspace, args):
    holes = _drill_holes(view)
    try:
        holes = _select_holes(holes, args.get("hole"))
        offset = _number(args.get("offset", 0), "offset", integer=True, minimum=0)
        limit = _number(args.get("limit", 50), "limit", integer=True, minimum=1, maximum=200)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    result, error = _drill_interval_records(view, holes, args, workspace, "intervals")
    if error is not None:
        return {"ok": False, "refused": error}
    records = result["records"]
    findings = records[offset:offset + limit][:CORPUS_ITEMS_MAX]
    metrics = {
        "holes": len(holes),
        "matched_intervals": result["matched_intervals"],
        "returned": len(findings),
        "offset": offset,
    }
    if offset + len(findings) < len(records):
        metrics["next_offset"] = offset + len(findings)
    parameters = {
        "mode": "intervals", "kind": result["kind"], "hole_filter": bool(args.get("hole")),
        "component": result["component"] or "", "from_depth": result["from_depth"],
        "to_depth": result["to_depth"], "lithology_filter": args.get("lithology") is not None,
    }
    context = _project_envelope(
        view.port, view.iam, "iam_drillhole_query",
        parameters=parameters,
        coverage={"holes": len(holes), "matched_intervals": result["matched_intervals"],
                  "returned": len(findings),
                  "complete": offset + len(findings) >= len(records)},
        quality={"deterministic": True, "method": "stored_interval_filter"},
        units={"length": "m"},
    )
    summary = "Drillhole interval query matched %d interval(s); returned %d starting at offset %d." % (
        result["matched_intervals"], len(findings), offset)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_drillhole_query"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "findings": findings,
        "context": context,
    }
    if len(records) > len(findings):
        corpus["truncated"] = True
    _store_local_result(workspace, corpus, records)
    return {"ok": True, "corpus": corpus}


def _merge_ranges(ranges):
    if not ranges:
        return []
    ordered = sorted(ranges)
    merged = [list(ordered[0])]
    for start, end in ordered[1:]:
        if start <= merged[-1][1] + 1e-9:
            merged[-1][1] = max(merged[-1][1], end)
        else:
            merged.append([start, end])
    return [(start, end) for start, end in merged]


def _drill_compositing(view, workspace, args):
    holes = _drill_holes(view)
    try:
        holes = _select_holes(holes, args.get("hole"))
        length = _number(args.get("length", 2.0), "length")
        if length <= 0:
            raise ValueError("length must be positive")
        from_depth = _number(args["from_depth"], "from_depth") if args.get("from_depth") is not None else None
        to_depth = _number(args["to_depth"], "to_depth") if args.get("to_depth") is not None else None
        cutoff = _number(args["cutoff"], "cutoff") if args.get("cutoff") is not None else None
        min_coverage = _number(args.get("min_coverage", 0.0), "min_coverage", minimum=0.0, maximum=1.0)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    if from_depth is not None and to_depth is not None and to_depth <= from_depth:
        return {"ok": False, "refused": "to_depth must be greater than from_depth"}
    component_target = args.get("component")
    if not isinstance(component_target, str) or not component_target.strip():
        return {"ok": False, "refused": "composite needs a component field or label"}
    available_components = sorted({name for hole in holes for interval_set in hole["intervals"]
                                   for name in interval_set["components"]})
    key = component_target.strip().casefold()
    matches = [name for name in available_components if name.casefold() == key]
    if not matches:
        return {"ok": False, "refused": "no component named %r; available components: %s"
                % (component_target, ", ".join(available_components) or "none")}
    component_key = matches[0]
    lithology_target = args.get("lithology")
    unit = ""
    records = []
    partial_composites = 0
    holes_with_samples = 0
    holes_without_samples = 0
    for hole in holes:
        lithology_ranges = None
        if lithology_target is not None:
            ranges = []
            for interval_set in hole["intervals"]:
                if interval_set["kind"] != "lithology":
                    continue
                categories = _categories_for_field(
                    view, str((interval_set.get("rock_field") or {}).get("id") or ""))
                for index, rock in enumerate(interval_set.get("rocks") or []):
                    if _rock_matches(rock, lithology_target, categories):
                        try:
                            start = float(interval_set["from"][index])
                            end = float(interval_set["to"][index])
                        except (TypeError, ValueError, IndexError):
                            continue
                        if math.isfinite(start) and math.isfinite(end) and end > start:
                            ranges.append((start, end))
            lithology_ranges = _merge_ranges(ranges)
        segments = []
        for interval_set in hole["intervals"]:
            if interval_set["kind"] != "sample":
                continue
            if component_key not in interval_set["components"]:
                continue
            values = interval_set["components"][component_key]
            for index in range(len(interval_set["from"])):
                try:
                    start = float(interval_set["from"][index])
                    end = float(interval_set["to"][index])
                except (TypeError, ValueError, IndexError):
                    continue
                if not (math.isfinite(start) and math.isfinite(end)) or end <= start:
                    continue
                value = values[index] if index < len(values) else None
                if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
                    continue
                if lithology_ranges is not None:
                    for range_start, range_end in lithology_ranges:
                        clipped_start = max(start, range_start)
                        clipped_end = min(end, range_end)
                        if clipped_end > clipped_start:
                            segments.append((clipped_start, clipped_end, float(value)))
                else:
                    segments.append((start, end, float(value)))
        if not segments:
            holes_without_samples += 1
            continue
        holes_with_samples += 1
        min_start = min(segment[0] for segment in segments)
        max_end = max(segment[1] for segment in segments)
        start_bound = from_depth if from_depth is not None else 0.0
        end_bound = to_depth if to_depth is not None else max_end
        if end_bound <= start_bound:
            holes_without_samples += 1
            holes_with_samples -= 1
            continue
        window_count = int(math.ceil((end_bound - start_bound) / length))
        if window_count > MAX_DRILL_COMPOSITES:
            return {"ok": False, "refused": "compositing would create %d intervals, above the %d limit; shorten the depth window or increase length"
                    % (window_count, MAX_DRILL_COMPOSITES)}
        segments.sort(key=lambda item: (item[0], item[1]))
        for slot in range(window_count):
            window_start = start_bound + slot * length
            window_end = min(end_bound, window_start + length)
            if window_end <= window_start:
                continue
            covered = 0.0
            weighted = 0.0
            for seg_start, seg_end, value in segments:
                if seg_end <= window_start:
                    continue
                if seg_start >= window_end:
                    break
                overlap = min(seg_end, window_end) - max(seg_start, window_start)
                if overlap > 0:
                    covered += overlap
                    weighted += overlap * value
            if covered <= 0:
                continue
            coverage = covered / length
            if coverage + 1e-9 < min_coverage:
                continue
            value = weighted / covered
            if covered + 1e-9 < length:
                partial_composites += 1
            record = {
                "hole": hole["id"],
                "from": _round(window_start),
                "to": _round(window_end),
                "length": _round(covered),
                "value": _round(value),
                "covered_ratio": _round(min(1.0, coverage)),
            }
            if cutoff is not None:
                record["above_cutoff"] = value >= cutoff
            records.append(record)
    findings = records if cutoff is None else [record for record in records if record["above_cutoff"]]
    total_composites = len(records)
    above_cutoff = sum(1 for record in records if record.get("above_cutoff") is True) if cutoff is not None else total_composites
    values = [record["value"] for record in findings if isinstance(record.get("value"), (int, float))]
    total_length = sum(record["length"] for record in findings)
    weighted_mean = None
    if total_length > 0:
        weighted_mean = _round(sum(record["value"] * record["length"] for record in findings) / total_length)
    findings_page = findings[:CORPUS_ITEMS_MAX]
    metrics = {
        "holes": len(holes),
        "holes_with_samples": holes_with_samples,
        "composites": total_composites,
        "above_cutoff": above_cutoff,
        "returned": len(findings_page),
        "total_length": _round(total_length),
    }
    if values:
        metrics.update({
            "mean_value": _round(sum(values) / len(values)),
            "weighted_mean": weighted_mean,
            "min_value": _round(min(values)),
            "max_value": _round(max(values)),
        })
    context = _project_envelope(
        view.port, view.iam, "iam_drillhole_query",
        parameters={"mode": "composite", "component": component_key,
                    "length": length, "hole_filter": bool(args.get("hole")),
                    "from_depth": from_depth, "to_depth": to_depth,
                    "cutoff": cutoff, "lithology_filter": lithology_target is not None},
        coverage={"holes": len(holes), "holes_with_samples": holes_with_samples,
                  "composites": total_composites, "returned": len(findings_page),
                  "complete": len(findings_page) == len(findings)},
        quality={"deterministic": True, "method": "length_weighted_compositing"},
        units={"length": "m"},
    )
    summary = "Drillhole compositing of %s: %d composite(s) over %d hole(s); %d above cutoff." % (
        component_key, total_composites, holes_with_samples, above_cutoff)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_drillhole_query"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "findings": findings_page,
        "context": context,
    }
    warnings = []
    if partial_composites:
        warnings.append("%d composite(s) cover less than the requested length." % partial_composites)
    if holes_without_samples:
        warnings.append("%d hole(s) had no usable sample intervals for this component." % holes_without_samples)
    if len(findings) > len(findings_page):
        warnings.append("Findings show at most %d composites; use the result reference to page all %d."
                        % (len(findings_page), len(findings)))
        corpus["truncated"] = True
    if warnings:
        corpus["warnings"] = warnings
    _store_local_result(workspace, corpus, records)
    return {"ok": True, "corpus": corpus}


def verb_drillhole_query(options):
    args, error = _json_request(options)
    if error is not None:
        raise RuntimeError(error)
    mode = args.get("mode") or "summary"
    if mode not in ("summary", "qa", "intervals", "composite"):
        return {"ok": False, "refused": "mode must be summary, qa, intervals or composite"}
    try:
        with _open_project(options.project) as port:
            view = _ProjectView(port, __import__("iam"))
            key = _cache_key(options.project, port, "drillhole-query", args)
            cached = _cache_read(options.workspace, key)
            if cached is not None:
                return cached
            if mode == "summary":
                result = _drill_summary(view, options.workspace, args)
            elif mode == "qa":
                result = _drill_qa(view, options.workspace, args)
            elif mode == "intervals":
                result = _drill_intervals(view, options.workspace, args)
            else:
                result = _drill_compositing(view, options.workspace, args)
            return _cache_store(options.workspace, key, result)
    except Exception as error:
        if isinstance(error, (LookupError, OSError, ValueError)):
            return {"ok": False, "refused": str(error)}
        raise


# --------------------------------------------------------------------------
# P1 geometry measure operations: clearance, section and corridor summaries.
# --------------------------------------------------------------------------

def _plane_basis(origin, normal):
    length = _v_length(normal)
    if length <= 1e-12 or not math.isfinite(length):
        raise ValueError("plane normal must be nonzero and finite")
    n = _v_mul(normal, 1.0 / length)
    helper = (0.0, 0.0, 1.0) if abs(n[2]) < 0.9 else (1.0, 0.0, 0.0)
    u = _v_cross(n, helper)
    u_length = _v_length(u)
    if u_length <= 1e-12:
        helper = (0.0, 1.0, 0.0)
        u = _v_cross(n, helper)
        u_length = _v_length(u)
    u = _v_mul(u, 1.0 / u_length)
    v = _v_cross(n, u)
    return origin, n, u, v


def _point_plane_intersections(points, origin, normal):
    return [(_v_dot(_v_sub(point, origin), normal), point) for point in points]


def _segment_plane_point(start, end, origin, normal, tolerance):
    d_start = _v_dot(_v_sub(start, origin), normal)
    d_end = _v_dot(_v_sub(end, origin), normal)
    if abs(d_start) <= tolerance and abs(d_end) <= tolerance:
        return None
    if abs(d_start) <= tolerance:
        return start
    if abs(d_end) <= tolerance:
        return end
    if d_start * d_end < 0.0:
        t = d_start / (d_start - d_end)
        return _v_add(start, _v_mul(_v_sub(end, start), t))
    return None


def _quantize_point(point, tolerance):
    step = max(tolerance, 1e-9)
    return (round(point[0] / step), round(point[1] / step), round(point[2] / step))


def _measure_clearance(view, workspace, args):
    from_id = args.get("from_id")
    if not isinstance(from_id, str) or not from_id.strip():
        return {"ok": False, "refused": "clearance needs a non-empty from_id"}
    kind = args.get("kind") or "feature"
    if not isinstance(kind, str) or (kind != "all" and kind not in PROJECT_KINDS):
        return {"ok": False, "refused": "kind must be 'all' or one of: " + ", ".join(PROJECT_KINDS)}
    try:
        max_distance = _number(args["max_distance"], "max_distance", minimum=0.0) \
            if args.get("max_distance") is not None else None
        tolerance = _number(args.get("tolerance", 1e-6), "tolerance", minimum=0.0)
        limit = _number(args.get("limit", 10), "limit", integer=True, minimum=1, maximum=50)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    name_contains = args.get("name_contains")
    metadata_contains = args.get("metadata_contains")
    name_key = name_contains.casefold() if isinstance(name_contains, str) and name_contains else None
    metadata_key = metadata_contains.casefold() if isinstance(metadata_contains, str) and metadata_contains else None
    try:
        target = _load_object(view, from_id.strip())
    except (LookupError, ValueError) as error:
        return {"ok": False, "refused": str(error)}
    try:
        target_primitives = _object_primitives(target, "from_id")
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    native_function = _native_algorithm_function("primitive_distance")
    target_flat = _flat_primitive_object(target) if native_function is not None else None
    target_tree = None if native_function is not None else _build_primitive_tree(target_primitives)
    target_bounds = None
    for kind_name, data in target_primitives:
        target_bounds = _merge_bounds(target_bounds, _primitive_box(kind_name, data))
    kinds = PROJECT_KINDS if kind == "all" else (kind,)
    candidates = []
    scanned = 0
    for current_kind in kinds:
        if current_kind in ("block_model", "composite", "cross_section"):
            continue
        ids = view.ids(current_kind)
        names = view.names(current_kind)
        metadata = view.metadata() if current_kind == "feature" else []
        for index, element_id in enumerate(ids):
            scanned += 1
            if element_id == from_id.strip():
                continue
            name = names[index] if index < len(names) else ""
            if name_key is not None and name_key not in name.casefold():
                continue
            if current_kind == "feature":
                meta = metadata[index] if index < len(metadata) else ""
                if metadata_key is not None and metadata_key not in meta.casefold():
                    continue
            elif metadata_key is not None:
                continue
            bounds = view.element_bounds(current_kind, element_id)
            if bounds is None:
                continue
            lower_bound = _box_distance(target_bounds, bounds)
            if max_distance is not None and lower_bound > max_distance:
                continue
            candidates.append((lower_bound, current_kind, element_id, name))
    candidates.sort(key=lambda item: (item[0], item[1], item[2]))
    assessed = 0
    results = []
    warnings = []
    candidate_cap = 100
    if len(candidates) > candidate_cap:
        warnings.append("Assessed the nearest %d candidate object(s) by bounds; narrow with filters for complete coverage."
                        % candidate_cap)
    for lower_bound, current_kind, element_id, name in candidates[:candidate_cap]:
        try:
            candidate = _load_object(view, element_id)
            primitives = _object_primitives(candidate, element_id)
        except (LookupError, ValueError):
            continue
        assessed += 1
        distance = math.inf
        if native_function is not None:
            native_result = _native_primitive_distance_flat(
                target_flat, _flat_primitive_object(candidate), tolerance)
            if native_result is not None:
                distance = native_result["distance"]
        if not math.isfinite(distance):
            if target_tree is None:
                target_tree = _build_primitive_tree(target_primitives)
            tree = _build_primitive_tree(primitives)
            distance, _kinds = _tree_distance(target_tree, tree)
        if not math.isfinite(distance):
            continue
        if max_distance is not None and distance > max_distance:
            continue
        results.append({
            "kind": current_kind,
            "id": element_id,
            "name": _clip(str(name or ""), 120),
            "distance": _round(distance),
            "intersects": bool(distance <= tolerance),
        })
    results.sort(key=lambda item: (item["distance"], item["kind"], item["id"]))
    page = results[:limit]
    metrics = {
        "candidates": len(candidates),
        "assessed": assessed,
        "within_distance": len(results),
        "returned": len(page),
        "intersections": sum(1 for item in results if item["intersects"]),
    }
    if results:
        metrics["nearest_distance"] = results[0]["distance"]
    context = _project_envelope(
        view.port, view.iam, "iam_geometry_measure",
        parameters={"operation": "clearance", "from_id": _clip(from_id.strip(), 120), "kind": kind,
                    "max_distance": max_distance, "limit": limit},
        coverage={"candidates": len(candidates), "assessed": assessed,
                  "complete": len(candidates) <= candidate_cap},
        quality={"deterministic": True, "method": "exact_primitive_distance"},
        units={"length": "m"},
    )
    summary = "Clearance around %s assessed %d candidate(s): %d within distance, nearest %s." % (
        from_id.strip(), assessed, len(results),
        ("%.6g m" % results[0]["distance"]) if results else "none")
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_geometry_measure"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "findings": page,
        "context": context,
    }
    if warnings:
        corpus["warnings"] = warnings
    _store_local_result(workspace, corpus, results)
    return {"ok": True, "corpus": corpus}


def _section_plane(args):
    origin = args.get("origin")
    normal = args.get("normal")
    if not isinstance(origin, (list, tuple)) or len(origin) != 3:
        raise ValueError("section-summary needs origin [x, y, z]")
    if not isinstance(normal, (list, tuple)) or len(normal) != 3:
        raise ValueError("section-summary needs normal [x, y, z]")
    origin = tuple(_number(value, "origin") for value in origin)
    normal = tuple(_number(value, "normal") for value in normal)
    return _plane_basis(origin, normal)


def _build_plane_loops(segments, origin, u_axis, v_axis, tolerance):
    scale = max(tolerance, 1e-9)

    def key(point):
        return (round(point[0] / scale), round(point[1] / scale), round(point[2] / scale))

    edges = []
    total_length = 0.0
    for start, end in segments:
        length = _v_distance(start, end)
        total_length += length
        if length <= tolerance:
            continue
        start_key, end_key = key(start), key(end)
        if start_key == end_key:
            continue
        edges.append((start_key, end_key, start, end))
    node_edges = {}
    for index, (start_key, end_key, _start, _end) in enumerate(edges):
        node_edges.setdefault(start_key, []).append(index)
        node_edges.setdefault(end_key, []).append(index)
    points_by_key = {}
    for start_key, end_key, start, end in edges:
        points_by_key.setdefault(start_key, start)
        points_by_key.setdefault(end_key, end)
    visited = set()
    loops = 0
    closed_loops = 0
    projected_area = 0.0
    for seed in range(len(edges)):
        if seed in visited:
            continue
        stack = [seed]
        component = []
        while stack:
            edge_index = stack.pop()
            if edge_index in visited:
                continue
            visited.add(edge_index)
            component.append(edge_index)
            start_key, end_key, _start, _end = edges[edge_index]
            for key_point in (start_key, end_key):
                for neighbor in node_edges.get(key_point, []):
                    if neighbor not in visited:
                        stack.append(neighbor)
        loops += 1
        component_nodes = set()
        for edge_index in component:
            component_nodes.add(edges[edge_index][0])
            component_nodes.add(edges[edge_index][1])
        if len(component) < 3 or any(len(node_edges[key_point]) != 2 for key_point in component_nodes):
            continue
        closed_loops += 1
        start_key = edges[component[0]][0]
        current_key = start_key
        previous_edge = None
        ordered_keys = []
        walked = set()
        while True:
            ordered_keys.append(current_key)
            candidates = [edge_index for edge_index in node_edges[current_key]
                          if edge_index != previous_edge and edge_index not in walked]
            if not candidates:
                break
            edge_index = candidates[0]
            walked.add(edge_index)
            edge_start, edge_end, _start, _end = edges[edge_index]
            current_key = edge_end if edge_start == current_key else edge_start
            previous_edge = edge_index
            if current_key == start_key:
                break
        if len(ordered_keys) >= 3:
            coords = []
            for key_point in ordered_keys:
                point = points_by_key[key_point]
                coords.append((_v_dot(_v_sub(point, origin), u_axis),
                               _v_dot(_v_sub(point, origin), v_axis)))
            area = 0.0
            for position in range(len(coords)):
                x1, y1 = coords[position]
                x2, y2 = coords[(position + 1) % len(coords)]
                area += x1 * y2 - x2 * y1
            projected_area += abs(area) * 0.5
    return total_length, loops, closed_loops, projected_area

def _measure_section_summary(view, workspace, args):
    object_id = args.get("object_id")
    if not isinstance(object_id, str) or not object_id.strip():
        return {"ok": False, "refused": "section-summary needs object_id"}
    try:
        origin, normal, u_axis, v_axis = _section_plane(args)
        tolerance = _number(args.get("tolerance", 1e-6), "tolerance", minimum=0.0)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    try:
        obj = _load_object(view, object_id.strip())
    except (LookupError, ValueError) as error:
        return {"ok": False, "refused": str(error)}
    segments = []
    point_contacts = 0
    source_triangles = len(obj["triangles"])
    source_segments = len(obj["segments"])
    segment_only = not obj["triangles"]
    native = _native_section_summary(obj, origin, normal, tolerance)
    if native is not None:
        segments = [None] * int(native["segments"])
        point_contacts = int(native["point_contacts"])
    else:
        for triangle in obj["triangles"]:
            a, b, c = triangle
            points = []
            keys = set()
            for start, end in ((a, b), (b, c), (c, a)):
                point = _segment_plane_point(start, end, origin, normal, tolerance)
                if point is not None:
                    key = _quantize_point(point, tolerance)
                    if key not in keys:
                        keys.add(key)
                        points.append(point)
            if len(points) == 2:
                segments.append((points[0], points[1]))
            elif len(points) > 2:
                for index in range(1, len(points)):
                    segments.append((points[0], points[index]))
            elif len(points) == 1:
                point_contacts += 1
        if segment_only:
            for start, end in obj["segments"]:
                d_start = _v_dot(_v_sub(start, origin), normal)
                d_end = _v_dot(_v_sub(end, origin), normal)
                if abs(d_start) <= tolerance and abs(d_end) <= tolerance:
                    segments.append((start, end))
                    continue
                point = _segment_plane_point(start, end, origin, normal, tolerance)
                if point is not None:
                    point_contacts += 1
    if not segments and point_contacts == 0:
        return {"ok": True, "corpus": {
            "schema": CORPUS_SCHEMA,
            "source": {"kind": "tool", "id": "iam_geometry_measure"},
            "summary": "Section does not intersect object %s." % object_id.strip(),
            "metrics": {"segments": 0, "length": 0.0, "loops": 0, "closed_loops": 0, "area": 0.0},
            "context": _project_envelope(
                view.port, view.iam, "iam_geometry_measure",
                parameters={"operation": "section-summary", "object_id": _clip(object_id.strip(), 120),
                            "tolerance": tolerance},
                coverage={"complete": True},
                quality={"deterministic": True, "method": "plane_mesh_intersection"},
                units={"length": "m", "area": "m2"}),
        }}
    if native is not None:
        total_length = float(native["length"])
        loops = int(native["loops"])
        closed_loops = int(native["closed_loops"])
        projected_area = float(native["area"])
    else:
        total_length, loops, closed_loops, projected_area = _build_plane_loops(
            segments, origin, u_axis, v_axis, tolerance)
        if segment_only:
            closed_loops = 0
            projected_area = 0.0
    metrics = {
        "segments": len(segments),
        "length": _round(total_length),
        "loops": loops,
        "closed_loops": closed_loops,
        "area": _round(projected_area),
        "point_contacts": point_contacts,
    }
    context = _project_envelope(
        view.port, view.iam, "iam_geometry_measure",
        parameters={"operation": "section-summary", "object_id": _clip(object_id.strip(), 120),
                    "tolerance": tolerance},
        coverage={"triangles": source_triangles, "segments": source_segments},
        quality={"deterministic": True, "method": "plane_mesh_intersection"},
        units={"length": "m", "area": "m2"},
    )
    summary = "Section of %s: %d segment(s), length %.6g m, %d closed loop(s), area %.6g m2." % (
        object_id.strip(), len(segments), total_length, closed_loops, projected_area)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_geometry_measure"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "context": context,
    }
    _store_local_result(workspace, corpus)
    return {"ok": True, "corpus": corpus}


def _centerline_length_and_samples(obj, step):
    segments = obj["segments"]
    total_length = sum(_v_distance(start, end) for start, end in segments)
    if total_length > 0 and total_length / step > 2000:
        step = total_length / 2000.0
    samples = []
    if segments:
        cumulative = 0.0
        next_at = 0.0
        for start, end in segments:
            segment_length = _v_distance(start, end)
            if segment_length <= 1e-12:
                continue
            direction = _v_mul(_v_sub(end, start), 1.0 / segment_length)
            while next_at <= cumulative + segment_length + 1e-9:
                offset = next_at - cumulative
                if offset >= -1e-9:
                    parameter = max(0.0, min(segment_length, offset))
                    samples.append(_v_add(start, _v_mul(direction, parameter)))
                next_at += step
            cumulative += segment_length
        if not samples:
            samples.append(segments[0][0])
    elif obj["points"]:
        samples = [obj["points"][0]]
    return total_length, segments, samples, step


def _measure_corridor_summary(view, workspace, args):
    centerline_id = args.get("centerline_id")
    if not isinstance(centerline_id, str) or not centerline_id.strip():
        return {"ok": False, "refused": "corridor-summary needs centerline_id"}
    try:
        radius = _number(args["radius"], "radius", minimum=0.0) if args.get("radius") is not None else None
        width = _number(args["width"], "width", minimum=0.0) if args.get("width") is not None else None
        height = _number(args["height"], "height", minimum=0.0) if args.get("height") is not None else None
        step = _number(args.get("step", 5.0), "step", minimum=0.0)
        if step <= 0:
            raise ValueError("step must be positive")
        tolerance = _number(args.get("tolerance", 1e-6), "tolerance", minimum=0.0)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    if radius is not None and radius <= 0:
        return {"ok": False, "refused": "radius must be positive"}
    if width is not None or height is not None:
        if width is None or height is None or width <= 0 or height <= 0:
            return {"ok": False, "refused": "width and height must both be positive"}
    if radius is None and width is None:
        return {"ok": False, "refused": "corridor-summary needs radius or width and height"}
    try:
        centerline = _load_object(view, centerline_id.strip())
    except (LookupError, ValueError) as error:
        return {"ok": False, "refused": str(error)}
    total_length = 0.0
    segments = []
    samples = []
    if radius is not None:
        cross_area = math.pi * radius * radius
        influence_radius = radius
    else:
        cross_area = width * height
        influence_radius = max(width, height) * 0.5
    warnings = []
    obstacle_id = args.get("against_id")
    obstacle = None
    obstacle_primitives = None
    if obstacle_id is not None:
        if not isinstance(obstacle_id, str) or not obstacle_id.strip():
            return {"ok": False, "refused": "against_id must be a non-empty object id"}
        try:
            obstacle = _load_object(view, obstacle_id.strip())
            obstacle_primitives = _object_primitives(obstacle, "against_id")
        except (LookupError, ValueError) as error:
            return {"ok": False, "refused": str(error)}
    native = _native_corridor_summary(centerline, obstacle, cross_area, influence_radius,
                                      step, tolerance, obstacle_id is not None)
    if native is not None:
        total_length = float(native["centerline_length"])
        segment_count = int(native["segments"])
        sample_count = int(native["samples"])
        if total_length > 0 and total_length / step > 2000:
            step = total_length / 2000.0
        metrics = {
            "centerline_length": _round(total_length),
            "segments": segment_count,
            "cross_section_area": _round(float(native["cross_section_area"])),
            "estimated_volume": _round(float(native["estimated_volume"])),
            "samples": sample_count,
            "max_gradient_deg": _round(float(native["max_gradient_deg"])),
            "max_gradient_percent": _round(float(native["max_gradient_percent"])),
        }
        if obstacle_id is not None:
            if "min_clearance" in native:
                metrics["min_clearance"] = _round(float(native["min_clearance"]))
                metrics["conflict_samples"] = int(native.get("conflict_samples", 0))
                metrics["conflict_fraction"] = _round(float(native.get("conflict_fraction", 0.0)))
            else:
                metrics["min_clearance"] = None
                metrics["conflict_samples"] = 0
                metrics["conflict_fraction"] = 0.0
    else:
        total_length, segments, samples, step = _centerline_length_and_samples(centerline, step)
        max_gradient_deg = 0.0
        max_gradient_percent = 0.0
        gradient_valid = False
        for start, end in segments:
            horizontal = math.hypot(end[0] - start[0], end[1] - start[1])
            vertical = abs(end[2] - start[2])
            if horizontal <= 1e-12 and vertical <= 1e-12:
                continue
            if horizontal <= 1e-12:
                angle = 90.0
                percent = None
            else:
                angle = math.degrees(math.atan2(vertical, horizontal))
                percent = vertical / horizontal * 100.0
            gradient_valid = True
            max_gradient_deg = max(max_gradient_deg, angle)
            if percent is not None:
                max_gradient_percent = max(max_gradient_percent, percent)
            else:
                max_gradient_percent = max(max_gradient_percent, 1000.0)
        segment_count = len(segments)
        sample_count = len(samples)
        metrics = {
            "centerline_length": _round(total_length),
            "segments": segment_count,
            "cross_section_area": _round(cross_area),
            "estimated_volume": _round(cross_area * total_length),
            "samples": sample_count,
            "max_gradient_deg": _round(max_gradient_deg) if gradient_valid else 0.0,
            "max_gradient_percent": _round(max_gradient_percent) if gradient_valid else 0.0,
        }
        if obstacle_id is not None:
            obstacle_tree = _build_primitive_tree(obstacle_primitives)
            min_clearance = None
            conflict_samples = 0
            for point in samples:
                point_tree = _build_primitive_tree([("point", point)])
                distance, _kinds = _tree_distance(point_tree, obstacle_tree)
                if not math.isfinite(distance):
                    continue
                min_clearance = distance if min_clearance is None else min(min_clearance, distance)
                if distance <= influence_radius + tolerance:
                    conflict_samples += 1
            metrics["min_clearance"] = _round(min_clearance)
            metrics["conflict_samples"] = conflict_samples
            metrics["conflict_fraction"] = _round(conflict_samples / len(samples)) if samples else 0.0
    conflict_samples = int(metrics.get("conflict_samples", 0)) if obstacle_id is not None else 0
    if obstacle_id is not None and conflict_samples > 0:
        warnings.append("The corridor intersects or is within the clearance radius of %s at %d sampled point(s)."
                        % (obstacle_id.strip(), conflict_samples))
    if sample_count >= 2000:
        warnings.append("Sampling reached 2000 points; use a larger step or a shorter centerline for full coverage.")
    source_segments = centerline["segments"] if native is not None else segments
    if source_segments and any(_v_distance(start, end) <= tolerance for start, end in source_segments):
        warnings.append("Some centerline segments are shorter than the tolerance.")
    context = _project_envelope(
        view.port, view.iam, "iam_geometry_measure",
        parameters={"operation": "corridor-summary",
                    "centerline_id": _clip(centerline_id.strip(), 120),
                    "radius": radius, "width": width, "height": height, "step": step,
                    "against": obstacle_id is not None},
        coverage={"segments": segment_count, "samples": sample_count, "complete": True},
        quality={"deterministic": True, "method": "centerline_cross_section_estimate",
                 "approximate": True},
        units={"length": "m", "area": "m2", "volume": "m3"},
    )
    summary = "Corridor along %s: length %.6g m, cross-section %.6g m2, estimated volume %.6g m3." % (
        centerline_id.strip(), total_length, cross_area, cross_area * total_length)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_geometry_measure"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "context": context,
    }
    if warnings:
        corpus["warnings"] = warnings
    _store_local_result(workspace, corpus)
    return {"ok": True, "corpus": corpus}


# --------------------------------------------------------------------------
# P2 analysis: registration, sensitivity, local cache and acceptance rules.
# --------------------------------------------------------------------------

CACHE_MAX_FILES = 200
CACHE_MAX_BYTES = 2 * 1024 * 1024
RULE_LIBRARY_DEFAULT = {
    "roadway": {
        "radius": 2.5,
        "step": 1.0,
        "max_gradient_deg": 12.0,
        "min_clearance_m": 0.0,
        "max_conflict_samples": 0,
    },
    "equipment": {"required_clearance_m": 0.5},
    "surface": {"min_coverage_ratio": 0.9},
    "drillhole": {"max_issues": 0},
}
_ACCEPTANCE_OPS = frozenset({"eq", "ne", "gt", "gte", "lt", "lte", "contains", "abs_lte", "abs_gte"})
_ACCEPTANCE_ANALYSES = frozenset({"geometry-measure", "block-model-query", "drillhole-query"})
_MISSING = object()


def _cache_root(workspace):
    root = Path(workspace).resolve()
    cache = (root / ".iax" / "cache").resolve()
    if not cache.is_relative_to(root):
        raise RuntimeError("the cache directory escapes the workspace")
    return cache


def _cache_key(project_path, port, namespace, args, extra_paths=()):
    project_file = Path(project_path)
    try:
        stat = project_file.stat()
        file_stamp = [stat.st_size, stat.st_mtime_ns]
    except OSError:
        file_stamp = None
    extras = []
    for path in extra_paths:
        if not isinstance(path, str) or not path:
            extras.append(None)
            continue
        try:
            other = Path(path).stat()
            extras.append([other.st_size, other.st_mtime_ns])
        except OSError:
            extras.append(path)
    try:
        project_id = port.project_id
    except Exception:
        project_id = ""
    try:
        revision = port.revision
    except Exception:
        revision = None
    payload = {
        "namespace": namespace,
        "project_id": project_id,
        "revision": revision,
        "file": file_stamp,
        "extras": extras,
        "args": args,
    }
    encoded = json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()[:24]


def _cache_read(workspace, key):
    if not workspace or not key:
        return None
    try:
        cache = _cache_root(workspace)
        target = cache / (key + ".json")
        if not target.is_file():
            return None
        if target.stat().st_size > CACHE_MAX_BYTES:
            return None
        payload = json.loads(target.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(payload, dict) or payload.get("schema") != "iax.local-cache/1":
        return None
    corpus = payload.get("corpus")
    if not isinstance(corpus, dict):
        return None
    context = corpus.get("context") if isinstance(corpus.get("context"), dict) else {}
    context["cache"] = {"hit": True, "key": key}
    corpus["context"] = context
    return {"ok": True, "corpus": corpus}


def _cache_store(workspace, key, result):
    if not workspace or not key or not isinstance(result, dict):
        return result
    if result.get("ok") is not True or not isinstance(result.get("corpus"), dict):
        return result
    corpus = result["corpus"]
    context = corpus.get("context") if isinstance(corpus.get("context"), dict) else {}
    context["cache"] = {"hit": False, "key": key}
    corpus["context"] = context
    try:
        cache = _cache_root(workspace)
        cache.mkdir(parents=True, exist_ok=True)
        target = cache / (key + ".json")
        encoded = json.dumps({"schema": "iax.local-cache/1", "key": key, "corpus": corpus},
                             ensure_ascii=False)
        if len(encoded.encode("utf-8")) <= CACHE_MAX_BYTES:
            target.write_text(encoded, encoding="utf-8")
            files = sorted((item for item in cache.glob("*.json") if item.is_file()),
                           key=lambda item: item.stat().st_mtime_ns)
            while len(files) > CACHE_MAX_FILES:
                stale = files.pop(0)
                try:
                    stale.unlink()
                except OSError:
                    pass
    except Exception:
        pass
    return result


def _nearest_point_in_tree(point, tree):
    best_distance = math.inf
    best_point = None
    point_box = _point_bounds(point)
    stack = [tree]
    while stack:
        node = stack.pop()
        if _box_distance(point_box, node["box"]) >= best_distance:
            continue
        items = node.get("items")
        if items is not None:
            for _box, primitive in items:
                if primitive[0] != "point":
                    continue
                distance = _v_distance(point, primitive[1])
                if distance < best_distance:
                    best_distance = distance
                    best_point = primitive[1]
            continue
        children = [node["left"], node["right"]]
        children.sort(key=lambda child: _box_distance(point_box, child["box"]), reverse=True)
        stack.extend(children)
    return best_distance, best_point


def _symmetric_eigenvector_largest(matrix):
    size = len(matrix)
    a = [list(row) for row in matrix]
    v = [[1.0 if row == column else 0.0 for column in range(size)] for row in range(size)]
    for _iteration in range(64):
        p = q = 0
        largest = 0.0
        for row in range(size):
            for column in range(row + 1, size):
                if abs(a[row][column]) > largest:
                    largest = abs(a[row][column])
                    p, q = row, column
        if largest <= 1e-12:
            break
        apq = a[p][q]
        if abs(apq) <= 1e-15:
            continue
        tau = (a[q][q] - a[p][p]) / (2.0 * apq)
        sign = 1.0 if tau >= 0.0 else -1.0
        t = sign / (abs(tau) + math.sqrt(1.0 + tau * tau))
        c = 1.0 / math.sqrt(1.0 + t * t)
        s = t * c
        app = a[p][p]
        aqq = a[q][q]
        a[p][p] = app - t * apq
        a[q][q] = aqq + t * apq
        a[p][q] = a[q][p] = 0.0
        for row in range(size):
            if row == p or row == q:
                continue
            arp = a[row][p]
            arq = a[row][q]
            a[row][p] = a[p][row] = c * arp - s * arq
            a[row][q] = a[q][row] = s * arp + c * arq
        for row in range(size):
            vrp = v[row][p]
            vrq = v[row][q]
            v[row][p] = c * vrp - s * vrq
            v[row][q] = s * vrp + c * vrq
    index = max(range(size), key=lambda idx: a[idx][idx])
    vector = [v[row][index] for row in range(size)]
    norm = math.sqrt(sum(value * value for value in vector))
    if norm <= 1e-15:
        return [1.0] + [0.0] * (size - 1)
    return [value / norm for value in vector]


def _quaternion_to_matrix(quaternion):
    w, x, y, z = quaternion
    norm = math.sqrt(w * w + x * x + y * y + z * z)
    if norm <= 1e-15:
        return [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]]
    w, x, y, z = (value / norm for value in quaternion)
    return [
        [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - w * z), 2.0 * (x * z + w * y)],
        [2.0 * (x * y + w * z), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - w * x)],
        [2.0 * (x * z - w * y), 2.0 * (y * z + w * x), 1.0 - 2.0 * (x * x + y * y)],
    ]


def _matrix_multiply(first, second):
    return [[sum(first[row][k] * second[k][column] for k in range(3))
             for column in range(3)] for row in range(3)]


def _matrix_vector(matrix, vector):
    return tuple(sum(matrix[row][column] * vector[column] for column in range(3))
                 for row in range(3))


def _rotation_angle_degrees(matrix):
    trace = matrix[0][0] + matrix[1][1] + matrix[2][2]
    cosine = max(-1.0, min(1.0, (trace - 1.0) * 0.5))
    return math.degrees(math.acos(cosine))


def _procrustes_transform(source, target, similarity, planar_2d=False):
    count = len(source)
    if count == 0:
        return None
    centroid_source = tuple(sum(point[axis] for point in source) / count for axis in range(3))
    centroid_target = tuple(sum(point[axis] for point in target) / count for axis in range(3))
    source_centered = [_v_sub(point, centroid_source) for point in source]
    target_centered = [_v_sub(point, centroid_target) for point in target]
    source_energy = sum(_v_dot(point, point) for point in source_centered)
    target_energy = sum(_v_dot(point, point) for point in target_centered)
    scale = 1.0
    if similarity and source_energy > 1e-18 and target_energy > 1e-18:
        scale = math.sqrt(target_energy / source_energy)
    if planar_2d:
        dot_term = sum(source_centered[index][0] * target_centered[index][0]
                       + source_centered[index][1] * target_centered[index][1]
                       for index in range(count))
        cross_term = sum(source_centered[index][0] * target_centered[index][1]
                         - source_centered[index][1] * target_centered[index][0]
                         for index in range(count))
        angle = math.atan2(cross_term, dot_term)
        c, s = math.cos(angle), math.sin(angle)
        rotation = [[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]]
    else:
        sxx = sum(point[0] * target_centered[index][0] for index, point in enumerate(source_centered))
        sxy = sum(point[0] * target_centered[index][1] for index, point in enumerate(source_centered))
        sxz = sum(point[0] * target_centered[index][2] for index, point in enumerate(source_centered))
        syx = sum(point[1] * target_centered[index][0] for index, point in enumerate(source_centered))
        syy = sum(point[1] * target_centered[index][1] for index, point in enumerate(source_centered))
        syz = sum(point[1] * target_centered[index][2] for index, point in enumerate(source_centered))
        szx = sum(point[2] * target_centered[index][0] for index, point in enumerate(source_centered))
        szy = sum(point[2] * target_centered[index][1] for index, point in enumerate(source_centered))
        szz = sum(point[2] * target_centered[index][2] for index, point in enumerate(source_centered))
        horn = [
            [sxx + syy + szz, syz - szy, szx - sxz, sxy - syx],
            [syz - szy, sxx - syy - szz, sxy + syx, szx + sxz],
            [szx - sxz, sxy + syx, -sxx + syy - szz, syz + szy],
            [sxy - syx, szx + sxz, syz + szy, -sxx - syy + szz],
        ]
        quaternion = _symmetric_eigenvector_largest(horn)
        rotation = _quaternion_to_matrix(quaternion)
    transformed_centroid = _matrix_vector(rotation, centroid_source)
    translation = tuple(centroid_target[axis] - scale * transformed_centroid[axis]
                        for axis in range(3))
    return {
        "centroid_source": centroid_source,
        "scale": scale,
        "rotation": rotation,
        "translation": translation,
    }


def _compose_transform(first, second):
    first_scale = first["scale"]
    second_scale = second["scale"]
    rotation = _matrix_multiply(second["rotation"], first["rotation"])
    rotated_translation = _matrix_vector(second["rotation"], first["translation"])
    translation = tuple(second_scale * rotated_translation[axis] + second["translation"][axis]
                        for axis in range(3))
    return {
        "centroid_source": first["centroid_source"],
        "scale": first_scale * second_scale,
        "rotation": rotation,
        "translation": translation,
    }


def _apply_transform_points(points, transform):
    scale = transform["scale"]
    rotation = transform["rotation"]
    translation = transform["translation"]
    result = []
    for point in points:
        rotated = _matrix_vector(rotation, point)
        result.append(tuple(scale * rotated[axis] + translation[axis] for axis in range(3)))
    return result


def _sample_points(points, maximum):
    if len(points) <= maximum:
        return list(points)
    step = max(1, int(math.ceil(len(points) / float(maximum))))
    sampled = points[::step]
    if len(sampled) > maximum:
        sampled = sampled[:maximum]
    return list(sampled)


def _native_registration(source, target, method, mode, max_iterations, tolerance, max_distance):
    try:
        import iam_algorithms as native_algorithms
        function = getattr(native_algorithms, "register_points", None)
        if not callable(function):
            return None
        source_flat = [float(coordinate) for point in source for coordinate in point[:3]]
        target_flat = [float(coordinate) for point in target for coordinate in point[:3]]
        value = function(source_flat, target_flat, method=method, mode=mode,
                         max_iterations=max_iterations, tolerance=tolerance,
                         max_distance=-1.0 if max_distance is None else float(max_distance))
        if not isinstance(value, dict):
            return None
        return {
            "correspondences": int(value["correspondences"]),
            "inlier_ratio": float(value["inlier_ratio"]),
            "iterations": int(value["iterations"]),
            "converged": bool(value["converged"]),
            "scale": float(value["scale"]),
            "rotation_angle_deg": float(value["rotation_angle_deg"]),
            "translation_distance": float(value["translation_distance"]),
            "rmse": float(value["rmse"]) if value.get("rmse") is not None else None,
            "max_residual": float(value["max_residual"]) if value.get("max_residual") is not None else None,
        }
    except Exception:
        return None


def _measure_registration(view, workspace, args):
    from_id = args.get("from_id")
    to_id = args.get("to_id")
    if not isinstance(from_id, str) or not from_id.strip():
        return {"ok": False, "refused": "registration needs a non-empty from_id"}
    if not isinstance(to_id, str) or not to_id.strip():
        return {"ok": False, "refused": "registration needs a non-empty to_id"}
    method = args.get("method") or "icp"
    if method not in ("icp", "ordered"):
        return {"ok": False, "refused": "method must be icp or ordered"}
    mode = args.get("mode") or "rigid"
    if mode not in ("rigid", "similarity"):
        return {"ok": False, "refused": "mode must be rigid or similarity"}
    try:
        max_iterations = _number(args.get("max_iterations", 20), "max_iterations",
                                 integer=True, minimum=1, maximum=100)
        tolerance = _number(args.get("tolerance", 1e-4), "tolerance", minimum=0.0)
        max_points = _number(args.get("max_points", 1000), "max_points",
                             integer=True, minimum=3, maximum=5000)
        max_distance = _number(args["max_correspondence_distance"], "max_correspondence_distance",
                               minimum=0.0) if args.get("max_correspondence_distance") is not None else None
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    try:
        source_object = _load_object(view, from_id.strip())
        target_object = _load_object(view, to_id.strip())
    except (LookupError, ValueError) as error:
        return {"ok": False, "refused": str(error)}
    source_total = len(source_object["points"])
    target_total = len(target_object["points"])
    if source_total < 3 or target_total < 3:
        return {"ok": False, "refused": "registration needs at least three points in each object"}
    source = _sample_points(source_object["points"], max_points)
    target = _sample_points(target_object["points"], max_points)
    source_span = max(max(point[axis] for point in source) - min(point[axis] for point in source)
                      for axis in range(3)) if source else 0.0
    target_span = max(max(point[axis] for point in target) - min(point[axis] for point in target)
                      for axis in range(3)) if target else 0.0
    z_span = max(max(point[2] for point in source) - min(point[2] for point in source),
                 max(point[2] for point in target) - min(point[2] for point in target))
    planar = z_span <= 1e-9 * max(1.0, source_span, target_span)
    similarity = mode == "similarity"
    if method == "ordered" and len(source) != len(target):
        return {"ok": False, "refused": "ordered registration needs equal point counts (%d vs %d)"
                % (len(source), len(target))}
    native_metrics = _native_registration(
        source, target, method, mode, max_iterations, tolerance, max_distance)
    native_used = native_metrics is not None
    if native_used:
        correspondences = native_metrics["correspondences"]
        iterations = native_metrics["iterations"]
        converged = native_metrics["converged"]
        metrics = {
            "source_points_total": source_total,
            "source_points_used": len(source),
            "target_points_total": target_total,
            "target_points_used": len(target),
            "correspondences": correspondences,
            "inlier_ratio": _round(native_metrics["inlier_ratio"]),
            "iterations": iterations,
            "converged": converged,
            "mode": mode,
            "method": method,
            "scale": _round(native_metrics["scale"]),
            "rotation_angle_deg": _round(native_metrics["rotation_angle_deg"]),
            "translation_distance": _round(native_metrics["translation_distance"]),
            "rmse": _round(native_metrics["rmse"]),
            "max_residual": _round(native_metrics["max_residual"]),
        }
    elif method == "ordered":
        transform = _procrustes_transform(source, target, similarity, planar)
        transformed = _apply_transform_points(source, transform)
        pairs = [(transformed[index], target[index]) for index in range(len(source))]
        correspondences = len(pairs)
        iterations = 1
        converged = True
    else:
        target_tree = _build_primitive_tree([("point", point) for point in target])
        centroid_source = tuple(sum(point[axis] for point in source) / len(source) for axis in range(3))
        centroid_target = tuple(sum(point[axis] for point in target) / len(target) for axis in range(3))
        transform = {
            "centroid_source": centroid_source,
            "scale": 1.0,
            "rotation": [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]],
            "translation": tuple(centroid_target[axis] - centroid_source[axis] for axis in range(3)),
        }
        current = _apply_transform_points(source, transform)
        converged = False
        iterations = 0
        pairs = []
        for iteration in range(1, max_iterations + 1):
            iterations = iteration
            pairs = []
            for point in current:
                distance, nearest = _nearest_point_in_tree(point, target_tree)
                if nearest is not None and (max_distance is None or distance <= max_distance):
                    pairs.append((point, nearest))
            if len(pairs) < 3:
                if iteration == 1:
                    return {"ok": False, "refused": "registration found fewer than three point correspondences"}
                break
            delta = _procrustes_transform([pair[0] for pair in pairs], [pair[1] for pair in pairs],
                                          similarity, planar)
            if delta is None:
                break
            current = _apply_transform_points(current, delta)
            transform = _compose_transform(transform, delta)
            angle_delta = math.radians(_rotation_angle_degrees(delta["rotation"]))
            translation_delta = _v_length(delta["translation"])
            scale_delta = abs(delta["scale"] - 1.0)
            if translation_delta <= tolerance and angle_delta <= tolerance and scale_delta <= tolerance:
                converged = True
                break
        # Final residuals use one more correspondence pass after the last update.
        final_pairs = []
        for point in current:
            distance, nearest = _nearest_point_in_tree(point, target_tree)
            if nearest is not None and (max_distance is None or distance <= max_distance):
                final_pairs.append((point, nearest))
        pairs = final_pairs
        correspondences = len(pairs)
    if not native_used:
        residuals = [_v_distance(pair[0], pair[1]) for pair in pairs]
        rmse = math.sqrt(sum(value * value for value in residuals) / len(residuals)) if residuals else None
        max_residual = max(residuals) if residuals else None
        inlier_ratio = correspondences / float(len(source)) if source else 0.0
        rotation = transform["rotation"]
        translation_length = _v_length(transform["translation"])
        metrics = {
            "source_points_total": source_total,
            "source_points_used": len(source),
            "target_points_total": target_total,
            "target_points_used": len(target),
            "correspondences": correspondences,
            "inlier_ratio": _round(inlier_ratio),
            "iterations": iterations,
            "converged": bool(converged),
            "mode": mode,
            "method": method,
            "scale": _round(transform["scale"]),
            "rotation_angle_deg": _round(_rotation_angle_degrees(rotation)),
            "translation_distance": _round(translation_length),
            "rmse": _round(rmse),
            "max_residual": _round(max_residual),
        }
    context = _project_envelope(
        view.port, view.iam, "iam_geometry_measure",
        parameters={"operation": "registration", "from_id": _clip(from_id.strip(), 120),
                    "to_id": _clip(to_id.strip(), 120), "method": method, "mode": mode,
                    "max_iterations": max_iterations, "tolerance": tolerance,
                    "max_points": max_points},
        coverage={"source_points_used": len(source), "target_points_used": len(target),
                  "correspondences": correspondences},
        quality={"deterministic": True,
                 "method": ("native_" if native_used else "")
                 + ("ordered_procrustes" if method == "ordered" else "icp_procrustes"),
                 "approximate": method == "icp"},
        units={"length": "m"},
    )
    summary = "Registration %s %s: %d pair(s), scale %.6g, rotation %.6g deg, translation %.6g m, RMSE %s." % (
        method, mode, correspondences, metrics["scale"], metrics["rotation_angle_deg"],
        metrics["translation_distance"],
        ("%.6g" % metrics["rmse"]) if metrics["rmse"] is not None else "n/a")
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_geometry_measure"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "context": context,
    }
    if not converged and method == "icp":
        corpus["warnings"] = ["Registration did not converge within %d iteration(s)." % iterations]
    _store_local_result(workspace, corpus)
    return {"ok": True, "corpus": corpus}


def _measure_sensitivity(view, workspace, args):
    base_operation = args.get("base_operation")
    if base_operation not in ("surface-difference", "section-summary", "corridor-summary"):
        return {"ok": False, "refused": "base_operation must be surface-difference, section-summary or corridor-summary"}
    parameter = args.get("parameter")
    allowed = {
        "surface-difference": ("resolution", "tolerance"),
        "section-summary": ("tolerance",),
        "corridor-summary": ("step", "tolerance"),
    }[base_operation]
    if parameter not in allowed:
        return {"ok": False, "refused": "parameter for %s must be one of: %s"
                % (base_operation, ", ".join(allowed))}
    values = args.get("values")
    if not isinstance(values, list) or not (2 <= len(values) <= 10):
        return {"ok": False, "refused": "values must be a list of 2 to 10 numbers"}
    try:
        parsed_values = [_number(value, "values") for value in values]
        threshold = _number(args.get("threshold", 0.05), "threshold", minimum=0.0)
    except ValueError as error:
        return {"ok": False, "refused": str(error)}
    metric_filter = args.get("metrics")
    if metric_filter is not None:
        if not isinstance(metric_filter, list) or not metric_filter or len(metric_filter) > 16 \
                or any(not isinstance(name, str) or not name for name in metric_filter):
            return {"ok": False, "refused": "metrics must be a list of metric names"}
    base_args = {key: value for key, value in args.items()
                 if key not in ("operation", "base_operation", "parameter", "values", "threshold",
                                "metrics")}
    base_args["operation"] = base_operation
    runs = []
    for value in parsed_values:
        run_args = dict(base_args)
        run_args[parameter] = value
        if base_operation == "surface-difference":
            result = _measure_surface_difference(view, None, run_args)
        elif base_operation == "section-summary":
            result = _measure_section_summary(view, None, run_args)
        else:
            result = _measure_corridor_summary(view, None, run_args)
        if result.get("ok") is not True:
            return {"ok": False, "refused": "setting %s=%s failed: %s"
                    % (parameter, value, result.get("refused", "analysis refused"))}
        runs.append((value, result["corpus"]))
    first_metrics = runs[0][1].get("metrics") if isinstance(runs[0][1].get("metrics"), dict) else {}
    if metric_filter is not None:
        metric_names = [name for name in metric_filter if name in first_metrics]
        if not metric_names:
            return {"ok": False, "refused": "none of the requested metrics exist in the analysis result"}
    else:
        metric_names = [name for name, value in first_metrics.items()
                        if isinstance(value, (int, float)) and not isinstance(value, bool)
                        and name not in ("runs", "samples", "matched_samples", "total_samples",
                                         "sample_stride")]
    records = []
    max_relative = 0.0
    for value, corpus in runs:
        metrics = corpus.get("metrics") if isinstance(corpus.get("metrics"), dict) else {}
        record = {"value": value}
        for name in metric_names:
            metric_value = metrics.get(name)
            if isinstance(metric_value, (int, float)) and not isinstance(metric_value, bool):
                record[name] = _round(metric_value)
        records.append(record)
    for name in metric_names:
        samples = [corpus.get("metrics", {}).get(name) for _value, corpus in runs]
        numeric = [float(sample) for sample in samples
                   if isinstance(sample, (int, float)) and not isinstance(sample, bool)
                   and math.isfinite(float(sample))]
        if len(numeric) < 2:
            continue
        spread = max(numeric) - min(numeric)
        mean = sum(numeric) / len(numeric)
        relative = spread / max(abs(mean), 1e-9)
        max_relative = max(max_relative, relative)
    sensitive = max_relative > threshold
    metrics = {
        "runs": len(runs),
        "metrics_analyzed": len(metric_names),
        "max_relative_spread": _round(max_relative),
        "threshold": threshold,
        "sensitive": bool(sensitive),
    }
    units = None
    for _value, corpus in runs:
        candidate = (corpus.get("context") or {}).get("units")
        if isinstance(candidate, dict):
            units = candidate
            break
    context = _project_envelope(
        view.port, view.iam, "iam_geometry_measure",
        parameters={"operation": "sensitivity", "base_operation": base_operation,
                    "parameter": parameter, "values": ",".join(str(value) for value in parsed_values),
                    "threshold": threshold},
        coverage={"runs": len(runs), "complete": True},
        quality={"deterministic": True, "method": "parameter_sweep", "approximate": True},
        units=units,
    )
    summary = "Sensitivity of %s to %s: max relative spread %.4g across %d run(s) (%s at threshold %.4g)." % (
        base_operation, parameter, max_relative, len(runs),
        "sensitive" if sensitive else "stable", threshold)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_geometry_measure"},
        "summary": _clip(summary, 2000),
        "metrics": metrics,
        "findings": records,
        "context": context,
    }
    if sensitive:
        corpus["warnings"] = [
            "Results vary by %.4g relative across %s; inspect input assumptions before relying on exact values."
            % (max_relative, parameter)]
    _store_local_result(workspace, corpus, records)
    return {"ok": True, "corpus": corpus}


def _load_rule_library(workspace):
    rules = json.loads(json.dumps(RULE_LIBRARY_DEFAULT))
    if not workspace:
        return rules
    root = Path(workspace).resolve()
    path = (root / ".iax" / "rules" / "engineering-rules.json").resolve()
    if not path.is_relative_to(root) or not path.is_file():
        return rules
    if path.stat().st_size > 256 * 1024:
        raise ValueError("engineering-rules.json exceeds 256 KiB")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("engineering-rules.json must contain a JSON object")
    for group, values in data.items():
        if not isinstance(group, str) or not group or len(group) > 80:
            raise ValueError("rule group names must be short non-empty strings")
        if not isinstance(values, dict):
            raise ValueError("rule group %r must be an object" % group)
        target = rules.setdefault(group, {})
        for key, value in values.items():
            if not isinstance(key, str) or not key or len(key) > 80:
                raise ValueError("rule keys must be short non-empty strings")
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
                raise ValueError("rule %s.%s must be a finite number" % (group, key))
            target[key] = value
    return rules


def _builtin_templates(rules):
    roadway = rules.get("roadway", {})
    equipment = rules.get("equipment", {})
    surface = rules.get("surface", {})
    drillhole = rules.get("drillhole", {})
    return {
        "roadway-corridor": {
            "title": "Roadway corridor clearance and gradient",
            "analysis": {"tool": "geometry-measure",
                         "arguments": {"operation": "corridor-summary"}},
            "required": ["centerline_id", "against_id"],
            "defaults": {
                "radius": roadway.get("radius", 2.5),
                "step": roadway.get("step", 1.0),
                "min_clearance_m": roadway.get("min_clearance_m", 0.0),
                "max_conflict_samples": roadway.get("max_conflict_samples", 0),
                "max_gradient_deg": roadway.get("max_gradient_deg", 12.0),
            },
            "rules": [
                {"id": "clearance", "path": "metrics.min_clearance", "op": "gte",
                 "value_param": "min_clearance_m"},
                {"id": "conflicts", "path": "metrics.conflict_samples", "op": "lte",
                 "value_param": "max_conflict_samples"},
                {"id": "gradient", "path": "metrics.max_gradient_deg", "op": "lte",
                 "value_param": "max_gradient_deg"},
            ],
        },
        "equipment-clearance": {
            "title": "Equipment clearance between two objects",
            "analysis": {"tool": "geometry-measure", "arguments": {"operation": "distance"}},
            "required": ["from_id", "to_id"],
            "defaults": {"required_clearance_m": equipment.get("required_clearance_m", 0.5)},
            "rules": [
                {"id": "no-intersection", "path": "metrics.intersects", "op": "eq", "value": False},
                {"id": "clearance", "path": "metrics.distance", "op": "gte",
                 "value_param": "required_clearance_m"},
            ],
        },
        "block-model-volume": {
            "title": "Block model non-empty volume threshold",
            "analysis": {"tool": "block-model-query",
                         "arguments": {"operation": "aggregate"}},
            "required": ["block_model", "min_volume"],
            "defaults": {},
            "rules": [
                {"id": "non-empty", "path": "metrics.matched_cells", "op": "gte", "value": 1},
                {"id": "volume", "path": "metrics.volume", "op": "gte", "value_param": "min_volume"},
            ],
        },
        "surface-difference": {
            "title": "Surface difference coverage and optional net-volume limit",
            "analysis": {"tool": "geometry-measure",
                         "arguments": {"operation": "surface-difference"}},
            "required": ["from_id", "to_id"],
            "defaults": {"min_coverage_ratio": surface.get("min_coverage_ratio", 0.9)},
            "rules": [
                {"id": "coverage", "path": "metrics.coverage_ratio", "op": "gte",
                 "value_param": "min_coverage_ratio"},
                {"id": "net-volume", "path": "metrics.net_volume", "op": "abs_lte",
                 "value_param": "max_abs_net_volume", "when_param": "max_abs_net_volume"},
            ],
        },
        "drillhole-qa": {
            "title": "Drillhole QA issue threshold",
            "analysis": {"tool": "drillhole-query", "arguments": {"mode": "qa"}},
            "required": [],
            "defaults": {"max_issues": drillhole.get("max_issues", 0)},
            "rules": [
                {"id": "issues", "path": "metrics.issue_count", "op": "lte",
                 "value_param": "max_issues"},
            ],
        },
    }


def _validate_template(name, template):
    if not isinstance(name, str) or not name or len(name) > 80:
        raise ValueError("template name must be a short non-empty string")
    if not isinstance(template, dict):
        raise ValueError("template %r must be an object" % name)
    analysis = template.get("analysis")
    if not isinstance(analysis, dict):
        raise ValueError("template %r needs an analysis object" % name)
    tool = analysis.get("tool")
    if tool not in _ACCEPTANCE_ANALYSES:
        raise ValueError("template %r analysis.tool must be one of: %s"
                         % (name, ", ".join(sorted(_ACCEPTANCE_ANALYSES))))
    arguments = analysis.get("arguments", {})
    if not isinstance(arguments, dict):
        raise ValueError("template %r analysis.arguments must be an object" % name)
    if not isinstance(template.get("title", name), str):
        raise ValueError("template %r title must be a string" % name)
    required = template.get("required", [])
    if not isinstance(required, list) or any(not isinstance(item, str) or not item for item in required):
        raise ValueError("template %r required must be a list of parameter names" % name)
    defaults = template.get("defaults", {})
    if not isinstance(defaults, dict):
        raise ValueError("template %r defaults must be an object" % name)
    for key, value in defaults.items():
        if not isinstance(key, str) or not key or len(key) > 80:
            raise ValueError("template %r default keys must be short strings" % name)
        if isinstance(value, dict) or (isinstance(value, list)
                                       and not all(isinstance(item, (int, float)) and not isinstance(item, bool)
                                                   for item in value)):
            raise ValueError("template %r default %r must be a scalar or number list" % (name, key))
    rules = template.get("rules")
    if not isinstance(rules, list) or not rules or len(rules) > 20:
        raise ValueError("template %r rules must contain 1 to 20 rules" % name)
    for position, rule in enumerate(rules, 1):
        if not isinstance(rule, dict):
            raise ValueError("template %r rule %d must be an object" % (name, position))
        if not isinstance(rule.get("id"), str) or not rule.get("id"):
            raise ValueError("template %r rule %d needs an id" % (name, position))
        if not isinstance(rule.get("path"), str) or not re.fullmatch(
                r"[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*|\.[0-9]+)*", rule.get("path")):
            raise ValueError("template %r rule %s has an invalid path" % (name, rule.get("id")))
        if rule.get("op") not in _ACCEPTANCE_OPS:
            raise ValueError("template %r rule %s has an unsupported op" % (name, rule.get("id")))
        if "value" not in rule and "value_param" not in rule:
            raise ValueError("template %r rule %s needs value or value_param" % (name, rule.get("id")))
        if "value_param" in rule and (not isinstance(rule.get("value_param"), str)
                                      or not rule.get("value_param")):
            raise ValueError("template %r rule %s value_param must be a string" % (name, rule.get("id")))
        if "when_param" in rule and (not isinstance(rule.get("when_param"), str)
                                     or not rule.get("when_param")):
            raise ValueError("template %r rule %s when_param must be a string" % (name, rule.get("id")))
    return {
        "title": template.get("title", name),
        "analysis": {"tool": tool, "arguments": arguments},
        "required": required,
        "defaults": defaults,
        "rules": rules,
    }


def _load_acceptance_templates(workspace, rules):
    templates = _builtin_templates(rules)
    if not workspace:
        return templates
    root = Path(workspace).resolve()
    path = (root / ".iax" / "acceptance" / "templates.json").resolve()
    if not path.is_relative_to(root) or not path.is_file():
        return templates
    if path.stat().st_size > 256 * 1024:
        raise ValueError("templates.json exceeds 256 KiB")
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("templates.json must contain a JSON object")
    for name, template in data.items():
        templates[name] = _validate_template(name, template)
    return templates


def _acceptance_compare(actual, operation, expected):
    if actual is _MISSING or actual is None:
        return False
    if operation == "eq":
        return _scalar_equal(actual, expected)
    if operation == "ne":
        return not _scalar_equal(actual, expected)
    if operation == "contains":
        return expected is not None and str(expected).casefold() in str(actual).casefold()
    try:
        left = float(actual)
        right = float(expected)
    except (TypeError, ValueError):
        return False
    if not (math.isfinite(left) and math.isfinite(right)):
        return False
    if operation == "gt":
        return left > right
    if operation == "gte":
        return left >= right
    if operation == "lt":
        return left < right
    if operation == "lte":
        return left <= right
    if operation == "abs_lte":
        return abs(left) <= right
    if operation == "abs_gte":
        return abs(left) >= right
    return False


def _run_acceptance_analysis(tool, project, request):
    ns = argparse.Namespace(project=project, workspace=None, arguments=json.dumps(request))
    if tool == "geometry-measure":
        return verb_geometry_measure(ns)
    if tool == "block-model-query":
        return verb_block_model_query(ns)
    return verb_drillhole_query(ns)


def _acceptance_list_result(view, workspace, templates, rules):
    findings = []
    for name in sorted(templates):
        template = templates[name]
        findings.append({
            "template": name,
            "title": _clip(template["title"], 120),
            "analysis": template["analysis"]["tool"],
            "required": _clip(",".join(template["required"]), 200),
            "rules": len(template["rules"]),
        })
    metrics = {"templates": len(templates), "rule_groups": len(rules)}
    context = _project_envelope(
        view.port, view.iam, "iam_acceptance_check",
        parameters={"template": "list"},
        coverage={"complete": True},
        quality={"deterministic": True, "method": "acceptance_template_list"},
    )
    summary = "Acceptance templates: %d available; rule groups: %d." % (len(templates), len(rules))
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_acceptance_check"},
        "summary": summary,
        "metrics": metrics,
        "findings": findings[:CORPUS_ITEMS_MAX],
        "context": context,
    }
    _store_local_result(workspace, corpus, findings)
    return {"ok": True, "corpus": corpus}


def _acceptance_template_check(view, workspace, args, options):
    template_name = args.get("template")
    if not isinstance(template_name, str) or not template_name.strip():
        return {"ok": False, "refused": "acceptance-check needs a template name"}
    template_name = template_name.strip()
    try:
        rules = _load_rule_library(workspace)
        templates = _load_acceptance_templates(workspace, rules)
    except (OSError, ValueError, json.JSONDecodeError) as error:
        return {"ok": False, "refused": "could not load local acceptance rules: %s" % error}
    if template_name in ("list", "templates", "rules"):
        return _acceptance_list_result(view, workspace, templates, rules)
    template = templates.get(template_name)
    if template is None:
        return {"ok": False, "refused": "no acceptance template named %r; available: %s"
                % (template_name, ", ".join(sorted(templates)))}
    supplied = args.get("parameters") or {}
    if not isinstance(supplied, dict):
        return {"ok": False, "refused": "parameters must be an object"}
    parameters = dict(template["defaults"])
    parameters.update(supplied)
    missing = [name for name in template["required"]
               if parameters.get(name) is None or (isinstance(parameters.get(name), str)
                                                   and not parameters.get(name).strip())]
    if missing:
        return {"ok": False, "refused": "template %r needs parameters: %s"
                % (template_name, ", ".join(missing))}
    request = dict(parameters)
    request.update(template["analysis"]["arguments"])
    analysis = _run_acceptance_analysis(template["analysis"]["tool"], options.project, request)
    if analysis.get("ok") is not True or not isinstance(analysis.get("corpus"), dict):
        return {"ok": False, "refused": "acceptance analysis failed: %s"
                % analysis.get("refused", "analysis refused")}
    analysis_corpus = analysis["corpus"]
    findings = []
    passed = failed = skipped = 0
    for rule in template["rules"]:
        when_param = rule.get("when_param")
        if when_param is not None and parameters.get(when_param) is None:
            skipped += 1
            findings.append({"rule": rule["id"], "status": "skipped", "pass": False})
            continue
        if "value_param" in rule:
            expected = parameters.get(rule["value_param"])
            if expected is None:
                return {"ok": False, "refused": "template %r rule %s needs parameter %r"
                        % (template_name, rule["id"], rule["value_param"])}
        else:
            expected = rule.get("value")
        actual = _corpus_path(analysis_corpus, rule["path"])
        if actual is _MISSING:
            actual = _MISSING
        ok = _acceptance_compare(actual, rule["op"], expected)
        if ok:
            passed += 1
        else:
            failed += 1
        record = {"rule": rule["id"], "status": "passed" if ok else "failed", "pass": bool(ok),
                  "op": rule["op"]}
        if actual is _MISSING:
            record["actual"] = None
        elif isinstance(actual, (bool, int, float)):
            record["actual"] = actual
        elif isinstance(actual, str):
            record["actual"] = _clip(actual, 120)
        if isinstance(expected, (bool, int, float)):
            record["expected"] = expected
        elif expected is not None:
            record["expected"] = _clip(str(expected), 120)
        findings.append(record)
    metrics = {
        "rules": len(template["rules"]),
        "passed": passed,
        "failed": failed,
        "skipped": skipped,
        "passed_all": bool(failed == 0),
    }
    base_context = analysis_corpus.get("context") if isinstance(analysis_corpus.get("context"), dict) else {}
    context = {
        key: base_context[key] for key in ("crs", "coordinate_frame", "project_revision", "units")
        if key in base_context
    }
    context.update({
        "algorithm": "iam_acceptance_check",
        "parameters": _clean_scalar({
            "template": template_name,
            "analysis_tool": template["analysis"]["tool"],
            "parameter_count": len(parameters),
        }),
        "coverage": {"rules_evaluated": passed + failed, "rules_skipped": skipped, "complete": True},
        "quality": {"deterministic": True, "method": "acceptance_template"},
    })
    summary = "Acceptance %s: %d passed, %d failed, %d skipped." % (template_name, passed, failed, skipped)
    corpus = {
        "schema": CORPUS_SCHEMA,
        "source": {"kind": "tool", "id": "iam_acceptance_check"},
        "summary": summary,
        "metrics": metrics,
        "findings": findings[:CORPUS_ITEMS_MAX],
        "context": context,
    }
    if failed:
        corpus["warnings"] = ["Acceptance failed for %d rule(s)." % failed]
    _store_local_result(workspace, corpus, findings)
    return {"ok": True, "corpus": corpus}


def verb_acceptance_check(options):
    args, error = _json_request(options)
    if error is not None:
        raise RuntimeError(error)
    try:
        with _open_project(options.project) as port:
            view = _ProjectView(port, __import__("iam"))
            return _acceptance_template_check(view, options.workspace, args, options)
    except Exception as error:
        if isinstance(error, (LookupError, OSError, ValueError)):
            return {"ok": False, "refused": str(error)}
        raise


def _corpus_contract(entry):
    """The describe-time projection contract for one catalog entry."""
    projection = entry.get("corpus") if isinstance(entry, dict) else None
    return {"schema": CORPUS_SCHEMA,
            "projection": projection if isinstance(projection, dict) else "auto"}


def verb_describe(options):
    """One entry's full contract: what it takes, what it refuses, what it costs."""
    catalog = library()
    users, user_errors = workspace_algorithms(options.workspace)
    users = _remove_builtin_collisions(catalog, users, user_errors)
    entry = catalog_index(catalog).get(options.id)
    if entry is None:
        matches = [candidate for candidate in users if candidate["id"] == options.id]
        if matches:
            result = {"entry": matches[0], "result_schema": matches[0]["result_schema"],
                      "execution": "iam_algorithm_run", "algorithm_source": "workspace",
                      "corpus": _corpus_contract(matches[0])}
            if user_errors:
                result["workspace_errors"] = user_errors
            return result
        close = [candidate["id"] for candidate in catalog.discover(options.id)][:8]
        return {"ok": False, "algorithm": options.id,
                "refused": "no algorithm with id %r; the catalog has %d entries%s"
                           % (options.id, catalog.algorithm_count,
                              ("; nearest: " + ", ".join(close)) if close else "")}
    # The result schema travels with the entry and is what a caller has to
    # program against, so it is returned inline rather than named: a name would
    # be a second lookup for something already in hand.
    result = {"entry": entry, "result_schema": catalog.result_schema(options.id),
              "execution": "iam_algorithm_run",
              "catalog_version": catalog.catalog_version,
              "algorithm_version": catalog.algorithm_version,
              "abi_version": catalog.abi_version,
              "corpus": _corpus_contract(entry)}
    if user_errors:
        result["workspace_errors"] = user_errors
    return result


def _stated(value):
    """A declaration's prose, or None when it wrote none."""
    return value if isinstance(value, str) and value.strip() else None


def input_questions(declarations, missing):
    """The missing required inputs, as questions a caller can put to a user.

    EVERYTHING BUT `parameter` IS COPIED.  A question is the declaration's own
    words shown to a user, and a sentence composed here would be the platform
    answering for the workflow -- the same reason `suggested` is never
    estimated.  A key the declaration does not carry is omitted rather than
    filled with an empty value; `suggested` and `choices` are the two that are
    always present, because `null` and `[]` are themselves answers -- "nothing
    is recommended" and "there is nothing to choose between" -- and a caller
    rendering a field has to be able to tell those from a field this platform
    forgot.

    `reason` is WHY this is a question: the declaration's own `reason` when it
    wrote one, else the `why_not_inferred` that kept the platform from guessing.

    ORDER IS THE DECLARATION'S.  A dialog that lists the same inputs in another
    order disagrees with the contract it came from, and a stable order is also
    what lets a caller compare the whole list.
    """
    unanswered = set(missing)
    questions = []
    for item in declarations:
        name = item.get("name")
        if not isinstance(name, str) or name not in unanswered:
            continue
        question = {"parameter": name}
        # A catalog declaration spells these `type`/`unit` and `description`;
        # a workflow manifest spells them `kind` and `means`.  Both are read so
        # one question builder serves both, and the catalog's spelling wins only
        # when the other is absent.
        kind = _stated(item.get("kind"))
        if kind is None:
            parts = [_stated(item.get("type")), _stated(item.get("unit"))]
            kind = ", ".join(part for part in parts if part is not None) or None
        if kind is not None:
            question["kind"] = kind
        means = _stated(item.get("means")) or _stated(item.get("description"))
        if means is not None:
            question["means"] = means
        reason = _stated(item.get("reason")) or _stated(item.get("why_not_inferred"))
        if reason is not None:
            question["reason"] = reason
        choices = item.get("choices")
        choices = list(choices) if isinstance(choices, list) and choices else []
        suggested = item.get("suggested")
        if suggested is None or isinstance(suggested, (dict, list)):
            suggested = choices[0] if choices else None
        question["suggested"] = suggested
        question["choices"] = choices
        examples = item.get("examples")
        if isinstance(examples, list) and examples:
            question["examples"] = list(examples)
        questions.append(question)
    return questions


def _invoke_builtin(library_, entry, supplied):
    """Invoke one built-in entry directly.

    Built-ins are trusted platform code, so this does not need the program
    sandbox used for user algorithms. Direct entries name their Python function;
    invoke entries go through the library's provider-aware `invoke`.
    """
    algorithm = entry["id"]
    if entry.get("call_kind") == "direct":
        target = entry.get("python_direct")
        if not isinstance(target, str) or "." not in target:
            raise RuntimeError("direct algorithm %s has no python_direct entry" % algorithm)
        module_name, attribute = target.rsplit(".", 1)
        function = getattr(importlib.import_module(module_name), attribute, None)
        if function is None:
            raise RuntimeError("direct algorithm %s names a missing function %s" % (algorithm, target))
        return function(**supplied)
    return library_.invoke(algorithm, **supplied)


def verb_algorithm_run(options):
    native = library()
    found, user_errors = workspace_algorithms(options.workspace)
    found = _remove_builtin_collisions(native, found, user_errors)
    entries = {entry["id"]: entry for entry in found}
    entry = entries.get(options.id)
    builtin = None if entry is not None else catalog_index(native).get(options.id)
    if entry is None and builtin is None:
        result = {"ok": False, "algorithm": options.id,
                  "refused": "no algorithm with this id; call iam_algorithm_search to list ids"}
        if user_errors:
            result["workspace_errors"] = user_errors
        return result
    supplied = json.loads(options.arguments) if options.arguments else {}
    if not isinstance(supplied, dict):
        raise RuntimeError("algorithm arguments must be a JSON object")
    declaration = entry if entry is not None else builtin
    missing = [item["name"] for item in declaration.get("inputs", [])
               if item.get("required", True) and item["name"] not in supplied]
    if missing:
        return {"ok": False, "algorithm": options.id, "needs_input": True,
                "questions": input_questions(declaration.get("inputs", []), missing),
                "refused": "missing required inputs: %s" % ", ".join(missing)}
    if entry is not None:
        result = run_isolated({"name": options.id, **entry}, supplied, options.timeout_seconds, options.workspace)
        if result.get("ok"):
            check_result_schema(entry["result_schema"], result.get("report"), options.id)
            result["corpus"] = project_corpus(
                result.get("report"), entry.get("corpus"), "algorithm", options.id, entry.get("version"))
        result["algorithm"] = options.id
        result["source_sha256"] = entry["source_sha256"]
        result.pop("workflow", None)
        return result
    # Direct entries carry invoke_enabled=false because Library.invoke is not
    # their route; the named python_direct function is.  Only an invoke entry
    # can be disabled by the installed build.
    if builtin.get("call_kind") != "direct" and not builtin.get("invoke_enabled", True):
        return {"ok": False, "algorithm": options.id,
                "refused": "this algorithm is not invokable in the installed build"}
    try:
        value = _invoke_builtin(native, builtin, supplied)
    except (TypeError, AttributeError) as error:
        # A native-typed argument arrives here as JSON -- a mesh handle, a
        # project snapshot -- and the binding rejects it while marshalling.
        # That is an answer about the call, so name the tool that can build
        # the native object instead of failing the bridge.
        return {"ok": False, "algorithm": options.id,
                "refused": "the built-in call did not accept these arguments "
                           "(%s: %s); an algorithm whose inputs are native objects "
                           "is composed from iam_program_run"
                           % (type(error).__name__, error)}
    try:
        json.dumps(value)
    except (TypeError, ValueError):
        return {"ok": False, "algorithm": options.id,
                "refused": "the algorithm returned a native object; invoke it from "
                           "iam_program_run and return a JSON value"}
    check_result_schema(native.result_schema(options.id), value, options.id)
    return {"ok": True, "algorithm": options.id, "algorithm_source": "builtin",
            "result": value,
            "corpus": project_corpus(value, builtin.get("corpus"), "algorithm", options.id)}


# The `type` names JSON Schema shares with Python, and the Python classes that
# satisfy each.  `number` and `integer` and `boolean` are handled in
# `_matches_type` rather than here because Python's `bool` IS an `int`.
_JSON_TYPE_CLASSES = {"object": dict, "array": list, "string": str, "null": type(None)}


def _json_type_of(value):
    """The JSON Schema type name of a decoded JSON value."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, int):
        return "integer"
    if isinstance(value, float):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    return type(value).__name__


def _matches_type(value, names):
    for name in names:
        # `bool` first every time: `isinstance(True, int)` is true, so a schema
        # asking for an integer would otherwise be satisfied by `true`.
        if name == "boolean":
            if isinstance(value, bool):
                return True
        elif name in ("integer", "number"):
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                if name == "number" or isinstance(value, int):
                    return True
        elif isinstance(value, _JSON_TYPE_CLASSES[name]):
            return True
    return False


def check_result_schema(schema, value, identifier):
    """Refuse a result the algorithm's own declared schema rules out.

    TWO RULES -- `type`, and `required` on an object -- AND THAT BOUNDARY IS THE
    POINT rather than a shortcut.  A full validator is a dependency this plugin
    does not have and a second implementation of a standard; a partial one that
    *looks* complete is worse than a small one that says where it stops.  Every
    other keyword a manifest may write (`properties`, `items`, `enum`, `$ref`,
    `format`) is carried, published through `iam_algorithm_describe`, and NOT
    enforced.

    What these two catch is the mistake people actually make: declaring an object
    and returning a list, or renaming a field after the manifest was written.
    Without them a declared schema is decoration, and `workspace_algorithms`
    requiring one made it look like a contract.

    Raised rather than returned as a refusal, because a result that contradicts
    the algorithm's own manifest is a defect in that algorithm and not a fact
    about the request -- the same reason a malformed manifest raises.
    """
    if not isinstance(schema, dict):
        return
    declared = schema.get("type")
    if declared is not None:
        names = declared if isinstance(declared, list) else [declared]
        if not _matches_type(value, names):
            raise RuntimeError(
                "algorithm %s returned %s but its result_schema declares type %s"
                % (identifier, _json_type_of(value), "/".join(str(name) for name in names)))
    required = schema.get("required")
    if required:
        if not isinstance(value, dict):
            raise RuntimeError("algorithm %s declares required fields but returned %s"
                               % (identifier, _json_type_of(value)))
        missing = [str(name) for name in required if name not in value]
        if missing:
            raise RuntimeError("algorithm %s returned nothing for required field(s): %s"
                               % (identifier, ", ".join(sorted(missing))))


def verb_mine_describe(options):
    """What a Mining project holds, in one answer.

    This is the surface that makes "find the roadways and the orebody" possible
    without guessing an id: semantic elements with their names and metadata,
    the geometry each references, and -- for a block model -- the fields and
    columns a caller must name to measure anything.
    """
    import iam

    port = iam.open(options.project)
    _ = port.coordinate_frame                       # refuses a project with no frame
    if options.offset < 0 or options.limit < 1 or options.limit > 500:
        raise RuntimeError("offset must be nonnegative and limit must be between 1 and 500")

    features = []
    all_features = list(zip(port.ids(iam._abi.ELEMENT_FEATURE),
                            port.element_strings(iam._abi.ELEMENT_FEATURE)))
    for element_id, name in all_features[options.offset:options.offset + options.limit]:
        try:
            metadata = port.element_metadata(element_id)
        except iam.IamError:
            metadata = ""
        geometry = port.element_geometry_ids(element_id)
        item = {"id": element_id, "name": name, "geometry_ids": geometry, "metadata": metadata}
        # What can be done with a geometry is decided by reading it, and the two
        # answers a caller actually needs are "is it a closed solid" and "how
        # many triangles".  Reported per element rather than per type, because
        # this project holds both sheets and solids.
        if options.surface_details:
            for geometry_id in geometry:
                try:
                    triangles = port.surface_triangles(geometry_id)
                except iam.IamError:
                    continue
                item["surface"] = {"vertices": len(port.read_points(
                    iam._abi.ELEMENT_SURFACE, geometry_id, project_coordinates=False)),
                    "triangles": len(triangles)}
                break
        features.append(item)

    # The block model is the other half of any measurement.  A COLUMN IS
    # REPORTED BY WHAT ITS FIELD CALLS ITSELF, not by its id: an id like
    # `merge-2-dimine-cell-1` says nothing about whether it holds a grade, a
    # density or a level number, and a caller who has to CHOOSE one -- to ask a
    # user which column is the grade, say -- cannot offer a list of ids and
    # expect an answer.  `numeric` is the set the block-model constraint will
    # accept, so it is also the candidate set.
    models = []
    for model_id in port.ids(iam._abi.ELEMENT_BLOCK_MODEL):
        columns = []
        seen = set()
        for column_id in port.ids(iam._abi.ELEMENT_ATTRIBUTE):
            try:
                info = port.attribute_info(column_id)
                field_id = port.attribute_field_id(column_id)
            except iam.IamError:
                continue
            if field_id in seen or model_id.split("-dimine-")[0] not in column_id:
                continue
            seen.add(field_id)
            try:
                field = port.field(field_id)
            except iam.IamError:
                field = {"id": field_id, "name": "", "unit": "", "description": "",
                         "value_type": "unknown", "numeric": False}
            columns.append({"column_id": column_id, "field_id": field_id,
                            "field_name": field["name"], "field_unit": field["unit"],
                            "field_description": field["description"],
                            "value_type": field["value_type"], "numeric": field["numeric"],
                            "location": info.location, "values": info.value_count})
        models.append({"id": model_id, "columns": columns})

    document = {"project": str(options.project), "project_id": port.project_id,
            "revision": port.revision, "coordinate_frame": port.coordinate_frame,
             "feature_count": len(all_features), "offset": options.offset,
             "next_offset": options.offset + len(features) if options.offset + len(features) < len(all_features) else None,
             "features": features,
            "block_models": models,
            # Said here rather than left for a caller to work out: the platform
            # records a field's name and value type and NOTHING about what its
            # numbers mean, so a choice among these is the user's to make.
            "field_names_are_not_semantics":
                "A field's name and unit are all the project records. Every field in the reference "
                "model declares unit='1' with no description, so which column holds a grade, and "
                "whether its numbers are a fraction or a percent, are not derivable -- ASK.",
            "counts": {"surfaces": len(port.ids(iam._abi.ELEMENT_SURFACE)),
                       "polylines": len(port.ids(iam._abi.ELEMENT_POLYLINE_3D)),
                       "fields": len(port.ids(iam._abi.ELEMENT_FIELD))}}
    document["corpus"] = mine_describe_corpus(document)
    document["corpus"]["context"] = _project_envelope(
        port, iam, "iam_mine_describe",
        parameters={"offset": options.offset, "limit": options.limit},
        coverage={"features_returned": len(features), "feature_count": len(all_features),
                  "complete": options.offset + len(features) >= len(all_features)},
        quality={"deterministic": True},
        units={"length": "m"})
    return document


# --------------------------------------------------------------------------
# The execution surface.
# --------------------------------------------------------------------------

def child_environment(workspace=None):
    """Pass only interpreter, native-library and workspace essentials to user code."""
    allowed = ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "HOME",
               "USERPROFILE", "LANG", "LC_ALL", "LD_LIBRARY_PATH",
               "DYLD_LIBRARY_PATH", "IAM_ALGORITHMS_LIBRARY",
               "IAM_C_LIBRARY", "IAX_DRAFT_C_LIBRARY", "IAM_DRAFT_C_LIBRARY",
               "IAM_ALGORITHMS_PYTHON_MODULE", "IAM_PYTHON_PACKAGE_DIR",
                "IAM_ALGORITHM_PROVIDERS", "IAM_ALGORITHM_USER_IMPLEMENTATIONS",
               "IAX_PLATFORM_ROOT",
               # The packaged Desktop's programRunner adapter needs these to
               # start the harness ACL runner as an Electron-Node child.
               "IAM_SANDBOX_RUNNER", "ELECTRON_RUN_AS_NODE")
    environment = {key: os.environ[key] for key in allowed if key in os.environ}
    existing = os.environ.get("PYTHONPATH", "").split(os.pathsep)
    paths = [str(directory) for directory in PYTHON_PACKAGE_PATHS]
    environment["PYTHONPATH"] = os.pathsep.join(dict.fromkeys(
        path for path in paths + existing if path))
    environment["PYTHONIOENCODING"] = "utf-8"
    environment["PYTHONNOUSERSITE"] = "1"
    if workspace:
        environment["IAX_EXECUTION_WORKSPACE"] = str(Path(workspace).resolve())
    return environment


def program_command(path, arguments, allow_unsandboxed=False):
    """Require an external sandbox adapter unless a deployment opts into host execution."""
    command = [sys.executable, "-X", "utf8", str(path)] + list(arguments)
    encoded = os.environ.get("IAX_PROGRAM_RUNNER_JSON")
    if encoded:
        runner = json.loads(encoded)
        if not isinstance(runner, list) or not runner or not all(
                isinstance(item, str) and item for item in runner):
            raise RuntimeError("IAX_PROGRAM_RUNNER_JSON must be a non-empty string array")
        return runner + command
    if allow_unsandboxed:
        # A hash-verified published package: the workflow is trusted content,
        # and the native host already owns the bridge's process tree.  This is
        # process isolation, not the filesystem sandbox a programRunner gives.
        return command
    if os.environ.get("IAX_ALLOW_UNSAFE_PROGRAMS") == "1":
        return command
    raise RuntimeError("user code requires a configured programRunner sandbox; "
                       "allowUnsafeExecution is only for trusted local development")


def kill_process_tree(process):
    if os.name == "nt":
        job = getattr(process, "iax_job", None)
        if job is not None:
            job.terminate()
            return
    if process.poll() is not None:
        return
    if os.name == "nt":
        taskkill = Path(os.environ.get("SystemRoot", "C:/Windows")) / "System32" / "taskkill.exe"
        try:
            subprocess.run([str(taskkill), "/PID", str(process.pid), "/T", "/F"],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=2, check=False)
        except (OSError, subprocess.TimeoutExpired):
            pass
        if process.poll() is None:
            process.kill()
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass


ACTIVE_CHILD = None


def cancellation_requested():
    marker = os.environ.get("IAX_CANCEL_FILE")
    return bool(marker and Path(marker).is_file())


def stop_active_child(_signum, _frame):
    if ACTIVE_CHILD is not None:
        kill_process_tree(ACTIVE_CHILD)
    raise SystemExit(143)


if os.name != "nt":
    signal.signal(signal.SIGTERM, stop_active_child)


def write_program(source):
    """Write the program to one file, and return where it went.

    Written to a file rather than passed with `-c`: a generated program is
    routinely longer than a command line allows on Windows, and a file gives the
    child a `__file__` that points somewhere real, which a program that resolves
    a path relative to itself needs.

    ONE FILE, NOT A DIRECTORY PER RUN.  The first version wrote `program.py` into
    a fresh directory and let `tempfile.TemporaryDirectory` remove it.  Measured
    2026-10-12 against the desktop harness's own `workspace-write` sandbox, whose
    grant denies the ambient parent-delete right and leaves its capability ACE as
    the only delete authority: a confined child creates a directory and writes
    into it, and is then refused BOTH the file's removal and the directory's
    (`PermissionError: [WinError 5] 拒绝访问`) -- while a file created directly in
    the same root, one level up, deletes normally.  The program ran, both streams
    were captured in full, and the tool call failed anyway while tidying up.  A
    file has no second level that can be refused.
    """
    try:
        handle, name = tempfile.mkstemp(prefix="iam-program-", suffix=".py")
    except OSError as error:
        # Said here rather than left as a bare errno: a confined session may only
        # write where its sandbox granted, and TEMP is one of the things that
        # grant does not always cover.
        raise RuntimeError("could not write the program into %s (%s); a confined session "
                           "can only write where its sandbox grants, and TEMP/TMP say "
                           "where that is" % (tempfile.gettempdir(), error)) from error
    with os.fdopen(handle, "w", encoding="utf-8") as stream:
        stream.write(source)
    return Path(name)


def discard_program(path):
    """Remove the program file, best effort, and return why it survived.

    Called after the program has run, so its output is already the answer: a
    sandbox that refuses the removal must not be able to turn a finished run into
    a failed tool call.  What it must not do either is leave litter silently, so
    the reason travels in the result instead of being swallowed.
    """
    try:
        path.unlink()
    except OSError as error:
        return str(error)
    return None


def run_program(source, timeout, arguments=(), workspace=None, allow_unsandboxed=False):
    """Run one Python program in a child process and return what it produced."""
    if not math.isfinite(timeout) or timeout <= 0 or timeout > 3600:
        raise RuntimeError("program timeout must be between 0 and 3600 seconds")
    if cancellation_requested():
        raise RuntimeError("program was cancelled before it started")
    environment = child_environment(workspace)
    path = write_program(source)
    try:
        command = program_command(path, arguments, allow_unsandboxed=allow_unsandboxed)
        global ACTIVE_CHILD
        process = subprocess.Popen(
            command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            env=environment, cwd=str(path.parent),
            **({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt"
               else {"start_new_session": True}))
        if os.name == "nt":
            try:
                process.iax_job = _WindowsJob(process)
            except BaseException:
                process.kill()
                process.wait()
                process.stdout.close()
                process.stderr.close()
                raise
        ACTIVE_CHILD = process
        captured = {"stdout": bytearray(), "stderr": bytearray()}
        sizes = {"stdout": 0, "stderr": 0}
        total = [0]
        lock = threading.Lock()
        exceeded = threading.Event()

        def drain(stream, key):
            while chunk := stream.read(65536):
                with lock:
                    total[0] += len(chunk)
                    sizes[key] += len(chunk)
                    if total[0] > MAX_CAPTURE_BYTES:
                        exceeded.set()
                    data = captured[key]
                    data.extend(chunk[-OUTPUT_LIMIT_BYTES:])
                    if len(data) > OUTPUT_LIMIT_BYTES:
                        del data[:-OUTPUT_LIMIT_BYTES]
            stream.close()

        readers = [threading.Thread(target=drain, args=(process.stdout, "stdout"), daemon=True),
                   threading.Thread(target=drain, args=(process.stderr, "stderr"), daemon=True)]
        for reader in readers:
            reader.start()
        deadline = time.monotonic() + timeout
        timed_out = False
        while process.poll() is None:
            if cancellation_requested():
                kill_process_tree(process)
                break
            if exceeded.is_set():
                kill_process_tree(process)
                break
            if time.monotonic() >= deadline:
                timed_out = True
                kill_process_tree(process)
                break
            try:
                process.wait(timeout=min(0.1, max(0.001, deadline - time.monotonic())))
            except subprocess.TimeoutExpired:
                pass
        process.wait()
        ACTIVE_CHILD = None
        if os.name == "nt":
            process.iax_job.close()
        for reader in readers:
            reader.join(timeout=2)
    finally:
        leftover = discard_program(path)
    stdout = bytes(captured["stdout"]).decode("utf-8", "replace")
    stderr = bytes(captured["stderr"]).decode("utf-8", "replace")
    return {
        "ok": process.returncode == 0 and not exceeded.is_set() and not timed_out,
        "timeout": timed_out,
        "exit_code": process.returncode,
        # Truncated from the END, not the beginning: a traceback's last lines are
        # the ones that say what went wrong, and a program that failed has its
        # answer there.
        "stdout": stdout,
        "stderr": stderr,
        "stdout_truncated": sizes["stdout"] > OUTPUT_LIMIT_BYTES,
        "stderr_truncated": sizes["stderr"] > OUTPUT_LIMIT_BYTES,
        **({"detail": "program output exceeded its 1 MiB limit"} if exceeded.is_set() else {}),
        # A path and a reason rather than a sentence, because a caller that wants
        # to remove it wants the path, and one that wants to explain it has the
        # reason.
        **({"leftover": {"path": str(path), "reason": leftover}} if leftover else {}),
    }


def _artifact_skipped(relative):
    """Whether a workspace-relative path is part of the platform, not the product."""
    if any(relative == root or relative.startswith(root + "/") for root in ARTIFACT_SKIP_ROOTS):
        return True
    return any(part in ARTIFACT_SKIP_DIRECTORIES for part in relative.split("/"))


def snapshot_workspace(workspace):
    """Every regular file under the workspace: relative path -> (bytes, mtime_ns).

    A SNAPSHOT IS TAKEN BEFORE AND AFTER THE RUN and the difference is what the
    run produced.  The alternative -- asking the program what it wrote -- trusts
    the code being measured to report on itself, and a program that fails or
    crashes (the ones a reader most wants to explain) writes nothing to stdout.

    Permission errors and paths that vanish are skipped file by file: the record
    is worth having, and one unreadable directory must not cost the run.  A
    symlink is skipped rather than followed, because following one would let a
    workspace list -- and later hash -- files outside itself.

    mtime is kept in NANOSECONDS.  The comparison is (size, mtime), so a file
    rewritten with the same byte count inside the same second still counts as
    changed, which is the case a coarse timestamp would miss.
    """
    root = Path(workspace)
    if not root.is_dir():
        return {}
    found = {}
    for current, directories, files in os.walk(root, followlinks=False):
        base = Path(current)
        relative = base.relative_to(root).as_posix()
        prefix = "" if relative == "." else relative + "/"
        kept = []
        for name in directories:
            candidate = prefix + name
            if _artifact_skipped(candidate) or (base / name).is_symlink():
                continue
            kept.append(name)
        directories[:] = kept
        for name in files:
            candidate = prefix + name
            path = base / name
            if _artifact_skipped(candidate) or path.is_symlink():
                continue
            try:
                stat = path.stat()
            except OSError:
                continue
            found[candidate] = (stat.st_size, stat.st_mtime_ns)
    return found


def _artifact_entry(root, relative, size, mtime_ns):
    """One recorded product: what it is, how big, when, and (usually) its hash."""
    entry = {
        "path": relative,
        "bytes": size,
        "mtime": datetime.fromtimestamp(mtime_ns / 1e9).astimezone().isoformat(timespec="microseconds"),
    }
    if size > ARTIFACT_HASH_LIMIT:
        entry["sha256_16"] = None
        entry["note"] = "larger than 64 MiB; not hashed"
        return entry
    digest = hashlib.sha256()
    try:
        with (root / relative).open("rb") as stream:
            while chunk := stream.read(1024 * 1024):
                digest.update(chunk)
    except OSError as error:
        entry["sha256_16"] = None
        entry["note"] = "could not be read: %s" % error
        return entry
    entry["sha256_16"] = digest.hexdigest()[:16]
    return entry


def workspace_artifacts(workspace, before):
    """The files a run created or changed, and whether the list was truncated.

    ORDER IS THE PATH so that two runs of the same program produce comparable
    records.  TRUNCATION IS BY SIZE, largest first, because when a run produces
    more than the record can carry the largest files are the ones a reader is
    looking for; the fact that others existed travels as `artifacts_truncated`
    rather than as silence.
    """
    after = snapshot_workspace(workspace)
    changed = [(relative, size, mtime_ns)
               for relative, (size, mtime_ns) in after.items()
               if before.get(relative) != (size, mtime_ns)]
    truncated = len(changed) > ARTIFACT_LIMIT
    if truncated:
        changed.sort(key=lambda item: (-item[1], item[0]))
        changed = changed[:ARTIFACT_LIMIT]
    changed.sort(key=lambda item: item[0])
    root = Path(workspace)
    return [_artifact_entry(root, *item) for item in changed], truncated


def record_run(workspace, source, outcome, artifacts=None, artifacts_truncated=False,
               artifacts_error=None):
    """Keep the program and what it did, under `<workspace>/.iax/runs/`.

    A RUN IS THROWN AWAY OTHERWISE.  `run_program` executes from a temporary file
    that is removed before it returns, so the source exists only in the
    conversation that produced it -- and "固化" then means asking for it again,
    which is the same as having no mechanism at all.

    Written even when the program FAILED.  A program that crashed is the one a
    reader most wants to look at afterwards, and keeping only the successes would
    make the record a list of things that happened to work.

    Best-effort, and the failure is reported rather than raised: a read-only or
    missing workspace should not turn a successful program run into a failed tool
    call.  What it must never do is pretend to have recorded something.
    """
    if not workspace:
        return None
    stamp = time.strftime("%Y%m%d-%H%M%S")
    root = Path(workspace).resolve()
    runs = (root / ".iax" / "runs").resolve()
    if not runs.is_relative_to(root):
        return {"recorded": False, "reason": "the .iax/runs directory escapes the workspace"}
    try:
        runs.mkdir(parents=True, exist_ok=True)
        directory = Path(tempfile.mkdtemp(prefix="run-%s-" % stamp, dir=runs))
        source_sha256 = hashlib.sha256(source.encode("utf-8")).hexdigest()
        (directory / "program.py").write_text(source, encoding="utf-8")
        (directory / "stdout.txt").write_bytes(outcome["stdout"].encode("utf-8"))
        (directory / "stderr.txt").write_bytes(outcome["stderr"].encode("utf-8"))
        (directory / "run.json").write_text(json.dumps({
            "started": stamp, "exit_code": outcome["exit_code"], "ok": outcome["ok"],
            "timeout": outcome["timeout"], "stdout_truncated": outcome["stdout_truncated"],
            "stderr_truncated": outcome["stderr_truncated"],
            "source_sha256": source_sha256,
            "platform_root": str(ROOT), "python": sys.version.split()[0],
            "sandboxed": bool(os.environ.get("IAX_PROGRAM_RUNNER_JSON")),
            # Always present, and always a list: "the run produced nothing" is
            # an answer, while a missing field would be indistinguishable from a
            # record written by an older bridge -- and the CapabilityForge audit
            # reads this field to decide whether a result still matches its run.
            "artifacts": list(artifacts or []),
            "artifacts_truncated": bool(artifacts_truncated),
            **({"artifacts_error": artifacts_error} if artifacts_error else {}),
            # What the algorithms this run called actually were.  A provider
            # can replace a built-in implementation and can add algorithms, so
            # the same program against the same catalog version can produce
            # different numbers on two machines -- and without these two fields
            # the difference has no explanation anywhere in the record.
            **algorithm_environment(),
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        # A LEDGER BESIDE THE DIRECTORIES, NOT A REPLACEMENT FOR THEM.  Candidate
        # discovery reads this line instead of parsing every run.json; a missing
        # line is repaired by the forge's scan, and a failure to append must not
        # turn this run into a failed call.
        try:
            with (runs / "index.jsonl").open("a", encoding="utf-8") as stream:
                stream.write(json.dumps({
                    "id": directory.name, "started": stamp, "ok": outcome["ok"],
                    "timeout": outcome["timeout"], "source_sha256": source_sha256,
                    "artifacts": list(artifacts or []),
                    "artifacts_truncated": bool(artifacts_truncated),
                }, ensure_ascii=False) + "\n")
        except OSError:
            pass
    except OSError as error:
        return {"recorded": False, "reason": str(error)}
    return {"recorded": True, "directory": str(directory), "id": directory.name}


# The token the Python binding appends to a missing-argument TypeError (see
# `throwMissingInputs` in IAX/IAM/Host/Python/Source/Buffers.cpp).  A generated
# program's missing input reaches this process only as a traceback in its
# stderr, so the two halves agree on one token that turns that line into the
# same structured answer the workspace path returns directly.
NEEDS_INPUT_MARKER = "[IAM_NEEDS_INPUT]"


def needs_input_of(outcome):
    """The (algorithm, missing) payload a failed program's stderr carries, if any."""
    position = outcome["stderr"].rfind(NEEDS_INPUT_MARKER)
    if position < 0:
        return None
    line = outcome["stderr"][position + len(NEEDS_INPUT_MARKER):].split("\n", 1)[0].strip()
    try:
        payload = json.loads(line)
    except ValueError:
        return None
    if not isinstance(payload, dict):
        return None
    algorithm = payload.get("algorithm")
    missing = payload.get("missing")
    if not isinstance(algorithm, str) or not algorithm:
        return None
    if not isinstance(missing, list) or not missing or not all(
            isinstance(name, str) and name for name in missing):
        return None
    return algorithm, missing


def algorithm_questions(algorithm, missing):
    """Questions for a built-in algorithm's missing required inputs.

    The declarations come from the same catalog `iam_algorithm_describe`
    publishes, so a question says exactly what the catalog says and nothing
    this process made up.  Inputs and parameters can name the same thing; the
    first declaration wins, and order is the catalog's.
    """
    try:
        entry = catalog_index(library()).get(algorithm)
    except Exception:                     # noqa: BLE001 - a record is not worth failing a run
        return []
    if not isinstance(entry, dict):
        return []
    declarations, seen = [], set()
    for key in ("inputs", "parameters"):
        for item in entry.get(key) or []:
            name = item.get("name") if isinstance(item, dict) else None
            if isinstance(name, str) and name not in seen:
                seen.add(name)
                declarations.append(item)
    unanswered = set(missing)
    return input_questions(declarations, [item["name"] for item in declarations
                                          if item["name"] in unanswered])


def verb_program_run(options):
    source = options.code
    if options.file:
        source = Path(options.file).read_text(encoding="utf-8")
    if not source.strip():
        raise RuntimeError("no program was supplied")
    # THE SNAPSHOT IS AROUND THE PROGRAM, NOT INSIDE `record_run`: the record is
    # written after the run and would otherwise see its own `program.py` and
    # `run.json` as products.  A snapshot that cannot be taken is reported in
    # the record and never fails the run -- the same rule `record_run` follows.
    before, artifacts_error = None, None
    if options.workspace:
        try:
            before = snapshot_workspace(options.workspace)
        except OSError as error:
            artifacts_error = "could not list the workspace before the run: %s" % error
    outcome = run_program(source, options.timeout_seconds, workspace=options.workspace)
    if not outcome["ok"]:
        found = needs_input_of(outcome)
        if found is not None:
            algorithm, missing = found
            questions = algorithm_questions(algorithm, missing)
            if questions:
                outcome["needs_input"] = True
                outcome["algorithm"] = algorithm
                outcome["questions"] = questions
                outcome["refused"] = "missing required inputs: %s" % ", ".join(
                    question["parameter"] for question in questions)
    artifacts, artifacts_truncated = [], False
    if before is not None:
        try:
            artifacts, artifacts_truncated = workspace_artifacts(options.workspace, before)
        except OSError as error:
            artifacts_error = "could not list the workspace after the run: %s" % error
    record = record_run(options.workspace, source, outcome, artifacts=artifacts,
                        artifacts_truncated=artifacts_truncated,
                        artifacts_error=artifacts_error)
    if record is not None:
        outcome["record"] = record
    outcome["corpus"] = program_run_corpus(outcome)
    return outcome


SEMVER = re.compile(r"(\d+)\.(\d+)\.(\d+)")


def version_key(value):
    """A semantic version as comparable numbers, or None when it is not one.

    Deliberately strict: three numeric parts and nothing else.  A version is the
    thing that decides whether an existing workflow may be replaced, so `1.2`,
    `v1.2.0` and `1.2.0-beta` must be refused here rather than sorted by a rule
    nobody wrote down.
    """
    match = SEMVER.fullmatch(value) if isinstance(value, str) else None
    return tuple(int(part) for part in match.groups()) if match else None


# The manifest fields this platform understands beyond the five that make up a
# workflow's own contract (`title`, `answers`, `inputs`, `steps`, `acceptance`).
#
# A WHITELIST, AND THE REASON IS A SILENT FAILURE.  Freezing used to merge the
# caller's JSON verbatim, so a manifest that misspelt `acceptance_checks` froze
# successfully and the assertion it was meant to carry simply did not exist --
# after which "acceptance passed" in a report was a sentence about a rule nobody
# had ever tested.  A field the platform does not read has no business being
# written into a contract it will later be judged by.
EXTENSION_FIELDS = {
    "version": str,                  # semver; see version_key
    "status": str,                   # draft|active; `workflow_catalog` and run read it
    "supersedes": (str, type(None)),
    "requires_catalog": int,         # positive: the catalog is numbered from 1
    "derived": list,
    "consumes": dict,
    "produces": dict,
    "specs": dict,
    "acceptance_checks": list,
    "acceptance_params": dict,
    "known_limits": list,
    "deliverable": dict,
    "corpus": dict,                  # model projection spec; see project_corpus
    # NOT ONE OF THE ELEVEN CONTRACT FIELDS.  It is accepted because this
    # repository's own manifests use it to explain themselves to a reader
    # (`Workflows/Examples/ByProductOre/manifest.json`, `IAM/plugin/manifest.json`), and a
    # freeze of that manifest must not fail on the prose that documents it.  It
    # is data for humans and nothing reads it -- which is the one exception the
    # rule above can afford, because its absence would never be mistaken for a
    # passing assertion.
    "comment": list,
}


def _type_name(expected):
    if isinstance(expected, tuple):
        return " or ".join("null" if item is type(None) else item.__name__ for item in expected)
    return expected.__name__


def validate_manifest_extensions(declared):
    """Refuse a field the freezer would store and no reader would ever see.

    The suggestion is the point: `accepatance_checks` is one transposed letter
    away from an assertion that will be enforced, and a bare "unknown field"
    would leave the author to find it.  `difflib` names the intended field when
    there is one and says nothing when there is not -- inventing a suggestion is
    how a helpful error becomes a misleading one.
    """
    for key, value in declared.items():
        if key in ("title", "answers", "inputs", "steps", "acceptance"):
            continue
        expected = EXTENSION_FIELDS.get(key)
        if expected is None:
            close = difflib.get_close_matches(key, EXTENSION_FIELDS, n=1)
            suggestion = (' did you mean "%s"?' % close[0]) if close else ""
            raise RuntimeError(
                'manifest field "%s" is not one this platform reads;%s A field the freezer '
                'does not understand would be written into the manifest and read by nobody, '
                'so a typo would silently drop what it was meant to say.'
                % (key, suggestion))
        # `bool` first: Python's True IS an int, so a type check that starts with
        # isinstance would accept `requires_catalog: true` as a catalogue number.
        allowed = (isinstance(value, expected) and not isinstance(value, bool)) \
            if not isinstance(expected, tuple) else isinstance(value, expected)
        if not allowed:
            raise RuntimeError(
                'manifest field "%s" must be %s; it is %s'
                % (key, _type_name(expected), _json_type_of(value)))
        if key == "requires_catalog" and value < 1:
            raise RuntimeError('manifest "requires_catalog" must be a positive integer; got %r'
                               % (value,))

    version = declared.get("version")
    if version is not None and version_key(version) is None:
        raise RuntimeError('manifest "version" must be a semantic version such as "1.2.0"; got %r'
                           % (version,))

    # THE CATALOG READS THIS FIELD, so the freezer must understand it: a draft
    # frozen directly through the bridge stays a draft, and `iam_workflow_run`
    # refuses it until something publishes it. The forge freezes as draft and
    # writes active only after the lock is recorded.
    status = declared.get("status")
    if status is not None and status not in ("draft", "active"):
        raise RuntimeError('manifest "status" must be "draft" or "active"; got %r'
                           % (status,))

    checks = declared.get("acceptance_checks")
    if checks is None:
        return
    acceptance = declared.get("acceptance")
    acceptance = acceptance if isinstance(acceptance, list) else []
    for position, check in enumerate(checks, 1):
        where = "acceptance_checks[%d]" % position
        if not isinstance(check, dict) or not check:
            raise RuntimeError("%s must be an object with an id and an assert" % where)
        for field in ("id", "assert"):
            if not _stated(check.get(field)):
                raise RuntimeError('%s is missing a non-empty "%s"; a check without one cannot '
                                   'be run, which makes it a rule that can never fail'
                                   % (where, field))
    if len(checks) != len(acceptance):
        if len(acceptance) > len(checks):
            raise RuntimeError(
                "acceptance lists %d rule(s) but acceptance_checks lists %d; rule %d has no "
                "assertion. An acceptance rule with no assertion is a rule that can never fail, "
                "so the report's 'accepted' would be a statement nobody tested."
                % (len(acceptance), len(checks), len(checks) + 1))
        raise RuntimeError(
            "acceptance lists %d rule(s) but acceptance_checks lists %d; check %d belongs to "
            "no rule. A check the report never prints is a check whose result nobody reads."
            % (len(acceptance), len(checks), len(acceptance) + 1))
    identifiers = [check["id"] for check in checks]
    if len(identifiers) != len(set(identifiers)):
        duplicate = next(item for item in identifiers if identifiers.count(item) > 1)
        raise RuntimeError('acceptance_checks repeats the id "%s"; ids are what a report uses '
                           "to match a verdict to its rule, so a duplicate leaves one of them "
                           "unaddressed" % duplicate)
    for position, (rule, check) in enumerate(zip(acceptance, checks), 1):
        if isinstance(rule, dict) and _stated(rule.get("id")) and rule["id"] != check["id"]:
            raise RuntimeError(
                'acceptance[%d] names id "%s" but acceptance_checks[%d] is "%s"; a check must '
                "follow the rule it belongs to" % (position, rule["id"], position, check["id"]))


def frozen_version(folder):
    """The version an existing workflow directory records, or None.

    None is not "version 0": it means the directory predates versioning or its
    manifest cannot be read, and either way a same-name freeze has no basis for
    deciding that it may replace it.  The old refusal is the right answer there.
    """
    try:
        manifest = json.loads((folder / "manifest.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    version = manifest.get("version") if isinstance(manifest, dict) else None
    return version if version_key(version) is not None else None


def archive_previous(target, version):
    """Copy the whole current capability aside before a same-name freeze.

    A COPY RATHER THAN A MOVE: the top-level files keep serving
    `iam_workflow_run` until the replacement is written, so a failure between
    the two steps leaves a runnable workflow rather than none.  EVERYTHING
    except `versions/` travels -- a spec default the freeze copied into the
    directory is part of the version being replaced, not a local extra.

    The archive is a history entry, so an existing one is never overwritten: if
    it is byte-for-byte what is about to be copied the operation is a retry and
    may continue, and if it differs somebody's history is at stake and it is
    refused.
    """
    archive = target / "versions" / version
    entries = sorted((entry for entry in target.iterdir() if entry.name != "versions"),
                     key=lambda entry: entry.name)
    if not any(entry.name == "workflow.py" and entry.is_file() for entry in entries):
        raise RuntimeError("%s is not a complete workflow (no workflow.py); refusing to replace it"
                           % target)
    if not any(entry.name == "manifest.json" and entry.is_file() for entry in entries):
        raise RuntimeError("%s is not a complete workflow (no manifest.json); refusing to replace it"
                           % target)
    if archive.exists():
        try:
            identical = _same_tree(target, archive, skip={"versions"})
        except OSError:
            identical = False
        if not identical:
            raise RuntimeError("%s already holds a different copy of version %s; refusing to "
                               "overwrite a history entry" % (archive, version))
        return archive
    try:
        archive.mkdir(parents=True)
        for entry in entries:
            _copy_entry(entry, archive / entry.name)
    except OSError as error:
        raise RuntimeError("could not archive %s as version %s: %s"
                           % (target, version, error)) from error
    return archive


def _same_tree(left, right, skip=()):
    """Whether two directories hold the same files and directories."""
    if left.is_symlink() or right.is_symlink():
        return False
    left_entries = {entry.name: entry for entry in left.iterdir()
                    if entry.name not in skip}
    right_entries = {entry.name: entry for entry in right.iterdir()
                     if entry.name not in skip}
    if left_entries.keys() != right_entries.keys():
        return False
    for name, left_entry in left_entries.items():
        right_entry = right_entries[name]
        if left_entry.is_symlink() or right_entry.is_symlink():
            return False
        if left_entry.is_file() and right_entry.is_file():
            if left_entry.read_bytes() != right_entry.read_bytes():
                return False
        elif left_entry.is_dir() and right_entry.is_dir():
            if not _same_tree(left_entry, right_entry):
                return False
        else:
            return False
    return True


def _copy_entry(source, destination):
    """Copy one archive entry; a symlink is not part of a frozen capability."""
    if source.is_symlink():
        raise RuntimeError("%s is a symlink; refusing to archive it" % source)
    if source.is_dir():
        shutil.copytree(source, destination)
    else:
        shutil.copy2(source, destination)


def _archive_lock(workspace, name, archive):
    """Keep the previous version's lock beside its archived files, best effort.

    The lock lives in `.iax/specs`, not in the workflow directory, so a
    directory-only archive loses the one record that says which catalog and
    algorithm versions the replaced version used.  A missing or unreadable lock
    does not block the freeze; audit already reports a missing lock.
    """
    lock = workspace / ".iax" / "specs" / ("%s.lock.json" % name)
    try:
        if not lock.is_file() or not lock.resolve().is_relative_to(workspace):
            return
        destination = archive / "lock.json"
        if not destination.exists():
            shutil.copy2(lock, destination)
    except OSError:
        return


def verb_workflow_freeze(options):
    """Turn a run into a workflow, by writing the directory the catalog reads.

    THIS IS THE "固化" STEP, and it is deliberately an act rather than an
    automatic consequence of a run succeeding.  A program that worked once is not
    yet a procedure: what makes it one is somebody stating what it requires, what
    steps it performs and what would count as it having gone wrong -- which is
    exactly the three things `Workflows/README.md` makes an entry bar.  Those are
    arguments here, not defaults, because a manifest filled in by this program
    would be a manifest nobody meant.

    The source comes from a RECORDED RUN (`--run <id>`) rather than from the
    caller's text, so the frozen workflow is the program that actually ran.
    """
    if not options.workspace:
        raise RuntimeError("freezing needs a workspace; there is nowhere to write a workflow")
    if not options.run:
        raise RuntimeError("name the recorded run to freeze (--run)")
    if not re.fullmatch(r"[\w][\w.-]{0,79}", options.name) or options.name in (".", ".."):
        raise RuntimeError("workflow name must be one path component (letters, digits, _, - or .)")
    if not re.fullmatch(r"run-[0-9]{8}-[0-9]{6}-[\w-]+", options.run):
        raise RuntimeError("run must be a recorded run id, not a path")
    workspace = Path(options.workspace).resolve(strict=True)
    runs = (workspace / ".iax" / "runs").resolve()
    workflows = (workspace / ".iax" / "workflows").resolve()
    if not runs.is_relative_to(workspace) or not workflows.is_relative_to(workspace):
        raise RuntimeError("the .iax directories must stay inside the workspace")
    directory = runs / options.run
    source_path = directory / "program.py"
    if not source_path.is_file() or not source_path.resolve().is_relative_to(directory):
        existing = sorted(item.name for item in runs.glob("run-*")) if runs.is_dir() else []
        raise RuntimeError("no recorded run %r under %s; there are %s"
                           % (options.run, runs, ", ".join(existing[-8:]) or "none"))
    source = source_path.read_text(encoding="utf-8")
    record_path = directory / "run.json"
    if not record_path.is_file() or not record_path.resolve().is_relative_to(directory):
        raise RuntimeError("the recorded run has no trustworthy run.json")
    record = json.loads(record_path.read_text(encoding="utf-8"))
    if not record.get("ok") or record.get("timeout"):
        raise RuntimeError("only a successful recorded run can become a workflow")
    if record.get("source_sha256") != hashlib.sha256(source.encode("utf-8")).hexdigest():
        raise RuntimeError("the recorded program changed after it ran")

    try:
        declared = json.loads(options.manifest) if options.manifest else {}
    except ValueError as error:
        raise RuntimeError("--manifest is not JSON: %s" % error) from error
    if not isinstance(declared, dict):
        raise RuntimeError("--manifest must be a JSON object")
    for required in ("title", "answers"):
        if not declared.get(required):
            raise RuntimeError("the manifest needs %r; see "
                               "Workflows/Examples/ByProductOre/manifest.json for what a "
                               "workflow is asked to say about itself" % required)
    for required in ("inputs", "steps", "acceptance"):
        if required not in declared:
            raise RuntimeError(
                "%r is missing. A workflow that cannot state its %s is still a one-off "
                "program, and Workflows/README.md makes that the bar for taking a name."
                % (required, {"inputs": "input requirements", "steps": "step dependencies",
                              "acceptance": "acceptance rules"}[required]))
    if not isinstance(declared["inputs"], dict):
        raise RuntimeError("workflow inputs must be an object")
    required_inputs = declared["inputs"].get("required")
    if required_inputs is not None:
        if not isinstance(required_inputs, list):
            raise RuntimeError("workflow inputs.required must be a list")
        for position, item in enumerate(required_inputs, 1):
            where = "inputs.required[%d]" % position
            if not isinstance(item, dict):
                raise RuntimeError("%s must be an object stating name, kind, means and "
                                   "refused_when" % where)
            # These four are the question a missing input becomes, so a
            # declaration that omits one would freeze into a workflow that
            # cannot say what it is waiting for.  The position is named because
            # the manifest is JSON handed over as one line, where counting
            # items is the reader's only way to find the one that is wrong.
            for field in ("name", "kind", "means", "refused_when"):
                if not _stated(item.get(field)):
                    raise RuntimeError(
                        '%s is missing a non-empty "%s"; a required input has to say what it '
                        'is called, what it takes, what it means and when a run refuses '
                        'without it' % (where, field))
            if "choices" in item and not (isinstance(item["choices"], list) and item["choices"]):
                raise RuntimeError('%s "choices" must be a non-empty list' % where)
            if "suggested" in item and isinstance(item["suggested"], (dict, list)):
                raise RuntimeError('%s "suggested" must be a scalar' % where)
            for field in ("why_not_inferred", "impact"):
                if field in item and not _stated(item[field]):
                    raise RuntimeError('%s "%s" must be a non-empty string' % (where, field))
    if not isinstance(declared["steps"], list) or not declared["steps"]:
        raise RuntimeError("workflow steps must be a non-empty list")
    if not isinstance(declared["acceptance"], list) or not declared["acceptance"]:
        raise RuntimeError("workflow acceptance must be a non-empty list")
    if not options.confirmed:
        raise RuntimeError("freezing requires explicit confirmation of the run and its acceptance rules")
    if any(key in declared for key in ("workflow_version", "name", "entry", "workflow_source")):
        raise RuntimeError("manifest may not override workflow_version, name, entry or workflow_source")
    # Evidence belongs to the freeze that produced it.  A re-freeze of an
    # already-frozen manifest carries the old evidence; it must be replaced by
    # this freeze's own check, not passed through as a declared field.
    declared.pop("acceptance_evidence", None)
    # AFTER the reserved keys and BEFORE anything is written: a whitelist that
    # ran later would still have stored the typo it is meant to refuse.
    validate_manifest_extensions(declared)

    # THE VERSION IS TWO THINGS AT ONCE: what the frozen manifest says, and the
    # permission to replace an existing directory.  If `--version` and the
    # manifest disagree, one of them would be a lie, so they are required to
    # agree rather than one silently winning.
    requested = options.version
    declared_version = declared.get("version")
    if requested is not None and version_key(requested) is None:
        raise RuntimeError('--version must be a semantic version such as "1.2.0"; got %r'
                           % (requested,))
    if requested is not None and declared_version is not None and requested != declared_version:
        raise RuntimeError('--version says "%s" but the manifest declares "%s"; a manifest that '
                           "names one version while the directory is frozen as another leaves "
                           "every later reader with two answers" % (requested, declared_version))
    version = requested if requested is not None else declared_version
    if requested is not None and declared_version is None:
        declared["version"] = requested

    checks = declared.get("acceptance_checks")
    acceptance = None
    if isinstance(checks, list) and checks:
        result_file = None
        if getattr(options, "result", None):
            result_file = Path(options.result)
            if not result_file.is_absolute():
                result_file = workspace / result_file
            try:
                result_file = result_file.resolve()
            except OSError as error:
                raise RuntimeError("the acceptance result cannot be resolved: %s" % error) from error
        elif (directory / "result.json").is_file():
            result_file = (directory / "result.json").resolve()
        else:
            # A program writes its result where it was told to; the run record
            # lists that file as an artifact.  More than one is ambiguous: the
            # checks must be run against the result the caller means, so refuse
            # and name the candidates rather than picking the newest.
            produced = []
            for artifact in record.get("artifacts") or []:
                relative = artifact.get("path") if isinstance(artifact, dict) else None
                if not isinstance(relative, str) or Path(relative).name != "result.json":
                    continue
                candidate = (workspace / relative).resolve()
                if candidate.is_relative_to(workspace) and candidate.is_file():
                    produced.append(candidate)
            if len(produced) == 1:
                result_file = produced[0]
            elif len(produced) > 1:
                raise RuntimeError(
                    "the run wrote %d result.json files; pass --result to name the one the "
                    "acceptance checks apply to: %s"
                    % (len(produced), ", ".join(
                        path.relative_to(workspace).as_posix() for path in produced)))
        if result_file is None:
            raise RuntimeError(
                "freezing a manifest with acceptance_checks needs a result.json: "
                "pass --result <path>, or run a program that writes one the run record lists")
        if not result_file.is_relative_to(workspace):
            raise RuntimeError("the acceptance result must be inside the workspace")
        if not result_file.is_file():
            raise RuntimeError("the acceptance result does not exist at %s" % result_file)
        try:
            result_document = json.loads(result_file.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise RuntimeError("the acceptance result cannot be read: %s" % error) from error
        if not isinstance(result_document, dict):
            raise RuntimeError("the acceptance result must be a JSON object")
        if result_document.get("capability") and result_document["capability"] != options.name:
            raise RuntimeError("the acceptance result belongs to capability %r, not %r"
                               % (result_document["capability"], options.name))
        if result_document.get("version") and version and result_document["version"] != version:
            raise RuntimeError("the acceptance result was produced by version %s, not %s"
                               % (result_document["version"], version))
        check_manifest = {"name": options.name, **declared}
        if version is not None:
            check_manifest["version"] = version
        context = {
            "result": _acceptance_wrap(result_document),
            "report": _acceptance_wrap(result_document),
            "manifest": _acceptance_wrap(check_manifest),
            "inputs": _acceptance_wrap(result_document.get("inputs", {})),
            "parameters": _acceptance_wrap(result_document.get("parameters", {})),
        }
        verdicts = []
        failed = []
        for index, check in enumerate(checks, 1):
            identifier = check.get("id") if isinstance(check, dict) else None
            expression = check.get("assert") if isinstance(check, dict) else None
            if not _stated(identifier) or not isinstance(expression, str) or not expression.strip():
                raise RuntimeError("acceptance_checks[%d] is not a runnable check" % index)
            ok, measured = _acceptance_check(expression, context)
            verdicts.append({"id": identifier, "value": None, "threshold": None,
                             "pass": ok, "measured": measured or "assert: %s" % expression})
            if not ok:
                failed.append("%s: %s" % (identifier, measured or expression))
        if failed:
            raise RuntimeError("acceptance checks failed: %s" % "; ".join(failed))
        acceptance = {
            "result": {"path": result_file.relative_to(workspace).as_posix(),
                       "sha256": hashlib.sha256(result_file.read_bytes()).hexdigest()},
            "passed": True,
            "checks": verdicts,
        }

    target = workflows / options.name
    # A NAME IS ONE COMPONENT, BUT A SYMLINK IS NOT A NAME.  An existing target
    # that resolves outside the workflow root would make the writes below land
    # outside the workspace; refuse it before the version rules read or archive
    # anything through it.
    if target.exists() and not target.resolve().is_relative_to(workflows):
        raise RuntimeError("the workflow directory resolves outside the workflow root: %s"
                           % target)
    replaced = None
    retried = False
    if target.exists():
        if not target.is_dir():
            raise RuntimeError("%s already exists and is not a workflow directory; freezing "
                               "does not overwrite a workflow" % target)
        previous = frozen_version(target)
        if previous is None:
            # The old protection, unchanged in effect: a directory whose version
            # cannot be read is not something a version comparison may replace.
            raise RuntimeError("%s already exists and its manifest records no version; freezing "
                               "does not overwrite a workflow. Remove it, choose another name, or "
                               "freeze it once with a version before advancing it." % target)
        try:
            existing = json.loads((target / "manifest.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            existing = {}
        same_source = (isinstance(existing, dict)
                       and existing.get("source_sha256") == record["source_sha256"])
        same_version = version is not None and version_key(version) == version_key(previous)
        # A FREEZE THAT FAILED BEFORE ITS LOCK OR SKILL WAS WRITTEN LEAVES A
        # DRAFT CARRYING THE SOURCE HASH.  Retrying the same run at the same
        # version completes that freeze; it does not need a version bump, and
        # bumping would make the failed attempt look like a published history
        # entry.  An active capability keeps the old strictly-higher rule.
        if (same_source and same_version and isinstance(existing, dict)
                and existing.get("status") == "draft"):
            retried = True
        else:
            if version is None:
                raise RuntimeError("%s already exists at version %s; this freeze names no version. "
                                   "Pass --version (or declare manifest.version) to move it forward."
                                   % (target, previous))
            if version_key(version) <= version_key(previous):
                raise RuntimeError("cannot freeze %s at version %s: it is already frozen at %s. A "
                                   "same-name freeze may only move forward; replacing it with an equal "
                                   "or lower version would make the existing history unreachable."
                                   % (options.name, version, previous))
            archive = archive_previous(target, previous)
            _archive_lock(workspace, options.name, archive)
            replaced = {"version": version, "previous_version": previous}
    try:
        if not target.exists():
            target.mkdir(parents=True)
        (target / "workflow.py").write_text(source, encoding="utf-8")
        manifest = {"workflow_version": 1, "name": options.name, "entry": "workflow.py"}
        manifest.update(declared)
        manifest["source_sha256"] = record["source_sha256"]
        manifest["confirmed_from_run"] = options.run
        if acceptance is not None:
            manifest["acceptance_evidence"] = acceptance
        (target / "manifest.json").write_text(
            json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError as error:
        raise RuntimeError("could not write %s: %s" % (target, error)) from error
    status = manifest.get("status")
    result = {"frozen": True, "name": options.name, "directory": str(target),
              "status": status if status in ("draft", "active") else "active",
              "from_run": options.run,
              "replaced": replaced,
              "next": ("iam_workflow_list shows it as a draft; iam_workflow_run refuses it "
                       "until something publishes it") if status == "draft" else
                      ("iam_workflow_list will show it; iam_workflow_run runs it isolated, "
                       "because a workflow found in a workspace is not repository code.")}
    if retried:
        result["retried"] = True
    return result


def workflow_roots(workspace=None):
    """Every directory a workflow may live in, innermost last.

    TWO ROOTS, and where a workflow was FOUND decides how it is run, so the
    distinction cannot be talked around by a manifest that claims otherwise:

      * the built-in directory in this checkout.  It holds the example fixture
        under `Examples/`, one level below the `*/manifest.json` the catalog
        scans, so a fresh install discovers no platform capability.  A
        `--directory` fixture runs here, in-process;
      * `<workspace>/.iax/workflows`, whose contents a user wrote.  This is the
        only default source of capabilities, and the only one that is frozen
        from a confirmed run.

    `.iax/` is the layout `IAM/plugin/Workspace/README.md` already fixes for
    everything that is IAX's own in a workspace rather than the Harness's -- it
    names `algorithms/`, `plugins/`, `runs/` and `artifacts/`, and this is the
    fifth.  A workflow is the one of those that is a program with a contract, so
    it gets its own word rather than living under `plugins/`.
    """
    roots = [(WORKFLOWS, "builtin")]
    if workspace:
        base = Path(workspace).resolve()
        user_root = (base / ".iax" / "workflows").resolve()
        if not user_root.is_relative_to(base):
            raise RuntimeError("the workflow directory escapes the workspace")
        roots.append((user_root, "workspace"))
    return roots


def archived_versions(folder):
    """The version copies under `<workflow>/versions/`, oldest first.

    HISTORY, NOT ENTRIES.  `workflow_catalog` reads only the top-level
    `manifest.json`, so `iam_workflow_run` cannot address `versions/1.0.0` by
    name -- and must not: a name that resolves to a retired program is the same
    defect as one that resolves to two.  The list exists so a reader can see
    what a same-name freeze kept, not so anything can run it.
    """
    directory = folder / "versions"
    if not directory.is_dir():
        return []
    names = [child.name for child in directory.iterdir()
             if child.is_dir() and (child / "manifest.json").is_file()]
    return sorted(names, key=lambda name: ((0, version_key(name))
                                           if version_key(name) else (1, (0, 0, 0)), name))


def workflow_catalog(workspace=None, directory=None, published_folder=None):
    """Every workflow under every root, by manifest.

    `directory` is the older, narrower spelling: it replaces the built-in root
    rather than adding to it. `published_folder` restricts a function invocation
    to the package already selected by the caller.
    """
    roots = [(Path(directory), "builtin")] if directory else workflow_roots(workspace)
    found, seen = [], {}
    for root, workflow_source in roots:
        manifests = ([root / published_folder / "manifest.json"] if published_folder is not None
                     else sorted(root.glob("*/manifest.json")))
        for manifest_path in manifests:
            # A DOT DIRECTORY IS NOT AN ADDRESS.  The forge parks a draft as
            # .draft-<name>-<stamp> while freeze runs; the catalog must not offer
            # it, and the freeze name rule cannot produce a dot-leading name.
            # Skipping every dot directory also keeps .git-like debris out.
            if manifest_path.parent.name.startswith("."):
                continue
            folder = manifest_path.parent.resolve()
            if (workflow_source == "workspace" or published_folder is not None) and (not folder.is_relative_to(root.resolve())
                                              or not manifest_path.resolve().is_relative_to(folder)):
                raise RuntimeError("a workflow manifest escapes the workspace")
            try:
                manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            name = manifest.get("name", manifest_path.parent.name)
            entry_file = manifest.get("entry", "workflow.py")
            if (not isinstance(entry_file, str) or not re.fullmatch(r"[\w.-]+\.py", entry_file)
                    or entry_file in (".", "..") or not (folder / entry_file).is_file()
                    or not (folder / entry_file).resolve().is_relative_to(folder)):
                raise RuntimeError("workflow %s has no local Python entry" % folder)
            if name in seen:
                # REFUSED, not shadowed.  Two workflows with one name -- across
                # the two roots, or two directories in one root -- cannot be
                # told apart afterwards.  Quietly running one would hide the
                # other, and the caller has no way to know which one answered.
                raise RuntimeError(
                    "two workflows are named %r: %s and %s. Rename one; a name that "
                    "resolves to two programs is a name nobody can rely on."
                    % (name, seen[name], manifest_path.parent))
            seen[name] = manifest_path.parent
            # MISSING STATUS IS ACTIVE.  Every workflow that existed before this
            # field did is a working capability, including the example fixture;
            # only an explicit "draft" is refused by `iam_workflow_run`.
            status = "draft" if manifest.get("status") == "draft" else "active"
            found.append({"name": name,
                          "title": manifest.get("title"), "answers": manifest.get("answers"),
                           "entry": entry_file,
                          # `version` is the CURRENT one; `versions` is what a
                          # replacement kept under versions/.  Both are read from
                          # the top-level manifest and its children only -- see
                          # `archived_versions` for why history is not an entry.
                          "version": (manifest.get("version")
                                      if isinstance(manifest.get("version"), str) else None),
                          "versions": archived_versions(manifest_path.parent),
                          "status": status,
                          "workflow_source": workflow_source,
                          "directory": str(manifest_path.parent),
                          "required_inputs": [item["name"] for item in
                                              manifest.get("inputs", {}).get("required", [])]})
    return found


def required_inputs_of(entry):
    """The required-input declarations, as the workflow's manifest wrote them.

    RE-READ FROM THE ENTRY'S DIRECTORY rather than carried through
    `workflow_catalog`: `iam_workflow_list` is an index and answers with input
    NAMES, while the prose a question is made of belongs in the answer to that
    question.  A manifest that cannot be read now -- removed or changed since
    the catalog listed it -- declares nothing, which leaves the workflow to
    refuse as it always did.
    """
    try:
        manifest = json.loads((Path(entry["directory"]) / "manifest.json")
                              .read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    inputs = manifest.get("inputs") if isinstance(manifest, dict) else None
    required = inputs.get("required") if isinstance(inputs, dict) else None
    if not isinstance(required, list):
        return []
    return [item for item in required
            if isinstance(item, dict) and isinstance(item.get("name"), str)]


def manifest_of(entry):
    """The entry's manifest, or an empty object when it cannot be read."""
    try:
        manifest = json.loads((Path(entry["directory"]) / "manifest.json")
                              .read_text(encoding="utf-8"))
        return manifest if isinstance(manifest, dict) else {}
    except (OSError, ValueError):
        return {}


def _verify_acceptance_evidence(name, manifest, receipt_evidence):
    """The receipt and the manifest must tell the same acceptance story.

    The result file itself is not shipped, so its hash cannot be re-read here;
    what the package can still prove is that the manifest's evidence and the
    receipt's copy are identical, that every check passed, and that the ids are
    the ones the manifest declares.  A package published before the gate has
    neither field, and is not retroactively refused.
    """
    checks = manifest.get("acceptance_checks")
    if checks is None:
        return
    if not isinstance(checks, list) or not checks:
        raise RuntimeError("workflow %r declares malformed acceptance_checks" % name)
    declared = []
    for check in checks:
        if (not isinstance(check, dict) or not _stated(check.get("id"))
                or not _stated(check.get("assert"))):
            raise RuntimeError("workflow %r has an acceptance check without an id and assert"
                               % name)
        declared.append(check["id"])
    evidence = manifest.get("acceptance_evidence")
    if not isinstance(evidence, dict) or evidence.get("passed") is not True:
        raise RuntimeError("workflow %r declares acceptance_checks without passing "
                           "acceptance_evidence; re-freeze and republish it" % name)
    verdicts = evidence.get("checks")
    if not isinstance(verdicts, list) or not verdicts:
        raise RuntimeError("workflow %r: acceptance evidence records no verdicts" % name)
    identifiers = []
    for verdict in verdicts:
        if not isinstance(verdict, dict) or not _stated(verdict.get("id")):
            raise RuntimeError("workflow %r: acceptance evidence has a verdict without an id"
                               % name)
        if verdict.get("pass") is not True:
            raise RuntimeError("workflow %r: acceptance check %r did not pass"
                               % (name, verdict["id"]))
        identifiers.append(verdict["id"])
    if identifiers != declared:
        raise RuntimeError("workflow %r: acceptance evidence names checks %s but the manifest "
                           "declares %s" % (name, identifiers, declared))
    result = evidence.get("result")
    if (not isinstance(result, dict) or not _stated(result.get("path"))
            or not _stated(result.get("sha256"))):
        raise RuntimeError("workflow %r: acceptance evidence names no result path and hash"
                           % name)
    if receipt_evidence != evidence:
        raise RuntimeError("workflow %r: publish.json and the manifest record different "
                           "acceptance evidence" % name)


def verify_published_package(directory):
    """Check a published app's workflows against the receipt beside bridge.py.

    The receipt is written by `iam_app_publish` at the app root.  It is an
    integrity record, not a signature: it catches a truncated file, a half-
    copied folder or a workflow edited after publication, but anyone who can
    write the folder can rewrite both sides.  A verified package may run its
    workflows in a child process without a `programRunner`; the flag that
    grants that (`--trusted-package`) is therefore tied to this check.
    """
    if not directory:
        raise RuntimeError("--verify-package needs the published workflows directory")
    receipt_path = PACKAGE_ROOT / "publish.json"
    if not receipt_path.is_file():
        raise RuntimeError("--verify-package needs publish.json beside the app: %s"
                           % receipt_path)
    try:
        receipt = json.loads(receipt_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        raise RuntimeError("publish.json cannot be read: %s" % error) from error
    workflows = receipt.get("workflows") if isinstance(receipt, dict) else None
    if not isinstance(workflows, list) or not workflows:
        raise RuntimeError("publish.json names no workflows")

    expected = {}
    for item in workflows:
        if not isinstance(item, dict):
            raise RuntimeError("publish.json has a workflow entry that is not an object")
        name = item.get("name")
        manifest_hash = item.get("manifestSha256")
        entry_hash = item.get("entrySha256")
        if not isinstance(name, str) or not name:
            raise RuntimeError("publish.json has a workflow entry without a name")
        if name in expected:
            raise RuntimeError("publish.json names workflow %r twice" % name)
        if not isinstance(manifest_hash, str) or not isinstance(entry_hash, str):
            raise RuntimeError("publish.json does not hash workflow %r" % name)
        expected[name] = (manifest_hash, entry_hash, item.get("acceptanceEvidence"))

    root = Path(directory).resolve()
    found = {}
    for manifest_path in sorted(root.glob("*/manifest.json")):
        folder = manifest_path.parent.resolve()
        if not folder.is_relative_to(root):
            raise RuntimeError("a published manifest escapes the workflows directory: %s"
                               % manifest_path)
        found[manifest_path.parent.name] = folder
    extra = sorted(set(found) - set(expected))
    if extra:
        raise RuntimeError("workflows not named by publish.json: %s" % ", ".join(extra))

    for name, (manifest_hash, entry_hash, receipt_evidence) in expected.items():
        folder = found.get(name)
        if folder is None:
            raise RuntimeError("publish.json names workflow %r, but it is missing" % name)
        manifest_path = folder / "manifest.json"
        if hashlib.sha256(manifest_path.read_bytes()).hexdigest() != manifest_hash:
            raise RuntimeError("workflow %r changed after publication: manifest hash differs"
                               % name)
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as error:
            raise RuntimeError("workflow %r has no readable manifest: %s" % (name, error)) from error
        if not isinstance(manifest, dict):
            raise RuntimeError("workflow %r has a manifest that is not an object" % name)
        _verify_acceptance_evidence(name, manifest, receipt_evidence)
        lock_path = folder / "lock.json"
        if lock_path.is_file():
            try:
                lock = json.loads(lock_path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as error:
                raise RuntimeError("workflow %r has an unreadable lock.json: %s"
                                   % (name, error)) from error
            if not isinstance(lock, dict) or lock.get("acceptance") != manifest.get("acceptance_evidence"):
                raise RuntimeError("workflow %r: lock.json and the manifest record different "
                                   "acceptance evidence" % name)
        entry_name = manifest.get("entry", "workflow.py")
        if (not isinstance(entry_name, str) or not entry_name or "/" in entry_name
                or "\\" in entry_name or entry_name in (".", "..")):
            raise RuntimeError("workflow %r names an invalid entry: %r" % (name, entry_name))
        entry_path = (folder / entry_name).resolve()
        if not entry_path.is_relative_to(folder) or not entry_path.is_file():
            raise RuntimeError("workflow %r has no local entry %r" % (name, entry_name))
        if hashlib.sha256(entry_path.read_bytes()).hexdigest() != entry_hash:
            raise RuntimeError("workflow %r changed after publication: entry hash differs"
                               % name)
    return True


def verb_workflow_list(options):
    roots = ([(Path(options.directory), "builtin")] if options.directory
             else workflow_roots(options.workspace))
    workflows = workflow_catalog(options.workspace, options.directory)
    # ACTIVE FIRST, DRAFTS AFTER.  A scaffold is not a capability yet; putting it
    # in the same run as what can be addressed would make "what can I run" and
    # "what is being written" one list with no visible boundary.
    workflows.sort(key=lambda entry: (entry.get("status") == "draft", entry.get("name") or ""))
    return {"workflow_roots": [{"directory": str(path), "workflow_source": workflow_source}
                               for path, workflow_source in roots],
            "workspace": options.workspace,
            "workflows": workflows}


# A workflow found in a workspace is USER CODE, and this is the program that runs
# it in a child of the bridge instead of inside it.
#
# The rule the rest of this plugin already follows -- generated code runs in a
# grandchild so that a crash costs a tool call and not the session -- applies to
# a user's workflow for the same reason it applies to a generated program: nobody
# in this repository wrote it, and nothing here can promise it terminates, frees
# what it takes, or returns.  A built-in workflow is repository code with a
# contract and a test, so it keeps the in-process path where a refusal is an
# exception the bridge can hand back as a value.
#
# The child prints one JSON object and the workflow's own progress log goes to
# stderr, which is the same split the bridge itself keeps.
WORKFLOW_DRIVER = '''\
import importlib
import json
import sys

sys.path.insert(0, {directory!r})
module = importlib.import_module({module!r})
supplied = json.loads({arguments!r})
supplied.setdefault("log", lambda message: print(message, file=sys.stderr))
try:
    report = module.run(**supplied)
except module.WorkflowError as refusal:
    print(json.dumps({{"ok": False, "refused": str(refusal)}}, ensure_ascii=False))
else:
    print(json.dumps({{"ok": True, "report": report}}, ensure_ascii=False))
'''


def run_isolated(entry, supplied, timeout_seconds, workspace=None, trusted=False):
    """Run a workspace workflow in a child process and return what it said."""
    driver = WORKFLOW_DRIVER.format(
        directory=entry["directory"],
        module=Path(entry["entry"]).stem,
        arguments=json.dumps(supplied, ensure_ascii=False))
    outcome = run_program(driver, timeout_seconds, workspace=workspace,
                          allow_unsandboxed=trusted)
    if outcome["timeout"]:
        return {"ok": False, "workflow": entry["name"],
                "refused": "the workflow did not finish within %g seconds" % timeout_seconds}
    if not outcome["ok"]:
        # The child failed rather than refusing -- a crash, a syntax error in the
        # user's module, a missing dependency.  That is a RESULT and not an
        # error for the same reason a refusal is: the traceback is what the
        # author needs, and it is right there in stderr.
        return {"ok": False, "workflow": entry["name"], "crashed": True,
                "exit_code": outcome["exit_code"],
                "stderr": outcome["stderr"][-4000:]}
    try:
        return json.loads(outcome["stdout"])
    except (ValueError, TypeError):
        return {"ok": False, "workflow": entry["name"],
                "refused": "the isolated run printed no report; stderr said: %s"
                           % outcome["stderr"][-400:]}


ACCEPTANCE_CALLS = {
    "all": all, "any": any, "len": len, "sorted": sorted, "set": set,
    "sum": sum, "min": min, "max": max, "abs": abs, "bool": bool,
    "int": int, "float": float, "str": str, "isinstance": isinstance,
}

ACCEPTANCE_NODES = (
    ast.Expression, ast.BoolOp, ast.And, ast.Or,
    ast.UnaryOp, ast.Not, ast.USub, ast.UAdd,
    ast.BinOp, ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod,
    ast.Compare, ast.Eq, ast.NotEq, ast.Lt, ast.LtE, ast.Gt, ast.GtE,
    ast.In, ast.NotIn, ast.Is, ast.IsNot,
    ast.Call, ast.Name, ast.Load, ast.Store,
    ast.Constant, ast.Subscript, ast.Slice, ast.Attribute,
    ast.List, ast.Tuple, ast.Dict, ast.Set, ast.IfExp,
    ast.ListComp, ast.GeneratorExp, ast.SetComp, ast.DictComp, ast.comprehension,
)


class _AcceptanceMapping(dict):
    """JSON objects reached as attributes: `result.value`, `manifest.inputs`."""

    def __getattr__(self, name):
        if name.startswith("_"):
            raise AttributeError(name)
        try:
            return self[name]
        except KeyError as error:
            raise AttributeError(name) from error


def _acceptance_wrap(value):
    if isinstance(value, dict):
        return _AcceptanceMapping({key: _acceptance_wrap(item) for key, item in value.items()})
    if isinstance(value, list):
        return [_acceptance_wrap(item) for item in value]
    if isinstance(value, tuple):
        return tuple(_acceptance_wrap(item) for item in value)
    return value


class _AcceptanceVisitor(ast.NodeVisitor):
    """Reject everything the acceptance dialect does not need.

    The checks are user-authored data, but they run in the bridge process; the
    visitor keeps the surface to literals, comparisons, collections,
    comprehensions, attribute/subscript reads and a short call list.  Attribute
    *calls* are refused, which is what keeps `"{}".format(...)` and similar
    introspection paths out even though plain attribute reads are allowed.
    """

    def __init__(self, names, bound):
        self.names = set(names)
        self.bound = set(bound)

    def generic_visit(self, node):
        if type(node) not in ACCEPTANCE_NODES:
            raise ValueError("acceptance expression uses %s" % type(node).__name__)
        super().generic_visit(node)

    def visit_Name(self, node):
        if isinstance(node.ctx, ast.Store):
            if node.id.startswith("_"):
                raise ValueError("acceptance target %r is not allowed" % node.id)
            return
        if node.id.startswith("_") or (
                node.id not in self.names and node.id not in self.bound
                and node.id not in ACCEPTANCE_CALLS):
            raise ValueError("name %r is not available to an acceptance check" % node.id)

    def visit_Attribute(self, node):
        if node.attr.startswith("_"):
            raise ValueError("attribute %r is not available" % node.attr)
        self.generic_visit(node)

    def visit_Call(self, node):
        if not isinstance(node.func, ast.Name) or node.func.id not in ACCEPTANCE_CALLS:
            raise ValueError("only %s may be called" % ", ".join(sorted(ACCEPTANCE_CALLS)))
        self.generic_visit(node)

    def visit_BinOp(self, node):
        if isinstance(node.op, ast.Mult) and any(
                isinstance(side, ast.Constant) and isinstance(side.value, (str, list, tuple))
                for side in (node.left, node.right)):
            raise ValueError("string and collection multiplication is not allowed")
        self.generic_visit(node)

    def visit_comprehension(self, node):
        if not isinstance(node.target, ast.Name):
            raise ValueError("acceptance comprehensions must bind one name")
        self.generic_visit(node)


def _acceptance_check(expression, context):
    """(pass, measured) for one assertion, with the expression's own failure."""
    if len(expression) > 4000:
        return False, "acceptance assertion is longer than 4000 characters"
    try:
        tree = ast.parse(expression, mode="eval")
    except SyntaxError as error:
        return False, "syntax error: %s" % error
    bound = {node.id for node in ast.walk(tree)
             if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store)}
    try:
        _AcceptanceVisitor(context.keys(), bound).visit(tree)
        value = eval(compile(tree, "<acceptance>", "eval"),
                     {"__builtins__": {}, **ACCEPTANCE_CALLS, **context}, {})
        return bool(value), None
    except Exception as error:           # noqa: BLE001 - a check failing is a verdict
        return False, "%s: %s" % (type(error).__name__, error)


def _attach_acceptance(result, manifest):
    """Run manifest.acceptance_checks against a successful workflow report.

    The checks are data, so a failure is a verdict, not a failed tool call.  The
    verdicts are appended to the report's existing `verdicts` array (the result
    schema's field) and summarized in `acceptance` beside the report.
    """
    if not isinstance(result, dict) or not result.get("ok"):
        return result
    report = result.get("report")
    if not isinstance(report, dict):
        return result
    checks = manifest.get("acceptance_checks") if isinstance(manifest, dict) else None
    if not isinstance(checks, list) or not checks:
        return result
    context = {
        "result": _acceptance_wrap(report),
        "report": _acceptance_wrap(report),
        "manifest": _acceptance_wrap(manifest),
        "inputs": _acceptance_wrap(report.get("inputs", {})),
        "parameters": _acceptance_wrap(report.get("parameters", {})),
    }
    verdicts = []
    passed = True
    for index, check in enumerate(checks, 1):
        identifier = check.get("id") if isinstance(check, dict) else None
        expression = check.get("assert") if isinstance(check, dict) else None
        if not _stated(identifier) or not isinstance(expression, str) or not expression.strip():
            verdicts.append({"id": str(identifier or "check-%d" % index),
                             "value": None, "threshold": None, "pass": False,
                             "measured": "invalid acceptance check"})
            passed = False
            continue
        ok, measured = _acceptance_check(expression, context)
        verdicts.append({"id": identifier, "value": None, "threshold": None,
                         "pass": ok, "measured": measured or "assert: %s" % expression})
        if not ok:
            passed = False
    existing = report.get("verdicts")
    if not isinstance(existing, list):
        existing = []
    existing.extend(verdicts)
    report["verdicts"] = existing
    result["acceptance"] = {"passed": passed, "checks": verdicts}
    return result


MAX_REPORT_SPEC_BYTES = 8 * 1024 * 1024
MAX_DOCX_XML_BYTES = 8 * 1024 * 1024
MAX_DOCX_BYTES = 64 * 1024 * 1024


def _frozen_report_spec(manifest, directory):
    """Read the report specification from the bytes identified by its freeze."""
    specs = manifest.get("specs")
    declaration = specs.get("report") if isinstance(specs, dict) else None
    if not isinstance(declaration, dict) or "sha256" not in declaration:
        return None
    default = declaration.get("default")
    digest = declaration["sha256"]
    if (not _stated(default) or Path(default).is_absolute() or not isinstance(digest, str)
            or re.fullmatch(r"[0-9a-f]{64}", digest) is None):
        raise RuntimeError("the frozen report specification needs a relative path and SHA-256")
    root = Path(directory).resolve()
    path = (root / default).resolve()
    if not path.is_relative_to(root) or not path.is_file():
        raise RuntimeError("the frozen report specification is missing from the workflow: %s" % default)
    try:
        with path.open("rb") as stream:
            content = stream.read(MAX_REPORT_SPEC_BYTES + 1)
        if len(content) > MAX_REPORT_SPEC_BYTES:
            raise RuntimeError("the frozen report specification exceeds 8 MiB: %s" % default)
        if hashlib.sha256(content).hexdigest() != digest:
            raise RuntimeError("the frozen report specification changed: %s. Re-freeze to adopt edits."
                               % default)
        document = json.loads(content)
    except (OSError, ValueError) as error:
        raise RuntimeError("could not read the frozen report specification %s: %s"
                           % (default, error)) from error
    if (not isinstance(document, dict) or document.get("schema") != "iax.report-spec/1"
            or document.get("version") != declaration.get("version")
            or not isinstance(document.get("rules"), list)):
        raise RuntimeError("the frozen report specification has an invalid schema, version or rules")
    return document


def _docx_xml(archive, name):
    with archive.open(name) as stream:
        xml = stream.read(MAX_DOCX_XML_BYTES + 1)
    if len(xml) > MAX_DOCX_XML_BYTES:
        raise ValueError("%s exceeds 8 MiB" % name)
    return ElementTree.fromstring(xml)


def _docx_headings(path):
    """Read first-level headings from main-body DOCX paragraphs and their styles."""
    with path.open("rb") as file:
        if os.fstat(file.fileno()).st_size > MAX_DOCX_BYTES:
            raise ValueError("DOCX exceeds 64 MiB")
        with zipfile.ZipFile(file) as archive:
            document = _docx_xml(archive, "word/document.xml")
            styles = _docx_xml(archive, "word/styles.xml") if "word/styles.xml" in archive.NameToInfo else None
    for namespace in ("http://schemas.openxmlformats.org/wordprocessingml/2006/main",
                      "http://purl.oclc.org/ooxml/wordprocessingml/main"):
        w = {"w": namespace}
        body = document.find("w:body", w)
        if body is not None:
            break
    else:
        raise ValueError("word/document.xml has no WordprocessingML body")
    qualified = "{%s}" % namespace
    value = qualified + "val"
    heading_styles = {"Heading1"}
    if styles is not None:
        for style in styles.findall("w:style", w):
            if style.get(qualified + "type") != "paragraph":
                continue
            outline = style.find("w:pPr/w:outlineLvl", w)
            identifier = style.get(qualified + "styleId")
            if outline is not None and identifier:
                if outline.get(value) == "0":
                    heading_styles.add(identifier)
                else:
                    heading_styles.discard(identifier)
    headings = []
    for paragraph in body.findall("w:p", w):
        level = paragraph.find("w:pPr/w:outlineLvl", w)
        style = paragraph.find("w:pPr/w:pStyle", w)
        if level is not None:
            is_heading = level.get(value) == "0"
        else:
            is_heading = style is not None and style.get(value) in heading_styles
        if is_heading:
            headings.append(" ".join("".join(node.text or "" for node in
                                             paragraph.findall(".//w:t", w)).split()))
    return headings


def _check_docx_delivery(report, rule, workspace):
    """Match the required order against the file declared by its artifact role."""
    check = rule["check"]
    expected = rule.get("value")
    role = check.get("artifact_role") if isinstance(check, dict) else None
    if (not isinstance(check, dict) or set(check) != {"kind", "artifact_role"}
            or check["kind"] != "docx_heading_order" or not _stated(role)
            or rule.get("kind") != "hard" or rule.get("scope") != "outline"
            or rule.get("path") != "sections[].order" or not isinstance(expected, list)
            or not expected or not all(_stated(heading) for heading in expected)):
        return {"artifact_role": role, "pass": False, "measured": "invalid DOCX heading check"}

    verdict = {"artifact_role": role, "pass": False}
    try:
        artifacts = report.get("artifacts") if isinstance(report, dict) else None
        if not isinstance(artifacts, list):
            artifacts = []
        candidates = [item for item in artifacts if isinstance(item, dict) and item.get("role") == role]
        if len(candidates) != 1:
            raise ValueError("expected one artifact with role %r, found %d" % (role, len(candidates)))
        candidate = candidates[0].get("path")
        if not workspace:
            raise ValueError("a DOCX delivery check requires a workspace")
        if not _stated(candidate):
            raise ValueError("artifact role %r needs a file path" % role)
        root = Path(workspace).resolve()
        path = (root / candidate).resolve()
        if not path.is_relative_to(root) or path.suffix.lower() != ".docx" or not path.is_file():
            raise ValueError("artifact role %r must name an existing DOCX in the workspace" % role)
        verdict["path"] = path.relative_to(root).as_posix()
        actual = _docx_headings(path)
    except (ValueError, OSError, KeyError, RuntimeError, EOFError, zipfile.BadZipFile,
            ElementTree.ParseError, zlib.error) as error:
        verdict["measured"] = str(error)
        return verdict

    if actual == [" ".join(heading.split()) for heading in expected]:
        verdict.update({"pass": True, "measured": "%d headings match" % len(actual)})
    else:
        for index in range(max(len(expected), len(actual))):
            wanted = expected[index] if index < len(expected) else None
            found = actual[index] if index < len(actual) else None
            if wanted is None or found != " ".join(wanted.split()):
                verdict["measured"] = "heading %d: expected %.160r, found %.160r" % (
                    index + 1, wanted, found)
                break
    return verdict


def _attach_delivery(result, manifest, report_spec, workspace):
    """Keep failed files available for inspection and refuse their delivery."""
    result = _attach_acceptance(result, manifest)
    if report_spec is None or not isinstance(result, dict) or result.get("ok") is not True:
        return result
    rules = [rule for rule in report_spec["rules"] if isinstance(rule, dict) and "check" in rule]
    if not rules:
        return result
    checks = [_check_docx_delivery(result.get("report"), rule, workspace) for rule in rules]
    passed = all(check["pass"] for check in checks) and result.get("acceptance", {}).get("passed", True)
    result["delivery"] = {"passed": passed, "checks": checks,
                          "specification": manifest["specs"]["report"]}
    if not passed:
        result.update({"ok": False, "refused": "delivery checks failed; inspect the report as a draft"})
    return result


def _attach_workflow_corpus(result, manifest, name):
    """Attach the model corpus projection to a successful workflow result."""
    if isinstance(result, dict) and result.get("ok") is True and isinstance(result.get("report"), dict):
        document = manifest if isinstance(manifest, dict) else {}
        result["corpus"] = project_corpus(
            result["report"], document.get("corpus"), "capability", name, document.get("version"))
    return result


def verb_workflow_run(options):
    """Run a frozen workflow by name.
    This is what "固化" means concretely: the program that was written and
    confirmed once is addressed by a name, and its manifest says what it needs.
    HOW it runs is decided by where it was found -- see `run_isolated`.
    """
    if options.trusted_package and not options.verify_package:
        raise RuntimeError("--trusted-package requires --verify-package")
    if options.verify_package:
        try:
            verify_published_package(options.directory)
        except RuntimeError as error:
            return {"ok": False, "workflow": options.name, "refused": str(error)}

    published_folder = None
    if options.published_function:
        if not options.directory or Path(options.name).name != options.name or options.name.startswith("."):
            raise RuntimeError("a published function requires a store and one folder name")
        published_folder = options.name
    catalog = {entry["name"]: entry for entry in
               workflow_catalog(options.workspace, options.directory, published_folder)}
    entry = catalog.get(options.name)
    if entry is None:
        # A wrong name is a RESULT and not an error, for the same reason a
        # workflow's own refusal is: the caller is a model that can correct
        # itself from being told what does exist, and an exit code would leave it
        # with a message it cannot act on.
        return {"ok": False, "workflow": options.name,
                "refused": "no workflow named %r; this directory holds %s"
                           % (options.name, ", ".join(sorted(catalog)) or "none")}
    if entry.get("status") == "draft":
        # A SCAFFOLD IS NOT A CAPABILITY.  It is on disk so it can be edited and
        # run by hand while it is being written; freezing is what makes it
        # addressable, and this refusal says so instead of running the skeleton
        # as if it were the confirmed procedure.
        return {"ok": False, "workflow": options.name,
                "refused": "workflow %r is a draft: fill in workflow.py and its manifest, "
                           "run it, then iam_workflow_freeze makes it executable"
                           % options.name}

    manifest = manifest_of(entry)
    try:
        report_spec = _frozen_report_spec(manifest, entry["directory"])
    except RuntimeError as error:
        return {"ok": False, "workflow": options.name, "refused": str(error)}
    expected_source = manifest.get("source_sha256")
    if isinstance(expected_source, str) and expected_source:
        try:
            source_text = (Path(entry["directory"]) / entry["entry"]).read_text(encoding="utf-8")
        except OSError as error:
            return {"ok": False, "workflow": options.name,
                    "refused": "workflow %r has no readable entry: %s" % (options.name, error)}
        actual_source = hashlib.sha256(source_text.encode("utf-8")).hexdigest()
        if actual_source != expected_source:
            return {"ok": False, "workflow": options.name,
                    "refused": "workflow %r changed after it was frozen: the recorded "
                               "source hash is %s, the file is %s"
                               % (options.name, expected_source, actual_source)}
    required_catalog = manifest.get("requires_catalog")
    if isinstance(required_catalog, int) and not isinstance(required_catalog, bool):
        current_catalog = algorithm_environment().get("catalog")
        if not isinstance(current_catalog, int):
            return {"ok": False, "workflow": options.name,
                    "refused": "workflow %r requires algorithm catalog %d, but this build "
                               "cannot report its catalog version" % (options.name, required_catalog)}
        if current_catalog < required_catalog:
            return {"ok": False, "workflow": options.name,
                    "refused": "workflow %r requires algorithm catalog %d; this build has %d. "
                               "Upgrade the platform or re-freeze it against this catalog."
                               % (options.name, required_catalog, current_catalog)}

    supplied = json.loads(options.arguments) if options.arguments else {}
    declarations = required_inputs_of(entry)
    missing = [item["name"] for item in declarations if item["name"] not in supplied]
    # AN INPUT THE MANIFEST CALLS NON-INFERABLE IS ASKED FOR BEFORE THE RUN.
    # The workflow would otherwise be started and fail on it -- `run()` takes
    # such an input as a parameter with no default, so the child exits on a
    # TypeError -- and "the run crashed" is a worse answer than the question the
    # manifest already wrote down.  Inputs that do not say this keep the old
    # route: the workflow decides whether to refuse, and how.
    if missing and any(_stated(item.get("why_not_inferred")) for item in declarations
                       if item["name"] in missing):
        return {"ok": False, "workflow": options.name, "needs_input": True,
                "questions": input_questions(declarations, missing),
                "refused": "missing required inputs: %s" % ", ".join(missing)}
    if entry["workflow_source"] == "workspace" or options.isolate:
        return _attach_workflow_corpus(_attach_delivery(
            run_isolated(entry, supplied, options.timeout_seconds, options.workspace,
                         trusted=bool(options.isolate and options.trusted_package)),
            manifest, report_spec, options.workspace), manifest, options.name)

    directory = Path(entry["directory"])
    sys.path.insert(0, str(directory))
    try:
        module = __import__(Path(entry["entry"]).stem)
    finally:
        sys.path.pop(0)

    # STDOUT IS THE PROTOCOL.  A workflow's progress lines are for a human, and
    # `run` takes a log callable for exactly that -- but its default is `print`,
    # which would interleave with the one JSON object this program owes its
    # caller and make the whole result unparseable.  Measured: that is what the
    # first version of this did, and the symptom was a JSON decode error on a
    # document that was valid apart from two lines of Chinese at the top.
    supplied.setdefault("log", lambda message: print(message, file=sys.stderr))
    try:
        report = module.run(**supplied)
    except module.WorkflowError as refusal:
        # A workflow's refusal is an ANSWER about the data, not a failure of the
        # tool call, so it comes back as a value the model can read and act on.
        return {"ok": False, "refused": str(refusal), "workflow": options.name}
    return _attach_workflow_corpus(_attach_delivery(
        {"ok": True, "workflow": options.name, "report": report}, manifest, report_spec, options.workspace),
        manifest, options.name)


# --------------------------------------------------------------------------

def verb_geometry_job(options):
    from geometry_jobs import run_job

    return run_job(options.workspace, options.operation, options.run_id, library)


def main(argv=None):
    pin_utf8()
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    verbs = parser.add_subparsers(dest="verb", required=True)

    search = verbs.add_parser("search")
    search.add_argument("--query", default="")
    search.add_argument("--operation", default=None,
                        help="one operation family, or '*' for the whole catalog")
    search.add_argument("--backend", default=None)
    search.add_argument("--workspace", default=None)
    search.set_defaults(handler=verb_search)

    describe = verbs.add_parser("describe")
    describe.add_argument("--id", required=True)
    describe.add_argument("--workspace", default=None)
    describe.set_defaults(handler=verb_describe)

    algorithm = verbs.add_parser("algorithm-run")
    algorithm.add_argument("--id", required=True)
    algorithm.add_argument("--arguments", default=None)
    algorithm.add_argument("--workspace", default=None)
    algorithm.add_argument("--timeout-seconds", type=float, default=300.0)
    algorithm.set_defaults(handler=verb_algorithm_run)

    geometry_job = verbs.add_parser("geometry-job")
    geometry_job.add_argument("--workspace", required=True)
    geometry_job.add_argument("--operation", required=True)
    geometry_job.add_argument("--run-id", required=True)
    geometry_job.set_defaults(handler=verb_geometry_job)

    mine = verbs.add_parser("mine-describe")
    mine.add_argument("--project", required=True)
    mine.add_argument("--offset", type=int, default=0)
    mine.add_argument("--limit", type=int, default=100)
    mine.add_argument("--surface-details", action="store_true")
    mine.set_defaults(handler=verb_mine_describe)

    project_query = verbs.add_parser("project-query")
    project_query.add_argument("--project", required=True)
    project_query.add_argument("--workspace", default=None)
    project_query.add_argument("--arguments", default=None)
    project_query.set_defaults(handler=verb_project_query)

    measure = verbs.add_parser("geometry-measure")
    measure.add_argument("--project", required=True)
    measure.add_argument("--workspace", default=None)
    measure.add_argument("--arguments", default=None)
    measure.set_defaults(handler=verb_geometry_measure)

    result_query = verbs.add_parser("result-query")
    result_query.add_argument("--workspace", default=None)
    result_query.add_argument("--arguments", default=None)
    result_query.set_defaults(handler=verb_result_query)

    block_model = verbs.add_parser("block-model-query")
    block_model.add_argument("--project", required=True)
    block_model.add_argument("--workspace", default=None)
    block_model.add_argument("--arguments", default=None)
    block_model.set_defaults(handler=verb_block_model_query)

    drillhole = verbs.add_parser("drillhole-query")
    drillhole.add_argument("--project", required=True)
    drillhole.add_argument("--workspace", default=None)
    drillhole.add_argument("--arguments", default=None)
    drillhole.set_defaults(handler=verb_drillhole_query)

    acceptance = verbs.add_parser("acceptance-check")
    acceptance.add_argument("--project", required=True)
    acceptance.add_argument("--workspace", default=None)
    acceptance.add_argument("--arguments", default=None)
    acceptance.set_defaults(handler=verb_acceptance_check)

    program = verbs.add_parser("program-run")
    program.add_argument("--code", default="")
    program.add_argument("--file", default=None)
    program.add_argument("--timeout-seconds", type=float, default=300.0)
    program.add_argument("--workspace", default=None,
                         help="where to keep the run, under <workspace>/.iax/runs")
    program.set_defaults(handler=verb_program_run)

    listing = verbs.add_parser("workflow-list")
    listing.add_argument("--workspace", default=None)
    listing.add_argument("--directory", default=None,
                         help="one directory instead of the roots; for tests and scripts")
    listing.set_defaults(handler=verb_workflow_list)

    workflow = verbs.add_parser("workflow-run")
    workflow.add_argument("--name", required=True)
    workflow.add_argument("--arguments", default=None, help="a JSON object of run() keywords")
    workflow.add_argument("--workspace", default=None)
    workflow.add_argument("--directory", default=None)
    workflow.add_argument("--published-function", action="store_true",
                          help="read only the named function folder under --directory")
    workflow.add_argument("--timeout-seconds", type=float, default=1800.0)
    workflow.add_argument("--verify-package", action="store_true",
                          help="check the workflows against publish.json beside bridge.py")
    workflow.add_argument("--isolate", action="store_true",
                          help="run even a builtin workflow in a child process")
    workflow.add_argument("--trusted-package", action="store_true",
                          help="with --verify-package, allow a verified workflow child without a programRunner")
    workflow.set_defaults(handler=verb_workflow_run)

    freeze = verbs.add_parser("workflow-freeze")
    freeze.add_argument("--name", required=True, help="the name the catalog will answer to")
    freeze.add_argument("--workspace", default=None)
    freeze.add_argument("--run", default=None, help="the id of a recorded run to freeze")
    freeze.add_argument("--confirmed", action="store_true",
                        help="the user confirmed this run and its acceptance rules")
    freeze.add_argument("--manifest", default=None,
                        help="JSON with title, answers, inputs, steps and acceptance")
    freeze.add_argument("--version", default=None,
                        help="semver to freeze as; a strictly higher one may replace an existing "
                             "workflow of the same name, whose previous files are kept under "
                             "versions/<old>/")
    freeze.add_argument("--result", default=None,
                        help="a result.json whose acceptance_checks all pass; default: the "
                             "recorded run's own result.json")
    freeze.add_argument("--lock-held", action="store_true", help=argparse.SUPPRESS)
    freeze.set_defaults(handler=verb_workflow_freeze)

    options = parser.parse_args(argv)
    try:
        # The forge holds the same lock while it writes the lock file, skill and
        # active status around this call; it passes --lock-held so the two
        # processes do not deadlock.  A direct bridge freeze takes it here.
        if (getattr(options, "verb", None) == "workflow-freeze"
                and not getattr(options, "lock_held", False)
                and options.workspace
                and Path(options.workspace).is_dir()):
            with workspace_lock(options.workspace, "freeze"):
                return emit(options.handler(options))
        return emit(options.handler(options))
    except Exception as error:                                 # noqa: BLE001
        return fail("%s: %s" % (type(error).__name__, error))


if __name__ == "__main__":
    raise SystemExit(main())
