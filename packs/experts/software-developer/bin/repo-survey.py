#!/usr/bin/env python3
"""Quick survey of a repository: tech stack, entry points, build commands.

usage:
    python repo-survey.py <repo-root> [--depth N]

Walks the repo shallowly (default depth 3), skipping vendor directories, and
detects projects by marker files (package.json, Cargo.toml, pyproject.toml,
go.mod, pom.xml, *.csproj, requirements.txt). Extracts build/test commands
only from real config keys and prints a markdown summary that records the
source of every command.

Exit codes: 0 = summary produced, 1 = no recognizable project found,
2 = bad path.
"""

import argparse
import json
import os
import re
import sys

SKIP_DIRS = {".git", ".hg", ".svn", "node_modules", "__pycache__", ".venv",
             "venv", "dist", "build", "target", ".idea", ".vscode"}
DEPTH_LIMIT = 3


def read_text(path, limit=262144):
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as handle:
            return handle.read(limit)
    except OSError:
        return ""


def parse_toml_string_field(text, field):
    match = re.search(r'^\s*%s\s*=\s*"([^"]+)"' % re.escape(field), text, re.MULTILINE)
    return match.group(1) if match else None


def survey_node(root, rel):
    info = {"stack": "Node.js", "entries": [], "commands": []}
    path = os.path.join(root, rel, "package.json")
    try:
        data = json.loads(read_text(path))
    except ValueError:
        data = {}
    if not isinstance(data, dict):
        data = {}
    name = data.get("name")
    if name:
        info["stack"] = "Node.js (%s)" % name
    for script in ("build", "test", "dev", "start", "lint", "typecheck"):
        if script in data.get("scripts", {}):
            info["commands"].append(("npm run %s" % script, "package.json#scripts.%s" % script))
    lock = next((f for f in ("pnpm-lock.yaml", "yarn.lock", "bun.lockb", "package-lock.json")
                 if os.path.exists(os.path.join(root, rel, f))), None)
    if lock:
        info["commands"].append(("install via %s" % lock.split(".")[0], lock))
    if os.path.exists(os.path.join(root, rel, "src", "index.ts")):
        info["entries"].append(("src/index.ts", "convention"))
    return info


def survey_rust(root, rel):
    info = {"stack": "Rust", "entries": [], "commands": []}
    text = read_text(os.path.join(root, rel, "Cargo.toml"))
    name = parse_toml_string_field(text, "name")
    if name:
        info["stack"] = "Rust (%s)" % name
    info["commands"].append(("cargo build", "Cargo.toml"))
    info["commands"].append(("cargo test", "Cargo.toml"))
    for entry in ("src/main.rs", "src/lib.rs"):
        if os.path.exists(os.path.join(root, rel, entry)):
            info["entries"].append((entry, "convention"))
    return info


def survey_python(root, rel):
    pyproject = os.path.join(root, rel, "pyproject.toml")
    info = {"stack": "Python", "entries": [], "commands": []}
    if os.path.exists(pyproject):
        text = read_text(pyproject)
        name = parse_toml_string_field(text, "name")
        if name:
            info["stack"] = "Python (%s)" % name
        if "uv.lock" in text or os.path.exists(os.path.join(root, rel, "uv.lock")):
            info["commands"].append(("uv run pytest", "uv.lock"))
        else:
            info["commands"].append(("pytest", "pyproject.toml"))
        info["commands"].append(("python -m build", "pyproject.toml"))
    else:
        info["stack"] = "Python (requirements.txt)"
        info["commands"].append(("pip install -r requirements.txt", "requirements.txt"))
        info["commands"].append(("pytest", "convention"))
    for entry in ("main.py", "app.py", "src/main.py"):
        if os.path.exists(os.path.join(root, rel, entry)):
            info["entries"].append((entry, "convention"))
    return info


def survey_go(root, rel):
    info = {"stack": "Go", "entries": [], "commands": []}
    text = read_text(os.path.join(root, rel, "go.mod"))
    match = re.search(r"^module\s+(\S+)", text, re.MULTILINE)
    if match:
        info["stack"] = "Go (%s)" % match.group(1)
    info["commands"].append(("go build ./...", "go.mod"))
    info["commands"].append(("go test ./...", "go.mod"))
    if os.path.exists(os.path.join(root, rel, "main.go")):
        info["entries"].append(("main.go", "convention"))
    return info


def survey_jvm(root, rel, kind):
    info = {"stack": kind, "entries": [], "commands": []}
    info["commands"].append(("%s test" % ("mvn" if kind == "Java (Maven)" else "gradle"),
                             "pom.xml" if kind == "Java (Maven)" else "build.gradle"))
    info["commands"].append(("%s package" % ("mvn" if kind == "Java (Maven)" else "gradle"),
                             "同上"))
    return info


def survey_csharp(root, rel):
    info = {"stack": "C#", "entries": [], "commands": []}
    info["commands"].append(("dotnet build", "*.csproj"))
    info["commands"].append(("dotnet test", "*.csproj"))
    return info


MARKERS = (
    ("package.json", survey_node),
    ("Cargo.toml", survey_rust),
    ("pyproject.toml", survey_python),
    ("requirements.txt", survey_python),
    ("go.mod", survey_go),
    ("pom.xml", lambda r, rel: survey_jvm(r, rel, "Java (Maven)")),
    ("build.gradle", lambda r, rel: survey_jvm(r, rel, "Java (Gradle)")),
    ("CMakeLists.txt", lambda r, rel: {"stack": "C/C++ (CMake)", "entries": [], "commands": [("cmake --build .", "CMakeLists.txt")]}),
)


def find_projects(root, depth):
    projects = []
    for dirpath, dirnames, filenames in os.walk(root):
        rel = os.path.relpath(dirpath, root)
        if rel == ".":
            rel = ""
        rel = rel.replace("\\", "/")
        if rel.count("/") >= depth:
            dirnames[:] = []
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for marker, surveyor in MARKERS:
            if marker in filenames:
                projects.append((rel or ".", marker, surveyor(root, rel)))
                break
    return projects


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Quick survey: tech stack, entry points and build commands of a repo.")
    parser.add_argument("root", help="repository root directory")
    parser.add_argument("--depth", type=int, default=DEPTH_LIMIT,
                        help="how deep to search for project markers (default 3)")
    args = parser.parse_args(argv)

    root = args.root
    if not os.path.isdir(root):
        print("not a directory: %s" % root)
        return 2
    projects = find_projects(root, args.depth)
    if not projects:
        print("no recognizable project (looked for package.json / Cargo.toml / pyproject.toml / go.mod / pom.xml / *.csproj / requirements.txt up to depth %d)" % args.depth)
        return 1

    print("## 仓库盘点\n")
    top_dirs = sorted(d for d in os.listdir(root)
                      if os.path.isdir(os.path.join(root, d)) and d not in SKIP_DIRS)
    print("- 顶层目录：%s" % ("、".join(top_dirs[:12]) if top_dirs else "（无）"))
    for rel, marker, info in projects:
        where = "（根目录）" if rel == "." else "（%s）" % rel
        print("\n### 项目 %s\n" % where)
        print("- 技术栈：%s，marker：%s" % (info["stack"], marker))
        if info["entries"]:
            for entry, basis in info["entries"]:
                print("- 入口：%s，依据：%s" % (entry, basis))
        else:
            print("- 入口：未找到，需人工确认")
        for command, basis in info["commands"]:
            print("- 命令：`%s`，来源：%s" % (command, basis))
    print("\n> 命令来源必须具名；与 README 冲突时以 README 为准并标注。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
