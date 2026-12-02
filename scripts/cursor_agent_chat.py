#!/usr/bin/env python3
"""Minimal Cursor Cloud Agents API → single user-visible reply (no repo)."""
import json
import os
import sys
import urllib.error
import urllib.request


def api(key: str, method: str, url: str, body: dict | None = None) -> dict:
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(
        url,
        data=data,
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
        method=method,
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as resp:
            raw = resp.read()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        err = e.read(2000).decode("utf-8", "replace")
        raise RuntimeError(f"HTTP {e.code} {url}: {err}") from e


def stream_text(key: str, stream_url: str) -> str:
    req = urllib.request.Request(
        stream_url,
        headers={"Authorization": f"Bearer {key}", "Accept": "text/event-stream"},
        method="GET",
    )
    assistant: list[str] = []
    result: str | None = None
    event_name = ""
    data_line = ""

    def flush_event() -> None:
        nonlocal result, event_name, data_line
        if not event_name and not data_line:
            return
        if event_name == "assistant" and data_line:
            try:
                v = json.loads(data_line)
                t = v.get("text")
                if isinstance(t, str):
                    assistant.append(t)
            except json.JSONDecodeError:
                pass
        elif event_name == "result" and data_line:
            try:
                v = json.loads(data_line)
                t = v.get("text")
                if isinstance(t, str) and t.strip():
                    result = t
            except json.JSONDecodeError:
                pass
        event_name = ""
        data_line = ""

    with urllib.request.urlopen(req, timeout=300) as resp:
        buf = ""
        while True:
            chunk = resp.read(4096)
            if not chunk:
                break
            buf += chunk.decode("utf-8", "replace")
            while "\n" in buf:
                line, buf = buf.split("\n", 1)
                line = line.rstrip("\r")
                if line == "":
                    flush_event()
                    continue
                if line.startswith("event:"):
                    event_name = line[6:].strip()
                elif line.startswith("data:"):
                    part = line[5:].strip()
                    data_line = part if not data_line else f"{data_line}\n{part}"
        flush_event()
    if result:
        return result.strip()
    return "".join(assistant).strip()


def ask(key: str, user: str, system: str) -> str:
    base = os.environ.get("CURSOR_API_BASE", "https://api.cursor.com").rstrip("/")
    prompt = f"{system.strip()}\n\n## User\n{user.strip()}"
    body = {
        "prompt": {"text": prompt},
        "mode": "agent",
        "autoCreatePR": False,
        "model": {"id": "composer-2.5", "params": [{"id": "fast", "value": "true"}]},
    }
    created = api(key, "POST", f"{base}/v1/agents", body)
    agent_id = created["agent"]["id"]
    run_id = created["run"]["id"]
    stream_url = f"{base}/v1/agents/{agent_id}/runs/{run_id}/stream"
    return stream_text(key, stream_url)


def main() -> int:
    key = os.environ.get("CURSOR_API_KEY", "").strip()
    if not key:
        print("CURSOR_API_KEY required", file=sys.stderr)
        return 1
    user = sys.argv[1] if len(sys.argv) > 1 else "Redis 和 Memcached 怎么选？2～4 句。"
    system = (
        "You are a helpful assistant. Reply in Simplified Chinese. "
        "Lead with the answer; use clear structure (short paragraphs or one small table). "
        "Do not use ### numbered audit sections unless asked."
    )
    print(ask(key, user, system))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
