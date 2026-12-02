#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

# TCP + token 传输冒烟（Linux 上模拟 Windows 默认传输；不依赖真实模型 API）。
#
# 验证点：
#   1. `[daemon] listen = "tcp"` 时 daemon 只写端点文件（kind=tcp、回环地址、64 hex token），不创建 daemon.sock；
#   2. CLI 从端点文件发现 daemon：ping / daemon status / runs list 走 TCP 成功；
#   3. 错误 token → UNAUTHENTICATED（invalid）；无 token → UNAUTHENTICATED（missing）；两个 service 都受保护；
#   4. daemon 被 kill -9 后端点文件残留：status 报 unreachable，start 清理陈旧文件并拉起新实例（新端口、新 token）；
#   5. daemon stop 删除端点文件与 pid；重复 stop 幂等；
#   6. `tcp_bind` 非回环地址 → daemon 拒绝启动。
#
# 所有状态写入临时目录，不触碰用户数据目录。
# 用法：bash scripts/smoke-tcp.sh [--no-build]

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

if ! command -v cargo >/dev/null 2>&1 && [ -f "$HOME/.cargo/env" ]; then
  # shellcheck disable=SC1091
  . "$HOME/.cargo/env"
fi

BUILD=1
[ "${1:-}" = "--no-build" ] && BUILD=0
if [ "$BUILD" = 1 ]; then
  cargo build --release -p laji -p laji-host
fi
BIN="$ROOT/target/release"

TMP="$(mktemp -d)"
export LAJI_DATA_DIR="$TMP/data"
export LAJI_CONFIG_DIR="$TMP/config"
export XDG_RUNTIME_DIR="$TMP/run"
unset LAJI_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY LAJI_TOKEN
mkdir -p "$XDG_RUNTIME_DIR" "$LAJI_CONFIG_DIR"
SOCK="$XDG_RUNTIME_DIR/laji/daemon.sock"
EPF="$XDG_RUNTIME_DIR/laji/daemon.endpoint"
PIDF="$LAJI_DATA_DIR/daemon.pid"

