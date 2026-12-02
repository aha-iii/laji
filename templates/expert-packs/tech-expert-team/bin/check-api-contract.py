#!/usr/bin/env python3
"""Check an API contract sheet for the fields the architecture gate requires.

Usage:
    python check-api-contract.py <contract.json>

The sheet is a JSON array of endpoints:

    [
      {"method": "GET", "path": "/v1/orders", "params": [], "responses": {"200": "..."}, "errors": []}
    ]

Every endpoint must declare `method`, `path`, `params`, `responses` and `errors`. The list
fields may be empty but must be present: "this endpoint takes no parameters" and "nobody
thought about parameters" are different answers, and only one of them passes the gate.

Exit code 0 = every endpoint complete, 1 = problems found (printed to stdout), 2 = bad input.
"""

import json
import sys

REQUIRED = ("method", "path", "params", "responses", "errors")
METHODS = ("GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS")


def check_item(item):
    problems = []
    if not isinstance(item, dict):
        return ["not an object"]
    for key in REQUIRED:
        if key not in item:
            problems.append("missing `%s`" % key)
    if "method" in item and str(item["method"]).upper() not in METHODS:
        problems.append("unknown method `%s`" % item["method"])
    if "path" in item:
        path = str(item["path"])
        if not path.startswith("/"):
            problems.append("path `%s` must start with /" % path)
        if " " in path:
            problems.append("path `%s` must not contain spaces" % path)
    if "responses" in item and not item["responses"]:
        problems.append("`responses` must not be empty")
    return problems


def main(argv):
    if len(argv) != 2:
        print("usage: check-api-contract.py <contract.json>")
        return 2
    try:
        with open(argv[1], "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        print("cannot read contract: %s" % exc)
        return 2
    if not isinstance(data, list):
        print("contract must be a JSON array of endpoints")
        return 2

    failures = 0
    for index, item in enumerate(data):
        problems = check_item(item)
        if not problems:
            continue
        failures += 1
        label = item.get("path", "<no path>") if isinstance(item, dict) else "<invalid>"
        print("[%d] %s" % (index, label))
        for problem in problems:
            print("    - %s" % problem)

    if failures:
        print("")
        print("%d/%d endpoint(s) incomplete" % (failures, len(data)))
        return 1
    print("%d endpoint(s) complete" % len(data))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
