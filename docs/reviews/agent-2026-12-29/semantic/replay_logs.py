"""Next to bench.py, grade.py and logs/. Pass the archived laji/ folder as argv[1]."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile

import bench

BASE = bench.BASE


def replay(name, arm, root=BASE):
    archive = Path(sys.argv[1]) / name
    out = root / "logs" / name / arm
    out.mkdir(exist_ok=True)
    if (out / "result.json").exists():
        return
    original = (archive / "answer1.txt").read_bytes()
    prior = json.loads((archive / "result.json").read_text())["attempts"][0]
    assert hashlib.sha256(original).hexdigest() == prior["sha256"] and not prior["tests"]["ok"]
    task = bench.TASKS / name
    filename = bench.files(task)["solution"][0]
    log = (out.parent / f"{arm}.txt").read_text()
    prompt = bench.first_message(task, filename)
    prompt += "\n\nOnly the excerpt below is available. The referenced test artifacts are not in this workspace.\n"
    prompt += bench.retry_message(filename, log)
    with tempfile.TemporaryDirectory(dir=root) as td:
        home = Path(td)
        env = bench.env_for(home)
        ws = home / "exercise"
        ws.mkdir()
        path = ws / filename
        path.write_bytes(original)
        a = bench.invoke(ws, env, filename, prompt, False)
        answer = path.read_bytes() if path.is_file() and not path.is_symlink() else b""
        tests = bench.grade(task, answer)
        (out / "feedback.txt").write_text(tests.pop("feedback"))
        (out / "answer.txt").write_bytes(answer)
        a.update(tests=tests, changed=answer != original, sha256=hashlib.sha256(answer).hexdigest(),
                 source=prior["sha256"], log_sha256=hashlib.sha256(log.encode()).hexdigest(),
                 log_chars=len(log))
        bench.save(out / "result.json", a)
        print(name, arm, a["rc"], tests, a["seconds"], flush=True)


if __name__ == "__main__":
    assert __debug__
    bench.BIN = BASE / "tested"
    bench.load_profile()
    if "--forth" in sys.argv:
        # Use the current first answer and a fresh directory separate from the 13 pairs.
        diagnostic = BASE / "diagnostic"
        out = diagnostic / "logs" / "forth"
        head = (Path(sys.argv[1]) / "forth" / "feedback1.txt").read_text()[:14000]
        assert str(Path.home()) not in head and (out / "new.txt").is_file()
        (out / "head.txt").write_text(head)
        for arm in ("new", "head"):
            replay("forth", arm, diagnostic)
        sys.exit(0)
    names = sorted(p.name for p in (BASE / "logs").iterdir() if p.is_dir())
    for i, name in enumerate(names):
        for arm in (("new", "old") if i % 2 else ("old", "new")):
            replay(name, arm)