cleanup() {
  "$BIN/laji" daemon stop >/dev/null 2>&1 || true
  pkill -f "$BIN/laji serve" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() { echo "SMOKE-TCP FAIL: $*" >&2; exit 1; }
step() { echo; echo "==> $*"; }

run_expect_fail() {
  set +e
  OUT="$("$@" 2>&1)"
  RC=$?
  set -e
  echo "$OUT"
  [ "$RC" -ne 0 ] || fail "expected non-zero exit: $*"
}

json_field() {
  python3 -c 'import json,sys; d=json.load(open(sys.argv[1])); print(d.get(sys.argv[2], ""))' "$1" "$2"
}

step "tcp_bind on a non-loopback address -> daemon refuses to start"
cat > "$LAJI_CONFIG_DIR/config.toml" <<'TOML'
[daemon]
listen = "tcp"
tcp_bind = "0.0.0.0:0"
TOML
set +e
"$BIN/laji" serve >"$TMP/bad-bind.log" 2>&1
rc=$?
set -e
[ "$rc" -ne 0 ] || fail "daemon must refuse non-loopback tcp_bind"
grep -q "loopback" "$TMP/bad-bind.log" || fail "expected loopback error, got: $(cat "$TMP/bad-bind.log")"
[ ! -e "$EPF" ] || fail "endpoint file must not exist after failed start"

step "listen = tcp: start"
cat > "$LAJI_CONFIG_DIR/config.toml" <<'TOML'
[daemon]
listen = "tcp"
tcp_bind = "127.0.0.1:0"
audit_log = false

[index]
enabled = false
TOML
out="$("$BIN/laji" daemon start)"
echo "$out"
[[ "$out" == *"daemon started (tcp://127.0.0.1:"* ]] || fail "start output should name the tcp endpoint, got: $out"
[ -f "$EPF" ] || fail "endpoint file missing"
[ ! -e "$SOCK" ] || fail "unix socket must not be created in tcp mode"
[ -f "$PIDF" ] || fail "pid file missing"
cat "$EPF"
[ "$(json_field "$EPF" kind)" = "tcp" ] || fail "endpoint kind must be tcp"
addr="$(json_field "$EPF" addr)"
[[ "$addr" == 127.0.0.1:* ]] || fail "endpoint addr must be loopback, got $addr"
token="$(json_field "$EPF" token)"
[ "${#token}" -eq 64 ] || fail "token must be 64 hex chars, got ${#token}"
[[ "$token" =~ ^[0-9a-f]+$ ]] || fail "token must be lowercase hex"
[ "$(stat -c %a "$EPF")" = "600" ] || fail "endpoint file must be 0600, got $(stat -c %a "$EPF")"
pid1="$(json_field "$EPF" pid)"

step "ping / status / runs list over tcp"
out="$("$BIN/laji" ping)"
echo "$out"
[[ "$out" == *"endpoint=tcp://$addr"* ]] || fail "ping should report tcp endpoint"
[[ "$out" != *"$token"* ]] || fail "ping output must not leak the token"
out="$("$BIN/laji" daemon status)"
echo "$out"
[[ "$out" == *"transport:  tcp"* ]] || fail "status should show tcp transport"
[[ "$out" == *"auth:       bearer token"* ]] || fail "status should show bearer auth"
[[ "$out" == *"pid:        $pid1 (alive)"* ]] || fail "status should show live pid"
[[ "$out" != *"$token"* ]] || fail "status output must not leak the token"
"$BIN/laji" runs list | grep -q "no runs" || fail "runs list over tcp failed"
"$BIN/laji" tools | grep -q "builtin:run_terminal" || fail "tools over tcp failed"

step "wrong token -> unauthenticated on both services"
run_expect_fail env LAJI_TOKEN="deadbeef$token" "$BIN/laji" runs list
[[ "$OUT" == *"unauthenticated: invalid authorization token"* ]] || fail "expected invalid token rejection, got: $OUT"
run_expect_fail env LAJI_TOKEN="deadbeef$token" "$BIN/laji" ping
[[ "$OUT" == *"unauthenticated"* ]] || fail "ping with wrong token must be rejected, got: $OUT"

step "no token (empty / 'none' sentinel) -> unauthenticated"
run_expect_fail env LAJI_TOKEN="" "$BIN/laji" runs list
[[ "$OUT" == *"unauthenticated: missing authorization token"* ]] || fail "expected missing token rejection, got: $OUT"
run_expect_fail env LAJI_TOKEN="none" "$BIN/laji" tools
[[ "$OUT" == *"unauthenticated: missing authorization token"* ]] || fail "tools without token must be rejected, got: $OUT"

step "correct token via env override still works"
LAJI_TOKEN="$token" "$BIN/laji" runs list | grep -q "no runs" || fail "env token override failed"

step "kill -9 -> stale endpoint file -> status reports unreachable -> start recovers"
kill -9 "$pid1"
for _ in 1 2 3 4 5 6 7 8 9 10; do
  kill -0 "$pid1" 2>/dev/null || break
  sleep 0.2
done
[ -f "$EPF" ] || fail "endpoint file should remain after SIGKILL (that is the stale case)"
out="$("$BIN/laji" daemon status)"
echo "$out"
[[ "$out" == *"not running"* && "$out" == *"unreachable"* ]] || fail "status should report stale endpoint, got: $out"
run_expect_fail "$BIN/laji" runs list
[[ "$OUT" == *"stale daemon endpoint"* ]] || fail "client without --spawn-daemon should explain the stale endpoint, got: $OUT"
"$BIN/laji" daemon start | grep -q "daemon started (tcp://" || fail "start should recover from stale endpoint"
addr2="$(json_field "$EPF" addr)"
token2="$(json_field "$EPF" token)"
[ "$token2" != "$token" ] || fail "token must rotate on restart"
echo "restarted on $addr2 (was $addr)"
"$BIN/laji" ping | grep -q "endpoint=tcp://$addr2" || fail "ping after recovery failed"

step "daemon stop removes endpoint + pid; second stop idempotent"
"$BIN/laji" daemon stop | grep -q "daemon stopped" || fail "stop output unexpected"
[ ! -e "$EPF" ] || fail "endpoint file not cleaned"
[ ! -e "$PIDF" ] || fail "pid not cleaned"
"$BIN/laji" daemon stop | grep -q "not running" || fail "second stop unexpected"
"$BIN/laji" daemon status | grep -q "not running" || fail "status after stop unexpected"

step "malformed endpoint file -> stop cleans it, start recovers"
mkdir -p "$(dirname "$EPF")"
echo '{"version":1,"kind":"tcp"' > "$EPF"
"$BIN/laji" daemon stop | grep -q "malformed" || fail "stop should clean malformed endpoint file"
[ ! -e "$EPF" ] || fail "malformed endpoint file not removed"
echo 'garbage' > "$EPF"
"$BIN/laji" daemon start | grep -q "daemon started" || fail "start should recover from malformed endpoint file"
"$BIN/laji" daemon stop >/dev/null

echo
echo "smoke-tcp: all checks passed"
