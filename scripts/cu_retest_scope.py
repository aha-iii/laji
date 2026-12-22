"""Helpers for an isolated macOS retest. Never send global pointer/key events."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time
from urllib.parse import urlsplit


R28_DRIVER_SHA256 = "d8de541c75b5d7c3ee0995646bef4840caff02596dc83029fd4c29206a973a29"


def scope_environment(chrome, batch, port, window, title, helper):
    """chrome must be the live subprocess.Popen handle created by this batch."""
    root = Path(batch).resolve()
    if (not any(root.is_relative_to(Path("/tmp/cu-retest", batch_id).resolve())
                for batch_id in ("r26", "r27", "r28"))
            or not isinstance(chrome, subprocess.Popen) or chrome.poll() is not None
            or type(window) is not int or window <= 0 or not title.strip()):
        raise RuntimeError("unverified test process or window")
    profiles = [x.split("=", 1)[1] for x in chrome.args if x.startswith("--user-data-dir=")]
    if (Path(chrome.args[0]).name != "Google Chrome" or len(profiles) != 1
            or Path(profiles[0]).resolve() != root / "chrome"
            or f"--remote-debugging-port={port}" not in chrome.args):
        raise RuntimeError("dedicated Chrome profile or port not verified")
    helper = Path(helper)
    if root.is_relative_to(Path("/tmp/cu-retest/r28").resolve()):
        if (not helper.is_absolute() or helper.is_symlink() or not helper.is_file()
                or hashlib.sha256(helper.read_bytes()).hexdigest() != R28_DRIVER_SHA256):
            raise RuntimeError("unverified R28 helper")
    helper = helper.resolve(strict=True)
    if helper.parent.name != "isolated" or helper.name != "laji-cu":
        raise RuntimeError("use the isolated helper only")
    settings = {"LAJI_CU_HELPER": str(helper),
                "LAJI_CU_TEST_WINDOW": f"{chrome.pid}:{window}:{title}"}
    # Read-only challenge. Normal builds without the restriction must not pass.
    for bound in (False, True):
        env = os.environ.copy()
        env.pop("LAJI_CU_TEST_WINDOW", None)
        if bound:
            env.update(settings)
        p = subprocess.run([str(helper), "--headless"], env=env, check=True, timeout=10,
                           input='{"id":1,"op":"ping"}\n', text=True, capture_output=True)
        reply, = [json.loads(line) for line in p.stdout.splitlines() if line.startswith("{")]
        if bound:
            if reply.get("ok") is not True or reply.get("data") != {
                    "restricted": True, "pid": chrome.pid, "window": window}:
                raise RuntimeError("wrong window or missing restriction")
        elif reply.get("ok") is not False or reply.get("code") != "E_TARGET_MISMATCH":
            raise RuntimeError("unrestricted driver")
    return settings


def send_to_test_composer(harness, text, attempt, preflight):
    """Use only the isolated Electron renderer. Report this transport separately."""
    preflight()
    c = harness.connect(harness.WEB_PORT, "index.html")
    try:
        url = urlsplit(c.url())
        if (url.scheme != "http" or url.hostname not in ("127.0.0.1", "localhost")
                or url.port != harness.VITE_PORT or url.path != "/index.html"):
            raise RuntimeError("not the test renderer")
        c.eval(harness.PROBE)
        if not c.eval("""(()=>{const a=document.querySelectorAll('textarea');
            if(a.length!==1 || a[0].disabled || a[0].readOnly || a[0].value ||
               !a[0].getClientRects().length) return false;
            a[0].focus();return document.activeElement===a[0]})()"""):
            raise RuntimeError("no unique empty test composer")
        c.call("Input.insertText", {"text": text})
        preflight()
        if c.eval("document.activeElement.tagName==='TEXTAREA' && document.activeElement.value") != text:
            raise RuntimeError("composer focus or text changed")
        offset = len(harness.sends(c))
        for kind in ("keyDown", "keyUp"):
            c.call("Input.dispatchKeyEvent", {"type":kind, "key":"Enter", "code":"Enter",
                                              "windowsVirtualKeyCode":13, "nativeVirtualKeyCode":36})
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            for event in harness.sends(c)[offset:]:
                if (event["kind"] == "keydown" and event["key"] == "Enter"
                        and not event["composing"] and not event["repeat"]):
                    return {"t_send":event["ms"], "send":event, "attempt":attempt,
                            "typed_len":len(text), "input_transport":"isolated_renderer"}
            time.sleep(.05)
        raise RuntimeError("no submission evidence, do not retry automatically")
    finally:
        c.close()
