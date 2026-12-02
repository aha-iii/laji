#!/usr/bin/env python3
"""Two-stage DCF valuation with a discount-rate x terminal-growth sensitivity matrix.

Usage:
    python dcf.py --fcf 100 --growth1 0.15 --years1 5 [--growth2 0.05 --years2 5]
                  --terminal 0.03 --discount 0.09
                  [--debt 0] [--cash 0] [--shares 0]

Model: free cash flow starts at `--fcf` and grows at `--growth1` for `--years1`
years, then at `--growth2` for `--years2` years (stage 2 optional), after which
a Gordon-growth terminal value applies:

    TV = FCF_last * (1 + terminal) / (discount - terminal)

Output: per-year cash flows, present values, enterprise value, equity value
(enterprise - debt + cash) and per-share value if `--shares` is given, plus a
3x3 sensitivity matrix (discount rate -1%/0/+1% rows, terminal growth
-0.5%/0/+0.5% columns).

Exit code 0 = valuation printed, 1 = invalid assumptions (terminal >= discount,
negative inputs, terminal growth > 5%), 2 = bad usage.
"""

import argparse
import sys


def dcf_value(fcf, growths, years, terminal, discount):
    """Return (enterprise_value, [(year, fcf, pv), ...])."""
    rows = []
    pv_sum = 0.0
    current = fcf
    year = 0
    for g, n in zip(growths, years):
        for _ in range(n):
            year += 1
            current *= (1.0 + g)
            pv = current / ((1.0 + discount) ** year)
            rows.append((year, current, pv))
            pv_sum += pv
    tv = current * (1.0 + terminal) / (discount - terminal)
    pv_tv = tv / ((1.0 + discount) ** year)
    return pv_sum + pv_tv, rows, tv, pv_tv, year


def main(argv):
    ap = argparse.ArgumentParser(add_help=True, description="Two-stage DCF with sensitivity matrix")
    ap.add_argument("--fcf", type=float, required=True, help="base free cash flow (latest year)")
    ap.add_argument("--growth1", type=float, required=True, help="stage-1 growth rate, e.g. 0.15")
    ap.add_argument("--years1", type=int, default=5, help="stage-1 years (default 5)")
    ap.add_argument("--growth2", type=float, default=None, help="stage-2 growth rate (optional)")
    ap.add_argument("--years2", type=int, default=5, help="stage-2 years (default 5)")
    ap.add_argument("--terminal", type=float, required=True, help="terminal growth rate, e.g. 0.03")
    ap.add_argument("--discount", type=float, required=True, help="discount rate (WACC), e.g. 0.09")
    ap.add_argument("--debt", type=float, default=0.0, help="net debt to subtract (default 0)")
    ap.add_argument("--cash", type=float, default=0.0, help="excess cash to add (default 0)")
    ap.add_argument("--shares", type=float, default=0.0, help="share count for per-share value (default: skip)")
    args = ap.parse_args(argv[1:])

    problems = []
    if args.fcf <= 0:
        problems.append("--fcf must be positive")
    if args.discount <= 0:
        problems.append("--discount must be positive")
    if args.terminal >= args.discount:
        problems.append("terminal growth %.4f must be below discount rate %.4f" % (args.terminal, args.discount))
    if args.terminal > 0.05:
        problems.append("terminal growth %.2f%% exceeds the 5%% long-run nominal GDP sanity cap" % (args.terminal * 100))
    for name in ("growth1", "growth2"):
        g = getattr(args, name)
        if g is not None and g <= -1.0:
            problems.append("--%s below -100%% is not meaningful" % name)
    if args.years1 < 1 or (args.growth2 is not None and args.years2 < 1):
        problems.append("stage years must be >= 1")
    if problems:
        for p in problems:
            print("PROBLEM: %s" % p)
        return 1

    growths = [args.growth1] + ([args.growth2] if args.growth2 is not None else [])
    years = [args.years1] + ([args.years2] if args.growth2 is not None else [])
    ev, rows, tv, pv_tv, n = dcf_value(args.fcf, growths, years, args.terminal, args.discount)

    print("DCF projection (discount %.2f%%, terminal %.2f%%)" % (args.discount * 100, args.terminal * 100))
    print("%-6s %14s %14s" % ("year", "FCF", "PV"))
    for y, f, pv in rows:
        print("%-6d %14.2f %14.2f" % (y, f, pv))
    print("")
    print("PV of explicit forecast:  %14.2f" % sum(r[2] for r in rows))
    print("Terminal value:           %14.2f  (PV %14.2f)" % (tv, pv_tv))
    tv_share = pv_tv / ev
    print("Enterprise value:         %14.2f  (terminal value is %.0f%% of EV)" % (ev, tv_share * 100))
    equity = ev - args.debt + args.cash
    print("Equity value:             %14.2f  (EV - debt %.2f + cash %.2f)" % (equity, args.debt, args.cash))
    if args.shares > 0:
        print("Per share:                %14.4f" % (equity / args.shares))

    print("")
    print("Sensitivity: enterprise value (rows = discount, cols = terminal growth)")
    header = "%-10s" % "r \\ g"
    for dg in (-0.005, 0.0, 0.005):
        header += "%14s" % (("%.2f%%" % ((args.terminal + dg) * 100)))
    print(header)
    for dr in (-0.01, 0.0, 0.01):
        r = args.discount + dr
        line = "%-10s" % ("%.2f%%" % (r * 100))
        for dg in (-0.005, 0.0, 0.005):
            g = args.terminal + dg
            if g >= r:
                line += "%14s" % "n/a"
            else:
                v, _, _, _, _ = dcf_value(args.fcf, growths, years, g, r)
                line += "%14.2f" % v
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
