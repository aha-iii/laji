#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

# Cross-build Windows sidecar: laji.exe (+ laji_host.dll when building full set).
# Legacy name kept for scripts that still invoke rebuild-agentd-windows.sh.

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! command -v cargo >/dev/null 2>&1 && [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.cargo/env"
fi

TARGET="x86_64-pc-windows-gnullvm"
LLVM_MINGW_DIR="${LLVM_MINGW_DIR:-$HOME/opt/llvm-mingw}"

export PATH="$LLVM_MINGW_DIR/bin:$PATH"
WIN_CROSS_INCLUDE="$ROOT/scripts/win-cross-include"
export CC_x86_64_pc_windows_gnullvm="x86_64-w64-mingw32-clang"
export CXX_x86_64_pc_windows_gnullvm="x86_64-w64-mingw32-clang++"
export AR_x86_64_pc_windows_gnullvm="x86_64-w64-mingw32-ar"
export CXXFLAGS_x86_64_pc_windows_gnullvm="-I$WIN_CROSS_INCLUDE"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER="x86_64-w64-mingw32-clang"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_RUSTFLAGS="${CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_RUSTFLAGS:--C target-feature=+crt-static}"

echo "==> cargo build --release --target $TARGET -p laji -p laji-host"
cargo build --release --target "$TARGET" -p laji -p laji-host
rel="target/$TARGET/release"
for dll in libc++.dll libunwind.dll; do
  src="$LLVM_MINGW_DIR/x86_64-w64-mingw32/bin/$dll"
  cp -f "$src" "$rel/$dll"
done
ls -la "$rel/laji.exe" "$rel/laji_host.dll" "$rel/libc++.dll" "$rel/libunwind.dll"
