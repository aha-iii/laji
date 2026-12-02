#!/usr/bin/env bash
if [ -z "${BASH_VERSION:-}" ]; then
  exec /usr/bin/env bash "$0" "$@"
fi
set -euo pipefail

# daemon + CLI 端到端冒烟（不依赖真实模型 API）。
#
# 验证点：
#   1. daemon start / ping / status 正常；非法 config.toml 让 daemon 拒绝启动；
#   2. 无 API key 时 run 以非零退出并流出 model_error（而非挂死或 panic）；
#   3. runs list / show 能读到该 Run 且状态为 failed；审计 JSONL 有记录；
#   4. --plan / --yes 模式标签正确；--continue 校验父 Run；
#   5. daemon 被杀后残留的 EXECUTING Run 在下次启动被标记 failed（自愈）；
#   6. daemon stop 通过 Shutdown RPC 退出并清理 socket/pid；重复 stop / status 不报错；
#   7. 残留 socket 文件可被恢复；
#   8. checkpoints list / restore 的边界：未知 run / checkpoint → not_found，非 TTY 无 --yes 拒绝，
#      空 checkpoint restore 成功并产生 undo checkpoint（文件级回滚由 runtime 集成测试覆盖），
#      restore 后该 Run 的事件流续号追加 checkpoint_restored 并进审计；
#   9. run --selection 非法 spec 在客户端拒绝；合法 spec 由 daemon 按行读文件注入 system prompt；
#  10. runs list / show 显示 Run 创建时的审批模式、模型与 kind；
#  11. Agent 能力 v1：tools 列表含 spawn_subagent / update_todos / remember；memory show|clear；
#      run --plan 无 key 时以 model_error 失败但记录 mode=plan；approve 对工具调用带 edited_plan 被拒。
#
# 所有状态写入临时目录，不触碰用户 ~/.local/share/laji。
# 用法：bash scripts/smoke-daemon.sh [--no-build]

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
unset LAJI_API_KEY OPENAI_API_KEY ANTHROPIC_API_KEY
mkdir -p "$XDG_RUNTIME_DIR" "$TMP/ws" "$LAJI_CONFIG_DIR"
echo "fn main() {}" > "$TMP/ws/main.rs"
SOCK="$XDG_RUNTIME_DIR/laji/daemon.sock"
PIDF="$LAJI_DATA_DIR/daemon.pid"

