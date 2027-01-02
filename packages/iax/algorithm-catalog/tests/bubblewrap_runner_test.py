"""Check the launcher profile and run its smoke test on a provisioned Linux host."""

import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


LAUNCHER = Path(__file__).resolve().parents[1] / "python" / "bubblewrap_runner.py"
SPEC = importlib.util.spec_from_file_location("iax_bubblewrap_runner", LAUNCHER)
RUNNER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(RUNNER)


class BubblewrapRunnerTest(unittest.TestCase):
    def test_profile_exposes_only_runtime_worker_and_selected_project(self):
        command, target = RUNNER.sandbox_arguments("/bwrap", "/runtime", "/worker.py", 42, 43, ".iac", 4096)
        self.assertEqual(target, "/input/project.iac")
        for option in ("--unshare-net", "--unshare-pid", "--disable-userns", "--die-with-parent", "--clearenv"):
            self.assertIn(option, command)
        mounts = [command[index + 1:index + 3] for index, part in enumerate(command) if part == "--ro-bind"]
        self.assertEqual(mounts, [["/runtime", "/"], ["/worker.py", "/input/program.py"]])
        self.assertNotIn("--bind", command)
        self.assertEqual(command[command.index("--ro-bind-data") + 1:][:2], ["42", target])
        self.assertEqual(command[command.index("--seccomp") + 1], "43")
        self.assertEqual(command[command.index("--size") + 1:][:3], ["4096", "--tmpfs", "/scratch"])

    @unittest.skipIf(sys.platform == "linux", "run this case on a non-Linux host")
    def test_unsupported_hosts_refuse_before_launch(self):
        run = subprocess.run([sys.executable, "-B", str(LAUNCHER)], capture_output=True, text=True, timeout=30, check=False)
        self.assertNotEqual(run.returncode, 0)
        self.assertIn("requires Linux", run.stderr)
        self.assertEqual(run.stdout, "")

    @unittest.skipUnless(sys.platform == "linux" and os.getenv("IAX_BWRAP_TEST_RUNTIME"),
                         "requires Linux, Bubblewrap and a curated runtime with all three bindings")
    def test_each_domain_reads_only_its_project_with_private_scratch_and_network(self):
        bwrap = shutil.which("bwrap")
        self.assertIsNotNone(bwrap)
        runtime = os.environ["IAX_BWRAP_TEST_RUNTIME"]
        with tempfile.TemporaryDirectory() as directory:
            workspace = Path(directory)
            sibling = workspace / "not-mounted.txt"
            sibling.write_text("private", encoding="utf-8")
            for domain in ("iam", "iac", "iaa"):
                with self.subTest(domain=domain):
                    project = workspace / ("site." + domain)
                    project.write_text("test project", encoding="utf-8")
                    request = {
                        "schema": RUNNER.SCHEMA, "domain": domain,
                        "project_path": str(project), "workspace_path": str(workspace),
                        "metrics": ["selected", "readonly", "private", "scratch", "network"],
                        "code": f"""
from pathlib import Path
import socket
project = Path(project_path)
scratch = Path(scratch_dir) / 'result.txt'
scratch.write_text('local', encoding='utf-8')
readonly = False
try:
    project.write_text('update', encoding='utf-8')
except OSError:
    readonly = True
network = False
try:
    with socket.socket():
        pass
except PermissionError:
    network = True
metrics = {{
    'selected': algorithms.__name__ == '{domain}_algorithms' and project.read_text() == 'test project',
    'readonly': readonly,
    'private': not Path({str(sibling)!r}).exists(),
    'scratch': scratch.read_text() == 'local',
    'network': network,
}}
""",
                    }
                    run = subprocess.run(
                        [sys.executable, "-B", str(LAUNCHER), "--bwrap", bwrap, "--runtime-root", runtime],
                        input=json.dumps(request), capture_output=True, text=True, timeout=30, check=False,
                    )
                    self.assertEqual(run.returncode, 0, run.stderr)
                    self.assertEqual(json.loads(run.stdout)["metrics"], dict.fromkeys(request["metrics"], True))
                    self.assertEqual(project.read_text(encoding="utf-8"), "test project")
                    self.assertFalse((workspace / "result.txt").exists())


if __name__ == "__main__":
    unittest.main()
