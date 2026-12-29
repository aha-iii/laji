"""Path-specific recall and end-to-end recall latency on synthetic workspace sizes."""
import json
import statistics
import subprocess
import sys

probe = sys.argv[1] if len(sys.argv) > 1 else "vendor/mens0/target/debug/examples/recall_probe"
cases = []
for size in (100, 1000):
    entries = [f"src/module{i}/logic.rs uses configs/flag{i}.toml" for i in range(size)]
    queries = [f"src/module{i}/logic.rs" for i in (0, size // 2, size - 1)]
    queries += ["src/notpresent/logic.rs", "src/other.rs", "没有相关信息"]
    cases.append(dict(entries=entries, queries=queries))
out = subprocess.run([probe], input=json.dumps(cases), capture_output=True, text=True, check=True)
rows = [json.loads(row) for row in out.stdout.splitlines()]
report = {}
for i, case in enumerate(cases):
    size = len(case["entries"])
    results = [(hits, micros) for idx, _, hits, micros in rows if i == idx]
    assert len(results) == len(case["queries"])
    report[size] = dict(exact_lists=sum(hits == want for (hits, _), want in zip(
        results, [[0], [size // 2], [size - 1], [], [], []])),
        elapsed_us=[us for _, us in results],
        median_ms=statistics.median(us for _, us in results) / 1000,
        emitted=sum(len(hits) for hits, _ in results))
print(json.dumps(report, indent=2))
