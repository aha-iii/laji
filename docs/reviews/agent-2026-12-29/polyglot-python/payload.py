"""Local synthetic OK response. Record lengths and tool names only."""

import json
import statistics
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import bench
import pi_run
from grade import BASE, TASKS, files


def plain(x):
    return (
        x
        if isinstance(x, str)
        else "\n".join(item.get("text", "") for item in x if isinstance(item, dict))
    )


def size(value):
    return len(json.dumps(value, separators=(",", ":"), ensure_ascii=False).encode())


class Mock(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        data = json.loads(body)
        tools = data.get("tools", [])
        messages = data["messages"]
        m = {
            role: sum(size(x) for x in messages if x["role"] == role)
            for role in ("system", "user", "developer")
        }
        m.update(
            bytes=len(body),
            schema=size(tools),
            tool_names=[t["function"]["name"] for t in tools],
            starter_first_line=any(
                starter.strip().splitlines()[0] in plain(x["content"]) for x in messages
            ),
            request_options={
                k: data[k]
                for k in (
                    "max_tokens",
                    "max_completion_tokens",
                    "temperature",
                    "reasoning_effort",
                    "thinking",
                )
                if k in data
            },
        )
        system = "\n".join(plain(x["content"]) for x in messages if x["role"] == "system")
        m.update(
            read_first="Read and search before editing" in system,
            attachment_coverage="@" in system and "Page or Cite coverage" in system,
            explicit_read="must be confirmed with" in system,
            verbatim=any(
                starter.strip() in plain(x["content"]) for x in messages if x["role"] == "user"
            ),
            starter_lines=all(
                any(line.strip() in plain(x["content"]) for x in messages if x["role"] == "user")
                for line in starter.splitlines()
                if line.strip()
            ),
        )
        results.append(m)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in [({"role": "assistant", "content": "OK"}, None), ({}, "stop")]:
            event = {
                "id": "chatcmpl-test",
                "object": "chat.completion.chunk",
                "model": bench.PROFILE["model_id"],
                "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
            }
            self.wfile.write(("data: " + json.dumps(event) + "\n\n").encode())
        self.wfile.write(b"data: [DONE]\n\n")


if __name__ == "__main__":
    samples = {}
    bench.PROFILE.update(api_key="test", extra_headers={})
    with ThreadingHTTPServer(("127.0.0.1", 0), Mock) as server:
        pi_run.PORT = server.server_port
        threading.Thread(target=server.serve_forever, daemon=True).start()
        for task in sorted(TASKS.iterdir()):
            sample = samples[task.name] = {}
            filename = files(task)["solution"][0]
            starter = (task / filename).read_text()
            for key, runner in [("laji", bench), ("pi", pi_run)]:
                with tempfile.TemporaryDirectory(dir=BASE) as td:
                    home = Path(td)
                    env = runner.env_for(home)
                    if key == "laji":
                        cfg = home / "config.toml"
                        cfg.write_text(
                            cfg.read_text().replace(
                                "https://opencode.ai/zen/go/v1", f"http://127.0.0.1:{pi_run.PORT}/v1"
                            )
                        )
                    ws = home / "exercise"
                    ws.mkdir()
                    (ws / filename).write_text(starter)
                    results = []
                    record = runner.invoke(ws, env, filename, bench.first_message(task, filename), False)
                    assert record["rc"] == 0 and len(results) == 1 and not record["errors"], (
                        key,
                        task,
                        record,
                    )
                    sample[key] = results[0]
            if len(samples) == 1:
                print(sample, flush=True)
        server.shutdown()
    bench.save(BASE / "payload.json", samples)
    for agent in ("laji", "pi"):
        print(
            agent,
            {
                k: statistics.median(v[agent][k] for v in samples.values())
                for k in ["bytes", "schema", "system", "user"]
            },
        )
