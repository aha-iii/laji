#!/usr/bin/env python3
"""Check a verification report's evidence checklist completeness.

usage:
    python check-evidence.py <report.md>

The report is split into sections at `## ` headings (text before the first
heading is labeled "preamble"). Each section must contain all three of:

  1. a repro command   - a fenced code block, or a line starting with "$ "
  2. a measured number - a number followed by a unit (ms, s, %, MB, KB, 次,
                         个, 行, 倍, x) or an explicit exit-code mention
  3. an explicit verdict - one of: 已验证 未验证 验证为不通过 已确认 已修复
                           复现成功 复现失败 通过 不通过 verified failed pass

Sections missing any item are listed. The script checks structure only —
whether the evidence is actually correct is a human judgment.

Exit codes: 0 = every section complete, 1 = incomplete sections found,
2 = bad input.
"""

import re
import sys

UNIT_RE = re.compile(
    r"\d+(?:\.\d+)?\s*(ms|s|sec|秒|%|MB|KB|GB|次|个|行|倍|x)\b")
EXIT_RE = re.compile(r"(exit code|exit=|退出码)\s*\S*\d", re.IGNORECASE)
CMD_RE = re.compile(r"(^\$\s|\$ )", re.MULTILINE)
FENCE_RE = re.compile(r"```")
VERDICT_RE = re.compile(
    r"已验证|未验证|验证为不通过|已确认|已修复|复现成功|复现失败|通过|不通过|verified|failed|pass",
    re.IGNORECASE)
ITEM_NAMES = ("复现命令", "测量数字", "明确结论")


def split_sections(text):
    sections = []
    current_title = "preamble"
    current_lines = []
    for line in text.splitlines():
        if line.startswith("## "):
            sections.append((current_title, current_lines))
            current_title = line[3:].strip() or "(untitled)"
            current_lines = []
        else:
            current_lines.append(line)
    sections.append((current_title, current_lines))
    return sections


def check_section(lines):
    body = "\n".join(lines)
    has_cmd = bool(CMD_RE.search(body)) or FENCE_RE.search(body) is not None
    has_number = bool(UNIT_RE.search(body) or EXIT_RE.search(body))
    has_verdict = bool(VERDICT_RE.search(body))
    return has_cmd, has_number, has_verdict


def main(argv=None):
    if argv is None:
        argv = sys.argv
    if len(argv) != 2 or argv[1] in ("-h", "--help"):
        print("usage: check-evidence.py <report.md>")
        print("checks each `## ` section of a markdown report for repro command,")
        print("measured numbers and an explicit verdict. exit 1 if incomplete.")
        return 0 if len(argv) == 2 and argv[1] in ("-h", "--help") else 2
    try:
        with open(argv[1], "r", encoding="utf-8") as handle:
            text = handle.read()
    except OSError as exc:
        print("cannot read report: %s" % exc)
        return 2

    sections = split_sections(text)
    failures = 0
    checked = 0
    for title, lines in sections:
        # Preamble carries no verdict; "not verified / not covered" sections
        # are exempt from command+number by protocol (they explain gaps).
        if title == "preamble" or re.search(r"未验证|未覆盖|not verified|not covered", title, re.IGNORECASE):
            continue
        checked += 1
        flags = check_section(lines)
        if all(flags):
            continue
        failures += 1
        missing = [name for name, ok in zip(ITEM_NAMES, flags) if not ok]
        print("[%s] missing: %s" % (title, "、".join(missing)))

    if failures:
        print("")
        print("%d/%d conclusion section(s) incomplete; add the missing evidence and rerun" % (failures, checked))
        return 1
    if not checked:
        print("no `## ` conclusion sections found to check")
        return 1
    print("%d conclusion section(s) complete: repro command + measured numbers + verdict present" % checked)
    return 0


if __name__ == "__main__":
    sys.exit(main())
