"""From repo root, render both revisions of the pure Rust log functions on saved logs."""
import argparse
import json
from pathlib import Path
import subprocess
import tempfile

CLI = r'''
fn main() {
    let mut log = String::new();
    std::io::Read::read_to_string(&mut std::io::stdin(), &mut log).unwrap();
    let input = if log.len() > 12288 {
        format_spill_reference(".laji/tool-results/session/call.json", log.len(), &log, 2048)
    } else { log };
    let intent = intent_keywords("fix the failing tests");
    print!("{}", select_lines(&input, &intent, 800));
}
'''


def compile_functions(old, tmp):
    def get(path):
        if old:
            return subprocess.check_output(["git", "show", "e2aa227:" + path], text=True)
        return Path(path).read_text()
    core = get("crates/laji-core/src/evidence/side_spill.rs")
    runtime = get("crates/laji-runtime/src/compaction/extractive.rs")
    code = 'const READ_TOOL_ARTIFACT: &str = "builtin:read_tool_artifact";\n'
    code += core[core.index("pub fn format_spill_reference"):core.index("#[cfg(test)]")]
    code += runtime[runtime.index("fn intent_keywords("):runtime.index("#[cfg(test)]")].replace(
        "laji_core::evidence::side_spill::", "")
    src = tmp / "render.rs"
    src.write_text(code + CLI)
    binary = tmp / ("old" if old else "new")
    subprocess.run(["rustc", "--edition=2021", str(src), "-o", str(binary)], check=True)
    return binary


def error_lines(text):
    return {s.strip() for s in text.splitlines() if s.startswith("E   ") and ":" in s}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("archived", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    counts = {}
    with tempfile.TemporaryDirectory() as td:
        binaries = {arm: compile_functions(arm == "old", Path(td)) for arm in ("old", "new")}
        for p in sorted(args.archived.glob("*/feedback1.txt")):
            a = json.loads((p.parent / "result.json").read_text())["attempts"][0]
            if a["tests"]["ok"] or a["rc"]:
                continue
            feedback = p.read_text().replace(str(Path.home()), "<home>")
            text = f'exit_code={a["tests"]["rc"]}\n--- stdout ---\n{feedback}'
            if len(text) <= 1600:
                continue
            out = args.out / p.parent.name
            out.mkdir(parents=True, exist_ok=True)
            baseline = error_lines(feedback)
            counts[out.name] = dict(raw=len(baseline))
            for arm, binary in binaries.items():
                preview = subprocess.check_output([str(binary)], text=True, input=text)
                assert str(Path.home()) not in preview and len(preview) <= 800
                counts[out.name][arm] = len(baseline & error_lines(preview))
                (out / f"{arm}.txt").write_text(preview)
    print(json.dumps(counts, indent=2))


if __name__ == "__main__":
    main()
