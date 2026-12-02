#!/usr/bin/env python3
"""Scan files for leaked secrets and dangerous call patterns.

usage:
    python scan-secrets.py <path> [--config patterns.json] [--max-file-size KB]

<path> may be a file or a directory (scanned recursively, skipping common
vendor directories and binary-looking files). Patterns come built in; pass
--config with a JSON array to replace them:

    [
      {"name": "my-token", "severity": "high",
       "pattern": "MYT-[A-Z0-9]{20}"},
      {"name": "risky-call", "severity": "medium", "pattern": "eval\\("}
    ]

`pattern` is a Python regular expression (compiled with re.MULTILINE).
Hits are printed grouped by severity with file:line and a masked sample.

Exit codes: 0 = no high-severity hit, 1 = high-severity hits found,
2 = bad input (unreadable path, invalid config).
"""

import argparse
import json
import os
import re
import sys

SKIP_DIRS = {".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv",
             "venv", "dist", "build", "target", ".idea", ".vscode"}

BUILTIN_PATTERNS = [
    {"name": "AWS access key", "severity": "high", "pattern": r"AKIA[0-9A-Z]{16}"},
    {"name": "Slack token", "severity": "high", "pattern": r"xox[baprs]-[0-9A-Za-z-]{10,}"},
    {"name": "Google API key", "severity": "high", "pattern": r"AIza[0-9A-Za-z_-]{35}"},
    {"name": "JWT", "severity": "high", "pattern": r"eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"},
    {"name": "private key block", "severity": "high", "pattern": r"-----BEGIN [A-Z ]*PRIVATE KEY-----"},
    {"name": "credential assignment", "severity": "high",
     "pattern": r"(?i)(api[_-]?key|secret|passwd|password|token)\s*[=:]\s*['\"][^'\"\s]{12,}['\"]"},
    {"name": "URL with credentials", "severity": "high",
     "pattern": r"(?i)\b(mongo|postgres|postgresql|mysql|redis|amqp)://[^\s/:@]+:[^\s/:@]+@"},
    {"name": "eval/exec call", "severity": "medium", "pattern": r"\b(eval|exec)\s*\("},
    {"name": "shell=True subprocess", "severity": "medium", "pattern": r"shell\s*=\s*True"},
    {"name": "os.system call", "severity": "medium", "pattern": r"\bos\.system\s*\("},
    {"name": "unsafe pickle load", "severity": "medium", "pattern": r"pickle\.loads?\s*\("},
    {"name": "yaml.load without Loader", "severity": "medium", "pattern": r"yaml\.load\s*\((?![^)]*Loader)"},
    {"name": "weak hash for secrets", "severity": "medium",
     "pattern": r"(?i)(md5|sha1)\s*\(\s*['\"]?(password|token|secret)"},
]

SEVERITY_ORDER = ("high", "medium")


def mask(match_text):
    text = match_text.strip()
    if len(text) <= 8:
        return text[:2] + "..."
    return text[:4] + "..." + text[-2:]


def load_patterns(config_path):
    if not config_path:
        return [(p["name"], p["severity"], re.compile(p["pattern"], re.MULTILINE))
                for p in BUILTIN_PATTERNS]
    try:
        with open(config_path, "r", encoding="utf-8") as handle:
            data = json.load(handle)
    except (OSError, ValueError) as exc:
        print("cannot read config: %s" % exc)
        sys.exit(2)
    if not isinstance(data, list) or not data:
        print("config must be a non-empty JSON array of pattern objects")
        sys.exit(2)
    patterns = []
    for index, item in enumerate(data):
        if not isinstance(item, dict) or not item.get("pattern") or not item.get("name"):
            print("config item #%d must have `name` and `pattern`" % index)
            sys.exit(2)
        severity = item.get("severity", "medium")
        if severity not in SEVERITY_ORDER:
            print("config item #%d: severity must be high or medium" % index)
            sys.exit(2)
        try:
            compiled = re.compile(item["pattern"], re.MULTILINE)
        except re.error as exc:
            print("config item #%d: bad regex: %s" % (index, exc))
            sys.exit(2)
        patterns.append((item["name"], severity, compiled))
    return patterns


def is_binary(chunk):
    return b"\x00" in chunk


def iter_files(root):
    if os.path.isfile(root):
        yield root
        return
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            yield os.path.join(dirpath, name)


def scan_file(path, patterns, max_size):
    findings = []
    try:
        with open(path, "rb") as handle:
            chunk = handle.read(8192)
            if is_binary(chunk):
                return findings
            handle.seek(0)
            text = handle.read(max_size).decode("utf-8", errors="replace")
    except (OSError, MemoryError):
        return findings
    for lineno, line in enumerate(text.splitlines(), 1):
        for name, severity, regex in patterns:
            match = regex.search(line)
            if match:
                findings.append((severity, name, path, lineno, mask(match.group(0))))
    return findings


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Scan files or directories for leaked secrets and dangerous call patterns.")
    parser.add_argument("path", help="file or directory to scan")
    parser.add_argument("--config", help="JSON file replacing the built-in pattern set")
    parser.add_argument("--max-file-size", type=int, default=1024,
                        help="max KB read per file (default 1024)")
    args = parser.parse_args(argv)

    if not os.path.exists(args.path):
        print("path does not exist: %s" % args.path)
        return 2
    patterns = load_patterns(args.config)

    scanned = 0
    findings = []
    for path in iter_files(args.path):
        scanned += 1
        findings.extend(scan_file(path, patterns, args.max_file_size * 1024))

    for severity in SEVERITY_ORDER:
        group = [f for f in findings if f[0] == severity]
        if not group:
            continue
        print("[%s] %d hit(s)" % (severity.upper(), len(group)))
        for _, name, path, lineno, sample in group:
            print("  %s:%d  %s  -> %s" % (path, lineno, name, sample))
        print("")

    print("scanned %d file(s), %d hit(s) total" % (scanned, len(findings)))
    high = sum(1 for f in findings if f[0] == "high")
    return 1 if high else 0


if __name__ == "__main__":
    sys.exit(main())
