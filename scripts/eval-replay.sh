#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

# 回放式评测：所有 fixture 以录制好的模型响应运行（无 API 调用），并与提交在仓库里的
# baseline 比较。任一任务失败或相对 baseline 回归（通过率下降 / token p50 上升超过阈值）→ 非零退出。
#
# 用法：bash scripts/eval-replay.sh [--jobs N] [--out DIR] [--baseline FILE] [--no-baseline]
#                                    [--update-baseline] [--filter ID_OR_TAG]... [--seal-replays]
#   --update-baseline  运行后把 report.json 复制为 baseline（fixture 或录制有意变更时使用）
#   --seal-replays     回放通过后把请求指纹写回录制文件（新增 / 修改的手写录制首次运行）
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# 非 login shell（wsl.exe -e bash）不加载 ~/.profile，此处显式引入 rustup 环境。
if ! command -v cargo >/dev/null 2>&1 && [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.cargo/env"
fi

JOBS=4
OUT="${TMPDIR:-/tmp}/nerve-eval"
BASELINE="$ROOT/eval/baseline/replay.json"
USE_BASELINE=1
UPDATE=0
EXTRA=()
while [ $# -gt 0 ]; do
  case "$1" in
    --jobs) JOBS="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --baseline) BASELINE="$2"; shift 2 ;;
    --no-baseline) USE_BASELINE=0; shift ;;
    --update-baseline) UPDATE=1; shift ;;
    --filter) EXTRA+=(--filter "$2"); shift 2 ;;
    --seal-replays) EXTRA+=(--seal-replays); shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

# 磁盘紧张：不做增量编译；fixture 内的 cargo test 共用 <tmp>/nerve-eval-cargo-target（由 harness 设置）。
export CARGO_INCREMENTAL=0

ARGS=(run --model replay --jobs "$JOBS" --out "$OUT" --color never)
if [ "$USE_BASELINE" = 1 ] && [ "$UPDATE" = 0 ] && [ -f "$BASELINE" ]; then
  ARGS+=(--baseline "$BASELINE")
fi
if [ ${#EXTRA[@]} -gt 0 ]; then
  ARGS+=("${EXTRA[@]}")
fi

cargo run --bin laji-eval -- "${ARGS[@]}"

if [ "$UPDATE" = 1 ]; then
  mkdir -p "$(dirname "$BASELINE")"
  cp "$OUT/report.json" "$BASELINE"
  echo "baseline updated: $BASELINE"
fi
