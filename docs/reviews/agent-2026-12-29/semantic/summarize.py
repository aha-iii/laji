"""Recompute scores from sanitized measurements, without network or model access."""
from pathlib import Path
from math import comb
import sys
import csv
import json

D = Path(__file__).resolve().parent
sys.path.insert(0, str(D.parent / "followup"))
from summarize import aggregate, cache_stats, complete, duration, load, passed

control = load(D.parent / "polyglot-python" / "control.json")
previous = load(D.parent / "followup" / "results.json")


def compare(before, after, table):
    names = sorted(after)
    assert sorted(before) == names
    result = {}
    for label, i in [("first", 0), ("final", -1)]:
        a, b = ({n for n in names if passed(data[n], i)} for data in (before, after))
        result[label] = dict(before=len(a), after=len(b), gained=sorted(b-a), lost=sorted(a-b))
    valid = [n for n in names if complete(before[n]) and complete(after[n])]
    result["complete_pairs"] = dict(
        count=len(valid), excluded=sorted(set(names) - set(valid)),
        passed_before=sum(passed(before[n]) for n in valid),
        passed_after=sum(passed(after[n]) for n in valid),
        before=aggregate(before, valid), after=aggregate(after, valid))
    gains, losses = (len(result["final"][k]) for k in ("gained", "lost"))
    count = gains + losses
    tail = sum(comb(count, i) for i in range(min(gains, losses) + 1))
    result["exact_two_sided_mcnemar"] = min(1, 2 * tail / 2**count)
    for label, cases in [("before", before), ("after", after)]:
        attempts = [a for n in names for a in cases[n]["attempts"]]
        for n in names:
            for a in cases[n]["attempts"]:
                if a["tests"]["ok"]:
                    assert a["tests"]["passed"] == control[n]["tests"]
        paired = [a for n in valid for a in cases[n]["attempts"]]
        result["complete_pairs"][label]["cache"] = cache_stats(paired)
        result[label] = dict(cache=cache_stats(attempts),
                             nonzero=[n for n in names if any(a["rc"] for a in cases[n]["attempts"])],
                             passed_cases=sum(cases[n]["attempts"][-1]["tests"]["passed"] for n in names),
                             tests=sum(control[n]["tests"] for n in names),
                             seconds=round(sum(duration(cases[n]) for n in names), 3))
    with (D / table).open("w", newline="") as fh:
        w = csv.writer(fh, lineterminator="\n")
        w.writerow(["name", "old_first", "new_first", "old_final", "new_final",
                    "old_cases", "new_cases", "reference_cases", "old_seconds", "new_seconds",
                    "old_exit", "new_exit"])
        for n in names:
            a, b = before[n], after[n]
            w.writerow([n, *(int(passed(d, i)) for i in (0, -1) for d in (a,b)),
                        *(d["attempts"][-1]["tests"]["passed"] for d in (a,b)),
                        control[n]["tests"], round(duration(a), 3), round(duration(b), 3),
                        *(d["attempts"][-1]["rc"] for d in (a,b))])
    return result


if __name__ == "__main__":
    assert __debug__
    current = load(D / "results.json")
    assert current.keys() == previous.keys() == control.keys()
    assert all(c["model"] == previous[n]["model"] for n, c in current.items())
    report = dict(full=compare(previous, current, "scores.csv"))
    if (D / "logs.json").exists():
        logs = load(D / "logs.json")
        assert len(logs) == 13
        assert all(set(c) == {"old", "new"} for c in logs.values())
        assert all(0 < a["log_chars"] <= 800 for c in logs.values() for a in c.values())
        for name, pair in logs.items():
            assert all(a["source"] == previous[name]["attempts"][0]["sha256"] for a in pair.values())
        arms = [{n: {"attempts": [c[arm]]} for n,c in logs.items()} for arm in ("old","new")]
        report["logs"] = compare(*arms, "log-scores.csv")
    if (D / "forth.json").exists():
        forth = load(D / "forth.json")
        assert set(forth) == {"head", "new"}
        assert all(a["source"] == current["forth"]["attempts"][0]["sha256"] for a in forth.values())
        report["forth"] = {k: dict(rc=a["rc"], passed=a["tests"]["passed"], log_chars=a["log_chars"])
                           for k, a in forth.items()}
    (D / "summary.json").write_text(json.dumps(report, indent=2)+"\n")
