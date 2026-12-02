#!/usr/bin/env python3
"""Combine multiple valuation methods into a weighted range and a bull/bear skeleton.

Usage:
    python valuation-range.py <valuation.json>

Input is a JSON object with a `methods` array (each method needs a name, a low
and a high estimate, and a weight) and an optional current price:

    {
      "methods": [
        {"name": "PE",         "low": 18, "high": 24, "weight": 0.3},
        {"name": "EV/EBITDA",  "low": 20, "high": 26, "weight": 0.3},
        {"name": "DCF",        "low": 22, "high": 30, "weight": 0.4}
      ],
      "current_price": 26.5
    }

Output: per-method table, the weighted range, position of the current price
relative to the range, and a bull/bear comparison skeleton to fill in.

Exit code 0 = range printed, 1 = input problems (weights not summing to 1,
low > high, negative values, current price given but unusable), 2 = bad input.
"""

import json
import sys


def main(argv):
    if len(argv) != 2 or argv[1] in ("-h", "--help"):
        print(__doc__)
        return 0 if len(argv) == 2 else 2
    try:
        with open(argv[1], "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        print("cannot read input: %s" % exc)
        return 2
    if not isinstance(data, dict):
        print("input must be a JSON object")
        return 2
    methods = data.get("methods")
    if not isinstance(methods, list) or len(methods) < 2:
        print("need at least two methods in a `methods` array (single-method point estimates are not a range)")
        return 2

    problems, clean = [], []
    weight_sum = 0.0
    for i, m in enumerate(methods):
        if not isinstance(m, dict) or not all(k in m for k in ("name", "low", "high", "weight")):
            problems.append("method[%d] needs `name`, `low`, `high`, `weight`" % i)
            continue
        low, high, weight = m["low"], m["high"], m["weight"]
        if not all(isinstance(v, (int, float)) and v >= 0 for v in (low, high)):
            problems.append("method `%s`: low/high must be non-negative numbers" % m["name"])
        elif low > high:
            problems.append("method `%s`: low %.2f > high %.2f" % (m["name"], low, high))
        if not isinstance(weight, (int, float)) or weight < 0:
            problems.append("method `%s`: weight must be a non-negative number" % m["name"])
        weight_sum += weight if isinstance(weight, (int, float)) else 0
        clean.append(m)
    if abs(weight_sum - 1.0) > 1e-6:
        problems.append("method weights sum to %.4f, expected 1.0" % weight_sum)
    if problems:
        for p in problems:
            print("PROBLEM: %s" % p)
        return 1

    print("%-12s %10s %10s %8s" % ("method", "low", "high", "weight"))
    for m in clean:
        print("%-12s %10.2f %10.2f %7.0f%%" % (m["name"], m["low"], m["high"], m["weight"] * 100))

    w_low = sum(m["low"] * m["weight"] for m in clean)
    w_high = sum(m["high"] * m["weight"] for m in clean)
    overlap_low = max(m["low"] for m in clean)
    overlap_high = min(m["high"] for m in clean)
    print("")
    print("weighted range:   %.2f - %.2f" % (w_low, w_high))
    if overlap_low <= overlap_high:
        print("methods overlap:  %.2f - %.2f (intersection of all ranges)" % (overlap_low, overlap_high))
    else:
        print("methods do NOT overlap: explain which assumption drives the gap before averaging")

    price = data.get("current_price")
    if price is not None:
        if not isinstance(price, (int, float)) or price <= 0:
            print("PROBLEM: current_price must be a positive number")
            return 1
        if price > w_high:
            print("current price %.2f is ABOVE the weighted range (+%.1f%% vs high)" % (price, (price / w_high - 1) * 100))
        elif price < w_low:
            print("current price %.2f is BELOW the weighted range (%.1f%% vs low)" % (price, (price / w_low - 1) * 100))
        else:
            print("current price %.2f is INSIDE the weighted range" % price)

    print("")
    print("bull/bear skeleton (fill each cell with falsifiable evidence, not adjectives):")
    print("%-16s %-28s %-28s" % ("dimension", "bull (support)", "bear (against)"))
    for dim in ("demand", "competition", "margin quality", "financial safety", "governance"):
        print("%-16s %-28s %-28s" % (dim, "", ""))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
