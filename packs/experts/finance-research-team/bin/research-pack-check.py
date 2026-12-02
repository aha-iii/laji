#!/usr/bin/env python3
"""Completeness check for team research reports (finance-research-team deliverable).

Usage:
    python research-pack-check.py <report.md>

Scans a markdown research report for the five mandatory elements:
  1. a stated viewpoint (conclusion / rating / TL;DR)
  2. supporting basis (key data / assumptions)
  3. source annotations for figures (source markers, data cut-off dates)
  4. risk section (downside risks, stress scenarios, dissenting opinion)
  5. bull/bear comparison
plus the closing compliance line ("非投资建议" / "不构成投资建议").

As a source heuristic: lines containing numbers are counted; if the share of
number-lines without any source keyword exceeds 50%, the source check fails.

Exit code 0 = report complete, 1 = missing elements found, 2 = bad input.
"""

import re
import sys

SOURCE_KEYWORDS = (
    "来源", "据", "年报", "季报", "中报", "公报", "公告", "Wind", "wind",
    "Bloomberg", "统计局", "央行", "数据截止", "截至", "报告期", "口径",
)

SECTIONS = (
    ("viewpoint", r"(结论|观点|TL;DR|评级|核心逻辑|定调)"),
    ("basis", r"(依据|关键数据|假设|勾稽|比率)"),
    ("risk", r"(风险|压力|情景|反方|下行)"),
    ("bull_bear", r"(多空|bull|bear|Bull|Bear|支持证据|反面证据|正方|反方)"),
)

NUM_RE = re.compile(r"\d+(?:\.\d+)?%?")


def main(argv):
    if len(argv) != 2 or argv[1] in ("-h", "--help"):
        print(__doc__)
        return 0 if len(argv) == 2 else 2
    try:
        with open(argv[1], "r", encoding="utf-8") as handle:
            text = handle.read()
    except OSError as exc:
        print("cannot read report: %s" % exc)
        return 2

    missing = []

    for name, pattern in SECTIONS:
        if not re.search(pattern, text):
            missing.append("missing section: %s (no match for %s)" % (name, pattern))

    if not any(k in text for k in SOURCE_KEYWORDS):
        missing.append("missing source annotation: no source keyword found at all "
                       "(need 来源/年报/数据截止/口径 ...)")
    else:
        number_lines = [ln for ln in text.splitlines() if NUM_RE.search(ln)]
        unsourced = [ln.strip() for ln in number_lines
                     if not any(k in ln for k in SOURCE_KEYWORDS)]
        if number_lines and len(unsourced) / len(number_lines) > 0.5:
            missing.append(
                "source coverage too thin: %d/%d number-bearing lines carry no source keyword"
                % (len(unsourced), len(number_lines)))
            for sample in unsourced[:3]:
                missing.append("  e.g. %s" % sample[:80])

    if not re.search(r"(非投资建议|不构成投资建议)", text):
        missing.append("missing compliance line: report must end with 研究，非投资建议 / 不构成投资建议")

    if missing:
        print("report incomplete, %d issue(s):" % len(missing))
        for m in missing:
            print("  - %s" % m)
        return 1
    print("report complete: viewpoint / basis / sources / risk / bull-bear / compliance all present")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
