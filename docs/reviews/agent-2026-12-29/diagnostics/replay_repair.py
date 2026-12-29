"""Paired, fresh-session repairs of archived first attempts. Run next to bench.py and grade.py."""
import concurrent.futures
import hashlib
import json
from pathlib import Path
import sys
import tempfile

import bench

BASE = bench.BASE
TASKS = ("go-counting", "forth", "paasio", "grade-school", "proverb", "wordy")
HINT = (
    "Treat the failures as partial evidence. Group repeated errors by root cause. "
    "If an early failure blocked later checks, recheck the original contract beyond that failure. "
    "Trace a normal case and a boundary case through the changed code, including any delegated calls. "
    "Preserve passing behavior and exact specified errors. Respect the user's tool constraints."
)


def replay(pair):
    name, arm = pair
    src = BASE / "laji" / name
    out = BASE / "repair" / arm / name
    out.mkdir(parents=True, exist_ok=True)
    if (out / "result.json").exists():
        return
    task = bench.TASKS / name
    filename = bench.files(task)["solution"][0]
    stage = 2 if arm == "new_feedback" else 1
    original = (src / f"answer{stage}.txt").read_bytes()
    reference = json.loads((src / "result.json").read_text())["attempts"][stage - 1]
    assert hashlib.sha256(original).hexdigest() == reference["sha256"]
    assert not reference["tests"]["ok"]
    feedback = (src / f"feedback{stage}.txt").read_text()
    prompt = bench.first_message(task, filename) + "\n\n" + bench.retry_message(filename, feedback)
    if arm == "review":
        prompt += "\n\n" + HINT
    with tempfile.TemporaryDirectory(dir=BASE) as td:
        home = Path(td)
        env = bench.env_for(home)
        ws = home / "exercise"
        ws.mkdir()
        path = ws / filename
        path.write_bytes(original)
        attempt = bench.invoke(ws, env, filename, prompt, False)
        answer = path.read_bytes() if path.is_file() and not path.is_symlink() else b""
        result = bench.grade(task, answer)
        (out / "feedback.txt").write_text(result.pop("feedback"))
        (out / "answer.txt").write_bytes(answer)
        attempt.update(tests=result, changed=answer != original, sha256=hashlib.sha256(answer).hexdigest())
        bench.save(out / "result.json", attempt)
        print(name, arm, attempt["rc"], result, attempt["seconds"], flush=True)


if __name__ == "__main__":
    assert __debug__
    bench.BIN = Path(sys.argv[1]).resolve(strict=True)
    bench.load_profile()
    jobs = [(name, ("base", "review")[(i+j) % 2]) for j in range(2) for i, name in enumerate(TASKS)]
    if "--new-feedback" in sys.argv:
        jobs = [(name, "new_feedback") for name in TASKS[:3]]
    with concurrent.futures.ThreadPoolExecutor(2) as pool:
        list(pool.map(replay, jobs))
