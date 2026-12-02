"""把纯素材角色包封装成插件市场能直接装的 Release 资产（通用版）。

适用于 com.nerve.pet-char-* 系列素材包：包内只有 laji.plugin.toml + characters/。
同时把角色目录里的第一张帧图提升为 preview.png、第一个视频提升为 preview.webm，
落到 pluginhub/previews/ 供 catalog 的 preview 字段引用（走同一 jsDelivr CDN）。

用法::

    python scripts/pack-character-pack.py --pack-dir plugin-registry/plugins/pet-char-catgirl
"""

from __future__ import annotations

import argparse
import hashlib
import re
import shutil
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
PREVIEWS_DIR = REPO_ROOT / "pluginhub" / "previews"
COMPRESS_LEVEL = 3


def manifest_field(manifest: Path, key: str) -> str:
    text = manifest.read_text(encoding="utf-8")
    match = re.search(rf'^{key}\s*=\s*"([^"]+)"', text, re.MULTILINE)
    if match is None:
        raise SystemExit(f"no {key} in {manifest}")
    return match.group(1)


def build(pack_dir: Path, out: Path, previews: bool) -> int:
    manifest = pack_dir / "laji.plugin.toml"
    characters = pack_dir / "characters"
    if not characters.is_dir() or not any(characters.iterdir()):
        print(f"characters/ missing or empty: {characters}")
        return 1
    out.parent.mkdir(parents=True, exist_ok=True)
    out.unlink(missing_ok=True)
    count = 0
    with zipfile.ZipFile(out, "w", allowZip64=True) as zf:
        zf.write(manifest, "laji.plugin.toml", compress_type=zipfile.ZIP_DEFLATED, compresslevel=COMPRESS_LEVEL)
        count += 1
        for path in sorted(characters.rglob("*")):
            if not path.is_file():
                continue
            zf.write(
                path,
                f"characters/{path.relative_to(characters).as_posix()}",
                compress_type=zipfile.ZIP_DEFLATED,
                compresslevel=COMPRESS_LEVEL,
            )
            count += 1
    with zipfile.ZipFile(out) as zf:
        names = set(zf.namelist())
        problems = [n for n in ["laji.plugin.toml"] if n not in names]
        if not any(n.startswith("characters/") and zf.getinfo(n).file_size > 0 for n in names):
            problems.append("characters/**")
    if problems:
        out.unlink(missing_ok=True)
        print("zip 缺必需内容，已删除：\n  " + "\n  ".join(problems))
        return 1
    digest = hashlib.sha256()
    with out.open("rb") as fh:
        for chunk in iter(lambda: fh.read(8 * 1024 * 1024), b""):
            digest.update(chunk)

    preview_image = preview_video = ""
    if previews:
        PREVIEWS_DIR.mkdir(parents=True, exist_ok=True)
        pack_id = pack_dir.name
        character = next(d for d in sorted(characters.iterdir()) if d.is_dir())
        png = next((p for p in sorted(character.rglob("*.png")) if p.stat().st_size > 0), None)
        if png is not None:
            dest = PREVIEWS_DIR / f"{pack_id}.png"
            shutil.copyfile(png, dest)
            preview_image = f"previews/{dest.name}"
        webm = next((p for p in sorted(character.rglob("*.webm")) if p.stat().st_size > 0), None)
        if webm is not None:
            dest = PREVIEWS_DIR / f"{pack_id}.webm"
            shutil.copyfile(webm, dest)
            preview_video = f"previews/{dest.name}"

    version = manifest_field(manifest, "version")
    plugin_id = manifest_field(manifest, "id")
    asset = out.name
    print(f"packed: {out}")
    print(f"  files   : {count}")
    print(f"  size    : {out.stat().st_size / 1024 / 1024:.1f} MB")
    print(f"  sha256  : {digest.hexdigest()}")
    print(
        "\nindex.json 行：\n"
        "  {\n"
        f'    "id": "{plugin_id}",\n'
        f'    "version": "{version}",\n'
        f'    "asset": "{asset}",\n'
        f'    "tag": "{plugin_id.split(".")[-1]}-v{version}",\n'
        f'    "sha256": "{digest.hexdigest()}",\n'
        f'    "preview_image": "{preview_image}",\n'
        f'    "preview_video": "{preview_video}"\n'
        "  }"
    )
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="打包纯素材角色包的 Release 资产 zip")
    ap.add_argument("--pack-dir", type=Path, required=True)
    ap.add_argument("--version", default=None)
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument("--no-previews", action="store_true")
    args = ap.parse_args()
    version = args.version or manifest_field(args.pack_dir / "laji.plugin.toml", "version")
    pack_id = manifest_field(args.pack_dir / "laji.plugin.toml", "id").split(".")[-1]
    out = args.out or args.pack_dir / "dist" / f"{pack_id}-{version}-win-x64.zip"
    return build(args.pack_dir, out, not args.no_previews)


if __name__ == "__main__":
    import sys

    raise SystemExit(main())
