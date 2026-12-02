#!/usr/bin/env python3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKIP = {"target", "node_modules", "vendor", "dist", ".git"}
EXTS = {
    ".rs", ".toml", ".proto", ".ts", ".tsx", ".js", ".mjs", ".md", ".sh", ".ps1",
    ".bat", ".yml", ".yaml", ".html", ".css", ".json", ".nsh", ".go", ".sql", ".txt",
}

changed = 0
for p in ROOT.rglob("*"):
    if not p.is_file() or any(s in p.parts for s in SKIP):
        continue
    if p.suffix not in EXTS and p.name not in {"AGENTS.md", "Dockerfile"}:
        continue
    try:
        text = p.read_text(encoding="utf-8")
    except OSError:
        continue
    if "Cortex" not in text:
        continue
    new = text.replace("Cortex", "Laji").replace("Arc-Laji", "Arc-Cortex")
    if new != text:
        p.write_text(new, encoding="utf-8", newline="\n")
        changed += 1
print(f"cortex pass: {changed} files")
