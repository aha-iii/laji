"""Re-grade every saved answer without calling a model. Keep the original score."""

import hashlib
import json
import sys
import time
from concurrent.futures import ThreadPoolExecutor

from grade import BASE, TASKS, grade


def verify(path):
    record = json.loads(path.read_text())
    name = path.parent.name
    assert record["name"] == name
    checks = []
    for i, a in enumerate(record["attempts"], 1):
        data = (path.parent / f"answer{i}.txt").read_bytes()
        assert hashlib.sha256(data).hexdigest() == a["sha256"]
        result = grade(TASKS / name, data)
        result.pop("feedback")
        checks.append({"tests": result, "match": (a["tests"] == result)})
        if not checks[-1]["match"]:
            print("changed on replay", path.parent.parent.name, name, i, a["tests"], result, flush=True)
    return checks


if __name__ == "__main__":
    dirs = {"laji": "laji", "pi": "pi-results"}
    names = sorted(p.name for p in TASKS.iterdir())
    assert len(names) == 34
    records = {k: {} for k in dirs}
    start = time.monotonic()
    with ThreadPoolExecutor(2) as pool:
        while True:
            for k, v in dirs.items():
                paths = [BASE / v / n / "result.json" for n in names if n not in records[k]]
                paths = [p for p in paths if p.is_file()]
                for p, checks in zip(paths, pool.map(verify, paths)):
                    records[k][p.parent.name] = checks
            target = BASE / "replay.json"
            tmp = target.with_suffix(".tmp")
            tmp.write_text(json.dumps(records, sort_keys=True, indent=2) + "\n")
            tmp.replace(target)
            if all(len(v) == 34 for v in records.values()):
                break
            if "--follow" not in sys.argv or time.monotonic() - start > 1800:
                break
            time.sleep(4)
    for k, rows in records.items():
        print(
            k,
            len(rows),
            "tasks",
            sum(len(a) for a in rows.values()),
            "attempts",
            sum(x["match"] for a in rows.values() for x in a),
            "exact",
        )
