#!/usr/bin/env python3
"""Three-statement cross-check: verify accounting identities and flag warning signals.

Usage:
    python three-statement-check.py <report.json>

Input is a JSON object with a `periods` array (most recent last):

    {
      "periods": [
        {
          "label": "2024",
          "balance_sheet": {"total_assets": 1000, "total_liabilities": 600,
                            "total_equity": 400, "retained_earnings_begin": 200,
                            "retained_earnings_end": 280, "cash": 150},
          "income_statement": {"revenue": 800, "net_profit": 100,
                               "non_recurring_profit": 50},
          "cash_flow": {"operating_cash_flow": 60, "cash_end": 150}
        }
      ]
    }

Identities checked (per period, missing fields are skipped):
  - total_assets == total_liabilities + total_equity
  - retained_earnings_end == retained_earnings_begin + net_profit - dividends
    (`dividends` may sit in either balance_sheet or income_statement)
  - cash_flow.cash_end == balance_sheet.cash

Warning signals: net-cash ratio < 0.8, non-recurring profit > 40% of net
profit, receivables growth far outpacing revenue growth across two periods.

Exit code 0 = clean, 1 = identity violations or warning signals found, 2 = bad input.
"""

import json
import sys

TOL = 0.01
FIELDS_BS = ("total_assets", "total_liabilities", "total_equity")


def num(d, key):
    v = d.get(key)
    return float(v) if isinstance(v, (int, float)) else None


def check_period(p):
    problems = []
    warnings = []
    bs = p.get("balance_sheet") or {}
    inc = p.get("income_statement") or {}
    cf = p.get("cash_flow") or {}
    label = p.get("label", "<unlabeled>")

    ta, tl, te = (num(bs, k) for k in FIELDS_BS)
    if None not in (ta, tl, te):
        if abs(ta - (tl + te)) > TOL:
            problems.append(
                "identity broken: assets %.2f != liabilities %.2f + equity %.2f (diff %.2f)"
                % (ta, tl, te, ta - tl - te))

    reb, ree = num(bs, "retained_earnings_begin"), num(bs, "retained_earnings_end")
    np_ = num(inc, "net_profit")
    div = num(bs, "dividends")
    if div is None:
        div = num(inc, "dividends")
    if None not in (reb, ree, np_, div):
        if abs(ree - (reb + np_ - div)) > TOL:
            problems.append(
                "retained earnings mismatch: end %.2f != begin %.2f + profit %.2f - dividends %.2f"
                % (ree, reb, np_, div))

    cash_bs, cash_cf = num(bs, "cash"), num(cf, "cash_end")
    if None not in (cash_bs, cash_cf) and abs(cash_bs - cash_cf) > TOL:
        problems.append(
            "cash mismatch: balance sheet %.2f != cash flow statement %.2f" % (cash_bs, cash_cf))

    if np_ and abs(np_) > TOL:
        ocf = num(cf, "operating_cash_flow")
        if ocf is not None and ocf / np_ < 0.8:
            warnings.append("net-cash ratio %.2f (< 0.8): profit not fully backed by operating cash"
                            % (ocf / np_))
        nrp = num(inc, "non_recurring_profit")
        if nrp is not None and nrp / np_ > 0.4:
            warnings.append("non-recurring profit %.0f%% of net profit (> 40%%)"
                            % (nrp / np_ * 100))
    return label, problems, warnings


def check_growth(periods):
    warnings = []
    if len(periods) < 2:
        return warnings
    prev, last = periods[-2], periods[-1]
    recv_a = num(prev.get("balance_sheet") or {}, "receivables")
    recv_b = num(last.get("balance_sheet") or {}, "receivables")
    rev_a = num(prev.get("income_statement") or {}, "revenue")
    rev_b = num(last.get("income_statement") or {}, "revenue")
    if None not in (recv_a, recv_b, rev_a, rev_b) and rev_a and recv_a:
        rg, sg = (recv_b - recv_a) / recv_a, (rev_b - rev_a) / rev_a
        if rg > sg * 1.5 + 0.1:
            warnings.append(
                "receivables grew %.0f%% vs revenue %.0f%%: receivables far outpacing revenue"
                % (rg * 100, sg * 100))
    return warnings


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
    periods = data.get("periods") if isinstance(data, dict) else None
    if not isinstance(periods, list) or not periods:
        print("input must be a JSON object with a non-empty `periods` array")
        return 2

    all_problems, all_warnings = [], []
    for p in periods:
        label, problems, warnings = check_period(p)
        for msg in problems:
            all_problems.append("[%s] %s" % (label, msg))
        for msg in warnings:
            all_warnings.append("[%s] %s" % (label, msg))
    all_warnings.extend(check_growth(periods))

    print("checked %d period(s)" % len(periods))
    for msg in all_problems:
        print("PROBLEM: %s" % msg)
    for msg in all_warnings:
        print("WARNING: %s" % msg)
    if all_problems or all_warnings:
        print("")
        print("%d problem(s), %d warning(s)" % (len(all_problems), len(all_warnings)))
        return 1
    print("all identities balanced, no warning signals")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
