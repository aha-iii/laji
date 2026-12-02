#!/usr/bin/env bash
# 时间线重构前的源码快照。本仓库当前不在 git 工作树内，重构无版本回滚保护，
# 因此在改动 timeline / session 相关文件前先复制一份到 .backup-timeline-refactor/<时间戳>/。
# 恢复方式：把对应文件从备份目录原路径覆盖回去即可。
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
STAMP="$(date +%Y%m%d-%H%M%S)"
DEST="$ROOT/.backup-timeline-refactor/$STAMP"

# 重构范围内的文件；新增文件无需备份（删除即可回滚）。
FILES=(
  "apps/desktop/src/main/session.ts"
  "apps/desktop/src/main/session-projection.ts"
  "apps/desktop/src/main/timeline-cache.ts"
  "apps/desktop/src/main/ipc.ts"
  "apps/desktop/src/shared/session-view.ts"
  "apps/desktop/src/shared/state.ts"
  "apps/desktop/src/renderer/App.tsx"
  "apps/desktop/src/renderer/state/desktop.ts"
  "packages/laji-client-core/src/shared/messages.ts"
  "apps/desktop/test/session.test.ts"
  "apps/desktop/test/session-view.test.ts"
  "apps/desktop/test/timeline-cache.test.ts"
  "apps/desktop/test/state.test.ts"
)

mkdir -p "$DEST"
for rel in "${FILES[@]}"; do
  if [ -f "$ROOT/$rel" ]; then
    mkdir -p "$DEST/$(dirname "$rel")"
    cp "$ROOT/$rel" "$DEST/$rel"
  fi
done

echo "backup -> $DEST"
find "$DEST" -type f | sort
