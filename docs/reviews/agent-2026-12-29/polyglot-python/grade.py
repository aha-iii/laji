"""Run the untouched Python tests in a clean Seatbelt sandbox on macOS."""

import concurrent.futures
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

BASE = Path(__file__).resolve().parent
TASKS = BASE / "polyglot-benchmark-main/python/exercises/practice"
PY = BASE / ".venv/bin/python"


def files(task):
    return json.loads((task / ".meta/config.json").read_text())["files"]


def grade(task, answer):
    cfg = files(task)
    assert len(cfg["solution"]) == 1
    with tempfile.TemporaryDirectory(dir=BASE) as td:
        td = Path(td).resolve()
        sol = td / cfg["solution"][0]
        sol.write_bytes(answer)
        for f in cfg["test"]:
            shutil.copyfile(task / f, td / f)
        whitelisted = [td, PY.resolve().parents[1], (BASE / ".venv").resolve()]
        allowed = " ".join("(subpath " + json.dumps(str(s)) + ")" for s in whitelisted)
        profile = f"""(version 1)
(deny default)
(allow process-exec* (literal {json.dumps(str(PY.resolve()))}))
(allow file-read-metadata)
(allow file-read* file-map-executable {allowed}
 (subpath "/usr") (subpath "/System") (subpath "/dev") (subpath "/private/etc")
 (subpath "/private/preboot") (subpath "/private/var/db") (subpath "/Library/Apple")
 (literal "/") (literal "/private") (literal "/private/tmp"))
(allow file-write* (subpath {json.dumps(str(td))}) (literal "/dev/null"))
(allow sysctl-read)
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow mach-lookup)"""
        env = {
            "HOME": str(td),
            "PATH": "/usr/bin:/bin",
            "TMPDIR": str(td),
            "LANG": "en_US.UTF-8",
            "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
            "PYTHONDONTWRITEBYTECODE": "1",
            "PYTHONHASHSEED": "0",
        }
        try:
            res = subprocess.run(
                [
                    "/usr/bin/sandbox-exec",
                    "-p",
                    profile,
                    str(PY),
                    "-m",
                    "pytest",
                    "-q",
                    "-p",
                    "no:cacheprovider",
                    "--tb=short",
                ],
                check=False,
                cwd=td,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                errors="replace",
                timeout=45,
            )
        except subprocess.TimeoutExpired:
            return {"rc": 124, "ok": False, "passed": 0, "feedback": "Tests timed out after 45s."}
        out = res.stdout.replace(str(td), "<testdir>").replace(str(BASE), "<bench>")
        counts = {
            k: int(v)
            for v, k in re.findall(
                r"(\d+) (passed|failed|skipped|errors?)\b", out.splitlines()[-1] if out else ""
            )
        }
        return {
            "rc": res.returncode,
            "ok": res.returncode == 0 and counts.get("passed", 0) > 0 and not counts.get("skipped"),
            "passed": counts.get("passed", 0),
            "failed": counts.get("failed", 0),
            "feedback": out,
        }


def check(task):
    cfg = files(task)
    ref = grade(task, (task / cfg["example"][0]).read_bytes())
    starter = grade(task, (task / cfg["solution"][0]).read_bytes())
    if not ref["ok"] or starter["ok"]:
        print(task.name, ref["feedback"][-450:], starter["ok"], flush=True)
    return task.name, {
        "reference": ref["ok"],
        "starter": starter["ok"],
        "tests": ref["passed"],
        "starter_passed": starter["passed"],
    }


if __name__ == "__main__":
    tasks = sorted(TASKS.iterdir())
    if "probe" in sys.argv:
        print(grade(tasks[0], (tasks[0] / ".meta/example.py").read_bytes()))
    else:
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            rows = dict(pool.map(check, tasks))
        (BASE / "control.json").write_text(json.dumps(rows, indent=2))
        print(
            "reference, starter, total tests",
            sum(r["reference"] for r in rows.values()),
            sum(r["starter"] for r in rows.values()),
            sum(r["tests"] for r in rows.values()),
        )
