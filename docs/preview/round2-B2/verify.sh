#!/usr/bin/env bash
# round2-B2 一键复跑（B10 格级高亮 / B11 monitor op / B12 徽标口径）。
#
#   ./verify.sh nonvisual   不依赖肉眼：编译 + 自测 + monitor op 互斥口径（本轮已跑过）
#   ./verify.sh visual      【待解锁复跑】B6–B12 肉眼验收清单
#
# 实例隔离：自有 fifo /tmp/cu-in-B2、日志 /tmp/cu-B2-out.log；不碰 59372 / 32155 / 3466。
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
BIN=/tmp/cu-r2/B2/laji-cu
MODE="${1:-nonvisual}"

rebuild() {
  echo "== 编译 $BIN =="
  LAJI_CU_OUT="$BIN" bash "$ROOT/scripts/build-computer-use-helper.sh"
}

case "$MODE" in
  nonvisual)
    rebuild
    echo
    echo "== 布局数学 =="
    "$BIN" --self-test layout
    echo
    echo "== 策略三档 + 徽标配置（含 none 档强制不画徽标） =="
    "$BIN" --self-test policy
    echo
    echo "== headless：不建菜单栏 / 坞 =="
    "$BIN" --self-test headless
    echo
    echo "== 状态机轨迹（ax→cdp 回退 / 全失败聚合） =="
    "$BIN" --self-test state
    echo
    echo "== CPU：4 格假数据源跑 30s =="
    "$BIN" --self-test cpu
    echo
    echo "== monitor op：fold / unfold / status / 非法 action =="
    bash "$HERE/monitor-op-test.sh"
    ;;

  visual)
    cat <<'EOF'
【待解锁复跑】前置确认
  - 会话已解锁：/tmp/sess 输出里 CGSSessionScreenIsLocked 不存在或为 0，前台不是 loginwindow。
  - 辅助功能 / 屏幕录制 / 输入监听 status 三布尔均为 true。

启动带 UI 的驱动实例（自有 fifo / 日志，不动用户 59372）：
  rm -f /tmp/cu-in-B2 /tmp/cu-B2-out.log /tmp/cu-B2-err.log
  mkfifo /tmp/cu-in-B2
  (sleep 600 > /tmp/cu-in-B2 &)
  /tmp/cu-r2/B2/laji-cu --session round2-B2 --pidfile /tmp/cu-r2/B2/pid-B2 \
      < /tmp/cu-in-B2 > /tmp/cu-B2-out.log 2> /tmp/cu-B2-err.log &

起任务（经 fifo 发 JSONL，靶先用自建靶窗）：
  echo '{"id":1,"op":"task","action":"start","label":"task-1","app":"<靶名或 pid>"}' > /tmp/cu-in-B2

肉眼清单（对应 B6–B12）：
  6.  起 1 个 task：右下角出现坞；格子画面是虚拟屏整屏桌面，不是窗口镜像。
  7.  后台 AX 点击：涟漪落在按钮上；目标 bounds 画 AX 蓝高亮框（300ms）；HUD 显示动作 / 通道 / 耗时；主屏像素不变、真光标不动。
  8.  空闲 60s：坞仍在、降帧、格子标「空闲」。
  9.  并行 2 task：两格，各自画面、各自动作，不串台。
  10. 故意失败一次：元素 bounds 画红色高亮框并保持 1.5s + 红色 HUD + 原因码；观测面板能查到同一条。
  11. 折叠：鼠标点圆钮，或 fifo 发 {"op":"monitor","action":"fold"}；48pt 圆钮状态点仍可看出跑着 / 暂停 / 失败；{"op":"monitor","action":"unfold"} 展开。
  12. 三档各一张截图：none 无坞无菜单栏浮层、徽标不画；notify 只有菜单栏 + 坞，徽标只在任务屏内；allow 才允许抬窗 / 真光标。

补充口径核对：
  - policy status 返回 badge_on_task_display / can_show_badge；none 档 can_show_badge 恒 false。
  - monitor status 返回 {folded, cellCount, running, paused, failed}。

收尾：
  kill -TERM $(cat /tmp/cu-r2/B2/pid-B2)；确认无自有孤儿进程、锁文件 ~/.laji/cu-ui.lock 已释放。
EOF
    ;;

  *)
    echo "用法：$0 [nonvisual|visual]" >&2
    exit 2
    ;;
esac
