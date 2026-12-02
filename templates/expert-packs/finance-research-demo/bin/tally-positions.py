#!/usr/bin/env python3
"""Summarize concentration and sector mix for a position book.

Usage:
    python tally-positions.py <positions.json> [--top N]

Input is a JSON array of holdings:

    [{"symbol": "600519", "name": "贵州茅台", "sector": "食品饮料", "weight": 0.18}]

`weight` is a 0..1 share of the book (fractions, not percentage points). Mixing the two is
the most common way a concentration read goes wrong, so values above 1 are rejected instead
of being quietly rescaled.

Prints per-sector totals, the top-N single-name weights, and the Herfindahl index.
Exit 0 on success, 2 on bad input.
"""

import json
import sys


def parse_args(argv):
    args = list(argv[1:])
    top = 5
    if "--top" in args:
        index = args.index("--top")
        try:
            top = int(args[index + 1])
        except (IndexError, ValueError):
            return None, None, "--top needs an integer"
        del args[index:index + 2]
    if len(args) != 1:
        return None, None, "usage: tally-positions.py <positions.json> [--top N]"
    if top < 1:
        return None, None, "--top must be >= 1"
    return args[0], top, None


def main(argv):
    path, top, error = parse_args(argv)
    if error:
        print(error)
        return 2
    try:
        with open(path, "r", encoding="utf-8") as handle:
            rows = json.load(handle)
    except (OSError, ValueError) as exc:
        print("cannot read positions: %s" % exc)
        return 2
    if not isinstance(rows, list):
        print("positions must be a JSON array")
        return 2

    sectors = {}
    total = 0.0
    for row in rows:
        if not isinstance(row, dict):
            print("every holding must be an object")
            return 2
        weight = row.get("weight")
        if not isinstance(weight, (int, float)) or isinstance(weight, bool):
            print("`%s` has no numeric weight" % row.get("symbol", "?"))
            return 2
        if weight < 0:
            print("`%s` has a negative weight" % row.get("symbol", "?"))
            return 2
        if weight > 1:
            print("weight %.4f > 1 — weights are fractions, not percentages" % weight)
            return 2
        total += weight
        sector = row.get("sector") or "未分类"
        sectors[sector] = sectors.get(sector, 0.0) + weight

    if not rows:
        print("empty book")
        return 0

    print("持仓数：%d   合计权重：%.2f%%" % (len(rows), total * 100))
    if abs(total - 1) > 0.02:
        print("注意：合计权重偏离 100%，先核对是否漏计或存在现金项")

    print("")
    print("行业分布：")
    for sector, weight in sorted(sectors.items(), key=lambda kv: -kv[1]):
        print("  %-12s %6.2f%%" % (sector, weight * 100))

    print("")
    print("前 %d 大单一持仓：" % top)
    for row in sorted(rows, key=lambda r: -r["weight"])[:top]:
        print("  %-10s %-8s %6.2f%%" % (row.get("symbol", "?"), row.get("name", ""), row["weight"] * 100))

    hhi = sum(row["weight"] ** 2 for row in rows)
    print("")
    print("赫芬达尔指数 HHI：%.4f（>0.25 视为高度集中）" % hhi)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
