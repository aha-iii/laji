#!/usr/bin/env bash
# round2-B 一键复跑。
#
#   ./verify.sh nonvisual   不依赖肉眼：编译 + 布局 / 配置 / headless / CPU / UI 互斥（本轮已跑过）
#   ./verify.sh visual      【待解锁复跑】6–12 肉眼验收清单与启动命令
#
# 实例隔离：自有 fifo /tmp/cu-in-B、日志 /tmp/cu-B-out.log；不碰豆包 32155、Chrome 3466、
# Electron dev、用户自有 laji-cu 59372。
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
BIN=/tmp/cu-r2/B/laji-cu
MODE="${1:-nonvisual}"

rebuild() {
  echo "== 编译 $BIN =="
  LAJI_CU_OUT="$BIN" bash "$ROOT/scripts/build-computer-use-helper.sh"
}

case "$MODE" in
  nonvisual)
    rebuild
    echo
    echo "== 1. 布局数学（1/2/4/5/9/12 任务） =="
    "$BIN" --self-test layout
    echo
    echo "== 2. 配置三轮（默认 / env 覆盖 / 非法回落 / 落盘往返） =="
    "$BIN" --self-test policy
    echo
    echo "== 3. headless：不建菜单栏 / 坞 =="
    "$BIN" --self-test headless
    echo
    echo "== 4. CPU：4 格假数据源跑 30s =="
    "$BIN" --self-test cpu
    echo
    echo "== 5. UI 单实例互斥：第二个 UI 降级 headless =="
    bash "$HERE/mutex-test.sh"
    ;;

  visual)
    cat <<'EOF'
【待解锁复跑】前置确认
  - 会话已解锁：前台不是 loginwindow（`osascript -e 'tell application "System Events" to get name of first process whose frontmost is true'`）。
  - 辅助功能 / 屏幕录制 / 输入监听 status 三布尔均为 true。

启动带 UI 的驱动实例（自有 fifo / 日志，不动用户 59372）：
  rm -f /tmp/cu-in-B /tmp/cu-B-out.log /tmp/cu-B-err.log
  mkfifo /tmp/cu-in-B
  (sleep 600 > /tmp/cu-in-B &)
  /tmp/cu-r2/B/laji-cu --session round2-B --pidfile /tmp/cu-r2/B/pid-B \
      < /tmp/cu-in-B > /tmp/cu-B-out.log 2> /tmp/cu-B-err.log &

起任务（经 fifo 发 JSONL，靶先用自建靶窗）：
  echo '{"id":1,"op":"task","action":"start","label":"task-1","app":"<靶名或 pid>"}' > /tmp/cu-in-B

肉眼清单：
  6.  起 1 个 task：右下角出现坞；格子画面是虚拟屏整屏桌面，不是某个窗口的镜像。
  7.  后台 AX 点击：坞里涟漪落在按钮上，HUD 显示动作 / 通道 / 耗时；同时主屏像素不变、真光标没动。
  8.  空闲 60s：坞仍在，降帧，格子标「空闲」。
  9.  并行 2 task：两格，各自画面、各自动作，不串台。
  10. 故意失败一次：红框 + 红色 HUD + 原因码；点开格子进观测面板，能查到同一条记录。
  11. 折叠成 48pt 圆钮：状态点仍能看出跑着 / 暂停 / 失败。
  12. 三档各一张截图：none 无坞无菜单栏浮层；notify 只有菜单栏 + 坞；allow 才允许抬窗 / 真光标。

收尾：
  kill -TERM $(cat /tmp/cu-r2/B/pid-B)；确认无自有孤儿进程、锁文件 ~/.laji/cu-ui.lock 已释放。
EOF
    ;;

  *)
    echo "用法：$0 [nonvisual|visual]" >&2
    exit 2
    ;;
esac
