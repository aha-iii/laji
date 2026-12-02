#!/usr/bin/env python3
"""Merge the per-arch latest-mac.yml files of a `pack-mac.sh --both` build.

electron-builder writes a fresh `latest-mac.yml` for every `--mac --<arch>` run, so after
building both arches the manifest only describes whichever arch ran last. Squirrel.Mac
picks its download out of `files` by matching the running arch, so an Intel client would
otherwise be offered the arm64 zip and the update would fail.

File names come straight from the per-arch manifests: electron-builder only appends
`-${arch}` for the non-default arch (`Laji Agent-2.0.11.dmg` vs `...-arm64.dmg`), so
guessing them here would break on the next naming change.

usage: merge-mac-yml.py <release-dir> <arch> [<arch> ...]
"""

from __future__ import annotations

import sys
from pathlib import Path


def parse_manifest(text: str) -> tuple[str, str, list[dict[str, str]]]:
    """Pull version / releaseDate / files out of a flat electron-builder manifest."""
    version = ""
    release_date = ""
    files: list[dict[str, str]] = []
    current: dict[str, str] | None = None
    for line in text.splitlines():
        stripped = line.strip()
        if line.startswith("version:"):
            version = stripped.split(":", 1)[1].strip().strip("'\"")
        elif line.startswith("releaseDate:"):
            release_date = stripped.split(":", 1)[1].strip().strip("'\"")
        elif stripped.startswith("- url:"):
            if current is not None:
                files.append(current)
            current = {"url": stripped.split(":", 1)[1].strip().strip("'\"")}
        # Only the indented fields belong to the entry: the top-level `path:` / `sha512:`
        # pair at the end of the file would otherwise overwrite the last entry's digest.
        elif current is not None and line[:1].isspace() and stripped.startswith("sha512:"):
            current["sha512"] = stripped.split(":", 1)[1].strip()
        elif current is not None and line[:1].isspace() and stripped.startswith("size:"):
            current["size"] = stripped.split(":", 1)[1].strip()
    if current is not None:
        files.append(current)
    return version, release_date, files


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    release = Path(argv[1]).resolve()
    archs = argv[2:]

    version = ""
    release_date = ""
    merged: list[dict[str, str]] = []
    seen: set[str] = set()
    for arch in archs:
        path = release / f"latest-mac-{arch}.yml"
        if not path.is_file():
            print(f"error: {path} not found — keep the per-arch manifests before merging", file=sys.stderr)
            return 1
        arch_version, arch_date, files = parse_manifest(path.read_text(encoding="utf-8"))
        if not arch_version:
            print(f"error: {path.name} has no version", file=sys.stderr)
            return 1
        if not files:
            print(f"error: {path.name} lists no files", file=sys.stderr)
            return 1
        version = version or arch_version
        if arch_version != version:
            print(f"error: {path.name} is {arch_version}, expected {version}", file=sys.stderr)
            return 1
        release_date = max(release_date, arch_date)
        for entry in files:
            url = entry.get("url", "")
            if not url:
                print(f"error: an entry in {path.name} has no url", file=sys.stderr)
                return 1
            if url in seen:
                continue
            seen.add(url)
            artifact = release / url
            if not artifact.is_file():
                print(f"error: {path.name} points at {url}, which is not in {release}", file=sys.stderr)
                return 1
            size = entry.get("size")
            if size and size.isdigit() and int(size) != artifact.stat().st_size:
                print(f"error: {url} is {artifact.stat().st_size} bytes, {path.name} says {size}", file=sys.stderr)
                return 1
            merged.append(entry)

    zips = [e for e in merged if e["url"].lower().endswith(".zip")]
    if not zips:
        print("error: no .zip entry — Squirrel.Mac cannot self-update from a dmg alone", file=sys.stderr)
        return 1
    primary = zips[0]

    lines = [f"version: {version}", "files:"]
    for entry in merged:
        lines += [
            f"  - url: {entry['url']}",
            f"    sha512: {entry.get('sha512', '')}",
            f"    size: {entry.get('size', '')}",
        ]
    lines += [f"path: {primary['url']}", f"sha512: {primary.get('sha512', '')}"]
    if release_date:
        lines.append(f"releaseDate: '{release_date}'")

    out = release / "latest-mac.yml"
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {out.name}: {', '.join(archs)} ({len(merged)} artifacts, {len(zips)} zip)")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
