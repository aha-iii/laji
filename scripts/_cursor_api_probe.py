#!/usr/bin/env python3
"""One-off probe: Cursor API + optional local proxy. Reads CURSOR_API_KEY from env."""
import json
import os
import sys
import urllib.error
import urllib.request


def get(url: str, headers: dict) -> tuple[int, str]:
    req = urllib.request.Request(url, headers=headers, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return resp.status, resp.read(800).decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        return e.code, e.read(800).decode("utf-8", "replace")
    except Exception as e:
        return -1, str(e)


def post_chat(base: str, user: str) -> str:
    payload = {
        "model": "composer-2.5",
        "messages": [
            {
                "role": "system",
                "content": "Reply in Simplified Chinese. Be concise and clear.",
            },
            {"role": "user", "content": user},
        ],
        "max_tokens": 400,
        "temperature": 0.3,
    }
    req = urllib.request.Request(
        f"{base.rstrip('/')}/chat/completions",
        data=json.dumps(payload).encode(),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer laji-local",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=180) as resp:
        data = json.load(resp)
    return data["choices"][0]["message"]["content"]


def main() -> int:
    key = os.environ.get("CURSOR_API_KEY", "").strip()
    if not key:
        print("CURSOR_API_KEY missing", file=sys.stderr)
        return 1
    h = {"Authorization": f"Bearer {key}"}
    print("=== api.cursor.com /v1/models ===")
    print(get("https://api.cursor.com/v1/models", h))
    print("=== api.cursor.com /v1/chat/completions ===")
    try:
        payload = {
            "model": "composer-2.5",
            "messages": [{"role": "user", "content": "Redis还是Memcached？2句话"}],
            "max_tokens": 200,
        }
        req = urllib.request.Request(
            "https://api.cursor.com/v1/chat/completions",
            data=json.dumps(payload).encode(),
            headers={**h, "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=120) as resp:
            body = json.load(resp)
        print(body["choices"][0]["message"]["content"][:800])
    except Exception as e:
        print("chat err", e)
    for base in (
        os.environ.get("CURSOR_INFERENCE_BASE", ""),
        "http://127.0.0.1:8080/v1",
        "http://127.0.0.1:8787/v1",
    ):
        if not base:
            continue
        print(f"=== proxy chat {base} ===")
        try:
            print(post_chat(base, "Redis 还是 Memcached？2 句话。")[:1200])
        except Exception as e:
            print("err", e)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
