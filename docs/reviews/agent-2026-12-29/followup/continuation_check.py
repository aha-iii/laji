"""Check file guards across fresh CLI processes using the offline scripted model."""

import http.server
import itertools
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from runtime_regression import ORIGINAL, EXTERNAL, UPDATED, PLANS, READ, WRITE, handler_for

SUCCESS = ("write_file", {"path": "example.py", "content": UPDATED})


def invoke(binary, workspace, plan, flags, timings=None):
    answers = []
    PLANS["step"] = plan
    handler = handler_for("step", workspace, answers)
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
        home = workspace.parent
        (home / "config.toml").write_text(f"""[model]
provider="openai_compatible"
model_id="local-test"
base_url="http://127.0.0.1:{server.server_port}/v1"
[memory]
extract_on_run_end=false
induction_enabled=false
[model.cache]
enabled=false
""")
        env = dict(PATH=os.environ["PATH"], HOME=str(home), LAJI_CONFIG_DIR=str(home),
                   LAJI_DATA_DIR=str(home / "db"), LAJI_API_KEY="local-test",
                   TMPDIR=str(home), LANG="en_US.UTF-8")
        threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True).start()
        try:
            start = time.monotonic()
            proc = subprocess.run(
                [binary, "run", "--yes", *flags, "Update example.py with file tools."],
                env=env, cwd=workspace, stdin=subprocess.DEVNULL, capture_output=True, timeout=20
            )
            if timings is not None:
                timings.append(round((time.monotonic() - start) * 1000, 3))
            assert proc.returncode == 0, proc.stderr[-400:]
            assert len(answers) == len(plan) + 1, answers[-1][:200]
        finally:
            server.shutdown()
    return answers[1:]


def run(binary, evidence, action):
    with tempfile.TemporaryDirectory() as tmp:
        workspace = Path(tmp) / "project"
        workspace.mkdir()
        file = workspace / "example.py"
        file.write_text(ORIGINAL)
        first_plan, flags = {
            "read": ([READ], []),
            "attached": ([], ["--file", file.name]),
            "selection": ([], ["--selection", file.name + ":1-1"]),
            "write": ([WRITE], []),
        }[evidence]
        invoke(binary, workspace, first_plan, flags)
        follow = ["--continue-last"]
        if action == "unchanged":
            invoke(binary, workspace, [SUCCESS], follow)
        else:
            file.write_text(EXTERNAL)
            if action == "stale":
                denied = invoke(binary, workspace, [WRITE], follow)
                assert file.read_text() == EXTERNAL and "changed since" in denied[0], denied
                seen = invoke(binary, workspace, [READ, SUCCESS], follow)
                assert EXTERNAL.strip() in seen[0]
            elif action == "reattach":
                invoke(binary, workspace, [SUCCESS], [*follow, "--file", file.name])
            elif action in ("partial", "truncated"):
                text = EXTERNAL * 2000
                file.write_text(text)
                flags = ["--selection", file.name + ":1-1"] if action == "partial" else ["--file", file.name]
                denied = invoke(binary, workspace, [WRITE], [*follow, *flags])
                assert file.read_text() == text and "changed since" in denied[0], denied
                return
            elif action == "independent":
                invoke(binary, workspace, [SUCCESS], [])
        assert file.read_text() == UPDATED, (evidence, action, file.read_text()[:80])


if __name__ == "__main__":
    if not __debug__:
        sys.exit("Run without -O so checks remain active")
    binary = Path(sys.argv[1] if len(sys.argv) > 1 else "target/debug/laji").resolve(strict=True)
    cases = list(itertools.product(["read", "attached", "selection", "write"],
                                   ["unchanged", "stale", "independent", "reattach", "partial", "truncated"]))
    failed = 0
    for evidence, action in cases:
        try:
            run(binary, evidence, action)
        except AssertionError as error:
            print("FAILED", evidence, action, error, flush=True)
            failed += 1
    print(f"Passed {len(cases) - failed} of {len(cases)} cases")
    sys.exit(bool(failed))
