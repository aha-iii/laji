#!/usr/bin/env python3
"""Check a game design package for the sections the full route requires.

Usage:
    python check-design-package.py <doc1.md> [doc2.md ...]
    cat design.md | python check-design-package.py

Required topics across the document set (any single file may carry several):
    core_loop  -- 核心循环 / core loop
    numerics   -- 三项验证 / 成长曲线 / 产出与消耗
    level      -- 关卡 / 难度曲线 / 机制引入 / 段落表
    narrative  -- 世界观 / 角色 / 叙事
    art        -- 美术 / 风格 / 资源规格 / 色彩

Additional checks: no empty files, no TODO/待补/待定/TBD placeholders, and a file
that claims 三项验证 must actually name all three (时间/通胀/断层).

Exit code 0 = complete, 1 = problems found (printed to stdout), 2 = bad input.
"""

import sys

TOPICS = {
    "core_loop": ("核心循环", "core loop"),
    "numerics": ("三项验证", "成长曲线", "产出与消耗", "通胀验证"),
    "level": ("关卡", "难度曲线", "机制引入", "段落表"),
    "narrative": ("世界观", "角色", "叙事"),
    "art": ("美术", "风格", "资源规格", "色彩"),
}
PLACEHOLDERS = ("TODO", "待补", "待定", "TBD")
VALIDATIONS = ("时间验证", "通胀验证", "断层验证")


def main(argv):
    if "--help" in argv or "-h" in argv:
        print(__doc__.strip())
        return 0
    args = argv[1:]
    if not args:
        print("usage: check-design-package.py <doc1.md> [doc2.md ...]")
        return 2

    docs = {}
    problems = []
    for path in args:
        try:
            with open(path, "r", encoding="utf-8") as handle:
                text = handle.read()
        except OSError as exc:
            print("cannot read %s: %s" % (path, exc))
            return 2
        if not text.strip():
            problems.append("%s: 文件为空" % path)
            continue
        docs[path] = text

    if not docs:
        print("no non-empty documents to check")
        return 2

    covered_by = {}
    for topic, markers in TOPICS.items():
        for path, text in docs.items():
            lowered = text.lower()
            if any(marker.lower() in lowered for marker in markers):
                covered_by[topic] = path
                break
        if topic not in covered_by:
            problems.append("缺少必备章节「%s」（需出现以下标记之一：%s）"
                            % (topic, " / ".join(TOPICS[topic][:3])))

    for path, text in docs.items():
        if "三项验证" in text and not all(v in text for v in VALIDATIONS):
            missing = [v for v in VALIDATIONS if v not in text]
            problems.append("%s: 声称「三项验证」但缺少 %s" % (path, "/".join(missing)))

    for path, text in docs.items():
        for marker in PLACEHOLDERS:
            if marker in text:
                problems.append("%s: 含占位标记「%s」，占位实现不算交付" % (path, marker))
                break

    if problems:
        print("design package: %d problem(s)" % len(problems))
        for problem in problems:
            print("  - %s" % problem)
        return 1

    print("design package ok: %d topic(s) covered by %d file(s)" % (len(covered_by), len(docs)))
    for topic in sorted(covered_by):
        print("  %s <- %s" % (topic, covered_by[topic]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
