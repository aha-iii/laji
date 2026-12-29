"""Recompute paired CLI scores and measured cache coverage from sanitized metrics."""
import csv
import json
from math import ceil
from pathlib import Path
from statistics import median

ROOT = Path(__file__).resolve().parent
ORIGINAL = ROOT.parent / "polyglot-python"


def load(path):
    return json.loads(path.read_text())


def passed(case, index=-1):
    return case["attempts"][index]["tests"]["ok"]


def complete(case):
    fields = ("input_tokens", "output_tokens", "tool_count")
    return all(a["rc"] == 0 and all(a[f] is not None for f in fields) for a in case["attempts"])


def duration(case):
    return sum(a["seconds"] for a in case["attempts"])


def aggregate(data, names):
    attempts = [a for n in names for a in data[n]["attempts"]]
    times = [duration(data[n]) for n in names]
    counts = {f: sum(a[f] for a in attempts) for f in ("input_tokens", "output_tokens", "tool_count")}
    return dict(attempts=len(attempts), median_seconds=round(median(times), 3),
                p95_seconds=round(sorted(times)[ceil(.95 * len(times))-1], 3),
                sum_seconds=round(sum(times), 3), **counts)


def cache_stats(attempts):
    count = 0
    measured = []
    for a in attempts:
        calls = a["cache"]
        if not calls or not all(est == "false" and c for _, est, c in calls):
            continue
        if sum(int(n) for n, _, _ in calls) != a["input_tokens"]:
            continue
        count += 1
        measured.extend((int(n), int(c)) for n, _, c in calls)
    assert all(0 <= c <= n for n, c in measured)
    read = sum(c for _, c in measured)
    total = sum(n for n, _ in measured)
    return dict(attempts=len(attempts), measured_attempts=count, requests=len(measured), input_tokens=total,
                cache_read_tokens=read, ratio=round(read / total, 5) if total else None)


def main():
    old = load(ORIGINAL / "results.json")["laji"]
    new = load(ROOT / "results.json")
    control = load(ORIGINAL / "control.json")
    assert len(control) == 34 and old.keys() == new.keys() == control.keys()
    names = sorted(new)
    paired = [n for n in names if complete(old[n]) and complete(new[n])]
    result = {}
    for label, index in [("first", 0), ("final", -1)]:
        a, b = ({n for n in names if passed(d[n], index)} for d in (old, new))
        result[label] = dict(before=len(a), after=len(b), gained=sorted(b-a), lost=sorted(a-b))
    for n in names:
        assert new[n]["name"] == n and new[n]["model"] == old[n]["model"]
        for a in new[n]["attempts"]:
            if a["tests"]["ok"]:
                assert a["tests"]["passed"] == control[n]["tests"]
    result["paired"] = dict(tasks=len(paired), excluded=sorted(set(names)-set(paired)),
                            before=aggregate(old, paired), after=aggregate(new, paired))
    deltas = {n: duration(new[n]) - duration(old[n]) for n in paired}
    result["paired"]["slower"] = sum(t > 0 for t in deltas.values())
    result["paired"]["median_delta_seconds"] = round(median(deltas.values()), 3)
    attempts = [a for n in names for a in new[n]["attempts"]]
    result["cache"] = cache_stats(attempts)
    result["nonzero_exit"] = [n for n in names if any(a["rc"] for a in new[n]["attempts"])]
    with (ROOT / "scores.csv").open("w", newline="") as f:
        writer = csv.writer(f, lineterminator="\n")
        writer.writerow(["task", "old_first", "new_first", "old_final", "new_final",
                         "new_attempts", "old_seconds", "new_seconds", "new_tests_passed", "reference_tests"])
        for n in names:
            trials = new[n]["attempts"]
            writer.writerow([n, *(int(passed(d[n], i)) for i in (0, -1) for d in (old, new)),
                             len(trials), round(duration(old[n]), 3), round(duration(new[n]), 3),
                             trials[-1]["tests"]["passed"], control[n]["tests"]])
    (ROOT / "summary.json").write_text(json.dumps(result, indent=2) + "\n")


if __name__ == "__main__":
    main()
