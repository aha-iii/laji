#!/usr/bin/env python3
"""Publish an update set (Windows or macOS) to the generic feed over SFTP.

Uploads the artifacts electron-builder produced in `apps/laji-agent/release`
to the web root that `electron-updater`'s generic provider reads:

    <NERVE_UPDATE_URL>/win/latest.yml      (win platform)
    <NERVE_UPDATE_URL>/mac/latest-mac.yml  (mac platform)

Safety rules baked in:
  * the manifest is validated against the local files (name + size + sha512)
    before anything is sent — a manifest pointing at a file we do not have
    makes every client 404;
  * the manifest goes up last, via a temp name + rename, so a client never
    reads a half-written manifest;
  * default is `--dry-run`; nothing touches the server without `--apply`.

Credentials are never stored in the repo: pass them through the environment
(`UPDATE_HOST` / `UPDATE_USER` / `UPDATE_PASSWORD`) or type the password at the
prompt. Requires `paramiko` (already available in this workspace's Python).

Usage:
    python scripts/pack/publish-update.py                        # plan a win upload
    python scripts/pack/publish-update.py --apply                # upload it
    python scripts/pack/publish-update.py --platform mac         # plan a mac upload
    python scripts/pack/publish-update.py --platform mac --apply
    python scripts/pack/publish-update.py --dir other/release --apply
"""

from __future__ import annotations

import argparse
import base64
import getpass
import hashlib
import os
import re
import sys
from pathlib import Path


# Manifest name and default web-root subdirectory per platform. `os` matches the
# `${os}` electron-builder substitutes into `publish.url`.
MANIFESTS = {"win": "latest.yml", "mac": "latest-mac.yml"}
REMOTE_DIRS = {"win": "/usr/share/nginx/html/laji/win", "mac": "/usr/share/nginx/html/laji/mac"}


def parse_manifest(text: str) -> dict[str, str]:
    """Minimal reader for the flat keys electron-builder writes to latest.yml."""
    out: dict[str, str] = {}
    for line in text.splitlines():
        m = re.match(r"^\s*(version|path|sha512|releaseDate):\s*(.+?)\s*$", line)
        if m:
            out[m.group(1)] = m.group(2).strip().strip("'\"")
    return out


def parse_manifest_files(text: str) -> list[dict[str, str]]:
    """Reader for the `files:` list; macOS manifests reference every artifact there."""
    out: list[dict[str, str]] = []
    current: dict[str, str] | None = None
    in_files = False
    for line in text.splitlines():
        if re.match(r"^files:\s*$", line):
            in_files = True
            continue
        if not in_files:
            continue
        m = re.match(r"^\s*-\s*url:\s*(.+?)\s*$", line)
        if m:
            current = {"url": m.group(1).strip().strip("'\"")}
            out.append(current)
            continue
        m = re.match(r"^\s+(sha512|size):\s*(.+?)\s*$", line)
        if m and current is not None:
            current[m.group(1)] = m.group(2).strip().strip("'\"")
            continue
        if re.match(r"^\S", line):
            in_files = False
    return out


def sha512_base64(path: Path) -> str:
    h = hashlib.sha512()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return base64.b64encode(h.digest()).decode()


