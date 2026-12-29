"""Offline control: attached single file, identical patch with and without rereading."""

import json
import statistics
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import bench
from grade import BASE, TASKS, files

NAME = "example.py"
START = "def double(n):\n    pass\n"
END = START.replace("pass", "return 2 * n")


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        step = len(sizes)
        sizes.append(len(body))
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if step < len(plan):
            name = plan[step]
            args = {"path": NAME}
            if name == "apply_patch":
                args["hunks"] = (
                    [{"old": START.rstrip("\n"), "new": END.rstrip("\n")}]
                    if replay
                    else [{"old": "    pass", "new": "    return 2 * n"}]
                )
            tool = {
                "index": 0,
                "id": "call_" + str(step),
                "type": "function",
                "function": {"name": "builtin__" + name, "arguments": json.dumps(args)},
            }
            msg, finish = {"role": "assistant", "tool_calls": [tool]}, "tool_calls"
        else:
            msg, finish = {"role": "assistant", "content": "OK"}, "stop"
        for delta, reason in [(msg, None), ({}, finish)]:
            event = {
                "id": "chatcmpl-test",
                "object": "chat.completion.chunk",
                "model": bench.PROFILE["model_id"],
                "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
            }
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


if __name__ == "__main__":
    bench.PROFILE.update(api_key="test", extra_headers={})
    samples = []
    with ThreadingHTTPServer(("127.0.0.1", 0), Mock) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        replay = "--replay" in sys.argv
        for task in sorted(TASKS.iterdir()) if replay else range(5):
            prompt = "Implement double in example.py."
            if replay:
                NAME = files(task)["solution"][0]
                START = (task / NAME).read_text()
                END = (BASE / "laji" / task.name / "answer1.txt").read_text()
                prompt = bench.first_message(task, NAME)
            for plan in (["apply_patch"], ["read_file", "apply_patch"]):
                with tempfile.TemporaryDirectory(dir=BASE) as td:
                    home = Path(td)
                    env = bench.env_for(home)
                    cfg = home / "config.toml"
                    cfg.write_text(
                        cfg.read_text().replace(
                            "https://opencode.ai/zen/go/v1", f"http://127.0.0.1:{server.server_port}/v1"
                        )
                    )
                    ws = home / "exercise"
                    ws.mkdir()
                    (ws / NAME).write_text(START)
                    sizes = []
                    attempt = bench.invoke(ws, env, NAME, prompt, False)
                    samples.append(
                        {
                            "task": task.name if replay else "double",
                            "plan": plan,
                            "rc": attempt["rc"],
                            "calls": attempt["tools"],
                            "changed_correctly": (ws / NAME).read_text().rstrip("\n")
                            == END.rstrip("\n"),
                            "bytes": sizes,
                        }
                    )
        server.shutdown()
    bench.save(BASE / ("edit-replay.json" if replay else "edit-probe.json"), samples)
    for group in (samples[::2], samples[1::2]):
        print(
            group[0],
            sum(r["changed_correctly"] for r in group),
            statistics.median(sum(r["bytes"]) for r in group),
        )