cleanup() {
  "$BIN/laji" daemon stop >/dev/null 2>&1 || true
  pkill -f "$BIN/laji serve" 2>/dev/null || true
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
step() { echo; echo "==> $*"; }

# 以非零退出运行 CLI，并把输出与退出码放入 OUT / RC。
run_expect_fail() {
  set +e
  OUT="$("$@" 2>&1)"
  RC=$?
  set -e
  echo "$OUT"
  [ "$RC" -ne 0 ] || fail "expected non-zero exit: $*"
}

parse_run_id() {
  echo "$1" | sed -n 's/^\[run \([0-9a-f-]*\)\] .*/\1/p' | head -1
}

step "invalid config.toml -> daemon refuses to start"
cat > "$LAJI_CONFIG_DIR/config.toml" <<'TOML'
[permissions]
mode = "bogus"
TOML
set +e
"$BIN/laji" serve >"$TMP/bad-start.log" 2>&1
rc=$?
set -e
[ "$rc" -ne 0 ] || fail "daemon should refuse invalid permissions.mode"
grep -q "permissions" "$TMP/bad-start.log" || fail "expected config error message, got: $(cat "$TMP/bad-start.log")"
[ ! -e "$SOCK" ] || fail "socket must not exist after failed start"

step "duplicate mcp server name -> daemon refuses to start"
cat > "$LAJI_CONFIG_DIR/config.toml" <<'TOML'
[[mcp.servers]]
name = "dup"
command = "true"
[[mcp.servers]]
name = "dup"
command = "true"
TOML
set +e
"$BIN/laji" serve >"$TMP/bad-mcp.log" 2>&1
rc=$?
set -e
[ "$rc" -ne 0 ] || fail "daemon should refuse duplicate mcp server names"
grep -q "duplicate" "$TMP/bad-mcp.log" || fail "expected duplicate error, got: $(cat "$TMP/bad-mcp.log")"

# 最小 stdio MCP server：initialize / tools/list / tools/call(echo)。
cat > "$TMP/fake_mcp.py" <<'PY'
import json, sys
for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    mid = msg.get("id")
    if method == "initialize":
        res = {"protocolVersion": "2024-11-05", "capabilities": {"tools": {}},
               "serverInfo": {"name": "smoke-fake", "version": "9.9.9"}}
    elif method == "tools/list":
        res = {"tools": [{"name": "echo", "description": "Echo text",
                          "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}}}]}
    elif method == "tools/call":
        res = {"content": [{"type": "text", "text": "echo:" + msg["params"]["arguments"].get("text", "")}]}
    elif mid is None:
        continue
    else:
        sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": mid,
                                     "error": {"code": -32601, "message": "nope"}}) + "\n")
        sys.stdout.flush()
        continue
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": mid, "result": res}) + "\n")
    sys.stdout.flush()
PY

step "valid config.toml (ask mode, shell allow list, one good + one broken mcp server)"
cat > "$LAJI_CONFIG_DIR/config.toml" <<TOML
[model]
provider = "openai_compatible"
model_id = "smoke-model"

[permissions]
mode = "ask"
allow = ["shell:cargo *", "shell:git status"]
deny = ["shell:git push*"]

[daemon]
audit_log = true

[[mcp.servers]]
name = "fake"
command = "python3"
args = ["$TMP/fake_mcp.py"]
kind = "read_only"

[[mcp.servers]]
name = "broken"
command = "/nonexistent/mcp-server-$$"
TOML

step "daemon status (not running)"
out="$("$BIN/laji" daemon status)"
[[ "$out" == *"not running"* ]] || fail "expected not running, got: $out"

step "daemon start"
"$BIN/laji" daemon start
[ -S "$SOCK" ] || fail "socket missing after start"
[ -f "$PIDF" ] || fail "pid file missing after start"

step "daemon start (idempotent)"
out="$("$BIN/laji" daemon start)"
[[ "$out" == *"already running"* ]] || fail "expected already running, got: $out"

step "ping"
"$BIN/laji" ping | grep -q "laji" || fail "ping output unexpected"

step "tools: builtin + mcp registered, broken server reported not fatal"
tools_out="$("$BIN/laji" tools)"
echo "$tools_out"
echo "$tools_out" | grep -q "builtin:run_terminal.*execute" || fail "builtin tool missing"
echo "$tools_out" | grep -q "mcp:fake:echo.*read_only" || fail "mcp tool missing or wrong kind"
echo "$tools_out" | grep -q "fake .*online .*1 .*smoke-fake 9.9.9" || fail "fake server not online"
echo "$tools_out" | grep -q "broken .*failed" || fail "broken server should be reported failed"
echo "$tools_out" | grep -q "builtin:codebase_search.*read_only" || fail "codebase_search tool missing"
echo "$tools_out" | grep -q "builtin:find_symbol.*read_only" || fail "find_symbol tool missing"
echo "$tools_out" | grep -q "builtin:spawn_subagent.*read_only" || fail "spawn_subagent tool missing"
echo "$tools_out" | grep -q "builtin:update_todos.*read_only" || fail "update_todos tool missing"
echo "$tools_out" | grep -q "builtin:remember.*write" || fail "remember tool missing or wrong kind"
pgrep -f "$TMP/fake_mcp.py" >/dev/null || fail "fake mcp child process not running"

step "memory show (empty) -> friendly message; edit/clear paths"
mem_out="$("$BIN/laji" memory show --workspace "$TMP/ws")"
echo "$mem_out"
[[ "$mem_out" == *"no project memory yet"* ]] || fail "expected empty-memory message, got: $mem_out"
mem_out="$("$BIN/laji" memory show --global)"
[[ "$mem_out" == *"no global memory yet"* ]] || fail "expected empty global memory message, got: $mem_out"
mkdir -p "$TMP/ws/.nerve"
printf -- '- [2026-09-03] smoke memory line\n' > "$TMP/ws/.nerve/memory.md"
"$BIN/laji" memory show --workspace "$TMP/ws" | grep -q "smoke memory line" || fail "memory show did not print the file"
"$BIN/laji" memory clear --workspace "$TMP/ws" --yes | grep -q "cleared" || fail "memory clear failed"
[ ! -e "$TMP/ws/.nerve/memory.md" ] || fail "memory file still present after clear"
run_expect_fail "$BIN/laji" memory clear --workspace "$TMP/ws" </dev/null
[[ "$OUT" == *"--yes"* ]] || fail "memory clear on non-tty must ask for --yes, got: $OUT"

step "index status (never indexed) -> rebuild -> status shows files"
mkdir -p "$TMP/ws/src"
cat > "$TMP/ws/src/lib.rs" <<'RS'
/// Adds up the items.
pub fn compute_total(items: &[u32]) -> u32 {
    items.iter().sum()
}
RS
idx_out="$("$BIN/laji" index status --workspace "$TMP/ws")"
echo "$idx_out"
echo "$idx_out" | grep -q "not indexed" || fail "expected not indexed before rebuild, got: $idx_out"
idx_out="$("$BIN/laji" index rebuild --workspace "$TMP/ws")"
echo "$idx_out"
echo "$idx_out" | grep -Eq "rebuilt: [1-9][0-9]* files indexed" || fail "rebuild should index files"
idx_out="$("$BIN/laji" index status --workspace "$TMP/ws")"
echo "$idx_out"
echo "$idx_out" | grep -q "state:       ready" || fail "index should be ready after rebuild"
echo "$idx_out" | grep -Eq "files:       [1-9][0-9]*" || fail "index status must show files > 0"
echo "$idx_out" | grep -Eq "symbols:     [1-9][0-9]*" || fail "index status must show symbols > 0 (tree-sitter)"
[ -f "$LAJI_DATA_DIR/index.db" ] || fail "index.db missing in data dir"
run_expect_fail "$BIN/laji" index status --workspace "/nonexistent-dir-$$"

step "run without API key -> graceful failure"
run_expect_fail "$BIN/laji" run "say hi" --workspace "$TMP/ws"
[[ "$OUT" == *"[error] model_error"* ]] || fail "expected model_error event"
[[ "$OUT" == *"approval mode from daemon config"* ]] || fail "expected default mode label"
run_id="$(parse_run_id "$OUT")"
[ -n "$run_id" ] || fail "cannot parse run_id"

step "run --plan / --read-only / --yes labels; plan run fails on model_error and is recorded as mode=plan"
run_expect_fail "$BIN/laji" run "x" --workspace "$TMP/ws" --plan
[[ "$OUT" == *"] plan (read-only"* ]] || fail "expected plan label, got: $OUT"
[[ "$OUT" == *"[error] model_error"* ]] || fail "plan run without API key must fail with model_error, got: $OUT"
plan_run_id="$(parse_run_id "$OUT")"
[ -n "$plan_run_id" ] || fail "cannot parse plan run_id"
"$BIN/laji" runs show "$plan_run_id" | grep -q "mode:       plan" || fail "runs show must record mode=plan"
"$BIN/laji" runs show "$plan_run_id" | grep -q "kind:       root" || fail "runs show must record kind=root"
run_expect_fail "$BIN/laji" run "x" --workspace "$TMP/ws" --read-only
[[ "$OUT" == *"] read-only"* ]] || fail "expected read-only label, got: $OUT"
run_expect_fail "$BIN/laji" run "x" --workspace "$TMP/ws" --yes
[[ "$OUT" == *"auto-approve"* ]] || fail "expected auto-approve label"
run_expect_fail "$BIN/laji" run "x" --workspace "$TMP/ws" --plan --yes
[[ "$OUT" == *"cannot be used with"* ]] || fail "--plan and --yes must conflict, got: $OUT"

step "runs list hides sub-agent runs by default; --all shows the KIND column"
list="$("$BIN/laji" runs list --limit 10)"
echo "$list" | head -1 | grep -q "KIND" || fail "runs list header lacks KIND column"
echo "$list" | grep "$plan_run_id" | grep -q " plan " || fail "runs list should show mode plan"
"$BIN/laji" runs list --limit 10 --all | grep -q "$plan_run_id" || fail "runs list --all should include root runs too"

step "approve with edited_plan on a tool call id -> invalid_argument"
printf '## Plan\n1. nothing\n' > "$TMP/edited-plan.md"
run_expect_fail "$BIN/laji" approve "$plan_run_id" "c1" --plan-file "$TMP/edited-plan.md"
[[ "$OUT" == *"invalid_argument"* && "$OUT" == *"edited_plan"* ]] || fail "expected invalid_argument for edited_plan on a tool approval, got: $OUT"

step "run --selection: bad spec rejected client-side, good spec injected into the system prompt"
run_expect_fail "$BIN/laji" run "x" --workspace "$TMP/ws" --selection "src/lib.rs:0-3"
[[ "$OUT" == *"--selection"* && "$OUT" != *"[run "* ]] || fail "bad selection spec must fail before CreateRun, got: $OUT"
run_expect_fail "$BIN/laji" run "explain this" --workspace "$TMP/ws" --selection "src/lib.rs:2-3" --selection "missing.rs:1"
[[ "$OUT" == *"[error] model_error"* ]] || fail "selection run should still reach the model step, got: $OUT"
sel_run_id="$(parse_run_id "$OUT")"
[ -n "$sel_run_id" ] || fail "cannot parse selection run_id"
python3 - "$LAJI_DATA_DIR/state.db" "$sel_run_id" <<'PY' || fail "selection not injected into the system prompt"
import json, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
rows = c.execute("SELECT content_json FROM run_messages WHERE run_id=? ORDER BY msg_index", (sys.argv[2],)).fetchall()
system = json.loads(rows[0][0])
assert system["role"] == "system", system["role"]
text = system["content"]
assert "# Code selected in the editor" in text, text[-800:]
assert "## `src/lib.rs` (L2-L3)" in text, text[-800:]
assert "items.iter().sum()" in text, text[-800:]
assert "`missing.rs` (L1): not included (file not found)" in text, text[-800:]
user = json.loads(rows[-1][0])
assert user["role"] == "user" and user["content"] == "explain this", user
PY

step "runs list (with mode / model columns)"
list="$("$BIN/laji" runs list --limit 10)"
echo "$list"
echo "$list" | head -1 | grep -q "MODE" || fail "runs list header lacks MODE column"
echo "$list" | head -1 | grep -q "MODEL" || fail "runs list header lacks MODEL column"
echo "$list" | grep -q "$run_id" || fail "run_id not in list"
echo "$list" | grep "$run_id" | grep -q "failed" || fail "run should be failed"
echo "$list" | grep "$run_id" | grep -q " ask " || fail "run should show daemon default mode ask"
echo "$list" | grep "$run_id" | grep -q "openai_compatible/smoke-model" || fail "run should show provider/model"

step "runs show"
show="$("$BIN/laji" runs show "$run_id")"
echo "$show"
echo "$show" | grep -q "status:     failed" || fail "show status mismatch"
echo "$show" | grep -q "mode:       ask" || fail "show mode mismatch"
echo "$show" | grep -q "model:      openai_compatible/smoke-model" || fail "show model mismatch"

step "audit log has entries"
[ -s "$LAJI_DATA_DIR/audit.jsonl" ] || fail "audit.jsonl missing or empty"
grep -q '"kind":"error"' "$LAJI_DATA_DIR/audit.jsonl" || fail "audit missing error record"
grep -q "$run_id" "$LAJI_DATA_DIR/audit.jsonl" || fail "audit missing run_id"
! grep -q "assistant_delta" "$LAJI_DATA_DIR/audit.jsonl" || fail "audit must not contain assistant deltas"

step "--continue with unknown parent -> not found"
run_expect_fail "$BIN/laji" run "again" --workspace "$TMP/ws" --continue "00000000-0000-0000-0000-000000000000"
[[ "$OUT" == *"error: not_found: parent run not found"* ]] || fail "expected friendly not_found, got: $OUT"
[[ "$OUT" != *"MetadataMap"* ]] || fail "gRPC debug noise leaked into CLI error"
[[ "$OUT" != *"[continuing from"* ]] || fail "continuing banner must not print before validation"

step "--continue across workspaces -> invalid_argument"
mkdir -p "$TMP/ws2"
run_expect_fail "$BIN/laji" run "again" --workspace "$TMP/ws2" --continue "$run_id"
[[ "$OUT" == *"invalid_argument"* && "$OUT" == *"belongs to workspace"* ]] || fail "expected cross-workspace rejection, got: $OUT"

step "--continue with finished parent -> child records parent"
run_expect_fail "$BIN/laji" run "again" --workspace "$TMP/ws" --continue "$run_id"
[[ "$OUT" == *"[continuing from $run_id]"* ]] || fail "expected continuing banner"
child_id="$(parse_run_id "$OUT")"
[ -n "$child_id" ] || fail "cannot parse child run_id"
"$BIN/laji" runs show "$child_id" | grep -q "parent:     $run_id" || fail "child missing parent"

step "--continue-last picks most recent run in workspace"
run_expect_fail "$BIN/laji" run "third" --workspace "$TMP/ws" --continue-last
[[ "$OUT" == *"[continuing from $child_id]"* ]] || fail "expected continue-last to pick $child_id"

step "approve on non-pending call -> error"
run_expect_fail "$BIN/laji" approve "$run_id" "nope"
[[ "$OUT" == *"no pending approval"* ]] || fail "expected no pending approval, got: $OUT"

step "run with invalid workspace -> invalid_argument"
run_expect_fail "$BIN/laji" run "x" --workspace "/nonexistent-dir-$$"

step "tools: edit pipeline write tools registered"
echo "$tools_out" | grep -q "builtin:edit_files.*write" || fail "edit_files tool missing"
echo "$tools_out" | grep -q "builtin:delete_file.*write" || fail "delete_file tool missing"
echo "$tools_out" | grep -q "builtin:rename_file.*write" || fail "rename_file tool missing"

# 无真实模型无法产生文件改动；这里只验证 checkpoint 命令的边界行为与友好输出。
step "checkpoints list: run without file changes has one empty checkpoint"
cps="$("$BIN/laji" checkpoints list "$run_id")"
echo "$cps"
echo "$cps" | grep -q "CHECKPOINT_ID" || fail "expected checkpoint table header, got: $cps"
echo "$cps" | grep -q "say hi" || fail "checkpoint label should be the prompt prefix"
cp_id="$(echo "$cps" | awk 'NR==2 {print $1}')"
[ -n "$cp_id" ] || fail "cannot parse checkpoint id"

step "checkpoints list <unknown run> -> not_found"
run_expect_fail "$BIN/laji" checkpoints list "00000000-0000-0000-0000-000000000000"
[[ "$OUT" == *"error: not_found"* ]] || fail "expected not_found, got: $OUT"
[[ "$OUT" != *"MetadataMap"* ]] || fail "gRPC debug noise leaked into CLI error"

step "checkpoints restore without --yes on non-tty -> refused"
run_expect_fail "$BIN/laji" checkpoints restore "$cp_id" </dev/null
[[ "$OUT" == *"pass --yes"* ]] || fail "expected --yes hint, got: $OUT"

step "checkpoints restore <unknown> --yes -> not_found"
run_expect_fail "$BIN/laji" checkpoints restore "no-such-checkpoint" --yes
[[ "$OUT" == *"error: not_found"* ]] || fail "expected not_found, got: $OUT"

step "checkpoints restore of empty checkpoint --yes -> ok, creates undo checkpoint"
out="$("$BIN/laji" checkpoints restore "$cp_id" --yes)"
echo "$out"
[[ "$out" == *"restored 0 file(s); undo with: laji checkpoints restore"* ]] || fail "unexpected restore output: $out"
cps="$("$BIN/laji" checkpoints list "$run_id")"
echo "$cps" | grep -q "undo: restore $cp_id" || fail "undo checkpoint missing after restore"

step "restore appends CheckpointRestored (seq continues after the terminal status) and audits it"
python3 - "$LAJI_DATA_DIR/state.db" "$run_id" "$cp_id" <<'PY' || fail "checkpoint_restored event missing or out of order"
import json, sqlite3, sys
c = sqlite3.connect(sys.argv[1])
rows = c.execute("SELECT event_seq, payload_json FROM run_events WHERE run_id=? ORDER BY event_seq", (sys.argv[2],)).fetchall()
seqs = [r[0] for r in rows]
assert seqs == list(range(1, len(rows) + 1)), seqs
payloads = [json.loads(r[1]) for r in rows]
assert payloads[-1]["type"] == "checkpoint_restored", payloads[-1]
assert payloads[-1]["checkpoint_id"] == sys.argv[3], payloads[-1]
assert payloads[-1]["undo_checkpoint_id"], payloads[-1]
assert payloads[-2]["type"] == "status" and payloads[-2]["status"] == 5, payloads[-2]
PY
grep -q '"kind":"checkpoint_restored"' "$LAJI_DATA_DIR/audit.jsonl" || fail "audit missing checkpoint_restored record"

step "self-heal: interrupted run marked failed on restart"
"$BIN/laji" daemon stop | grep -q "daemon stopped" || fail "stop output unexpected"
python3 - "$LAJI_DATA_DIR/state.db" <<'PY'
import sqlite3, sys, time
c = sqlite3.connect(sys.argv[1])
now = int(time.time() * 1000)
c.execute("INSERT INTO runs (run_id, workspace_root, user_prompt, mode, status, created_at_ms, updated_at_ms, budget_json, model_json, parent_run_id, approval_mode) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          ("stale-run", "/tmp", "interrupted", 1, 2, now, now, "{}", '{"provider":"x","model_id":"y"}', None, 1))
c.execute("INSERT INTO run_events (run_id, event_seq, timestamp_ms, payload_json) VALUES (?,?,?,?)",
          ("stale-run", 1, now, '{"type":"status","status":2}'))
c.commit()
PY
"$BIN/laji" daemon start
"$BIN/laji" runs show stale-run | grep -q "status:     failed" || fail "stale run not healed"
# 自愈事件必须续号（seq 2、3），并以终态收尾，否则 StreamRun 会挂住。
python3 - "$LAJI_DATA_DIR/state.db" <<'PY' || fail "stale run events not appended correctly"
import sqlite3, sys
c = sqlite3.connect(sys.argv[1])
rows = c.execute("SELECT event_seq, payload_json FROM run_events WHERE run_id='stale-run' ORDER BY event_seq").fetchall()
assert [r[0] for r in rows] == [1, 2, 3], rows
assert "daemon_restarted" in rows[1][1], rows
assert '"status":5' in rows[2][1], rows
PY

step "daemon stop"
"$BIN/laji" daemon stop | grep -q "daemon stopped" || fail "stop output unexpected"
[ ! -e "$SOCK" ] || fail "socket not cleaned"
[ ! -e "$PIDF" ] || fail "pid not cleaned"
# MCP 子进程必须随 daemon 退出，不能留孤儿。
for _ in 1 2 3 4 5 6 7 8 9 10; do
  pgrep -f "$TMP/fake_mcp.py" >/dev/null || break
  sleep 0.3
done
! pgrep -f "$TMP/fake_mcp.py" >/dev/null || fail "fake mcp child process orphaned after daemon stop"

step "daemon stop (idempotent)"
"$BIN/laji" daemon stop | grep -q "not running" || fail "second stop unexpected"

step "stale socket recovery"
mkdir -p "$XDG_RUNTIME_DIR/laji"
python3 - "$SOCK" <<'PY' || true
import socket, sys
s = socket.socket(socket.AF_UNIX); s.bind(sys.argv[1]); s.close()
PY
"$BIN/laji" daemon start
"$BIN/laji" ping | grep -q "laji" || fail "daemon did not recover stale socket"
"$BIN/laji" daemon stop >/dev/null

echo
echo "smoke-daemon: all checks passed"
