#!/usr/bin/env bash
# B11 自测：monitor op fold / unfold / status / 非法 action。headless 起实例，不建坞不碰锁。
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
BIN=${BIN:-/tmp/cu-r2/B2/laji-cu}
FIFO=/tmp/cu-in-B2
OUT="$HERE/monitor-op.jsonl"
ERR=/tmp/cu-B2-err.log
PIDFILE=/tmp/cu-r2/B2/pid

rm -f "$FIFO" "$OUT" "$ERR" "$PIDFILE"
mkfifo "$FIFO"
sleep 30 > "$FIFO" &
HOLDER=$!

"$BIN" --headless --session round2-B2 --pidfile "$PIDFILE" < "$FIFO" > "$OUT" 2> "$ERR" &
sleep 1

for req in \
  '{"id":1,"op":"monitor","action":"status"}' \
  '{"id":2,"op":"monitor","action":"fold"}' \
  '{"id":3,"op":"monitor","action":"status"}' \
  '{"id":4,"op":"monitor","action":"unfold"}' \
  '{"id":5,"op":"monitor","action":"bogus"}'; do
  echo "$req" > "$FIFO"
  sleep 0.4
done
sleep 1

echo "== monitor op 回包 =="
cat "$OUT"

PID=$(cat "$PIDFILE" 2>/dev/null)
[ -n "$PID" ] && kill -TERM "$PID" 2>/dev/null
kill "$HOLDER" 2>/dev/null
rm -f "$FIFO"
