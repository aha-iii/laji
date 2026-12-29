"""Use the previous judge unchanged, including the same pooled entries."""
from pathlib import Path
import sys
import json
import argparse
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "followup"))
from recall_check import score, control, negative, pooled

here = Path(__file__).resolve().parent
extra = json.loads((here / "recall-extra.json").read_text())
unrelated = dict(name="extra_negative", entries=extra["entries"],
                 queries=[dict(q=q, expect="") for q in extra.pop("unrelated")])
transfer = json.loads((here / "recall-transfer.json").read_text())
transfer["entries"] = list(dict.fromkeys(pooled["entries"] + control["entries"] + extra["entries"]))
transfer_negative = dict(name="transfer_negative", entries=transfer["entries"],
                         queries=[dict(q=q, expect="") for q in transfer.pop("unrelated")])
assert all(any(q["expect"] in entry for entry in transfer["entries"]) for q in transfer["queries"])
parser = argparse.ArgumentParser()
parser.add_argument("binary", nargs="?", default="vendor/mens0/target/debug/examples/recall_bench")
args = parser.parse_args()
cases = (pooled, control, negative, extra, unrelated, transfer, transfer_negative)
print(json.dumps({case["name"]: score(args.binary, case, 3) for case in cases}, indent=2))
