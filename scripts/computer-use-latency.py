"""Read-only desktop replay timings. Never print prompts, URLs or screen contents."""
import argparse
import json
import sqlite3
import statistics
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("run", nargs="?", help="Run id (default: latest computer_use run)")
parser.add_argument("--db", type=Path, default=Path.home()/".local/share/laji/state.db")
args = parser.parse_args()
db = sqlite3.connect(args.db.resolve().as_uri()+"?mode=ro", uri=True)
run = args.run
if not run:
    for (candidate,) in db.execute("SELECT run_id FROM runs ORDER BY updated_at_ms DESC"):
        if db.execute("""SELECT 1 FROM run_events WHERE run_id=?
            AND json_extract(payload_json,'$.type')='tool_started'
            AND json_extract(payload_json,'$.tool') IN ('builtin__computer_use','builtin:computer_use') LIMIT 1""",
                      (candidate,)).fetchone():
            run = candidate
            break
pending = {}
rows = []
start = end = previous = None
for ts, raw in db.execute("""SELECT timestamp_ms,payload_json FROM run_events
                           WHERE run_id=? ORDER BY event_seq""", (run,)):
    event = json.loads(raw)
    if start is None:
        start = previous = ts
    end = ts
    key = event.get("call_id")
    if event["type"] == "tool_started" and event["tool"] in ("builtin__computer_use","builtin:computer_use"):
        a = event["args"]
        if isinstance(a, str):
            try:
                a = json.loads(a)
            except ValueError:
                a = {}
        action = a.get("action") or a.get("op") or "?"
        if action == "key" and a.get("key") in ("cmd+l","enter","return","pagedown"):
            action = a["key"]
        pending[key] = (ts, max(0, ts-previous), action)
    elif event["type"] == "tool_finished" and key in pending:
        t, gap, action = pending.pop(key)
        rows.append((t-start, gap, event.get("ms", ts-t), action, event.get("ok")))
        previous = ts
if not rows:
    raise SystemExit("No completed desktop calls")
print(run, "elapsed_ms", end-start, "calls", len(rows), "sum_tool_ms", sum(r[2] for r in rows))
print("first_ms", rows[0][0], "median_gap_ms", statistics.median(r[1] for r in rows[1:]) if len(rows)>1 else "-")
print("start_ms gap_ms tool_ms action ok")
for row in rows:
    print(*row)
