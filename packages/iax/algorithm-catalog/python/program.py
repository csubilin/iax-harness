"""Execute the IAX program protocol inside an already isolated Python process."""

import builtins
import importlib
import json
import math
import sys
from contextlib import redirect_stdout
from pathlib import Path


SCHEMA = "iax.program-run/1"
MODULES = {"iam": "iam_algorithms", "iac": "iac_algorithms", "iaa": "iaa_algorithms"}


class _RestrictedLibrary:
    def __init__(self, inner, allowed):
        self._inner = inner
        self._allowed = allowed

    def _guard(self, name, call):
        def guarded(algorithm_id, *args, **kwargs):
            if algorithm_id not in self._allowed:
                raise PermissionError("algorithm %r is not granted to this task" % (algorithm_id,))
            return call(algorithm_id, *args, **kwargs)
        return guarded

    def __getattr__(self, name):
        value = getattr(self._inner, name)
        if name in ("invoke", "describe") and callable(value):
            return self._guard(name, value)
        if name == "discover" and callable(value):
            def discover(query=None, *args, **kwargs):
                return [entry for entry in value(query, *args, **kwargs)
                        if entry.get("id") in self._allowed]
            return discover
        return value


class _RestrictedModule:
    """Expose only the module paths granted to a compose task."""

    def __init__(self, module, library_guard, allowed_paths, prefix=""):
        self._module = module
        self._library_guard = library_guard
        self._allowed_paths = allowed_paths
        self._prefix = prefix

    def __getattr__(self, name):
        if name == "Library":
            value = getattr(self._module, "Library")
            if callable(value):
                def library(*args, **kwargs):
                    return _RestrictedLibrary(value(*args, **kwargs), self._library_guard)
                return library
        if name.startswith("__"):
            return getattr(self._module, name)
        full = f"{self._prefix}.{name}" if self._prefix else name
        exact = full in self._allowed_paths
        prefix = any(path.startswith(full + ".") for path in self._allowed_paths)
        if not exact and not prefix:
            raise PermissionError("algorithm path %r is not granted to this task" % (full,))
        value = getattr(self._module, name)
        if exact:
            return value
        if hasattr(value, "__dict__") and any(path.startswith(full + ".") for path in self._allowed_paths):
            return _RestrictedModule(value, self._library_guard, self._allowed_paths, full)
        return value


def _restricted_import(module_name, real_import):
    def guarded(name, globals_=None, locals_=None, fromlist=(), level=0):
        if name == module_name or name.startswith(module_name + "."):
            raise PermissionError("use the restricted algorithms binding for %s" % (module_name,))
        return real_import(name, globals_, locals_, fromlist, level)
    return guarded


def main():
    """Read one request with a sandbox-local project path and emit scalar metrics."""
    request = json.load(sys.stdin)
    if request["schema"] != SCHEMA:
        raise ValueError("Unsupported program protocol")
    module_name = MODULES[request["domain"]]
    algorithms = importlib.import_module(module_name)
    allowed = request.get("allowed_algorithms")
    direct = request.get("allowed_direct_functions")
    if direct is not None:
        paths = set()
        for item in direct:
            if not isinstance(item, str):
                continue
            if item.startswith(module_name + "."):
                paths.add(item[len(module_name) + 1:])
            elif item != module_name:
                paths.add(item)
        algorithms = _RestrictedModule(algorithms, set(allowed or ()), paths)
    elif allowed is not None:
        algorithms = _RestrictedModule(algorithms, set(allowed), set())

    with redirect_stdout(sys.stderr):
        namespace = {
            "__name__": "__main__",
            "algorithms": algorithms,
            "project_path": request["project_path"],
            "scratch_dir": str(Path.cwd()),
        }
        if direct is not None:
            guarded_builtins = dict(vars(builtins))
            guarded_builtins["__import__"] = _restricted_import(module_name, builtins.__import__)
            namespace["__builtins__"] = guarded_builtins
        exec(compile(request["code"], "<iax-program>", "exec"), namespace)

    metrics = namespace.get("metrics")
    names = request["metrics"]
    if not isinstance(metrics, dict) or set(metrics) != set(names):
        raise ValueError("The program must assign the requested metrics")
    for value in metrics.values():
        if type(value) not in (bool, int, float) or not math.isfinite(value):
            raise ValueError("Metrics must be finite numbers or booleans")
    json.dump({"schema": SCHEMA, "metrics": metrics}, sys.stdout, allow_nan=False)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
