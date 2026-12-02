#!/usr/bin/env python3
"""Pack a task list into daily time blocks, honoring capacity, buffer and deadlines.

Usage:
    python day-plan-pack.py <tasks.json> [--capacity 480] [--buffer 0.2] [--start 09:00]

tasks.json is a JSON array:

    [
      {"name": "写周报", "minutes": 60, "priority": "high", "due": "2026-10-05"},
      {"name": "读文档", "minutes": 90, "priority": "low"}
    ]

priority: high / med / low (default med). due is optional (YYYY-MM-DD).
Tasks are ordered by priority, then by due date, then packed into days without
splitting. Each day's net capacity is `capacity * (1 - buffer)`; blocks start at
`--start`. Warnings are printed for tasks that land after their due date or do
not fit at all.

Exit code 0 = schedule produced (warnings possible), 1 = some task could not be
scheduled before its deadline or at all, 2 = bad input.
"""

import argparse
import datetime
import json
import sys

PRIORITY_ORDER = {"high": 0, "med": 1, "low": 2}


def parse_args(argv):
    parser = argparse.ArgumentParser(add_help=True, description="Pack tasks into daily time blocks.")
    parser.add_argument("tasks", help="path to tasks.json (JSON array)")
    parser.add_argument("--capacity", type=int, default=480, help="work minutes per day (default 480)")
    parser.add_argument("--buffer", type=float, default=0.2, help="buffer fraction, default 0.2 (>=20%% required)")
    parser.add_argument("--start", default="09:00", help="workday start, HH:MM (default 09:00)")
    return parser.parse_args(argv)


def load_tasks(path):
    with open(path, "r", encoding="utf-8") as handle:
        data = json.load(handle)
    if not isinstance(data, list):
        raise ValueError("tasks must be a JSON array")
    tasks = []
    for index, item in enumerate(data):
        if not isinstance(item, dict) or "name" not in item or "minutes" not in item:
            raise ValueError("task #%d needs `name` and `minutes`" % index)
        minutes = int(item["minutes"])
        if minutes <= 0:
            raise ValueError("task #%d: minutes must be positive" % index)
        priority = str(item.get("priority", "med")).lower()
        if priority not in PRIORITY_ORDER:
            raise ValueError("task #%d: priority must be high/med/low" % index)
        due = item.get("due")
        due_date = datetime.date.fromisoformat(due) if due else None
        if due and due_date is None:
            raise ValueError("task #%d: due must be YYYY-MM-DD" % index)
        tasks.append({"name": str(item["name"]), "minutes": minutes,
                      "priority": priority, "due": due_date})
    return tasks


def fmt_clock(start, offset_minutes):
    total = start.hour * 60 + start.minute + offset_minutes
    return "%02d:%02d" % (total // 60 % 24, total % 60)


def main(argv):
    args = parse_args(argv[1:])
    try:
        tasks = load_tasks(args.tasks)
    except (OSError, ValueError) as exc:
        print("cannot load tasks: %s" % exc)
        return 2
    if not tasks:
        print("no tasks to schedule")
        return 2
    if not 0 <= args.buffer < 0.9:
        print("invalid --buffer: must be in [0, 0.9)")
        return 2

    net_capacity = int(args.capacity * (1 - args.buffer))
    start = datetime.datetime.strptime(args.start, "%H:%M")
    ordered = sorted(tasks, key=lambda t: (PRIORITY_ORDER[t["priority"]],
                                           t["due"] or datetime.date.max))
    single_day_only = net_capacity < max(t["minutes"] for t in ordered)
    if single_day_only:
        print("警告：最大任务 %d 分钟超过单日净容量 %d 分钟，将按整块独占安排" % (
            max(t["minutes"] for t in ordered), net_capacity))

    day_num, used, warnings = 1, 0, []
    blocks = []
    for task in ordered:
        if used + task["minutes"] > net_capacity and used > 0:
            day_num += 1
            used = 0
        blocks.append((day_num, used, task))
        used += task["minutes"]

    print("# 日程表草案\n")
    print("容量 %d 分钟/日，缓冲 %.0f%%，净容量 %d 分钟，起始 %s\n" % (
        args.capacity, args.buffer * 100, net_capacity, args.start))
    current_day = None
    for day, offset, task in blocks:
        if day != current_day:
            if current_day is not None:
                print("")
            current_day = day
            print("## 第 %d 天\n" % day)
            print("| 时段 | 事项 | 优先级 | 截止 |")
            print("|---|---|---|---|")
        begin = fmt_clock(start, offset)
        end = fmt_clock(start, offset + task["minutes"])
        due = task["due"].isoformat() if task["due"] else "无"
        print("| %s-%s | %s | %s | %s |" % (begin, end, task["name"], task["priority"], due))
    print("")

    failed = False
    for day, _, task in blocks:
        if task["due"] is not None:
            scheduled = day  # day 1 == today
            due_day = (task["due"] - datetime.date.today()).days + 1
            if scheduled > due_day:
                warnings.append("超截止：「%s」排在第 %d 天，但截止 %s" % (
                    task["name"], day, task["due"].isoformat()))
                failed = True
    if net_capacity < max(t["minutes"] for t in tasks):
        warnings.append("存在超过单日净容量的整块任务，请拆分或跨天安排")
        failed = True

    if warnings:
        print("## 警告\n")
        for warning in warnings:
            print("- %s" % warning)
        print("")
        print("%d 项存在超载风险，请砍掉／委托／顺延后再排" % len(warnings))
        return 1
    print("全部任务已排入且不超截止。")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
