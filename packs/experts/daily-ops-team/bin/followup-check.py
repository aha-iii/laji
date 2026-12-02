#!/usr/bin/env python3
"""Validate a structured follow-up list (see assets/ops-team-sop.md).

Usage:
    python followup-check.py <followups.json>

followups.json is a JSON array:

    [
      {"task": "发版本公告", "owner": "张三", "due": "2026-10-10", "status": "open"},
      {"task": "采购预算审批", "owner": "待指派", "due": "2026-10-12"}
    ]

Every item requires `task`, `owner` and `due` (YYYY-MM-DD). `status` is optional:
open (default) / done / blocked; blocked items should say what they are blocked on
in a `note` field. Unassigned owners (待指派/待定) are reported so the lead can
surface them to the user instead of shipping them silently.

Exit code 0 = clean, 1 = problems found (printed to stdout), 2 = bad input.
"""

import datetime
import json
import re
import sys

STATUSES = ("open", "done", "blocked")
UNASSIGNED = re.compile(r"待指派|待定人|待定责任|TBD", re.IGNORECASE)
DATE_FORMAT = "%Y-%m-%d"


def main(argv):
    if len(argv) != 2 or argv[1] in ("-h", "--help"):
        print(__doc__.strip())
        return 2 if len(argv) != 2 else 0
    try:
        with open(argv[1], "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        print("cannot read follow-ups: %s" % exc)
        return 2
    if not isinstance(data, list):
        print("follow-ups must be a JSON array")
        return 2

    problems, seen = [], {}
    for index, item in enumerate(data):
        label = "第 %d 项" % (index + 1)
        if not isinstance(item, dict):
            problems.append("%s：不是对象" % label)
            continue
        name = str(item.get("task", "")).strip()
        if not name:
            problems.append("%s：缺 `task`" % label)
        else:
            if name in seen:
                problems.append("%s：与第 %d 项重复（%s）" % (label, seen[name], name))
            seen[name] = index + 1

        owner = str(item.get("owner", "")).strip()
        if not owner:
            problems.append("%s（%s）：缺责任人（具体的人，或显式标「待指派」）" % (label, name))
        elif UNASSIGNED.search(owner):
            problems.append("%s（%s）：责任人未指派（%s），交付前需用户拍板" % (label, name, owner))

        due_raw = str(item.get("due", "")).strip()
        if not due_raw:
            problems.append("%s（%s）：缺截止时间" % (label, name))
        else:
            try:
                datetime.datetime.strptime(due_raw, DATE_FORMAT)
            except ValueError:
                problems.append("%s（%s）：截止时间「%s」不是 YYYY-MM-DD" % (label, name, due_raw))

        status = str(item.get("status", "open")).strip().lower()
        if status not in STATUSES:
            problems.append("%s（%s）：status「%s」无效，应为 open/done/blocked" % (label, name, status))
        elif status == "blocked" and not str(item.get("note", "")).strip():
            problems.append("%s（%s）：状态 blocked 但缺 `note`（卡在哪、需要谁解）" % (label, name))

    if problems:
        for problem in problems:
            print("- %s" % problem)
        print("\n%d 个问题，未通过" % len(problems))
        return 1
    print("%d 条跟进项三要素齐全，通过" % len(data))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
