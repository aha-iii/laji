#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

# 在 WSL / Linux 内交叉检查（或构建）Windows 目标，验证 `#[cfg(windows)]` 分支能编译。
#
# 目标：x86_64-pc-windows-gnullvm（Rust tier 2，std 完整）。选它而不是 *-gnu：
#   - 不需要 sudo 安装 mingw-w64（llvm-mingw 是免安装 tarball，解到用户目录即可）；
#   - rusqlite bundled / ring / tree-sitter 的 C 代码由 llvm-mingw 的 clang 编译；
#   - protoc-bin-vendored 在宿主（Linux）运行，与目标无关。
#
# 用法：
#   bash scripts/cross-check-windows.sh            # cargo check --workspace --all-targets
#   bash scripts/cross-check-windows.sh --build    # 再 release 构建 laji(.exe) / laji_host.dll
#   bash scripts/cross-check-windows.sh --test     # 交叉编译测试二进制（不运行）
#
# 环境：
#   LLVM_MINGW_DIR  llvm-mingw 解压目录（默认 ~/opt/llvm-mingw）；
#                   获取：https://github.com/mstorsjo/llvm-mingw/releases 的 *-ucrt-ubuntu-*-x86_64.tar.xz
#   首次运行会 `rustup target add x86_64-pc-windows-gnullvm`。
#   Rust 版本由仓库根 rust-toolchain.toml 固定（1.93 交叉 Windows 会在 runtime 上 ICE）。

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! command -v cargo >/dev/null 2>&1 && [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.cargo/env"
fi

TARGET="x86_64-pc-windows-gnullvm"
LLVM_MINGW_DIR="${LLVM_MINGW_DIR:-$HOME/opt/llvm-mingw}"
MODE="check"
AGENTD_ONLY=0
BUILD_PKGS=(-p laji -p laji-host)
for a in "$@"; do
  case "$a" in
    --build) MODE="build" ;;
    --test) MODE="test" ;;
    --agentd-only) AGENTD_ONLY=1; BUILD_PKGS=(-p laji) ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

if [ ! -x "$LLVM_MINGW_DIR/bin/x86_64-w64-mingw32-clang" ]; then
  echo "llvm-mingw not found at $LLVM_MINGW_DIR (set LLVM_MINGW_DIR)" >&2
  exit 3
fi

export PATH="$LLVM_MINGW_DIR/bin:$PATH"
WIN_CROSS_INCLUDE="$ROOT/scripts/win-cross-include"
if [ ! -f "$WIN_CROSS_INCLUDE/Windows.h" ]; then
  echo "missing $WIN_CROSS_INCLUDE/Windows.h (MinGW <Windows.h> shim for USearch)" >&2
  exit 3
fi
# USearch (laji-index) includes <Windows.h>; llvm-mingw only ships windows.h
# and WSL paths are case-sensitive — see scripts/win-cross-include/Windows.h.
# Only add the shim dir; do not override the toolchain sysroot (breaks libc++).
# Only CXX needs the shim (<Windows.h> in USearch); do not set CFLAGS (breaks libsqlite3-sys).
export CC_x86_64_pc_windows_gnullvm="x86_64-w64-mingw32-clang"
export CXX_x86_64_pc_windows_gnullvm="x86_64-w64-mingw32-clang++"
export AR_x86_64_pc_windows_gnullvm="x86_64-w64-mingw32-ar"
export CXXFLAGS_x86_64_pc_windows_gnullvm="-I$WIN_CROSS_INCLUDE"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER="x86_64-w64-mingw32-clang"
# Rust std 在 gnullvm 上按 crt-static 决定 libunwind 的链接方式：不开则 import libunwind.dll
#（目标机器上不存在 → STATUS_DLL_NOT_FOUND）；开 crt-static 则静态打包，产物只依赖系统 DLL
#（ntdll / kernel32 / ws2_32 / bcryptprimitives / ucrt api-ms-*）。
export CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_RUSTFLAGS="${CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_RUSTFLAGS:--C target-feature=+crt-static}"

if ! rustup target list --installed | grep -qx "$TARGET"; then
  rustup target add "$TARGET"
fi

step() { echo; echo "==> $*"; }

case "$MODE" in
  check)
    step "cargo check --workspace --all-targets --target $TARGET"
    cargo check --workspace --all-targets --target "$TARGET"
    ;;
  build)
    step "cargo build --release --target $TARGET ${BUILD_PKGS[*]}"
    cargo build --release --target "$TARGET" "${BUILD_PKGS[@]}"
    # laji / laji-host link libc++ dynamically on gnullvm; bundle the llvm-mingw
    # runtime next to the sidecars so Windows can load them (STATUS_DLL_NOT_FOUND
    # otherwise — Laji shows "endpoint file not written yet").
    rel="target/$TARGET/release"
    for dll in libc++.dll libunwind.dll; do
      src="$LLVM_MINGW_DIR/x86_64-w64-mingw32/bin/$dll"
      if [ ! -f "$src" ]; then
        echo "missing $src (laji needs $dll beside the .exe)" >&2
        exit 3
      fi
      if ! cp -f "$src" "$rel/$dll" 2>/dev/null; then
        echo "cannot copy $dll into $rel (file locked? stop laji.exe / Laji before cross-build)" >&2
        exit 4
      fi
    done
    if [ "$AGENTD_ONLY" -eq 0 ]; then
      ls -la "$rel/laji.exe" "$rel/laji_host.dll" "$rel/libc++.dll" "$rel/libunwind.dll"
    else
      ls -la "$rel/laji.exe" "$rel/libc++.dll" "$rel/libunwind.dll"
    fi
    ;;
  test)
    step "cargo test --no-run --workspace --target $TARGET"
    cargo test --no-run --workspace --target "$TARGET"
    ;;
esac

echo
echo "cross-check-windows ($MODE): ok"
