#!/usr/bin/env python3
"""Portfolio drift and rebalancing calculator.

Usage:
    python allocation-calc.py <portfolio.json>

Input is a JSON object mapping each asset class to its current market value,
plus a `target` object of target weights:

    {
      "holdings": {"stocks": 60000, "bonds": 30000, "cash": 10000},
      "target":   {"stocks": 0.40, "bonds": 0.40, "cash": 0.20}
    }

Output: current vs target weights, drift in percentage points, target amounts
and the trade list (positive = buy, negative = sell).

Exit code 0 = report printed, 1 = input problems (weights not summing to 1,
negative or non-numeric values, holdings/target keys mismatch), 2 = bad input.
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
    holdings = data.get("holdings")
    target = data.get("target")
    if not isinstance(holdings, dict) or not isinstance(target, dict) or not holdings or not target:
        print("need non-empty `holdings` and `target` objects")
        return 2

    problems = []
    keys = sorted(set(holdings) | set(target))
    if set(holdings) != set(target):
        problems.append("holdings and target keys differ: %s" % ", ".join(keys))

    values = {}
    for key in sorted(holdings):
        v = holdings[key]
        if not isinstance(v, (int, float)) or v < 0:
            problems.append("holding `%s` must be a non-negative number, got %r" % (key, v))
        else:
            values[key] = float(v)
    weights = {}
    for key in sorted(target):
        w = target[key]
        if not isinstance(w, (int, float)) or w < 0:
            problems.append("target weight `%s` must be a non-negative number, got %r" % (key, w))
        else:
            weights[key] = float(w)
    if weights and abs(sum(weights.values()) - 1.0) > 1e-6:
        problems.append("target weights sum to %.4f, expected 1.0" % sum(weights.values()))
    if problems:
        for p in problems:
            print("PROBLEM: %s" % p)
        return 1

    total = sum(values.values())
    print("total portfolio value: %.2f" % total)
    print("")
    print("%-12s %14s %8s %8s %8s %14s %14s" %
          ("class", "current value", "current", "target", "drift", "target value", "trade"))
    trades = {}
    for key in sorted(values):
        cur_w = values[key] / total if total else 0.0
        tgt_v = weights[key] * total
        trade = tgt_v - values[key]
        trades[key] = trade
        print("%-12s %14.2f %7.1f%% %7.1f%% %+7.1f%% %14.2f %+14.2f" %
              (key, values[key], cur_w * 100, weights[key] * 100,
               (cur_w - weights[key]) * 100, tgt_v, trade))

    sells = {k: v for k, v in trades.items() if v < -0.005}
    buys = {k: v for k, v in trades.items() if v > 0.005}
    print("")
    if not sells and not buys:
        print("no rebalancing needed: every class is within tolerance of target")
        return 0
    for k in sorted(sells):
        print("SELL %.2f of %s" % (-sells[k], k))
    for k in sorted(buys):
        print("BUY  %.2f of %s" % (buys[k], k))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
