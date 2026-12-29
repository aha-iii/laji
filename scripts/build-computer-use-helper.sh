#!/usr/bin/env bash
# 编译 macOS 桌面手 laji-cu。
#
#   bash scripts/build-computer-use-helper.sh
#
# 产物：crates/laji-tools/bin/laji-cu（打包时由 electron-builder 放到 Resources/）。
# 只依赖 Xcode Command Line Tools 里的 swiftc，不引第三方库。
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
dir="$root/crates/laji-tools/computer_use"
src="$dir/helper.swift"
cdp="$dir/cdp.swift"
main="$dir/main.swift"
out="${LAJI_CU_OUT:-$root/crates/laji-tools/bin/laji-cu}"   # LAJI_CU_OUT：并行构建时各编各的，别抢同一个产物
flick_root="${FLICK_REPO:-$root/../flick}"
flick_bin="$flick_root/bin/flick-cu"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "Swift 助手仅用于 macOS，Windows 内置驱动随 Rust 工具一同打包" >&2
  exit 0
fi

# Prefer Flick's standalone driver binary when present (Option A: single source of truth,
# still bundled inside Laji as `laji-cu` so end users never install Flick separately).
if [[ "${LAJI_CU_USE_LOCAL:-0}" != "1" && -x "$flick_bin" ]]; then
  mkdir -p "$(dirname "$out")"
  cp "$flick_bin" "$out"
  chmod +x "$out"
  echo "已从 Flick 同步最新桌面驱动：$flick_bin -> $out"
  if [[ -x "$flick_root/target/release/flick" ]]; then
    cp "$flick_root/target/release/flick" "$(dirname "$out")/flick"
    chmod +x "$(dirname "$out")/flick"
    cp "$flick_bin" "$(dirname "$out")/flick-cu"
    chmod +x "$(dirname "$out")/flick-cu"
    echo "已从 Flick 同步独立引擎与驱动：$flick_root/target/release/flick + flick-cu -> $(dirname "$out")/"
  fi
else
  if ! command -v swiftc >/dev/null 2>&1; then
    echo "没有 swiftc。装 Xcode Command Line Tools：xcode-select --install" >&2
    exit 1
  fi

  mkdir -p "$(dirname "$out")"
  # -swift-version 5：helper 是单文件脚本，用不上 Swift 6 的严格并发检查，
  # 开了只会因为几个全局快照表报一堆 Sendable 错。
  # 影子桌面那块（CGVirtualDisplay 私有类）用 ObjC 编，再链进 Swift 主程序：
  # Swift 里没有这些类的声明，硬走运行时反射会踩 alloc 的坑。
  clang -O2 -fobjc-arc -c "$dir/shadow.m" -o "$dir/shadow.o"
  # 目录下所有 .swift 一起编：新增模块（session / policy / platform …）直接放进目录即可，
  # 不用每次改脚本。
  sources=("$dir"/*.swift)
  swiftc -O -swift-version 5 -import-objc-header "$dir/shadow.h" -o "$out" "${sources[@]}" "$dir/shadow.o"
  echo "已编译 $out"
fi

# 顺手自检：能起、能回 status。
if out_json="$("$out" --headless <<< '{"id":1,"op":"status"}' 2>/dev/null)"; then
  echo "$out_json" | head -1
  echo "提示：辅助功能/屏幕录制没授权时，status 里的布尔值是 false，去 系统设置 → 隐私与安全性 勾上运行 Laji 的进程。"
else
  echo "自检失败：$out 起不来" >&2
  exit 1
fi
