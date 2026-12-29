"""Use the vendored mens0 fixture and its existing executable, offline."""
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

base = Path("vendor/mens0")
exe = base / "target/debug/examples/recall_bench"
cases = [json.loads(line) for line in (base / "eval/recall_zh.jsonl").read_text().splitlines() if line]
entries = list(dict.fromkeys(item for case in cases for item in case["entries"]))
questions = [q for case in cases for q in case["queries"]]
print(len(entries), "distinct entries,", len(questions), "queries", flush=True)
with TemporaryDirectory() as tmp:
    pool = Path(tmp) / "pool.jsonl"
    pool.write_text(json.dumps(dict(name="pooled", entries=entries, queries=questions),
                               ensure_ascii=False) + "\n")
    subprocess.run([exe], check=True)
    for k in ("3", "8"):
        subprocess.run([exe, "--cases", pool, "--k", k, "--top-k", k, "--verbose"], check=True)
