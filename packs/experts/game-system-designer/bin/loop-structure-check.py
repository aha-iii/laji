#!/usr/bin/env python3
"""Check a core-loop design for a closed loop and for inflation-source systems.

Usage:
    python loop-structure-check.py <design.json>

Input is a single JSON object:

    {
      "core_loop": "打怪→掉落材料→合成装备→打更强的怪",
      "loop_edges": [["打怪","掉落材料"], ["掉落材料","合成装备"],
                     ["合成装备","打更强的怪"], ["打更强的怪","打怪"]],
      "fun_sources": [{"type": "成长", "mechanic": "装备合成"}],
      "systems": [
        {"name": "战斗", "entry": "选择关卡", "behavior": "击败敌人",
         "output": ["材料"], "sink": ["合成"]}
      ]
    }

`output` lists what the system produces; `sink` lists the systems that consume
that output (the 消耗方 column). A system that produces something but names no
sink is an inflation source.

Checks:
  * core_loop is a non-empty one-liner
  * loop_edges form a strongly connected graph (every node reaches and is
    reached by every other) -> an unclosed loop is a straight line, not a loop
  * every fun source names one of the seven types and a concrete mechanic
  * every system declares entry / behavior / output / sink
  * a system whose output is non-empty but whose sink is empty is an inflation source
  * every sink entry names a system that actually exists

Exit code 0 = ok, 1 = problems found (printed to stdout), 2 = bad input.
"""

import json
import sys
from collections import deque

FUN_TYPES = ("挑战", "成长", "收集", "社交", "探索", "叙事", "创造")


def reachable(graph, start):
    seen = {start}
    queue = deque([start])
    while queue:
        node = queue.popleft()
        for nxt in graph.get(node, ()):
            if nxt not in seen:
                seen.add(nxt)
                queue.append(nxt)
    return seen


def check(data):
    problems = []

    core_loop = data.get("core_loop")
    if not isinstance(core_loop, str) or not core_loop.strip():
        problems.append("core_loop 必须是核心循环的一句话描述")

    # loop closure -> strong connectivity
    edges = data.get("loop_edges") or []
    forward, reverse, nodes = {}, {}, set()
    for edge in edges:
        if not isinstance(edge, (list, tuple)) or len(edge) != 2:
            problems.append("loop_edges 的每一项必须是 [起点, 终点] 两元素数组")
            continue
        a, b = str(edge[0]), str(edge[1])
        nodes.update((a, b))
        forward.setdefault(a, []).append(b)
        reverse.setdefault(b, []).append(a)
    if not nodes:
        problems.append("loop_edges 为空，无法判断循环是否闭合")
    else:
        start = sorted(nodes)[0]
        if reachable(forward, start) != nodes:
            missing = sorted(nodes - reachable(forward, start))
            problems.append("循环不闭合：从「%s」出发走不到 %s（循环被断成直线）" % (start, "/".join(missing)))
        elif reachable(reverse, start) != nodes:
            missing = sorted(nodes - reachable(reverse, start))
            problems.append("循环不闭合：%s 走不回「%s」（存在不可回流的节点）" % ("/".join(missing), start))

    # fun sources
    funs = data.get("fun_sources") or []
    if not isinstance(funs, list) or not funs:
        problems.append("fun_sources 为空：必须至少指名一种乐趣来源")
    else:
        for i, fun in enumerate(funs):
            if not isinstance(fun, dict):
                problems.append("fun_sources[%d] 不是对象" % i)
                continue
            if fun.get("type") not in FUN_TYPES:
                problems.append("fun_sources[%d] 的 type `%s` 不在 %s 中"
                                % (i, fun.get("type"), "/".join(FUN_TYPES)))
            if not str(fun.get("mechanic") or "").strip():
                problems.append("fun_sources[%d]（%s）没有对应机制 mechanic"
                                % (i, fun.get("type")))

    # systems
    systems = data.get("systems") or []
    if not isinstance(systems, list) or not systems:
        problems.append("systems 为空：至少需要一个系统")
    names = set()
    for system in systems:
        if isinstance(system, dict) and str(system.get("name") or "").strip():
            names.add(str(system["name"]))
    for i, system in enumerate(systems):
        if not isinstance(system, dict):
            problems.append("systems[%d] 不是对象" % i)
            continue
        name = system.get("name", "#%d" % i)
        for key in ("entry", "behavior"):
            if not str(system.get(key) or "").strip():
                problems.append("系统「%s」缺 `%s`" % (name, key))
        output = system.get("output")
        sink = system.get("sink")
        if not isinstance(output, list):
            problems.append("系统「%s」的 output 必须是数组" % name)
            output = []
        if not isinstance(sink, list):
            problems.append("系统「%s」的 sink 必须是数组" % name)
            sink = []
        if output and not sink:
            problems.append("系统「%s」有产出却没消耗方 —— 它是通胀源" % name)
        for item in sink:
            if str(item) not in names:
                problems.append("系统「%s」的消耗方「%s」不是一个已定义的系统" % (name, item))

    return problems


def main(argv):
    if "--help" in argv or "-h" in argv:
        print(__doc__.strip())
        return 0
    args = argv[1:]
    if len(args) != 1:
        print("usage: loop-structure-check.py <design.json>")
        return 2
    try:
        with open(args[0], "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        print("cannot read design: %s" % exc)
        return 2
    if not isinstance(data, dict):
        print("design must be a JSON object")
        return 2

    problems = check(data)
    systems = data.get("systems") or []
    print("系统数：%d   循环边数：%d   乐趣来源：%d"
          % (len(systems), len(data.get("loop_edges") or []), len(data.get("fun_sources") or [])))
    if problems:
        print("")
        print("loop: %d problem(s)" % len(problems))
        for problem in problems:
            print("  - %s" % problem)
        return 1
    print("loop ok：循环闭合、系统产出消耗配对")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
