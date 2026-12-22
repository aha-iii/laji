"""Probe only the unbound, headless R27 acceptance driver. No window queries or input."""
import hashlib
import json
import os
from pathlib import Path
import subprocess

binary = Path(__file__).resolve().parents[1] / "target/release/r27/isolated/laji-cu"
if binary.is_symlink() or hashlib.sha256(binary.read_bytes()).hexdigest() != "d8de541c75b5d7c3ee0995646bef4840caff02596dc83029fd4c29206a973a29":
    raise RuntimeError("expected frozen R27 isolated driver")
requests = [{"op": "status"}, {"op": "ping"}, {"op": "frame"}, {"op": "read"},
            {"op": "monitor", "action": "status"}, {"op": "list_apps"}, {"op": "get_app"}]
for raw in (None, "", "0:0:invalid"):
    env = dict(os.environ, LAJI_CU_UI="0")
    env.pop("LAJI_CU_TEST_WINDOW", None)
    if raw is not None:
        env["LAJI_CU_TEST_WINDOW"] = raw
    payload = "".join(json.dumps(dict(req, id=i)) + "\n" for i, req in enumerate(requests))
    run = subprocess.run([str(binary), "--headless"], input=payload, env=env, text=True,
                         capture_output=True, timeout=10, check=True)
    replies = [json.loads(line) for line in run.stdout.splitlines()]
    if len(replies) != len(requests):
        raise RuntimeError("unexpected reply count")
    for i, reply in enumerate(replies):
        if reply.get("id") != i:
            raise RuntimeError("unexpected reply id")
        if i == 0:
            fields = {"restricted", "version", "ax_trusted", "screen_capture", "paused", "stopped"}
            data = reply.get("data", {})
            if (reply.get("ok") is not True or set(data) != fields or data.get("restricted") is not True
                    or not isinstance(data["version"], str)
                    or any(type(data[k]) is not bool for k in fields - {"version"})):
                raise RuntimeError("unexpected status schema")
        elif reply.get("ok") is not False or reply.get("code") != "E_TARGET_MISMATCH":
            raise RuntimeError("expected rejection for " + requests[i]["op"])
print("3 restricted status schemas and 18 offline refusals passed")
