"""Score exact expected entries, intrusions from named distractors, and no-hit questions."""
import argparse
import json
from pathlib import Path
import statistics
import subprocess

HERE = Path(__file__).resolve().parent


def run(probe, path):
    cases = json.loads(path.read_text())
    inputs = [dict(entries=c["entries"], queries=[q[0] for q in c["checks"]]) for c in cases]
    proc = subprocess.run([probe], input=json.dumps(inputs, ensure_ascii=False), capture_output=True,
                          text=True, check=True)
    outputs = {}
    times = []
    for line in proc.stdout.splitlines():
        i, j, hits, micros = json.loads(line)
        assert (i, j) not in outputs
        outputs[i, j] = hits
        times.append(micros)
    results = {}
    for i, case in enumerate(cases):
        rows = []
        for j, check in enumerate(case["checks"]):
            hits = outputs[i, j]
            if len(check) == 1:
                row = dict(q=check[0], hits=hits, false_alarm=bool(hits))
            else:
                q, want, avoid = check
                assert 0 <= want < len(case["entries"]) and want not in avoid
                rank = hits.index(want) + 1 if want in hits else None
                row = dict(q=q, hits=hits, rank=rank, contrast=bool(avoid), distractors=sorted(set(hits) & set(avoid)))
            rows.append(row)
        results[case["name"]] = rows
    rows = sum(results.values(), [])
    related = [r for r in rows if "rank" in r]
    controls = [r for r in related if r["contrast"]]
    metrics = dict(related=len(related), first=sum(r["rank"] == 1 for r in related),
                   top3=sum(0 < (r["rank"] or 0) <= 3 for r in related),
                   contrast=len(controls), wrong_context=sum(bool(r["distractors"]) for r in controls),
                   unrelated=len(rows) - len(related), false_alarms=sum(r.get("false_alarm", False) for r in rows))
    return dict(metrics=metrics, results=results, median_recall_us=statistics.median(times))


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("probe", nargs="?", default="vendor/mens0/target/debug/examples/recall_probe")
    parser.add_argument("--cases", type=Path, default=HERE / "pairs.json")
    args = parser.parse_args()
    print(json.dumps(run(args.probe, args.cases), indent=2, ensure_ascii=False))
