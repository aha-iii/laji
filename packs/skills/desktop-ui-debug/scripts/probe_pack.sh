#!/usr/bin/env bash
# probe_pack.sh — 核验一个打包后的桌面应用产物（macOS .app）是否完整。
# 用法: probe_pack.sh "<Path/Name.app>"
# 输出: 二进制执行位、asar 大小、asar 内 dist 三件套、plist 版本/名称。
# 退出码: 0=基本完整, 1=参数/路径错误, 2=发现缺失项。

set -u

APP="${1:-}"
if [ -z "$APP" ]; then
  echo "usage: $0 \"<Path/Name.app>\"" >&2
  exit 1
fi
if [ ! -d "$APP" ]; then
  echo "ERROR: .app 目录不存在: $APP" >&2
  exit 1
fi

fail=0

echo "== 应用路径 =="
echo "$APP"

# --- 二进制（Contents/MacOS） ---
echo
echo "== 可执行二进制 =="
macos_dir="$APP/Contents/MacOS"
if [ ! -d "$macos_dir" ]; then
  echo "MISSING: 缺少 Contents/MacOS 目录"
  fail=2
else
  # 取目录下第一个常规文件作为主二进制
  bin=$(find "$macos_dir" -maxdepth 1 -type f | head -1)
  if [ -z "${bin:-}" ]; then
    echo "MISSING: Contents/MacOS 下无可执行文件"
    fail=2
  else
    perms=$(stat -f "%Sp" "$bin")
    echo "bin:    $(basename "$bin")"
    echo "perms:  $perms"
    case "$perms" in
      -rwx*) echo "exec:   OK" ;;
      *) echo "WARN:   无可执行位 (期望 -rwxr-xr-x)"; fail=2 ;;
    esac
  fi
fi

# --- app.asar ---
echo
echo "== app.asar =="
asar="$APP/Contents/Resources/app.asar"
if [ -d "$asar" ]; then
  echo "NOTE: app.asar 是目录而非归档；若是残缺包，内部可能只有 package.json"
  ls -la "$asar"
  fail=2
elif [ -f "$asar" ]; then
  size=$(stat -f "%z" "$asar")
  echo "size:   $size bytes"
  echo
  echo "== asar 内 dist 条目 =="
  # asar 二进制优先；没有则回退 npx
  if command -v asar >/dev/null 2>&1; then
    list=$(asar list "$asar" 2>/dev/null)
  else
    list=$(npx --yes @electron/asar list "$asar" 2>/dev/null)
  fi
  for rel in "dist/main/" "dist/preload/" "dist/renderer/index.html"; do
    hit=$(printf '%s\n' "$list" | grep -E "/$rel" | head -1)
    if [ -n "$hit" ]; then
      echo "OK:     $hit"
    else
      echo "MISSING: $rel"
      fail=2
    fi
  done
  echo
  echo "== renderer 资产 =="
  printf '%s\n' "$list" | grep -E "dist/renderer/assets/" | head -5
else
  echo "MISSING: 缺少 Contents/Resources/app.asar"
  fail=2
fi

# --- plist 元信息 ---
echo
echo "== Info.plist =="
plist="$APP/Contents/Info.plist"
if [ -f "$plist" ]; then
  if command -v defaults >/dev/null 2>&1; then
    echo "CFBundleName:    $(defaults read "$plist" CFBundleName 2>/dev/null)"
    echo "CFBundleVersion: $(defaults read "$plist" CFBundleVersion 2>/dev/null)"
  else
    grep -A1 -E "CFBundleName|CFBundleVersion" "$plist"
  fi
else
  echo "MISSING: Info.plist"
  fail=2
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "RESULT: 产物结构基本完整。"
else
  echo "RESULT: 存在缺失/警告项，见上方 MISSING/WARN。"
fi
exit "$fail"
