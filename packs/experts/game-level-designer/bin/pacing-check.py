#!/usr/bin/env python3
"""Check a level pacing table for teaching order, peak spacing and failure cost.

Usage:
    python pacing-check.py <pacing.json>

Input is a JSON array of segments, ordered by play time:

    [
      {"id": "1-1", "name": "起步", "minutes": 1.0, "difficulty": 1,
       "emotion": "教学", "teaches": true, "introduces": "冲刺",
       "uses": [], "feedback": true, "reward": false, "failure_cost": "低"}
    ]

Required per segment: id, minutes (>0), difficulty (1-5), emotion, feedback.
Optional: teaches (bool), introduces (mechanic name), uses (list of mechanic names),
reward (bool), failure_cost ("低" / "中" / "高").

Checks:
  * introducing a mechanic requires teaches=true and difficulty <= 2
  * a mechanic must be introduced before any segment `uses` it
  * two 爆发 peaks must be at least 3 segments apart, and a peak needs a
    喘息/回报 segment within the next two
  * difficulty >= 4 with failure_cost "高" is rejected (high risk + high cost)
  * no run of feedback-less segments may exceed 1 minute (60s)
  * the first 3 minutes must include teaching and a small win (reward)
  * an adjacent difficulty jump of >= 3 is a spike

Exit code 0 = ok, 1 = problems found (printed to stdout), 2 = bad input.
"""

import json
import sys

EMOTIONS = ("教学", "平稳", "紧张", "爆发", "喘息", "回报")
REQUIRED = ("id", "minutes", "difficulty", "emotion", "feedback")


def check(segments):
    problems = []

    for i, seg in enumerate(segments):
        if not isinstance(seg, dict):
            problems.append("[#%d] 不是对象" % i)
            continue
        label = seg.get("id", "#%d" % i)
        for key in REQUIRED:
            if key not in seg:
                problems.append("[%s] 缺字段 `%s`" % (label, key))
        minutes = seg.get("minutes")
        if not isinstance(minutes, (int, float)) or isinstance(minutes, bool) or minutes <= 0:
            problems.append("[%s] minutes 必须是正数" % label)
        diff = seg.get("difficulty")
        if not isinstance(diff, int) or isinstance(diff, bool) or not 1 <= diff <= 5:
            problems.append("[%s] difficulty 必须是 1-5 的整数" % label)
        if seg.get("emotion") not in EMOTIONS:
            problems.append("[%s] emotion `%s` 不在 %s 中" % (label, seg.get("emotion"), "/".join(EMOTIONS)))

    # teaching order
    introduced = set()
    for seg in segments:
        if not isinstance(seg, dict):
            continue
        label = seg.get("id", "?")
        mechanic = seg.get("introduces")
        if mechanic:
            if not seg.get("teaches"):
                problems.append("[%s] 引入机制「%s」却未标 teaches=true" % (label, mechanic))
            if isinstance(seg.get("difficulty"), int) and seg["difficulty"] > 2:
                problems.append("[%s] 引入机制「%s」的难度 %s > 2，未在安全区演示"
                                % (label, mechanic, seg["difficulty"]))
            introduced.add(mechanic)
        for used in seg.get("uses") or []:
            if used not in introduced:
                problems.append("[%s] 机制「%s」未引入先被考核" % (label, used))

    # peaks
    peaks = [i for i, s in enumerate(segments)
             if isinstance(s, dict) and s.get("emotion") == "爆发"]
    for a, b in zip(peaks, peaks[1:]):
        if b - a < 3:
            problems.append("爆发段 [%s] 与 [%s] 间隔 %d 段，峰值过密（需 >= 3）"
                            % (segments[a].get("id"), segments[b].get("id"), b - a))
    for i in peaks:
        follow = [segments[j] for j in range(i + 1, min(i + 3, len(segments)))]
        if not any(isinstance(s, dict) and s.get("emotion") in ("喘息", "回报") for s in follow):
            problems.append("爆发段 [%s] 之后两段内没有喘息/回报" % segments[i].get("id"))

    # failure cost vs difficulty
    for seg in segments:
        if not isinstance(seg, dict):
            continue
        if isinstance(seg.get("difficulty"), int) and seg["difficulty"] >= 4 and seg.get("failure_cost") == "高":
            problems.append("[%s] 难度 %d 却配高失败成本，高难 + 高恢复成本是劝退组合"
                            % (seg.get("id"), seg["difficulty"]))

    # difficulty spikes
    for i in range(1, len(segments)):
        a, b = segments[i - 1], segments[i]
        if not isinstance(a, dict) or not isinstance(b, dict):
            continue
        da, db = a.get("difficulty"), b.get("difficulty")
        if isinstance(da, int) and isinstance(db, int) and db - da >= 3:
            problems.append("难度从 [%s]=%d 陡升到 [%s]=%d（+%d），需插入喘息段"
                            % (a.get("id"), da, b.get("id"), db, db - da))

    # duration and longest feedback gap
    total = 0.0
    gap = 0.0
    max_gap = 0.0
    for seg in segments:
        if not isinstance(seg, dict) or not isinstance(seg.get("minutes"), (int, float)):
            continue
        total += seg["minutes"]
        if seg.get("feedback"):
            gap = 0.0
        else:
            gap += seg["minutes"]
            max_gap = max(max_gap, gap)
    if max_gap > 1.0:
        problems.append("最长无反馈间隔 %.1f 分钟 > 1 分钟（60 秒）" % max_gap)

    # onboarding: first 3 minutes need teaching and a small win
    elapsed = 0.0
    taught = won = False
    for seg in segments:
        if not isinstance(seg, dict) or not isinstance(seg.get("minutes"), (int, float)):
            continue
        elapsed += seg["minutes"]
        if elapsed > 3.0:
            break
        if seg.get("teaches"):
            taught = True
        if seg.get("reward"):
            won = True
    if not taught:
        problems.append("前 3 分钟没有教学段（teaches=true）")
    if not won:
        problems.append("前 3 分钟没有小胜利（reward=true）")

    return problems, total, max_gap


def main(argv):
    if "--help" in argv or "-h" in argv:
        print(__doc__.strip())
        return 0
    args = argv[1:]
    if len(args) != 1:
        print("usage: pacing-check.py <pacing.json>")
        return 2
    try:
        with open(args[0], "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        print("cannot read pacing table: %s" % exc)
        return 2
    if not isinstance(data, list) or not data:
        print("pacing table must be a non-empty JSON array")
        return 2

    problems, total, max_gap = check(data)
    print("段落数：%d   总时长：%.1f 分钟   最长无反馈间隔：%.1f 分钟" % (len(data), total, max_gap))
    if problems:
        print("")
        print("pacing: %d problem(s)" % len(problems))
        for problem in problems:
            print("  - %s" % problem)
        return 1
    print("pace ok")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
