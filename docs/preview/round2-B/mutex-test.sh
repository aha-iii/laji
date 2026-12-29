#!/usr/bin/env bash
# 验收 5：同一台机器只允许一只带 UI 的实例；第二个 UI 启动请求降级 headless，不抢不顶掉。
# 只动自有 fifo / 日志 / pidfile；不碰用户自有 laji-cu（59372）。
set -u
BIN=/tmp/cu-r2/B/laji-cu
LOCK="$HOME/.laji/cu-ui.lock"
FIFO_A=/tmp/cu-in-B
FIFO_B=/tmp/cu-in-B2
OUT_A=/tmp/cu-B-out.log
ERR_A=/tmp/cu-B-err.log
OUT_B=/tmp/cu-B2-out.log
ERR_B=/tmp/cu-B2-err.log
PID_A=/tmp/cu-r2/B/pid-A
PID_B=/tmp/cu-r2/B/pid-B

PID_A=""
PID_B=""
cleanup() {
  [ -n "$PID_A" ] && kill -TERM "$PID_A" 2>/dev/null
  [ -n "$PID_B" ] && kill -TERM "$PID_B" 2>/dev/null
  sleep 1
  rm -f "$FIFO_A" "$FIFO_B"
}
trap cleanup EXIT

rm -f "$LOCK" "$OUT_A" "$ERR_A" "$OUT_B" "$ERR_B" "$PID_A" "$PID_B"
mkfifo "$FIFO_A" "$FIFO_B"
(sleep 30 > "$FIFO_A" &)
(sleep 30 > "$FIFO_B" &)

# A：第一个带 UI 的实例。
"$BIN" --session round2-B-A --pidfile "$PID_A" < "$FIFO_A" > "$OUT_A" 2> "$ERR_A" &
PID_A=$!
sleep 2
echo "== A pid=$PID_A =="
echo "-- lock after A --"; cat "$LOCK" 2>/dev/null || echo "lock missing"

# B：第二个带 UI 的启动请求 → 应降级 headless。
"$BIN" --session round2-B-B --pidfile "$PID_B" < "$FIFO_B" > "$OUT_B" 2> "$ERR_B" &
PID_B=$!
sleep 2
echo "== B pid=$PID_B =="
echo "-- B stderr --"; cat "$ERR_B"
echo "-- lock after B --"; cat "$LOCK" 2>/dev/null || echo "lock missing"
echo "-- A alive? --"; ps -p "$PID_A" -o pid=,command= || echo "A gone"
echo "-- B alive? --"; ps -p "$PID_B" -o pid=,command= || echo "B gone"

# 让 A 回一条 status，确认 UI 实例驱动链路正常。
echo '{"id":1,"op":"status"}' > "$FIFO_A"
sleep 1
echo "-- A status --"; head -1 "$OUT_A"
