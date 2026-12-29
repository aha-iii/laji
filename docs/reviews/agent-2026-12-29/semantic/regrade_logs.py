"""Run next to the benchmark grade.py. Requires the actual files from replay_logs.py."""
import concurrent.futures
import hashlib
import json
import sys

from grade import BASE, TASKS, grade


def check(path):
    trial = json.loads(path.read_text())
    answer = (path.parent / "answer.txt").read_bytes()
    log = (path.parent.parent / (path.parent.name + ".txt")).read_bytes()
    assert hashlib.sha256(answer).hexdigest() == trial["sha256"]
    assert hashlib.sha256(log).hexdigest() == trial["log_sha256"]
    assert len(log.decode()) == trial["log_chars"]
    result = grade(TASKS / path.parent.parent.name, answer)
    result.pop("feedback")
    assert result == trial["tests"], (path, result, trial["tests"])
    return 1


if __name__ == "__main__":
    assert __debug__
    diagnostic = "--forth" in sys.argv
    directory = BASE / "diagnostic" if diagnostic else BASE
    paths = sorted((directory / "logs").glob("*/*/result.json"))
    assert len(paths) == (2 if diagnostic else 26)
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        print("matched", sum(pool.map(check, paths)))
