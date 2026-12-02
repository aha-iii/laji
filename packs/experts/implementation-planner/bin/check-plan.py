#!/usr/bin/env python3
"""Validate an implementation plan document against the planner gate.

Usage:
    python check-plan.py <plan.md>          # validate a plan file
    cat plan.md | python check-plan.py      # or read from stdin
    python check-plan.py --help             # show this help

What it checks (mirrors the planner persona's required output sections):
  1. Required top-level sections: 范围 (scope), 步骤 (steps), 依赖 (dependencies),
     风险 (risks).
  2. Steps are numbered (S1, S2, ... or 1., 2., ...) with no gaps.
  3. Every step block declares an acceptance point (a line containing
     验收 / acceptance).
  4. The scope section states what is NOT done (不做 / 边界).

Exit code 0 = plan passes, 1 = problems found (printed to stdout), 2 = bad input.
"""

import re
import sys

REQUIRED_SECTIONS = ("范围", "步骤", "依赖", "风险")
BOUNDARY_MARKERS = ("不做", "边界", "not do", "out of scope")
STEP_HEADING = re.compile(
    r"^#{3,4}\s+(?:S(\d+)[\s.:：、-]|\d+[.、][\s])", re.IGNORECASE
)
ACCEPT_MARKERS = ("验收", "acceptance")


def split_sections(text):
    """Split markdown text into (heading, level, body) sections in order.

    Fenced code blocks (``` / `````) are ignored so template examples inside
    a plan do not register as headings or step bodies.
    """
    sections = []
    heading = None
    level = 0
    body_lines = []
    fence = None
    for line in text.splitlines():
        stripped = line.lstrip()
        fence_match = re.match(r"^(`{3,}|~{3,})", stripped)
        if fence_match:
            marker = fence_match.group(1)
            if fence is None:
                fence = marker[0] * 3
            elif marker[0] == fence[0]:
                fence = None
        if fence is not None:
            if heading is not None:
                body_lines.append(line)
            continue
        match = re.match(r"^(#{1,6})\s", line)
        if match:
            if heading is not None:
                sections.append((heading, level, "\n".join(body_lines)))
            heading = line
            level = len(match.group(1))
            body_lines = []
        elif heading is not None:
            body_lines.append(line)
    if heading is not None:
        sections.append((heading, level, "\n".join(body_lines)))
    return sections


def main(argv):
    if "--help" in argv or "-h" in argv:
        print(__doc__.strip())
        return 0
    if len(argv) > 2:
        print("usage: check-plan.py <plan.md>   (or pipe the plan via stdin)")
        return 2
    if len(argv) == 2:
        try:
            with open(argv[1], "r", encoding="utf-8") as handle:
                text = handle.read()
        except OSError as exc:
            print("cannot read plan: %s" % exc)
            return 2
    else:
        text = sys.stdin.read()
    if not text.strip():
        print("plan is empty")
        return 2

    sections = split_sections(text)
    problems = []

    # 1. required top-level sections
    found = {}
    for heading, _level, body in sections:
        for key in REQUIRED_SECTIONS:
            if key in heading and key not in found:
                found[key] = body
    for key in REQUIRED_SECTIONS:
        if key not in found:
            problems.append("缺少必备小节：%s" % key)

    # 2/3. numbered steps + acceptance points (only inside the 步骤 section)
    if "步骤" in found:
        steps = []  # (label, body)
        in_steps = False
        for heading, level, body in sections:
            if level <= 2:
                in_steps = "步骤" in heading
                continue
            if not in_steps:
                continue
            match = STEP_HEADING.match(heading)
            if match:
                steps.append((heading.lstrip("#").strip(), body))
        if not steps:
            problems.append("「步骤」小节下没有找到编号步骤（需要 ### S1 <名> 或 ### 1. <名> 形式）")
        numbers = []
        for label, body in steps:
            m = STEP_HEADING.match("### " + label)
            if m:
                numbers.append(int(m.group(1)))
            if not any(marker in body for marker in ACCEPT_MARKERS):
                problems.append("步骤「%s」缺少验收点（应包含「验收点：」及可判定的验收方式）" % label)
        if numbers and numbers != sorted(numbers):
            problems.append("步骤编号乱序：%s" % numbers)
        if numbers and sorted(set(numbers)) != list(range(min(numbers), max(numbers) + 1)):
            problems.append("步骤编号有跳号或重复：%s" % numbers)

    # 4. boundary statement inside the scope section
    scope_body = found.get("范围", "")
    if scope_body and not any(marker in scope_body for marker in BOUNDARY_MARKERS):
        problems.append("「范围」小节没有写不做的事（应包含「不做：」清单，划定范围边界）")

    if problems:
        print("plan: %d problem(s)" % len(problems))
        for problem in problems:
            print("  - %s" % problem)
        return 1
    print("plan ok")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
