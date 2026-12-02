#!/usr/bin/env python3
"""Lint meeting minutes for executability (see assets/minutes-format-standard.md).

Usage:
    python minutes-lint.py <minutes.md>

Checks:
  1. The three required sections exist: 决策 / 待办 / 待确认.
  2. Every item under 待办 names a 责任人 and a 截止时间 (or an explicit
     待指派 / 待定 marker).
  3. No dangling discussion items in the 决策 section (再议 / 待定 / 下次讨论).

Exit code 0 = clean, 1 = problems found (printed to stdout), 2 = bad input.
"""

import re
import sys

SECTIONS = {"决策": ("决策", "已定", "结论"), "待办": ("待办", "行动项"), "待确认": ("待确认", "悬而未决")}
DANGLING = ("再议", "待定", "下次讨论", "后续讨论", "回头再议")
OWNER_TAKEN = re.compile(r"责任人|负责人|@|[\u4e00-\u9fff]{2,4}(?=负责|牵头|牵头跟进)")
OWNER_MISSING = re.compile(r"待指派|待定人|无责任人")
DUE_MISSING = re.compile(r"待定时间|待定|无截止")
DATE_RE = re.compile(r"\d{4}-\d{1,2}-\d{1,2}|\d{1,2}月\d{1,2}[日号]|周[一二三四五六日天]")

HEADING_RE = re.compile(r"^(#{1,6})\s*(.+?)\s*$")
ITEM_RE = re.compile(r"^\s*(?:[-*]|\d+[.、])\s+")


def split_sections(lines):
    """Map section title -> list of (line_no, text) item lines under it."""
    result, current = {}, None
    for no, line in enumerate(lines, 1):
        match = HEADING_RE.match(line)
        if match:
            current = match.group(2).strip()
            result.setdefault(current, [])
            continue
        if current is not None and ITEM_RE.match(line):
            result[current].append((no, line.strip()))
    return result


def locate(sections):
    """Find each required section by keyword. Returns {label: title or None}."""
    found = {}
    for label, keywords in SECTIONS.items():
        found[label] = next(
            (title for title in sections if any(k in title for k in keywords)), None)
    return found


def main(argv):
    if len(argv) != 2 or argv[1] in ("-h", "--help"):
        print(__doc__.strip())
        return 2 if len(argv) != 2 else 0
    try:
        with open(argv[1], "r", encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except OSError as exc:
        print("cannot read minutes: %s" % exc)
        return 2

    sections = split_sections(lines)
    found = locate(sections)
    problems = []

    for label, title in found.items():
        if title is None:
            problems.append("缺少「%s」小节" % label)
    if any(t is None for t in found.values()):
        for problem in problems:
            print("- %s" % problem)
        print("\n%d 个问题，未通过" % len(problems))
        return 1

    todo_title = found["待办"]
    for no, text in sections[todo_title]:
        has_owner = bool(OWNER_TAKEN.search(text)) or bool(OWNER_MISSING.search(text))
        has_due = bool(DATE_RE.search(text)) or bool(DUE_MISSING.search(text))
        if not has_owner:
            problems.append("待办第 %d 行：缺责任人（写具体人，或标「待指派」）：%s" % (no, text))
        if not has_due:
            problems.append("待办第 %d 行：缺截止时间（写具体日期，或标「待定时间」）：%s" % (no, text))

    decision_title = found["决策"]
    for no, text in sections[decision_title]:
        for word in DANGLING:
            if word in text:
                problems.append("决策第 %d 行：悬空讨论项（含「%s」），应移入待确认：%s" % (no, word, text))

    if problems:
        for problem in problems:
            print("- %s" % problem)
        print("\n%d 个问题，未通过" % len(problems))
        return 1
    print("三块结构齐全，待办均有责任人与截止时间，无悬空讨论项，通过")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
