#!/usr/bin/env python3
"""Validate the deliverables manifest of a software-company route.

Usage:
    python check-deliverables.py <manifest.json>
    cat manifest.json | python check-deliverables.py

The manifest is a JSON object:

    {
      "route": "sop",
      "deliverables": [
        {"type": "prd", "path": "docs/prd.md"},
        {"type": "design", "path": "docs/design.md"},
        {"type": "code_summary", "path": "report/code-summary.md"},
        {"type": "test_report", "path": "report/test-report.md"}
      ]
    }

Required deliverable types per route:
    quick / bugfix -> code_summary, test_report
    sop            -> prd, design, code_summary, test_report

Every path must exist on disk and be non-empty; a type declared twice is a
problem too ("delivered" means exactly one authoritative artifact).

Exit code 0 = complete, 1 = problems found (printed to stdout), 2 = bad input.
"""

import json
import os
import sys

REQUIRED = {
    "quick": ("code_summary", "test_report"),
    "bugfix": ("code_summary", "test_report"),
    "sop": ("prd", "design", "code_summary", "test_report"),
}


def main(argv):
    if "--help" in argv or "-h" in argv:
        print(__doc__.strip())
        return 0
    if len(argv) > 2:
        print("usage: check-deliverables.py <manifest.json>   (or pipe via stdin)")
        return 2
    if len(argv) == 2:
        try:
            with open(argv[1], "r", encoding="utf-8") as handle:
                data = json.load(handle)
        except (OSError, ValueError) as exc:
            print("cannot read manifest: %s" % exc)
            return 2
    else:
        try:
            data = json.load(sys.stdin)
        except ValueError as exc:
            print("cannot parse stdin: %s" % exc)
            return 2

    if not isinstance(data, dict):
        print("manifest must be a JSON object with `route` and `deliverables`")
        return 2
    route = data.get("route")
    if route not in REQUIRED:
        print("unknown route `%s` (expected one of: %s)" % (route, ", ".join(sorted(REQUIRED))))
        return 2
    deliverables = data.get("deliverables")
    if not isinstance(deliverables, list):
        print("`deliverables` must be a JSON array")
        return 2

    problems = []
    seen = {}
    for index, item in enumerate(deliverables):
        if not isinstance(item, dict):
            problems.append("[%d] not an object" % index)
            continue
        dtype = item.get("type")
        path = item.get("path")
        if not dtype:
            problems.append("[%d] missing `type`" % index)
            continue
        seen[dtype] = seen.get(dtype, 0) + 1
        if seen[dtype] > 1:
            problems.append("`%s` declared %d times (keep exactly one authoritative artifact)" % (dtype, seen[dtype]))
        if not path or not str(path).strip():
            problems.append("`%s` missing `path`" % dtype)
            continue
        path = str(path)
        if not os.path.isfile(path):
            problems.append("`%s`: file not found: %s" % (dtype, path))
        elif os.path.getsize(path) == 0:
            problems.append("`%s`: file is empty: %s" % (dtype, path))

    for dtype in REQUIRED[route]:
        if dtype not in seen:
            problems.append("route `%s` requires deliverable `%s` (not declared)" % (route, dtype))

    if problems:
        print("manifest: %d problem(s)" % len(problems))
        for problem in problems:
            print("  - %s" % problem)
        return 1
    print("route `%s`: %d deliverable(s) complete" % (route, len(deliverables)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
