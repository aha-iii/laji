"""Aider Polyglot Python track, local Laji CLI harness. Run from Laji root."""

import argparse
import concurrent.futures
import hashlib
import json
import re
import subprocess
import tempfile
import time
import tomllib
from pathlib import Path

from grade import BASE, TASKS, files, grade

BIN = Path("target/release/laji").resolve()
PROFILE = {"base_url": "https://opencode.ai/zen/go/v1", "model_id": "deepseek-v4.1-flash"}


def load_profile():
    profiles = tomllib.loads((Path.home() / ".local/share/laji/config.toml").read_text())["model"]
    profile = next(
        p for p in profiles["profiles"] if p["name"] == profiles["routing"]["by_approval_mode"]["auto"]
    )
    if (
        profile["base_url"].rstrip("/") != PROFILE["base_url"]
        or profile["model_id"] != PROFILE["model_id"]
    ):
        raise ValueError("Requires the original OpenCode Go endpoint and deepseek-v4.1-flash")
    PROFILE.update(profile)


def env_for(home):
    extra = ", ".join(
        json.dumps(k) + " = " + json.dumps(v) for k, v in PROFILE.get("extra_headers", {}).items()
    )
    cfg = (
        """[model.routing]
default="benchmark"
[[model.profiles]]
name="benchmark"
api_key_env="LAJI_API_KEY"
provider="openai_compatible"
supports_reasoning=true
extra_headers={"""
        + extra
        + """}
model_id="deepseek-v4.1-flash"
base_url="https://opencode.ai/zen/go/v1"
[capabilities]
default_preset="coding"
[[capabilities.presets]]
name="coding"
tools_allow=["builtin:read_file","builtin:apply_patch","builtin:write_file","builtin:edit_files","builtin:list_dir","builtin:grep","builtin:glob"]
[runtime]
max_subagent_depth=0
[memory]
extract_on_run_end=false
induction_enabled=false
[daemon]
model_interaction_log=false
memory_ops_log=false
"""
    )
    for group in ("web", "browser", "image", "video", "lints"):
        cfg += "\n[tools." + group + "]\nenabled=false\n"
    (home / "config.toml").write_text(cfg)
    return {
        "HOME": str(home),
        "PATH": "/usr/bin:/bin",
        "LAJI_CONFIG_DIR": str(home),
        "LAJI_DATA_DIR": str(home / "data"),
        "TMPDIR": str(home),
        "LAJI_API_KEY": PROFILE["api_key"],
    }


def first_message(task, filename):
    docs = [task / ".docs" / f for f in ["introduction.md", "instructions.md", "instructions.append.md"]]
    return (
        "".join(f.read_text() for f in docs if f.exists())
        + f"""
Implement this exercise by editing {filename} directly in the workspace. Keep the required interface. Use only the Python standard library. The tests are hidden and will be run independently. Do not create tests, run commands, ask questions, use external information or modify other files. Make the edit using file tools now, then reply briefly."""
    )


def retry_message(filename, feedback):
    return (
        f"The tests failed. Correct {filename} in the workspace with file tools. Do not change the interface, add other files or ask questions. Test output follows.\n"
        + feedback[:14000]
    )


def invoke(ws, env, filename, prompt, second):
    command = (
        [str(BIN), "run", "--yes"]
        + (["--continue-last"] if second else ["--file", filename])
        + ["--", prompt]
    )
    t = time.monotonic()
    try:
        proc = subprocess.run(
            command,
            check=False,
            cwd=ws,
            env=env,
            capture_output=True,
            stdin=subprocess.DEVNULL,
            timeout=180,
        )
        err = proc.stderr.decode(errors="replace")
        rc = proc.returncode
    except subprocess.TimeoutExpired as ex:
        err = (ex.stderr or b"").decode(errors="replace")
        rc = 124
    seconds = round(time.monotonic() - t, 3)
    err = re.sub(r"\x1b\[[0-9;]*m", "", err)
    stats = re.findall(r"\[metrics\] in=(\d+) out=(\d+) tools=(\d+)", err)
    args = list(map(int, stats[-1])) if stats else [None, None, None]
    reason = re.findall(
        r"http [45]\d\d|model_error|timeout|rate.limit|config error|invalid value|permission denied|budget_exceeded|no API key|not found",
        err,
        re.IGNORECASE,
    )
    return {
        "rc": rc,
        "seconds": seconds,
        "input_tokens": args[0],
        "output_tokens": args[1],
        "tool_count": args[2],
        "tools": re.findall(r"▸\s+([A-Za-z0-9:_-]+)", err),
        "errors": list(dict.fromkeys(reason)) if rc else [],
    }


def save(path, row):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(row, ensure_ascii=False, indent=2) + "\n")
    tmp.replace(path)


OUT = BASE / "laji"


def run(task):
    name = task.name
    out = OUT / name
    out.mkdir(exist_ok=True, parents=True)
    js = out / "result.json"
    if js.exists():
        return
    filename = files(task)["solution"][0]
    original = (task / filename).read_bytes()
    record = {"name": name, "model": PROFILE["model_id"], "attempts": []}
    with tempfile.TemporaryDirectory(dir=BASE) as td:
        home = Path(td)
        env = env_for(home)
        ws = home / "exercise"
        ws.mkdir()
        sol = ws / filename
        sol.write_bytes(original)
        message = first_message(task, filename)
        for i in [1, 2]:
            attempt = invoke(ws, env, filename, message, i == 2)
            answer = sol.read_bytes() if sol.is_file() and not sol.is_symlink() else b""
            result = grade(task, answer)
            fb = result.pop("feedback")
            (out / f"feedback{i}.txt").write_text(fb)
            (out / f"answer{i}.txt").write_bytes(answer)
            attempt.update(
                tests=result, changed=answer != original, sha256=hashlib.sha256(answer).hexdigest()
            )
            record["attempts"].append(attempt)
            save(out / "progress.json", record)
            print(
                name,
                i,
                "rc",
                attempt["rc"],
                attempt["errors"],
                "test",
                result["ok"],
                result["passed"],
                "sec",
                attempt["seconds"],
                "tools",
                attempt["tools"],
                flush=True,
            )
            if result["ok"] or attempt["rc"] or result["rc"] < 0:
                break
            message = retry_message(filename, fb)
        save(js, record)
    if not record["attempts"][0]["changed"] and record["attempts"][0]["rc"]:
        raise RuntimeError(name + " first invocation did not edit file")


def main():
    load_profile()
    parser = argparse.ArgumentParser()
    parser.add_argument("names", nargs="*")
    parser.add_argument("--jobs", type=int, default=2)
    args = parser.parse_args()
    tasks = [t for t in sorted(TASKS.iterdir()) if not args.names or t.name in args.names]
    with concurrent.futures.ThreadPoolExecutor(args.jobs) as pool:
        for start in range(0, len(tasks), 4):
            list(pool.map(run, tasks[start : start + 4]))


if __name__ == "__main__":
    main()
