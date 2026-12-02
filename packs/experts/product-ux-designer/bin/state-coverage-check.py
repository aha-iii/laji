#!/usr/bin/env python3
"""Check that every screen/flow in a coverage list declares the required states.

usage:
    python state-coverage-check.py <coverage.json|coverage.txt> [-] 
                                   [--groups 加载,空,错误,权限,边界] [--json]

Two input formats are accepted:

  JSON  : [{"name": "登录页", "states": ["加载", "空", "错误", "权限", "边界"]}]
  text  : 每行 `页面名: 加载, 空, 错误` 或 `页面名 | 加载, 空, 错误`

Each item must cover every required state group (加载/空/错误/权限/边界 by default).
A screen that declares none of them is reported too — "nobody thought about states"
and "the screen has no states" are different answers.

Exit codes: 0 = all covered, 1 = gaps found (printed to stdout), 2 = bad input.
"""

import argparse
import json
import sys

DEFAULT_GROUPS = ("加载", "空", "错误", "权限", "边界")
SYNONYMS = {
    "加载": ("加载", "loading", "骨架", "skeleton", "载入"),
    "空": ("空", "empty", "无数据", "没有数据"),
    "错误": ("错误", "失败", "error", "异常", "出错"),
    "权限": ("权限", "无权限", "未授权", "permission", "登录"),
    "边界": ("边界", "超长", "超限", "溢出", "极值", "最大", "edge", "上限"),
}


def expand(states):
    """Map raw state tokens to the set of groups they satisfy."""
    covered = set()
    for raw in states:
        token = str(raw).strip().lower()
        for group, words in SYNONYMS.items():
            if any(word.lower() in token for word in words):
                covered.add(group)
    return covered


def parse_input(text):
    text = text.strip()
    if text.startswith("["):
        data = json.loads(text)
        items = []
        for entry in data:
            if not isinstance(entry, dict) or "name" not in entry:
                raise ValueError("每个条目必须是含 name / states 的对象")
            states = entry.get("states") or []
            items.append((str(entry["name"]), list(states)))
        return items
    items = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        sep = ":" if ":" in line else ("|" if "|" in line else None)
        if sep is None:
            raise ValueError("无法解析行（缺少分隔符 : 或 |）：%s" % line)
        name, rest = line.split(sep, 1)
        states = [s for s in rest.replace("，", ",").split(",") if s.strip()]
        items.append((name.strip(), states))
    return items


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Check screen/flow state coverage against required groups.")
    parser.add_argument("path", help="coverage file (.json or .txt), or - for stdin")
    parser.add_argument("--groups", default=",".join(DEFAULT_GROUPS),
                        help="required state groups, comma separated (default: 加载,空,错误,权限,边界)")
    parser.add_argument("--json", action="store_true", help="emit problems as JSON")
    args = parser.parse_args(argv)

    required = tuple(g.strip() for g in args.groups.replace("，", ",").split(",") if g.strip())

    if args.path == "-":
        text = sys.stdin.read()
    else:
        try:
            with open(args.path, "r", encoding="utf-8") as handle:
                text = handle.read()
        except OSError as exc:
            print("cannot read coverage list: %s" % exc)
            return 2

    try:
        items = parse_input(text)
    except (ValueError, json.JSONDecodeError) as exc:
        print("bad input: %s" % exc)
        return 2

    if not items:
        print("coverage list is empty: 至少需要一个页面/流程")
        return 2

    problems = []
    for name, states in items:
        covered = expand(states)
        if not states:
            problems.append("%s：未声明任何状态（加载/空/错误/权限/边界）" % name)
            continue
        missing = [g for g in required if g not in covered]
        if missing:
            problems.append("%s：缺少状态组 %s（已声明：%s）"
                            % (name, "/".join(missing), "、".join(states) or "无"))

    if args.json:
        print(json.dumps({"problems": problems, "pages": len(items),
                          "ok": not problems}, ensure_ascii=False))
    elif problems:
        for problem in problems:
            print("- %s" % problem)
        print("")
        print("%d/%d 个页面状态覆盖不完整" % (len(problems), len(items)))
    else:
        print("%d 个页面状态覆盖完整（%s）" % (len(items), "/".join(required)))

    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
