#!/usr/bin/env python3
"""Lint a PRD (Product Requirements Document) for the sections a gate requires.

usage:
    python prd-lint.py <prd.md> [-] [--json]

Checks that the document declares the mandatory sections and that the acceptance
criteria are actually judgeable:

  * required sections: 目标与指标 / 用户故事 / 验收标准 / 边界与不做
  * acceptance criteria: at least one 给定…当…则… (or Given/When/Then) line,
    and no vague phrasing such as "流畅" / "友好" standing in as a criterion

Reads a markdown file, or stdin when the path is `-`.

Exit codes: 0 = pass, 1 = problems found (printed to stdout), 2 = bad input.
"""

import argparse
import re
import sys

REQUIRED_SECTIONS = (
    ("目标与指标", ("目标",)),
    ("用户故事", ("用户故事",)),
    ("验收标准", ("验收标准",)),
    ("边界与不做", ("边界", "明确不做", "非目标")),
)

VAGUE_WORDS = ("流畅", "友好", "方便", "美观", "尽量", "尽可能", "快速", "尽快")

HEADING_RE = re.compile(r"^(#{1,6})\s*(.+?)\s*$")


def parse_headings(text):
    """Return [(level, title, line_index)] for markdown headings."""
    headings = []
    for index, line in enumerate(text.splitlines()):
        match = HEADING_RE.match(line)
        if match:
            headings.append((len(match.group(1)), match.group(2), index))
    return headings


def section_body(lines, headings, index):
    """Lines of the heading at `index`, up to the next heading of same-or-higher level."""
    level, _title, start = headings[index]
    end = len(lines)
    for depth, _t, pos in headings[index + 1:]:
        if depth <= level:
            end = pos
            break
    return lines[start + 1:end]


def is_judgeable(line):
    lowered = line.lower()
    if re.search(r"\bgiven\b", lowered) and re.search(r"\b(when|then)\b", lowered):
        return True
    has_given = ("给定" in line) or ("假如" in line) or ("假设" in line)
    has_then = ("则" in line) or ("那么" in line)
    return has_given and has_then


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Lint a PRD for required sections and judgeable acceptance criteria.")
    parser.add_argument("prd", help="path to the PRD markdown file, or - for stdin")
    parser.add_argument("--json", action="store_true", help="emit problems as JSON")
    args = parser.parse_args(argv)

    if args.prd == "-":
        text = sys.stdin.read()
    else:
        try:
            with open(args.prd, "r", encoding="utf-8") as handle:
                text = handle.read()
        except OSError as exc:
            print("cannot read PRD: %s" % exc)
            return 2

    lines = text.splitlines()
    headings = parse_headings(text)
    problems = []

    counters = {}
    for label, keywords in REQUIRED_SECTIONS:
        hit = next(
            (i for i, (_lvl, title, _pos) in enumerate(headings)
             if any(k in title for k in keywords)),
            None,
        )
        counters[label] = hit
        if hit is None:
            problems.append("缺少必备小节：%s" % label)

    # Acceptance criteria must be judgeable.
    if counters["验收标准"] is not None:
        body = section_body(lines, headings, counters["验收标准"])
        judgeable = 0
        vague = []
        for offset, line in enumerate(body):
            stripped = line.strip()
            if stripped == "" or stripped.startswith("|"):
                continue
            if is_judgeable(stripped):
                judgeable += 1
            elif any(word in stripped for word in VAGUE_WORDS):
                vague.append(stripped)
        if judgeable == 0:
            problems.append(
                "验收标准缺少可判定表述：至少一条用「给定…当…则…」（或 Given/When/Then）")
        for item in vague:
            problems.append("验收标准含不可判定措辞：%s" % item[:60])

    if args.json:
        import json
        print(json.dumps({"problems": problems, "ok": not problems}, ensure_ascii=False))
    elif problems:
        for problem in problems:
            print("- %s" % problem)
        print("")
        print("%d problem(s) in PRD" % len(problems))
    else:
        print("PRD 通过：必备小节齐全，验收标准可判定")

    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
