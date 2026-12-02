#!/usr/bin/env python3
"""Whitelist text rename for Nerve-agent/Laji -> Laji branding. Run from repo root."""
from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKIP_DIRS = {"target", "node_modules", "vendor", "dist", ".git"}
EXTS = {
    ".rs", ".toml", ".proto", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json",
    ".yml", ".yaml", ".md", ".mdc", ".html", ".css", ".ps1", ".sh", ".bat",
    ".nsh", ".go", ".mod", ".sql", ".txt", ".py", ".mjs",
}

PAIRS = [
    ("laji-orchestration", "laji-orchestration"),
    ("laji_orchestration", "laji_orchestration"),
    ("laji-extensions", "laji-extensions"),
    ("laji_extensions", "laji_extensions"),
    ("laji-protocol", "laji-protocol"),
    ("laji_protocol", "laji_protocol"),
    ("laji-runtime", "laji-runtime"),
    ("laji_runtime", "laji_runtime"),
    ("laji-context", "laji-context"),
    ("laji_context", "laji_context"),
    ("laji-planner", "laji-planner"),
    ("laji_planner", "laji_planner"),
    ("laji-eval", "laji-eval"),
    ("laji_eval", "laji_eval"),
    ("laji-plugin", "laji-plugin"),
    ("laji_plugin", "laji_plugin"),
    ("laji-memory", "laji-memory"),
    ("laji_memory", "laji_memory"),
    ("laji-model", "laji-model"),
    ("laji_model", "laji_model"),
    ("laji-policy", "laji-policy"),
    ("laji_policy", "laji_policy"),
    ("laji-tools", "laji-tools"),
    ("laji_tools", "laji_tools"),
    ("laji-store", "laji-store"),
    ("laji_store", "laji_store"),
    ("laji-index", "laji-index"),
    ("laji_index", "laji_index"),
    ("laji-edit", "laji-edit"),
    ("laji_edit", "laji_edit"),
    ("laji-core", "laji-core"),
    ("laji_core", "laji_core"),
    ("laji-mcp", "laji-mcp"),
    ("laji_mcp", "laji_mcp"),
    ("laji-paths", "laji-paths"),
    ("laji-clients", "laji-clients"),
    ("laji-vscode", "laji-vscode"),
    ("laji-desktop", "laji-desktop"),
    ("laji-ui", "laji-ui"),
    ("laji-client-core", "laji-client-core"),
    ("laji-bridge-client", "laji-bridge-client"),
    ("laji-workbench", "laji-workbench"),
    ("laji-plugin-sdk", "laji-plugin-sdk"),
    ("lajid", "lajid"),
    ("lajid", "lajid"),
    ("@laji/console", "@laji/console"),
    ("@laji/ui", "@laji/ui"),
    ("@laji/client-core", "@laji/client-core"),
    ("@laji/bridge-client", "@laji/bridge-client"),
    ("@laji/plugin-sdk", "@laji/plugin-sdk"),
    ("@laji/workbench", "@laji/workbench"),
    ("laji.agent.v1", "laji.agent.v1"),
    ("laji/agent/v1", "laji/agent/v1"),
    ("proto/laji/", "proto/laji/"),
    ("LAJI_", "LAJI_"),
    ("Get-LajiRuntimePaths", "Get-LajiRuntimePaths"),
    ("lajiDataRoot", "lajiDataRoot"),
    ("lajiRoot", "lajiRoot"),
    ("laji-editor", "laji-editor"),
    ("laji-agent", "laji-agent"),
    ("laji-vscode", "laji-vscode"),
    ("patch-laji-prompt", "patch-laji-prompt"),
    ("patchLajiPrompt", "patchLajiPrompt"),
    ("start-laji", "start-laji"),
    ("start_laji", "start_laji"),
    ("min_laji", "min_laji"),
    ("com.nerve.laji", "com.nerve.laji"),
    ("com.nerve.laji", "com.nerve.laji"),
    ("Nerve.Laji", "Nerve.Laji"),
    ("nd-ui-laji", "nd-ui-laji"),
    ("settings.uiStyle.laji", "settings.uiStyle.laji"),
    ('data-ui-style="laji"', 'data-ui-style="laji"'),
    (".laji-server", ".laji-server"),
    ("laji-path.ps1", "laji-path.ps1"),
    ("laji.plugin.toml", "laji.plugin.toml"),
    ("github.com/laji/", "github.com/laji/"),
    ("github.com/laji/agent-control", "github.com/laji/agent-control"),
    ("extensions/laji", "extensions/laji"),
    ("laji-ci", "laji-ci"),
    ("laji-desktop-v", "laji-desktop-v"),
    ("updates.example.invalid/laji", "updates.example.invalid/laji"),
    ("Laji Agent", "Laji Agent"),
    ("Laji Editor", "Laji Editor"),
    ("Laji SkillHub", "Laji SkillHub"),
    ("Laji contributors", "Laji contributors"),
    ("Laji timeline", "Laji timeline"),
    ("Laji 时间线", "Laji 时间线"),
    ("Laji, at your service", "Laji, at your service"),
    ("Laji，我帮你", "Laji，我帮你"),
    ("You are Laji", "You are Laji"),
    ("Laji Workspace", "Laji Workspace"),
    ("Laji plugin", "Laji plugin"),
    ("Laji runtime", "Laji runtime"),
    ("Laji desktop", "Laji desktop"),
    ("Laji local daemon", "Laji local daemon"),
    ("Laji 专用", "Laji 专用"),
    ("Laji 本地", "Laji 本地"),
    ("Laji session", "Laji session"),
    ("laji-demo-", "laji-demo-"),
    ("laji-local", "laji-local"),
    ("laji-model-profiles", "laji-model-profiles"),
    ('AGENT_SCHEME = "laji-agent"', 'AGENT_SCHEME = "laji-agent"'),
    ('EDITOR_SCHEME = "laji-editor"', 'EDITOR_SCHEME = "laji-editor"'),
    ("laji://", "laji://"),
    ('UiStyle = "laji"', 'UiStyle = "laji"'),
    ('uiStyle: "laji"', 'uiStyle: "laji"'),
    ('productName: "Laji"', 'productName: "Laji"'),
    ('productName: "Laji Editor"', 'productName: "Laji Editor"'),
    ('nameShort": "Laji"', 'nameShort": "Laji"'),
    ('nameLong": "Laji"', 'nameLong": "Laji"'),
    ('dataFolderName": ".laji"', 'dataFolderName": ".laji"'),
    ('darwinBundleIdentifier": "com.nerve.laji"', 'darwinBundleIdentifier": "com.nerve.laji"'),
    ('win32AppUserModelId": "Nerve.Laji"', 'win32AppUserModelId": "Nerve.Laji"'),
    ('win32DirName": "Laji"', 'win32DirName": "Laji"'),
    ("Laji Console", "Laji Console"),
    ("Laji", "Laji"),
    ("laji", "laji"),
]


def iter_files() -> Path:
    for dirpath, dirnames, filenames in os.walk(ROOT):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        rel = Path(dirpath).relative_to(ROOT)
        if rel.parts and rel.parts[0] == "vendor":
            dirnames.clear()
            continue
        for name in filenames:
            p = Path(dirpath) / name
            if p.suffix.lower() in EXTS or name in {
                "AGENTS.md", "Dockerfile", "Makefile", ".gitignore", ".editorconfig",
            }:
                yield p


def main() -> None:
    changed = 0
    for path in iter_files():
        try:
            text = path.read_text(encoding="utf-8")
        except (UnicodeDecodeError, OSError):
            continue
        orig = text
        for old, new in PAIRS:
            text = text.replace(old, new)
        if text != orig:
            path.write_text(text, encoding="utf-8", newline="\n")
            changed += 1
    lock = ROOT / "Cargo.lock"
    if lock.exists():
        lock.unlink()
    plock = ROOT / "package-lock.json"
    if plock.exists():
        plock.unlink()
    print(f"updated {changed} files under {ROOT}")


if __name__ == "__main__":
    main()
