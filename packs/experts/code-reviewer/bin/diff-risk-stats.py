#!/usr/bin/env python3
"""Summarize risk signals in a unified diff.

usage:
    python diff-risk-stats.py <diff-file> [-] [--large-delete N]

Reads a unified diff (git diff / diff -u output). Use `-` to read stdin.
Reports per-file added/removed line counts and flags:

  * sensitive paths: auth/token/key/secret/.env/credential, lock files
    (*.lock, *-lock.json), and CI / build config (Dockerfile, workflows, Makefile)
  * large deletions: a single file losing >= N lines (default 50)

Exit codes: 0 = no high-risk signal, 1 = high-risk signal found,
2 = input not a unified diff.
"""

import argparse
import re
import sys

SENSITIVE_TOKENS = ("auth", "token", "secret", "credential", ".env", "passwd",
                    "private", "signing")
LOCK_SUFFIXES = (".lock", "-lock.json", ".lock.json", "package-lock.json",
                 "yarn.lock", "pnpm-lock.yaml", "poetry.lock", "Cargo.lock")
CONFIG_TOKENS = ("dockerfile", "makefile", ".github/workflows", ".gitlab-ci",
                 "jenkinsfile", "tsconfig", "vite.config", "webpack.config")


def classify(path):
    lower = path.lower()
    if any(lower.endswith(s) for s in LOCK_SUFFIXES):
        return "lock file"
    if any(t in lower for t in SENSITIVE_TOKENS):
        return "sensitive path"
    if any(t in lower for t in CONFIG_TOKENS):
        return "build/CI config"
    return None


def parse_diff(text):
    files = {}
    current = None
    for line in text.splitlines():
        if line.startswith("diff --git "):
            match = re.match(r'diff --git a/(.+?) b/(.+?)\s*$', line)
            current = match.group(2) if match else line.split(" b/", 1)[-1]
            files.setdefault(current, {"added": 0, "removed": 0, "binary": False})
            continue
        if line.startswith("--- ") or line.startswith("+++ ") or line.startswith("index "):
            continue
        if current is None:
            continue
        if line.startswith("+"):
            files[current]["added"] += 1
        elif line.startswith("-"):
            files[current]["removed"] += 1
        elif line.startswith("Binary files"):
            files[current]["binary"] = True
    return files


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Summarize change size and risk signals in a unified diff.")
    parser.add_argument("diff", help="path to diff file, or - for stdin")
    parser.add_argument("--large-delete", type=int, default=50,
                        help="removed-lines threshold per file (default 50)")
    args = parser.parse_args(argv)

    if args.diff == "-":
        text = sys.stdin.read()
    else:
        try:
            with open(args.diff, "r", encoding="utf-8", errors="replace") as handle:
                text = handle.read()
        except OSError as exc:
            print("cannot read diff: %s" % exc)
            return 2

    files = parse_diff(text)
    if not files:
        print("input does not look like a unified diff (no 'diff --git' headers)")
        return 2

    total_added = sum(f["added"] for f in files.values())
    total_removed = sum(f["removed"] for f in files.values())
    risks = []

    print("%d file(s) changed, +%d / -%d lines\n" % (len(files), total_added, total_removed))
    for path, stat in sorted(files.items()):
        label = classify(path)
        if stat["binary"]:
            note = "binary"
        else:
            note = "+%d/-%d" % (stat["added"], stat["removed"])
        flag = "  <-- %s" % label if label else ""
        print("  %s  %s%s" % (path, note, flag))
        if label:
            risks.append("%s changed: %s" % (label, path))
        if stat["removed"] >= args.large_delete:
            risks.append("large deletion (%d lines): %s" % (stat["removed"], path))

    if risks:
        print("\nRISK SIGNALS (%d):" % len(risks))
        for risk in risks:
            print("  - %s" % risk)
        return 1
    print("\nno risk signals (sensitive path / lock file / large deletion)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
