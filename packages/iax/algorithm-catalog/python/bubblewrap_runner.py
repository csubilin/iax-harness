"""Launch one IAX program in a Linux Bubblewrap namespace."""

import argparse
import ctypes
import errno
import json
import os
import stat
import sys
import tempfile
from pathlib import Path


SCHEMA = "iax.program-run/1"
PROJECT_TYPES = {"iam": {".iam", ".iamh"}, "iac": {".iac", ".iach"}, "iaa": {".iaa", ".iaah"}}
REQUEST_BYTES = 384 * 1024
SCMP_ACT_ALLOW = 0x7FFF0000
SCMP_ACT_ERRNO = 0x00050000


def sandbox_arguments(bwrap, runtime, worker, project_fd, filter_fd, extension, scratch_bytes):
    """Build an invocation that exposes one project, a curated runtime and private scratch."""
    project_path = "/input/project" + extension
    return [
        str(bwrap), "--unshare-user", "--disable-userns", "--unshare-net", "--unshare-ipc",
        "--unshare-pid", "--unshare-uts", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
        "--seccomp", str(filter_fd),
        "--clearenv", "--ro-bind", str(runtime), "/",
        "--tmpfs", "/input", "--ro-bind-data", str(project_fd), project_path,
        "--ro-bind", str(worker), "/input/program.py", "--remount-ro", "/input",
        "--dev", "/dev", "--remount-ro", "/dev", "--proc", "/proc", "--remount-ro", "/proc",
        "--perms", "0700", "--size", str(scratch_bytes), "--tmpfs", "/scratch",
        "--setenv", "HOME", "/scratch", "--setenv", "TMPDIR", "/scratch",
        "--chdir", "/scratch", "--", "/usr/bin/python3", "-I", "-B", "-X", "utf8", "/input/program.py",
    ], project_path


def seal_network_filter(fd):
    """Export libseccomp rules for a process with no socket access."""
    library = ctypes.CDLL("libseccomp.so.2")
    library.seccomp_init.argtypes = (ctypes.c_uint32,)
    library.seccomp_init.restype = ctypes.c_void_p
    library.seccomp_release.argtypes = (ctypes.c_void_p,)
    library.seccomp_release.restype = None
    library.seccomp_syscall_resolve_name.argtypes = (ctypes.c_char_p,)
    library.seccomp_rule_add.argtypes = (ctypes.c_void_p, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint)
    library.seccomp_export_bpf.argtypes = (ctypes.c_void_p, ctypes.c_int)
    context = library.seccomp_init(SCMP_ACT_ALLOW)
    if not context:
        raise RuntimeError("Could not allocate the IAX network filter")
    try:
        for syscall in (b"socket", b"socketpair", b"socketcall", b"io_uring_setup"):
            number = library.seccomp_syscall_resolve_name(syscall)
            if number < 0 and syscall == b"socketcall":
                continue
            if number < 0 or library.seccomp_rule_add(context, SCMP_ACT_ERRNO | errno.EPERM, number, 0) != 0:
                raise RuntimeError("Could not set up the IAX network filter")
        if library.seccomp_export_bpf(context, fd) != 0:
            raise RuntimeError("Could not export the IAX network filter")
        os.lseek(fd, 0, os.SEEK_SET)
    finally:
        library.seccomp_release(context)


def absolute(path):
    """Require an administrator-supplied absolute path."""
    candidate = Path(path)
    if not candidate.is_absolute():
        raise ValueError("Bubblewrap paths must be absolute")
    return candidate.resolve(strict=True)


def open_project(workspace, project):
    """Open the project below the workspace without following links in its relative path."""
    parts = project.relative_to(workspace).parts
    if not parts or ".." in parts:
        raise ValueError("Select a project inside the workspace")
    flags = os.O_RDONLY | os.O_NOFOLLOW
    directory = os.open(workspace, flags | os.O_DIRECTORY)
    try:
        for part in parts[:-1]:
            child = os.open(part, flags | os.O_DIRECTORY, dir_fd=directory)
            os.close(directory)
            directory = child
        return os.open(parts[-1], flags | os.O_NONBLOCK, dir_fd=directory)
    finally:
        os.close(directory)


def main():
    if sys.platform != "linux":
        raise RuntimeError("The Bubblewrap launcher requires Linux")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bwrap", required=True)
    parser.add_argument("--runtime-root", required=True)
    parser.add_argument("--scratch-bytes", type=int, default=64 * 1024 * 1024)
    parser.add_argument("--project-bytes", type=int, default=256 * 1024 * 1024)
    args = parser.parse_args()
    if args.scratch_bytes <= 0 or args.project_bytes <= 0:
        raise ValueError("Scratch and project byte limits must be positive")
    bwrap = absolute(args.bwrap)
    runtime = absolute(args.runtime_root)
    if not runtime.is_dir() or runtime == Path("/"):
        raise ValueError("Select a dedicated IAX runtime root")
    for directory in ("dev", "proc", "input", "scratch"):
        target = runtime / directory
        if target.is_symlink() or not target.is_dir():
            raise ValueError("Missing mount directory in the IAX runtime root: " + directory)

    data = sys.stdin.buffer.read(REQUEST_BYTES + 1)
    if len(data) > REQUEST_BYTES:
        raise ValueError("IAX program request is too large")
    request = json.loads(data)
    if request["schema"] != SCHEMA or request["domain"] not in PROJECT_TYPES:
        raise ValueError("Unsupported IAX program request")
    file = Path(request["project_path"])
    extension = file.suffix.lower()
    if not file.is_absolute() or extension not in PROJECT_TYPES[request["domain"]]:
        raise ValueError("Project file does not match the selected domain")
    workspace = absolute(request.pop("workspace_path"))
    project_fd = open_project(workspace, file)
    try:
        status = os.fstat(project_fd)
        if not stat.S_ISREG(status.st_mode) or status.st_size > args.project_bytes:
            raise ValueError("The project must be a regular file within the configured byte limit")
        worker = Path(__file__).resolve().with_name("program.py")
        with tempfile.TemporaryFile() as child_input, tempfile.TemporaryFile() as project_data, tempfile.TemporaryFile() as policy:
            size = 0
            while chunk := os.read(project_fd, 1024 * 1024):
                size += len(chunk)
                if size > args.project_bytes:
                    raise ValueError("The project exceeded its byte limit during staging")
                project_data.write(chunk)
            project_data.flush()
            seal_network_filter(policy.fileno())
            with open(f"/proc/self/fd/{project_data.fileno()}", "rb") as staged:
                command, request["project_path"] = sandbox_arguments(
                    bwrap, runtime, worker, staged.fileno(), policy.fileno(), extension, args.scratch_bytes,
                )
                child_input.write(json.dumps(request).encode("utf-8"))
                child_input.flush()
                with open(f"/proc/self/fd/{child_input.fileno()}", "rb") as request_input:
                    os.dup2(request_input.fileno(), 0, inheritable=True)
                    os.set_inheritable(staged.fileno(), True)
                    os.set_inheritable(policy.fileno(), True)
                    os.execve(bwrap, command, {})
    finally:
        os.close(project_fd)


if __name__ == "__main__":
    main()
