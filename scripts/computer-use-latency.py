"""Read-only desktop replay timings. Never print prompts, URLs or screen contents."""
import argparse
import json
import sqlite3
import statistics
import math
import os
import re
from collections import Counter, defaultdict
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("run", nargs="?", help="Run id (default: latest computer_use run)")
root = Path(os.environ["LOCALAPPDATA"]) if os.name == "nt" else Path.home()/".local/share"
parser.add_argument("--db", type=Path, default=Path(os.getenv("LAJI_DATA_DIR", root/"laji"))/"state.db")
parser.add_argument("--recent", type=int, help="Aggregate the last N runs with desktop goal calls")
parser.add_argument("--direct-model", action="append", default=[], help="Model ID independently verified as direct for this sample window")
parser.add_argument("--since-ms", type=int, default=0, help="Exclude calls started before this epoch in ms")
args = parser.parse_args()
db = sqlite3.connect(args.db.resolve().as_uri()+"?mode=ro", uri=True)

def record_metrics(stats, output, intervals):
    try:
        data = json.loads(output) if isinstance(output, str) else output
    except ValueError:
        data = None
    if not isinstance(data, dict):
        return None
    acknowledgment = data.get("first_action_ack_ms")
    if type(acknowledgment) is int and acknowledgment >= 0:
        stats["first_action_ack_ms"].append(acknowledgment)
    driver = data.get("driver_ms")
    if isinstance(driver, dict):
        for phase in ("frame", "frame_stream", "frame_fallback", "focus", "open", "probe",
                      "fill", "type", "click", "key", "other"):
            values = driver.get(phase)
            if isinstance(values, list):
                valid = [v for v in values if type(v) is int and v >= 0]
                if valid:
                    stats[f"driver/{phase}_ms"].extend(valid)
    planners = {}
    samples = data.get("samples")
    if not isinstance(samples, list):
        samples = []
    for sample in samples:
        if not isinstance(sample, dict):
            continue
        role = sample.get("role")
        bucket = sample.get("bucket")
        if role not in ("planner", "judge", "review") or bucket not in ("non_reasoning","reasoning","unknown","cached"):
            continue
        model = sample.get("model")
        if not isinstance(model, str) or not re.fullmatch(r"[A-Za-z0-9_.:/-]{1,100}", model):
            model = "unidentified"
        if bucket == "non_reasoning" and model in args.direct_model:
            bucket = "direct_non_reasoning"
        group = f"{bucket}/{model}"
        if role in ("planner", "review") and isinstance(sample.get("round"), int):
            planners[sample["round"]] = group
        for metric in ("ttft_ms", "reasoning_tokens"):
            value = sample.get(metric)
            if type(value) is int and value >= 0:
                stats[f"{group}/{role}/{metric}"].append(value)
    for current, metric, elapsed in intervals:
        group = planners.get(current, "no_planner_sample")
        stats[f"{group}/{metric}"].append(elapsed)
    return data.get("desktop_status")


def aggregate(limit):
    # Progress is emitted before native dispatch. Never call it click latency.
    stats = defaultdict(list)
    outcomes = Counter()
    count = 0
    for (candidate,) in db.execute("SELECT run_id FROM runs ORDER BY updated_at_ms DESC"):
        active = {}
        matched = False
        desktop_calls = set()
        first_goal = last_desktop_end = None
        following_calls = 0
        for ts, raw in db.execute("""
                SELECT timestamp_ms,payload_json FROM run_events WHERE run_id=?
                AND json_extract(payload_json,'$.type') IN ('tool_started','tool_progress','tool_finished')
                ORDER BY event_seq""", (candidate,)):
            e = json.loads(raw)
            key = e.get("call_id")
            if e["type"] == "tool_started":
                if ts < args.since_ms or e.get("tool") not in ("builtin__computer_use","builtin:computer_use"):
                    continue
                desktop_calls.add(key)
                a = e.get("args", {})
                if isinstance(a, str):
                    try:
                        a = json.loads(a)
                    except ValueError:
                        continue
                if not (isinstance(a, dict) and a.get("op", "run") == "run"
                        and isinstance(a.get("goal"), str) and a["goal"].strip()):
                    if matched:
                        following_calls += 1
                    continue
                if first_goal is None:
                    first_goal = ts
                active[key] = (ts, None, None, [])
                matched = True
            elif e["type"] == "tool_finished" and key in desktop_calls:
                last_desktop_end = ts
                desktop_calls.remove(key)
            if key in active:
                start, previous, last_round, intervals = active[key]
                if e["type"] == "tool_progress":
                    current = e.get("done") or 0
                    if e.get("phase") != "desktop" or current <= 0:
                        continue
                    if previous is None or current >= last_round:
                        metric = "first_progress" if previous is None else (
                            "same_round" if last_round == current else "next_round")
                        elapsed = ts - (start if previous is None else previous)
                        stats[metric].append(elapsed)
                        intervals.append((current,metric,elapsed))
                    active[key] = (start, ts, current, intervals)
                elif e["type"] == "tool_finished":
                    active.pop(key)
                    stats["tool_run"].append(e.get("ms",ts-start))
                    status = record_metrics(stats, e.get("output"), intervals)
                    allowed = ("completed","needs_input","blocked","budget_exhausted","paused","stopped","failed")
                    outcomes[status if status in allowed else "unclassified"] += 1
        if matched:
            # Includes model gaps between calls, excludes the final chat reply.
            if last_desktop_end is not None and last_desktop_end >= first_goal and not desktop_calls:
                stats["desktop_span_ms"].append(last_desktop_end - first_goal)
            stats["non_goal_calls_after_goal"].append(following_calls)
            count += 1
            outcomes["unfinished"] += len(active)
            if count >= limit:
                break
    print("runs",count,"outcomes",dict(outcomes))
    print("metric n p50 p95 max (ms except reasoning_tokens and non_goal_calls_after_goal)")
    for name, samples in sorted(stats.items()):
        samples.sort()
        print(name, len(samples), statistics.median(samples),
              samples[math.ceil(len(samples)*.95)-1], samples[-1])


if args.recent is not None:
    if args.run or args.recent < 1:
        parser.error("--recent requires a positive number and no run id")
    aggregate(args.recent)
    raise SystemExit(0)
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
