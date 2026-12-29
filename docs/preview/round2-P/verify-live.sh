#!/usr/bin/env bash
# 第二轮 P 棒：锁屏下可做的活体回包验证（status / task list / policy 三档 / 闸门 / env 覆盖）。
# 只动自有 fifo / 日志 / pidfile 与临时 ~/.laji/cu.json（收尾删除）；不碰用户实例 59372。
set -u
BIN=/tmp/cu-r2/P/laji-cu
OUT=/tmp/cu-P-out.log
ERR=/tmp/cu-P-err.log
FIFO=/tmp/cu-in-P
PIDFILE=/tmp/cu-r2/P/pid-P
CFG="$HOME/.laji/cu.json"
PREVIEW="$(cd "$(dirname "$0")" && pwd)"

PID=""
cleanup() {
  [ -n "$PID" ] && kill -TERM "$PID" 2>/dev/null
  sleep 0.8
  rm -f "$FIFO" "$PIDFILE"
  # 恢复现场：cu.json 测试前不存在，收尾删掉，不落残留配置。
  rm -f "$CFG"
}
trap cleanup EXIT

rm -f "$OUT" "$ERR" "$FIFO" "$PIDFILE"
mkfifo "$FIFO"
(sleep 60 > "$FIFO" &)

# 主实例：headless，无 env 档位（走文件 / 默认）。
LAJI_CU_UI=0 LAJI_CU_FIFO="$FIFO" "$BIN" --headless --session round2-P --pidfile "$PIDFILE" < "$FIFO" > "$OUT" 2> "$ERR" &
PID=$!
sleep 1.2

send() { # id json
  echo "$2" > "$FIFO"
  sleep 0.45
}

send 1 '{"id":1,"op":"status"}'
send 2 '{"id":2,"op":"task","action":"list"}'
send 3 '{"id":3,"op":"policy","action":"status"}'
send 4 '{"id":4,"op":"policy","action":"set","level":"none"}'
send 5 '{"id":5,"op":"policy","action":"status"}'
# none 档闸门：focus / via=cursor / scroll 应返回 E_FOCUS_REQUIRED。
send 6 '{"id":6,"op":"write","action":"focus"}'
send 7 '{"id":7,"op":"write","action":"click_at","x":100,"y":100,"via":"cursor"}'
send 8 '{"id":8,"op":"write","action":"scroll","dy":-300}'
send 9 '{"id":9,"op":"policy","action":"set","level":"allow"}'
send 10 '{"id":10,"op":"policy","action":"status"}'
send 11 '{"id":11,"op":"policy","action":"set","level":"bogus"}'
send 12 '{"id":12,"op":"policy","action":"status"}'
send 13 '{"id":13,"op":"policy","action":"set","level":"notify"}'
send 14 '{"id":14,"op":"policy","action":"status"}'

# 第二实例：env 覆盖（LAJI_CU_DISTURB=allow），即使文件里是 notify，也应 source=env。
FIFO_B=/tmp/cu-in-PB
OUT_B=/tmp/cu-PB-out.log
mkfifo "$FIFO_B"
(sleep 30 > "$FIFO_B" &)
LAJI_CU_UI=0 LAJI_CU_DISTURB=allow "$BIN" --headless --session round2-PB < "$FIFO_B" > "$OUT_B" 2> /tmp/cu-PB-err.log &
PID_B=$!
sleep 1.2
echo '{"id":21,"op":"policy","action":"status"}' > "$FIFO_B"
sleep 0.5
kill -TERM "$PID_B" 2>/dev/null
rm -f "$FIFO_B"

# 按 id 切分回包落证据。
python3 - "$OUT" "$OUT_B" "$PREVIEW" <<'PY'
import json, sys, os
out_a, out_b, preview = sys.argv[1], sys.argv[2], sys.argv[3]
def split(path, prefix):
    if not os.path.exists(path): return
    for line in open(path, encoding="utf-8"):
        line = line.strip()
        if not line: continue
        try: row = json.loads(line)
        except Exception: continue
        rid = row.get("id")
        name = f"resp-{prefix}-{rid}.json"
        with open(os.path.join(preview, name), "w", encoding="utf-8") as f:
            json.dump(row, f, ensure_ascii=False, indent=2)
split(out_a, "a")
split(out_b, "b")
PY

echo "== main pid=$PID alive? =="
ps -p "$PID" -o pid=,command= || echo "main gone"
echo "== user instance 59372 =="
ps -p 59372 -o pid=,command= || echo "59372 GONE"
echo "== out tail =="
cat "$OUT"
