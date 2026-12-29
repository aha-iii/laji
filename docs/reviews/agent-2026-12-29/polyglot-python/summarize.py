"""Build results.json from a run, or regenerate the CSV and summary offline."""

import csv
import json
import math
import statistics
from collections import Counter
from pathlib import Path

BASE = Path(__file__).resolve().parent
DIRS = {"laji": "laji", "pi": "pi-results"}


def load(name):
    return json.loads((BASE / name).read_text())


def save(name, obj):
    (BASE / name).write_text(json.dumps(obj, indent=2, ensure_ascii=False) + "\n")


def sign_test(left, right):
    # Two-sided exact McNemar test, conditioning on discordant pairs.
    n = left + right
    tail = sum(math.comb(n, k) for k in range(min(left, right) + 1))
    return round(min(1, 2 * tail / (2**n)), 5)


def describe(values):
    values = [x for x in values if x is not None]
    if not values:
        return {"n": 0}
    return {
        "n": len(values),
        "total": round(sum(values), 3),
        "median": round(statistics.median(values), 3),
        "p95": sorted(values)[math.ceil(0.95 * len(values)) - 1],
    }


def row_for(agent, record, control):
    attempts = record["attempts"]
    first, last = attempts[0], attempts[-1]
    assert len(attempts) in (1, 2)
    assert not first["tests"]["ok"] or len(attempts) == 1
    for a in attempts:
        if a["tests"]["ok"]:
            assert a["tests"]["passed"] == control["tests"]

    def total(field):
        values = [a[field] for a in attempts]
        return None if None in values else round(sum(values), 3)

    return {
        "agent": agent,
        "task": record["name"],
        "tests": control["tests"],
        "first_pass": int(first["tests"]["ok"]),
        "final_pass": int(last["tests"]["ok"]),
        "first_tests_passed": first["tests"]["passed"],
        "final_tests_passed": last["tests"]["passed"],
        "attempts": len(attempts),
        "first_seconds": first["seconds"],
        "seconds": total("seconds"),
        "input_tokens": total("input_tokens"),
        "output_tokens": total("output_tokens"),
        "calls_logged": sum(len(a["tools"]) for a in attempts),
        "first_tool": next(iter(first["tools"]), ""),
        "final_rc": last["rc"],
        "final_sha256": last["sha256"],
    }


def summarize(data, controls):
    names = sorted(controls)
    table = {}
    summary = {}
    for agent in DIRS:
        read = "read_file" if agent == "laji" else "read"
        rows = table[agent] = {n: row_for(agent, data[agent][n], controls[n]) for n in names}
        first = sum(r["first_pass"] for r in rows.values())
        last = sum(r["final_pass"] for r in rows.values())
        attempts = [a for n in names for a in data[agent][n]["attempts"]]
        first_tools = [data[agent][n]["attempts"][0]["tools"] for n in names]
        metrics = {
            k: describe([r[k] for r in rows.values()])
            for k in ["first_seconds", "seconds", "input_tokens", "output_tokens", "calls_logged"]
        }
        summary[agent] = dict(
            n=len(names),
            first=first,
            final=last,
            recovered=last - first,
            attempts=len(attempts),
            retried=len(attempts) - len(names),
            first_read=sum(read in names_ for names_ in first_tools),
            first_tool=dict(Counter(r["first_tool"] for r in rows.values())),
            tool_calls=dict(Counter(t for a in attempts for t in a["tools"])),
            nonzero=[
                (n, i + 1, a["rc"])
                for n in names
                for i, a in enumerate(data[agent][n]["attempts"])
                if a["rc"]
            ],
            errors=[n for n in names if any(a["errors"] for a in data[agent][n]["attempts"])],
            failed=[n for n in names if not rows[n]["final_pass"]],
            **metrics,
        )
    for k in ("first_pass", "final_pass"):
        pairs = {s: [] for s in ("both", "laji", "pi", "neither")}
        for n in names:
            left, right = (table[a][n][k] for a in DIRS)
            pairs[["neither", "laji", "pi", "both"][left + 2 * right]].append(n)
        pairs["exact_p"] = sign_test(len(pairs["laji"]), len(pairs["pi"]))
        summary[k] = pairs
    complete = [
        n
        for n in names
        if all(
            table[a][n]["input_tokens"] is not None
            and not table[a][n]["final_rc"]
            and not any(x["errors"] for x in data[a][n]["attempts"])
            for a in DIRS
        )
    ]
    summary["complete_pairs"] = {
        a: {
            k: describe([table[a][n][k] for n in complete])
            for k in ("seconds", "input_tokens", "output_tokens", "calls_logged")
        }
        for a in DIRS
    }
    summary["laji_faster"] = sum(table["laji"][n]["seconds"] < table["pi"][n]["seconds"] for n in names)
    return summary, [table[a][n] for n in names for a in DIRS]


if __name__ == "__main__":
    controls = load("control.json")
    assert len(controls) == 34 and sum(c["tests"] for c in controls.values()) == 584
    assert all(c["reference"] and not c["starter"] for c in controls.values())
    if (BASE / "laji").is_dir():
        data = {
            a: {n: load(f"{folder}/{n}/result.json") for n in controls} for a, folder in DIRS.items()
        }
        save("results.json", data)
    else:
        data = load("results.json")
    replay = load("replay.json")
    for a in DIRS:
        assert set(data[a]) == set(replay[a]) == set(controls)
        for n, record in data[a].items():
            assert record["name"] == n and record["model"] == "deepseek-v4.1-flash"
            assert len(replay[a][n]) == len(record["attempts"])
            for check, original in zip(replay[a][n], record["attempts"]):
                assert check["match"] == (check["tests"] == original["tests"])
    summary, rows = summarize(data, controls)
    save("summary.json", summary)
    with (BASE / "scores.csv").open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=rows[0].keys(), lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)
    for a in DIRS:
        print(a, summary[a]["first"], summary[a]["final"], summary[a]["failed"])
