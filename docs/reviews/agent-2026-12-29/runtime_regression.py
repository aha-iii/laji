"""Exercise the real CLI against a loopback-only scripted model. No API key needed."""

import http.server
import itertools
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading


ORIGINAL = "EXAMPLE_ORIGINAL = 1\n"
EXTERNAL = "EXAMPLE_EXTERNAL = 1\n"
UPDATED = EXTERNAL + "RECOVERED = 1\n"
READ = ("read_file", {"path": "example.py"})
WRITE = ("write_file", {"path": "example.py", "content": "STALE_AGENT_WRITE = 1\n"})
PLANS = {
    "ordinary": [READ, WRITE],
    "selection": [WRITE],
    "attached": [WRITE],
    "truncated": [WRITE],
    "recover": [WRITE, READ, ("write_file", {"path": "example.py", "content": UPDATED})],
    "read_again": [READ, READ],
    "grep": [("grep", {"pattern": "EXAMPLE_"})] * 2,
    "glob": [("glob", {"pattern": "*.py"})] * 2,
    "list_dir": [("list_dir", {"path": "."})] * 2,
    "limits": [("grep", {"pattern": "EXAMPLE_", "max_results": limit}) for limit in (1, 10)],
    "chat": [READ],
}


def handler_for(label, workspace, answers):
    plan = PLANS[label]

    class LocalModel(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            n = len(answers)
            answers.append(str(request["messages"][-1].get("content", "")))
            if (n == 0 and label in ("selection", "attached", "truncated", "recover")) or (
                n == 1 and label in ("ordinary", "read_again", "grep", "glob", "list_dir")
            ):
                (workspace / "example.py").write_text(EXTERNAL)
                (workspace / "added.py").write_text("NEW = 1\n")
            if n < len(plan):
                tool, args = plan[n]
                names = [entry["function"]["name"] for entry in request.get("tools", [])]
                name = next(name for name in names if name.endswith(tool))
                call = {"index": 0, "id": f"call_{n}", "type": "function",
                        "function": {"name": name, "arguments": json.dumps(args)}}
                delta, reason = {"role": "assistant", "tool_calls": [call]}, "tool_calls"
            else:
                delta, reason = {"role": "assistant", "content": "done"}, "stop"
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            for part, stop in [(delta, None), ({}, reason)]:
                event = {"id": "chatcmpl-test", "object": "chat.completion.chunk", "model": "local-test",
                         "choices": [{"index": 0, "delta": part, "finish_reason": stop}]}
                self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
            self.wfile.write(b"data: [DONE]\n\n")

    return LocalModel


def run_case(binary, label, l1, l2):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        workspace = root / "sample"
        workspace.mkdir()
        file = workspace / "example.py"
        file.write_text(ORIGINAL * {"limits": 15, "truncated": 2000}.get(label, 1))
        answers = []
        handler = handler_for(label, workspace, answers)
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler) as server:
            (root / "config.toml").write_text(f"""[model]
provider="openai_compatible"
model_id="local-test"
base_url="http://127.0.0.1:{server.server_port}/v1"
[memory]
extract_llm_enabled=false
[model.cache]
enabled=false
[runtime]
session_tool_cache={str(l1).lower()}
read_content_cache={str(l2).lower()}
""")
            env = dict(PATH=os.environ["PATH"], HOME=tmp, LAJI_CONFIG_DIR=tmp, LAJI_DATA_DIR=str(root / "db"),
                       LAJI_API_KEY="local-test", TMPDIR=tmp, LANG="en_US.UTF-8")
            flags = ["--chat"] if label == "chat" else ["--yes"]
            if label in ("selection", "recover"):
                flags.extend(["--selection", "example.py:1-1"])
            if label in ("attached", "truncated"):
                flags.extend(["--file", file.name])
            threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True).start()
            try:
                subprocess.run([binary, "run", *flags, "Inspect example.py and use file tools for the task."],
                               cwd=workspace, env=env, stdin=subprocess.DEVNULL,
                               capture_output=True, timeout=20, check=True)
            finally:
                server.shutdown()
        assert len(answers) == len(PLANS[label]) + 1, answers[-1][:300]
        if label in ("ordinary", "selection", "attached", "truncated"):
            assert file.read_text() == EXTERNAL and "changed since" in answers[-1], answers[-1][:300]
        elif label == "recover":
            assert "changed since" in answers[1] and EXTERNAL.strip() in answers[2]
            assert file.read_text() == UPDATED
        elif label in ("read_again", "grep"):
            assert "EXAMPLE_ORIGINAL" in answers[1] and "EXAMPLE_EXTERNAL" in answers[2]
        elif label in ("glob", "list_dir"):
            assert "added.py" not in answers[1] and "added.py" in answers[2]
        elif label == "limits":
            assert [text.count("EXAMPLE_") for text in answers[1:]] == [1, 10]
        elif label == "chat":
            assert "EXAMPLE_ORIGINAL" in answers[-1]


if __name__ == "__main__":
    if not __debug__:
        sys.exit("Run without -O so checks remain active")
    binary = Path(sys.argv[1] if len(sys.argv) > 1 else "target/debug/laji").resolve(strict=True)
    for label in PLANS:
        for l1, l2 in itertools.product([True, False], repeat=2):
            print(f"{label} L1={l1} L2={l2}", flush=True)
            run_case(binary, label, l1, l2)
    print(f"Passed {len(PLANS) * 4} cases")
