#!/usr/bin/env python3
"""Check an architecture document set for the sections the full route requires.

Usage:
    python check-arch-docs.py <doc1.md> [doc2.md ...]
    cat doc.md | python check-arch-docs.py

Required topics across the document set (any single file may carry several):
    context    -- 上下文视图 / 限界上下文
    design     -- 容器视图 / 高层架构 / ADR
    security   -- 威胁清单 / STRIDE / 认证授权
    deploy     -- 部署拓扑 / CI/CD / 回滚
    stories    -- UserStory / Given-When-Then 验收标准

Additional per-file checks: non-empty, no "TODO/待补" placeholders, and at
least one Given/When/Then block in files that mention UserStory.

Exit code 0 = complete, 1 = problems found (printed to stdout), 2 = bad input.
"""

import re
import sys

TOPICS = {
    "context": ("上下文视图", "限界上下文", "context view", "bounded context"),
    "design": ("容器视图", "高层架构", "ADR", "系统设计"),
    "security": ("威胁清单", "STRIDE", "认证", "安全设计"),
    "deploy": ("部署拓扑", "CI/CD", "回滚", "部署设计"),
    "stories": ("userstory", "user story", "userstories", "用户故事", "given/when/then"),
}
GWT = re.compile(r"given[\s\u3000].{1,200}when[\s\u3000].{1,200}then", re.IGNORECASE | re.DOTALL)
PLACEHOLDERS = ("TODO", "待补", "待定", "TBD")


def main(argv):
    args = [a for a in argv[1:] if a not in ("--help", "-h")]
    if "--help" in argv or "-h" in argv or not args:
        print(__doc__.strip())
        return 0 if "--help" in argv or "-h" in argv else 2

    docs = {}  # path -> text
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

    combined = "\n".join(docs.values()).lower()
    covered_by = {}
    for topic, markers in TOPICS.items():
        for path, text in docs.items():
            lowered = text.lower()
            if any(marker.lower() in lowered for marker in markers):
                covered_by[topic] = path
                break
        if topic not in covered_by:
            problems.append("缺少必备主题「%s」（需出现以下标记之一：%s）"
                            % (topic, " / ".join(markers[:4])))

    # stories files must contain at least one Given/When/Then block
    for path, text in docs.items():
        lowered = text.lower()
        if any(marker in lowered for marker in TOPICS["stories"]):
            if not GWT.search(text):
                problems.append("%s: 提到了 UserStory 但没有任何 Given/When/Then 验收标准" % path)

    for path, text in docs.items():
        for marker in PLACEHOLDERS:
            if marker in text:
                problems.append("%s: 含占位标记「%s」，占位实现不算交付" % (path, marker))
                break

    if problems:
        print("arch docs: %d problem(s)" % len(problems))
        for problem in problems:
            print("  - %s" % problem)
        return 1
    print("arch docs ok: %d topic(s) covered by %d file(s)"
          % (len(covered_by), len(docs)))
    for topic in sorted(covered_by):
        print("  %s <- %s" % (topic, covered_by[topic]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
