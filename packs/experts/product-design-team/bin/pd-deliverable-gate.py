#!/usr/bin/env python3
"""Check that a product-design route's deliverables are present and complete.

usage:
    python pd-deliverable-gate.py --route <interaction|validate|prd>
                                  [--pm FILE] [--research FILE] [--ux FILE] [--ui FILE]
                                  [--json]

Each route requires a fixed set of role deliverables:

  interaction : ux, ui
  validate    : research, pm
  prd         : pm, research, ux, ui

Every required deliverable must be supplied, exist, be non-empty, and contain that
role's mandatory sections (see ROLE_SECTIONS below). A missing file and an empty
file are reported differently — they are different failures.

Exit codes: 0 = route deliverables complete, 1 = gaps found (printed to stdout),
2 = bad input (unknown route / unreadable file).
"""

import argparse
import json
import sys

ROUTE_ROLES = {
    "interaction": ("ux", "ui"),
    "validate": ("research", "pm"),
    "prd": ("pm", "research", "ux", "ui"),
}

# Each entry: (label, alternative keywords). A section is satisfied if any keyword appears.
ROLE_SECTIONS = {
    "pm": (
        ("目标与指标", ("目标",)),
        ("用户故事", ("用户故事",)),
        ("验收标准", ("验收标准",)),
        ("明确不做", ("明确不做",)),
    ),
    "research": (
        ("研究问题", ("研究问题",)),
        ("方法与样本", ("样本",)),
        ("发现与证据", ("发现",)),
        ("反证", ("反证", "相反")),
    ),
    "ux": (
        ("主流程", ("主流程", "主路径")),
        ("状态矩阵", ("状态",)),
        ("异常与错误", ("异常", "错误")),
    ),
    "ui": (
        ("颜色规范", ("颜色", "色板", "配色")),
        ("字号规范", ("字号", "字体")),
        ("间距刻度", ("间距", "刻度")),
        ("组件状态", ("组件",)),
    ),
}

ROLE_LABEL = {"pm": "产品经理 PRD", "research": "用户研究", "ux": "交互方案", "ui": "视觉规范"}


def read_file(path):
    with open(path, "r", encoding="utf-8") as handle:
        return handle.read()


def check_deliverable(role, path):
    problems = []
    try:
        text = read_file(path)
    except OSError as exc:
        return ["%s：无法读取 %s（%s）" % (ROLE_LABEL[role], path, exc)]
    if text.strip() == "":
        return ["%s：文件为空 —— %s" % (ROLE_LABEL[role], path)]
    for label, keywords in ROLE_SECTIONS[role]:
        if not any(k in text for k in keywords):
            problems.append("%s：缺少「%s」（%s）" % (ROLE_LABEL[role], label, path))
    return problems


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Check a product-design route's deliverables for required sections.")
    parser.add_argument("--route", required=True, help="route id: interaction / validate / prd")
    parser.add_argument("--pm", help="path to the PRD markdown")
    parser.add_argument("--research", help="path to the user-research markdown")
    parser.add_argument("--ux", help="path to the interaction design markdown")
    parser.add_argument("--ui", help="path to the visual spec markdown")
    parser.add_argument("--json", action="store_true", help="emit problems as JSON")
    args = parser.parse_args(argv)

    if args.route not in ROUTE_ROLES:
        print("unknown route `%s`: expected one of %s"
              % (args.route, " / ".join(sorted(ROUTE_ROLES))))
        return 2

    provided = {"pm": args.pm, "research": args.research, "ux": args.ux, "ui": args.ui}
    required = ROUTE_ROLES[args.route]
    problems = []

    for role in required:
        path = provided.get(role)
        if not path:
            problems.append("%s：本路由必需，但未提供文件（--%s）" % (ROLE_LABEL[role], role))
            continue
        problems.extend(check_deliverable(role, path))

    if args.json:
        print(json.dumps({"problems": problems, "route": args.route,
                          "ok": not problems}, ensure_ascii=False))
    elif problems:
        for problem in problems:
            print("- %s" % problem)
        print("")
        print("路由 %s：%d 项交付物问题" % (args.route, len(problems)))
    else:
        print("路由 %s 通过：%d 项交付物齐全（%s）"
              % (args.route, len(required), "、".join(ROLE_LABEL[r] for r in required)))

    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
