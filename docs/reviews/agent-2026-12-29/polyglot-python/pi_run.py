"""Paired Pi CLI benchmark. Never give the account secret to Pi."""

import http.client
import json
import secrets
import shutil
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import bench
from bench import BASE, PROFILE

NODE = Path(shutil.which("node")).resolve()
RG = Path(shutil.which("rg")).resolve()
CLI = (BASE / "pi/node_modules/.bin/pi").resolve()
TOKEN = secrets.token_hex(32)


class Relay(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        size = int(self.headers.get("Content-Length", 0))
        if (
            self.path != "/v1/chat/completions"
            or self.headers.get("Authorization") != "Bearer " + TOKEN
            or not 0 < size < 2000000
        ):
            return self.send_error(403)
        data = self.rfile.read(size)
        if json.loads(data).get("model") != PROFILE["model_id"]:
            return self.send_error(403)
        headers = {
            "Content-Type": "application/json",
            "Authorization": "Bearer " + PROFILE["api_key"],
            **PROFILE.get("extra_headers", {}),
        }
        conn = http.client.HTTPSConnection("opencode.ai", timeout=150)
        try:
            conn.request("POST", "/zen/go/v1/chat/completions", data, headers)
            resp = conn.getresponse()
            if resp.status != 200:
                print("gateway", resp.status, flush=True)
                return self.send_error(resp.status)
            self.send_response(200)
            self.send_header("Content-Type", resp.getheader("Content-Type", "text/event-stream"))
            self.end_headers()
            while chunk := resp.read1(65536):
                self.wfile.write(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except (OSError, http.client.HTTPException) as e:
            print("relay", type(e).__name__, flush=True)
            self.send_error(502)
        finally:
            conn.close()


def env_for(home):
    agent = home / ".pi/agent"
    agent.mkdir(parents=True)
    model = {
        "id": PROFILE["model_id"],
        "name": PROFILE["model_id"],
        "reasoning": True,
        "input": ["text"],
        "contextWindow": 131072,
        "maxTokens": 16384,
        "compat": {
            "supportsDeveloperRole": False,
            "supportsReasoningEffort": False,
            "supportsUsageInStreaming": True,
            "supportsStore": False,
        },
    }
    provider = {
        "baseUrl": f"http://127.0.0.1:{PORT}/v1",
        "api": "openai-completions",
        "apiKey": TOKEN,
        "models": [model],
    }
    (agent / "models.json").write_text(json.dumps({"providers": {"benchmark": provider}}))
    return {
        "HOME": str(home),
        "TMPDIR": str(home),
        "PATH": f"{NODE.parent}:{RG.parent}:/usr/bin:/bin",
        "PI_CODING_AGENT_DIR": str(agent),
        "PI_OFFLINE": "1",
        "PI_BENCH_TOKEN": TOKEN,
    }


def invoke(ws, env, filename, prompt, second):
    home = ws.parent
    allowed = " ".join("(subpath " + json.dumps(str(s)) + ")" for s in (home, BASE / "pi", NODE, RG))
    prefs = f"""(version 1)
(deny default)
(allow process-exec* (literal "{NODE}") (literal "{RG}"))
(allow process-fork)
(allow file-read-metadata)
(allow file-read* file-map-executable {allowed}
 (subpath "/usr") (subpath "/System") (subpath "/dev") (subpath "/private/etc")
 (subpath "/private/preboot") (subpath "/private/var/db") (subpath "/Library/Apple")
 (literal "/") (literal "/private") (literal "/private/tmp"))
(allow file-write* (subpath "{home}") (literal "/dev/null"))
(allow network-outbound (remote ip "localhost:{PORT}"))
(allow sysctl-read)
(allow process-info* (target same-sandbox))
(allow signal (target same-sandbox))
(allow mach-lookup)"""
    cmd = (
        [
            "/usr/bin/sandbox-exec",
            "-p",
            prefs,
            str(NODE),
            str(CLI),
            "--provider",
            "benchmark",
            "--model",
            PROFILE["model_id"],
            "--mode",
            "json",
            "--print",
            "--tools",
            "read,edit,write,grep,find,ls",
            "--no-extensions",
            "--no-mcp",
            "--no-skills",
            "--no-prompt-templates",
            "--no-themes",
            "--no-context-files",
            "--no-approve",
            "--offline",
            "--session",
            str(home / "session.jsonl"),
            "--",
        ]
        + ([] if second else ["@" + filename])
        + [prompt]
    )
    t = time.monotonic()
    try:
        proc = subprocess.run(
            cmd, check=False, cwd=ws, env=env, capture_output=True, stdin=subprocess.DEVNULL, timeout=180
        )
        rc = proc.returncode
        body = proc.stdout
        if rc:
            print("Pi exited", rc, flush=True)
    except subprocess.TimeoutExpired as e:
        rc, body = 124, e.stdout or b""
    seconds = round(time.monotonic() - t, 3)
    calls = []
    usage = []
    errors = []
    for line in body.splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if ev.get("type") == "tool_execution_start":
            calls.append(ev["toolName"])
        msg = ev.get("message", {})
        if ev.get("type") == "message_end" and msg.get("role") == "assistant":
            usage.append(msg.get("usage", {}))
            if msg.get("stopReason") in ("error", "aborted"):
                errors.append(msg["stopReason"])
                print("Pi model call", msg["stopReason"], flush=True)
    return {
        "rc": rc,
        "seconds": seconds,
        "input_tokens": sum(u.get(k, 0) for u in usage for k in ["input", "cacheRead", "cacheWrite"]),
        "output_tokens": sum(u.get("output", 0) for u in usage),
        "tool_count": len(calls),
        "tools": calls,
        "errors": errors,
    }


if __name__ == "__main__":
    with ThreadingHTTPServer(("127.0.0.1", 0), Relay) as server:
        PORT = server.server_port
        threading.Thread(target=server.serve_forever, daemon=True).start()
        bench.env_for = env_for
        bench.invoke = invoke
        bench.OUT = BASE / "pi-results"
        try:
            bench.main()
        finally:
            server.shutdown()
