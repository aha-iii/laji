#!/usr/bin/env python3
"""Simulate a growth / economy curve over N levels and flag inflation and gaps.

Usage:
    python economy-sim.py <economy.json>

Input is a single JSON object of curve parameters:

    {
      "levels": 5,
      "xp_base": 100, "xp_growth": 2.0,
      "xp_per_play": 100, "xp_play_growth": 1.0,
      "plays_per_day": 4,
      "gold_income_per_play": 10, "gold_income_growth": 1.0,
      "gold_sink_base": 10, "gold_sink_growth": 1.0,
      "power_base": 100, "power_growth": 1.0,
      "monster_base": 100, "monster_growth": 1.05
    }

Per level L (1..levels):
    xp_req(L)  = xp_base     * xp_growth^(L-1)        xp needed to go L -> L+1
    xp_gain(L) = xp_per_play * xp_play_growth^(L-1)
    plays(L)   = ceil(xp_req / xp_gain)
    days(L)    = plays(L) / plays_per_day
    income(L)  = plays(L) * gold_income_per_play * gold_income_growth^(L-1)
    sink(L)    = gold_sink_base * gold_sink_growth^(L-1)
    surplus    = running sum of (income - sink)
    margin(L)  = power(L) / monster(L)

Warnings:
  * 通胀     -- cumulative surplus rises monotonically and ends above 3x a level sink
  * 卡死     -- cumulative surplus ever goes negative
  * 难度断层 -- plays(L) jumps more than 1.8x over the previous level
  * 战力断层 -- margin relative change over the previous level exceeds 25%
  * 碾压/无力 -- margin > 2.0 / margin < 1.0

Exit code 0 = no warnings, 1 = warnings found (printed to stdout), 2 = bad input.
"""

import json
import math
import sys

REQUIRED = (
    "levels", "xp_base", "xp_growth", "xp_per_play", "xp_play_growth",
    "plays_per_day", "gold_income_per_play", "gold_income_growth",
    "gold_sink_base", "gold_sink_growth", "power_base", "power_growth",
    "monster_base", "monster_growth",
)


def simulate(p):
    rows = []
    surplus = 0.0
    for level in range(1, int(p["levels"]) + 1):
        xp_req = p["xp_base"] * p["xp_growth"] ** (level - 1)
        xp_gain = p["xp_per_play"] * p["xp_play_growth"] ** (level - 1)
        plays = max(1, math.ceil(xp_req / xp_gain))
        days = plays / p["plays_per_day"]
        income = plays * p["gold_income_per_play"] * p["gold_income_growth"] ** (level - 1)
        sink = p["gold_sink_base"] * p["gold_sink_growth"] ** (level - 1)
        surplus += income - sink
        power = p["power_base"] * p["power_growth"] ** (level - 1)
        monster = p["monster_base"] * p["monster_growth"] ** (level - 1)
        rows.append({
            "level": level, "plays": plays, "days": days,
            "income": income, "sink": sink, "surplus": surplus,
            "margin": power / monster,
        })
    return rows


def analyze(rows):
    warns = []
    last = rows[-1]

    monotonic = all(rows[i]["surplus"] <= rows[i + 1]["surplus"] for i in range(len(rows) - 1))
    if monotonic and last["surplus"] > 3.0 * last["sink"]:
        warns.append("通胀：累计盈余 %.0f 超过末级消耗 %.0f 的 3 倍且单调上升，需要新增消耗去向"
                     % (last["surplus"], last["sink"]))
    if any(r["surplus"] < 0 for r in rows):
        warns.append("卡死：累计盈余出现负值（最低 %.0f），消耗超过产出，需要补产出或降消耗"
                     % min(r["surplus"] for r in rows))

    for i in range(1, len(rows)):
        prev, cur = rows[i - 1]["plays"], rows[i]["plays"]
        if prev > 0 and cur / prev > 1.8:
            warns.append("难度断层：第 %d 级单级次数从 %d 跳到 %d（%.1f 倍）"
                         % (rows[i]["level"], prev, cur, cur / prev))

    for i in range(1, len(rows)):
        a, b = rows[i - 1]["margin"], rows[i]["margin"]
        if a > 0 and abs(b - a) / a > 0.25:
            warns.append("战力断层：第 %d 级战力比相对变化 %.0f%%"
                         % (rows[i]["level"], abs(b - a) / a * 100))

    for r in rows:
        if r["margin"] > 2.0:
            warns.append("碾压：第 %d 级玩家/敌人战力比 %.2f > 2.0" % (r["level"], r["margin"]))
            break
    for r in rows:
        if r["margin"] < 1.0:
            warns.append("无力：第 %d 级玩家/敌人战力比 %.2f < 1.0" % (r["level"], r["margin"]))
            break

    return warns


def main(argv):
    if "--help" in argv or "-h" in argv:
        print(__doc__.strip())
        return 0
    args = argv[1:]
    if len(args) != 1:
        print("usage: economy-sim.py <economy.json>")
        return 2
    try:
        with open(args[0], "r", encoding="utf-8") as handle:
            params = json.load(handle)
    except (OSError, ValueError) as exc:
        print("cannot read economy params: %s" % exc)
        return 2
    if not isinstance(params, dict):
        print("economy params must be a JSON object")
        return 2
    missing = [k for k in REQUIRED if k not in params]
    if missing:
        print("missing params: %s" % ", ".join(missing))
        return 2

    try:
        rows = simulate(params)
    except (TypeError, ValueError, ZeroDivisionError) as exc:
        print("bad param value: %s" % exc)
        return 2
    if not rows:
        print("levels must be >= 1")
        return 2

    warns = analyze(rows)
    head, tail = rows[0], rows[-1]
    print("等级数：%d" % len(rows))
    print("第 1 级：单级次数 %d，%.2f 天，净 %+.0f，战力比 %.2f"
          % (head["plays"], head["days"], head["income"] - head["sink"], head["margin"]))
    print("第 %d 级：单级次数 %d，%.2f 天，净 %+.0f，累计盈余 %.0f，战力比 %.2f"
          % (tail["level"], tail["plays"], tail["days"],
             tail["income"] - tail["sink"], tail["surplus"], tail["margin"]))
    if warns:
        print("")
        print("economy: %d warning(s)" % len(warns))
        for warn in warns:
            print("  - %s" % warn)
        return 1
    print("economy ok：无通胀／卡死／断层预警")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