def plan(release_dir: Path, platform: str) -> tuple[dict[str, str], list[Path]]:
    manifest_name = MANIFESTS[platform]
    manifest_path = release_dir / manifest_name
    if not manifest_path.is_file():
        sys.exit(
            f"error: {manifest_path} not found — build first "
            f"({'scripts/pack/pack-mac.sh' if platform == 'mac' else 'scripts/pack/pack-code-windows.ps1'})"
        )
    text = manifest_path.read_text(encoding="utf-8")
    manifest = parse_manifest(text)
    if "version" not in manifest:
        sys.exit(f"error: {manifest_name} is missing version")

    entries = {e["url"]: e for e in parse_manifest_files(text) if e.get("url")}
    if platform == "mac":
        # Squirrel.Mac downloads every artifact listed (zip for the update, dmg for humans).
        names = list(entries)
        if not names and manifest.get("path"):
            names = [manifest["path"]]
    else:
        if not manifest.get("path"):
            sys.exit(f"error: {manifest_name} is missing path")
        names = [manifest["path"]]
    if not names:
        sys.exit(f"error: {manifest_name} lists no artifacts")

    files: list[Path] = []
    for name in names:
        artifact = release_dir / name
        if not artifact.is_file():
            sys.exit(
                f"error: {manifest_name} points at '{name}' but {release_dir} has "
                f"{sorted(p.name for p in release_dir.iterdir() if p.is_file())}\n"
                "       rebuild so the manifest and the artifacts agree"
            )
        entry = entries.get(name, {})
        expected = entry.get("sha512") or (manifest.get("sha512") if name == manifest.get("path") else "")
        if expected:
            actual = sha512_base64(artifact)
            if actual != expected:
                sys.exit(
                    f"error: sha512 mismatch for {artifact.name}\n"
                    f"       {manifest_name}: {expected}\n"
                    f"       on disk: {actual}\n"
                    "       electron-updater would reject this download; rebuild"
                )
        size = entry.get("size")
        if size and str(artifact.stat().st_size) != size:
            sys.exit(f"error: size mismatch for {artifact.name} (manifest {size}, disk {artifact.stat().st_size})")
        files.append(artifact)
        blockmap = artifact.with_name(artifact.name + ".blockmap")
        if blockmap.is_file():
            files.append(blockmap)
        elif platform == "win":
            print(f"note: no {blockmap.name} — differential download will be unavailable")
    files.append(manifest_path)
    return manifest, files


def upload(
    host: str, user: str, password: str, remote_dir: str, manifest_name: str, files: list[Path]
) -> None:
    import paramiko  # imported late so --dry-run works without it

    transport = paramiko.Transport((host, 22))
    transport.start_client(timeout=20)
    # 只走密码，不去试本机 agent/key：那些尝试会先耗掉 sshd 的 MaxAuthTries，
    # 服务器会直接回 Authentication failed（即使密码是对的）。
    transport.auth_password(user, password, fallback=False)
    sftp = paramiko.SFTPClient.from_transport(transport)
    assert sftp is not None
    try:
        mkdir_p(sftp, remote_dir)
        for path in files:
            # The manifest travels under a temp name and is renamed at the end.
            temp = path.name + ".upload" if path.name == manifest_name else path.name
            target = f"{remote_dir}/{temp}"
            print(f"  -> {path.name}  ({path.stat().st_size / 1e6:.1f} MB)")
            sftp.put(str(path), target, confirm=True)
        sftp.posix_rename(f"{remote_dir}/{manifest_name}.upload", f"{remote_dir}/{manifest_name}")
    finally:
        sftp.close()
        transport.close()


def mkdir_p(sftp, remote_dir: str) -> None:
    parts: list[str] = []
    for part in remote_dir.strip("/").split("/"):
        parts.append(part)
        current = "/" + "/".join(parts)
        try:
            sftp.stat(current)
        except IOError:
            sftp.mkdir(current)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", default="apps/laji-agent/release", help="release directory to publish")
    ap.add_argument("--platform", choices=sorted(MANIFESTS), default="win", help="which feed to publish to")
    ap.add_argument("--remote-dir", default=None, help="web root subdirectory (default: per platform)")
    ap.add_argument("--apply", action="store_true", help="actually upload (default: plan only)")
    args = ap.parse_args()

    platform = args.platform
    manifest_name = MANIFESTS[platform]
    remote_dir = args.remote_dir or REMOTE_DIRS[platform]
    release_dir = Path(args.dir).resolve()
    manifest, files = plan(release_dir, platform)

    host = os.environ.get("UPDATE_HOST", "113.250.181.78")
    user = os.environ.get("UPDATE_USER", "root")
    base_url = os.environ.get("UPDATE_BASE_URL", f"http://{host}/laji")

    print(f"version : {manifest['version']}")
    print(f"target  : {user}@{host}:{remote_dir}/")
    print(f"feed    : {base_url}/{platform}/{manifest_name}")
    print("files   :")
    for path in files:
        print(f"  - {path.name}  ({path.stat().st_size / 1e6:.1f} MB)")

    if not args.apply:
        print("\ndry run — add --apply to upload")
        return

    password = os.environ.get("UPDATE_PASSWORD") or getpass.getpass(f"password for {user}@{host}: ")
    upload(host, user, password, remote_dir, manifest_name, files)
    print("\nupload ok; verify with:")
    print(f"  curl -s {base_url}/{platform}/{manifest_name}")
    print(f"  curl -sI '{base_url}/{platform}/{manifest['path']}'")


if __name__ == "__main__":
    main()
