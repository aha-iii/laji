"""Reproduce the three lexical retrieval checks with the unmodified mens0 judge."""

import argparse
import json
from pathlib import Path
import re
import subprocess
import tempfile

control = json.loads(Path(__file__).with_name("recall-control.json").read_text())
other = control.pop("unrelated")
source = Path("vendor/mens0/eval/recall_zh.jsonl")
original = [json.loads(line) for line in source.read_text().splitlines() if line.strip()]
pool = list(dict.fromkeys(item for case in original for item in case["entries"]))
queries = [item for case in original for item in case["queries"]]
pooled = dict(name="pooled", entries=pool, queries=queries)
# rank_of uses substring containment. Empty text matches any returned document,
# so a hit here counts queries with an unwanted result.
negative = dict(name="unrelated", entries=pool, queries=[dict(q=q, expect="") for q in other])


def score(executable, case, k):
    with tempfile.TemporaryDirectory() as root:
        path = Path(root) / "cases.jsonl"
        path.write_text(json.dumps(case, ensure_ascii=False) + "\n")
        report = subprocess.check_output(
            [executable, "--cases", path, "--k", str(k), "--top-k", str(k), "--verbose"], text=True
        )
    count = len(case["queries"])
    # Only the first group uses the product defaults without a synthetic reranker.
    ranks = re.findall(r"rank=(\d+|miss)\s+q=", report)[:count]
    assert len(ranks) == count
    values = [None if r == "miss" else int(r) for r in ranks]
    return dict(queries=count, first=values.count(1), hits=sum(v is not None for v in values),
                mrr=round(sum(1 / n for n in values if n) / count, 4), ranks=values)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", nargs="?", default="vendor/mens0/target/debug/examples/recall_bench")
    args = parser.parse_args()
    result = {f"{case['name']}_k{k}": score(args.binary, case, k)
              for case, k in [(pooled, 3), (pooled, 8), (control, 3), (negative, 3)]}
    print(json.dumps(result, indent=2))
