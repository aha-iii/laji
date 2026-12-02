#!/usr/bin/env python3
"""Lint the structure of a formal document (notice / report / briefing / email draft).

Usage:
    python doc-outline-check.py <document.md>

Checks (see assets/business-writing-conventions.md for the writing conventions):
  1. A conclusion section (结论/摘要/概述/要点) appears before any other section.
  2. An evidence section (依据/背景/详情/进展/数据) exists.
  3. An action section (行动/待办/下一步/请求/安排) exists.
  4. No vague hedging phrases (尽量/大概/差不多/...) anywhere.

Exit code 0 = clean, 1 = problems found (printed to stdout), 2 = bad input.
"""

import re
import sys

CONCLUSION = ("结论", "摘要", "概述", "要点")
EVIDENCE = ("依据", "背景", "详情", "进展", "数据", "分析")
ACTION = ("行动", "待办", "下一步", "请求", "安排")

HEDGES = (
    "尽量", "大概", "差不多", "可能吧", "应该没事", "回头再说",
    "看着办", "再说吧", "兴许", "貌似", "差不多得了",
)

HEADING_RE = re.compile(r"^(#{1,6})\s*(.+?)\s*$")


def find_section(lines, keywords):
    """Return (line_no, title) of the first heading containing any keyword, else None."""
    for no, line in enumerate(lines, 1):
        match = HEADING_RE.match(line)
        if not match:
            continue
        title = match.group(2)
        for keyword in keywords:
            if keyword in title:
                return no, title
    return None


def main(argv):
    if len(argv) != 2 or argv[1] in ("-h", "--help"):
        print(__doc__.strip())
        return 2 if len(argv) != 2 else 0
    try:
        with open(argv[1], "r", encoding="utf-8") as handle:
            lines = handle.read().splitlines()
    except OSError as exc:
        print("cannot read document: %s" % exc)
        return 2

    problems = []

    conclusion = find_section(lines, CONCLUSION)
    if conclusion is None:
        problems.append("缺少结论段：没有标题含（%s）的小节" % "/".join(CONCLUSION))
    else:
        evidence = find_section(lines, EVIDENCE)
        action = find_section(lines, ACTION)
        for label, found in (("依据段", evidence), ("行动项段", action)):
            if found is None:
                problems.append("缺少%s：没有标题含（%s）的小节" % (
                    label, "/".join(EVIDENCE if label == "依据段" else ACTION)))
            elif found[0] < conclusion[0]:
                problems.append("%s（第 %d 行「%s」）出现在结论段（第 %d 行）之前，应结论先行" % (
                    label, found[0], found[1], conclusion[0]))

    for no, line in enumerate(lines, 1):
        if HEADING_RE.match(line):
            continue
        for word in HEDGES:
            if word in line:
                problems.append("第 %d 行：模糊措辞「%s」——替换为确定表述或标注不确定性" % (no, word))

    if problems:
        for problem in problems:
            print("- %s" % problem)
        print("\n%d 个问题，未通过" % len(problems))
        return 1
    print("结构完整、无模糊措辞，通过（结论段：第 %d 行「%s」）" % (conclusion[0], conclusion[1]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
