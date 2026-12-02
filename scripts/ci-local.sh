#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

# 本地等价于 .github/workflows/laji-ci.yml 的检查序列。
# 用法：bash scripts/ci-local.sh [--no-build]
#   --no-build  跳过 release 构建（仅 fmt / clippy / test / deps）。
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# 非 login shell（wsl.exe -e bash）不加载 ~/.profile，此处显式引入 rustup 环境。
if ! command -v cargo >/dev/null 2>&1 && [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.cargo/env"
fi

BUILD=1
for a in "$@"; do
  case "$a" in
    --no-build) BUILD=0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

step() { echo; echo "==> $*"; }

step "cargo fmt --check"
cargo fmt --all -- --check

step "cargo clippy (deny warnings)"
cargo clippy --workspace --all-targets -- -D warnings

step "cargo test"
cargo test --workspace

step "crate dependency direction"
bash "$ROOT/scripts/check-crate-deps.sh"

if [ "$BUILD" = 1 ]; then
  step "cargo build --release (cli + host)"
  cargo build --release -p laji -p laji-host
  ls -la target/release/laji target/release/liblaji_host.so 2>/dev/null || ls -la target/release/laji

  step "smoke: daemon + cli end-to-end"
  bash "$ROOT/scripts/smoke-daemon.sh" --no-build

  step "smoke: tcp + bearer token transport"
  bash "$ROOT/scripts/smoke-tcp.sh" --no-build

  step "eval: replay fixtures vs eval/baseline/replay.json"
  bash "$ROOT/scripts/eval-replay.sh"
fi

echo
echo "ci-local: all checks passed"
