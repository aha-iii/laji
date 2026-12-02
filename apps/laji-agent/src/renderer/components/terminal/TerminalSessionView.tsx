/**
 * terminal 皮肤的会话页骨架（换骨第一版）。
 *
 * 版式对齐原型 `docs/prototypes/terminal-skin-preview.html`：
 *   titlebar（LAJI::TTY │ run │ status │ mode │ model │ clock）
 *   main（消息流，全宽）
 *   statusbar（:cmd │ clock——tok/elapsed 已删，与 ROUND 1 runbar 同源重复）
 *
 * 会话列表不在这里画：那是 App 侧栏的职责（`runs:list` 分组）。
 *
 * 消息流由同目录 `TerminalStreamView` 承担：原型 `laji-terminal-steps-events.html` 的
 * 全事件终端流（密排行 / TASKS / PERMISSION / AWAITING INPUT / PLAN 盒 / subagent 嵌套），
 * 交互全部走 SessionViewProps 既有回调（onApprove / onDecideQuestions / …），
 * 不复用 ChatView。顶栏、状态栏自绘。
 */

import { useEffect, useRef, useState } from "react";
import type { SessionViewProps } from "@laji/ui/session-view-types";
import type { UiSandboxScope } from "@laji/client-core/shared/run-policy";
import { setFilePathMenuHandlers } from "@laji/ui/components/FilePathMenuBus";
import { invoke } from "../../bridge";
import { pushNotification } from "../../notify";
import { TerminalStreamView } from "./TerminalStreamView";
import { TtyPickbar, TTY_SCOPES, type TtyPickMenuKind, type TtyPickbarHandle } from "./TtyPickbar";
import { resetTtyRailPosition, toggleTtyRailVisible, useTtyRailState } from "./tty-rail-bus";

const STATUS_LABEL: Record<string, string> = {
  created: "QUEUED",
  executing: "EXECUTING",
  awaiting: "AWAITING",
  succeeded: "DONE",
  completed: "DONE",
  failed: "FAILED",
  cancelled: "CANCELLED",
};

/** 独立组件：秒级重绘只落在这一小块上，不连带整条消息流重渲染。 */
function TtyClock() {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="tty-clock">{new Date(nowMs).toLocaleTimeString()}</span>;
}

export function TerminalSessionView(props: SessionViewProps) {
  const { chat } = props;
  const selected = props.selectedSessionRootRunId;
  const run = selected === null ? undefined : chat.conversation.runs.find((candidate) => candidate.runId === selected);
  const runStatus = run?.status ?? "created";
  const modelId = run?.modelId ?? chat.modelId;
  const modelLabel = chat.config?.models.find((option) => option.id === modelId)?.label ?? modelId;
  const live = runStatus === "executing" || runStatus === "awaiting";

  /* ── 文件右键菜单（与默认皮肤同一套 FilePathMenuBus）──
     流内文件行 openFilePathMenu 时由这里兜住动作：默认皮肤在 Conversation
     里注册，终端皮肤在这里注册（两者同时只挂载一个，互不冲突）。
     外部浏览器/复制路径/在文件管理器中显示三个动作 ChatView 是内部构造的，
     这里同样直接走 IPC，不往 SessionViewProps 加 props。 */
  const onOpenFileProp = props.onOpenFile;
  useEffect(() => {
    const report = (action: string, e: unknown) =>
      pushNotification(`${action}失败：${e instanceof Error ? e.message : String(e)}`);
    setFilePathMenuHandlers({
      onOpenFile: (path, openMode) => onOpenFileProp(path, undefined, undefined, openMode),
      onOpenInBrowser: (path) => {
        void invoke("files:openInBrowser", { path }).catch((e: unknown) => report("在外部浏览器打开", e));
      },
      onCopyFilePath: (path) => {
        void invoke("files:resolvePath", { path }).then(
          (abs) => navigator.clipboard.writeText(abs),
          () => navigator.clipboard.writeText(path),
        );
      },
      onRevealInFolder: (path) => {
        void invoke("files:revealInFolder", { path }).catch((e: unknown) => report("在文件管理器中显示", e));
      },
    });
    return () => setFilePathMenuHandlers(null);
  }, [onOpenFileProp]);

  /* ── 选择器条 + 状态栏 : 命令行 ── */
  const pickApi = useRef<TtyPickbarHandle | null>(null);
  const [flash, setFlash] = useState("");
  const [draftCmd, setDraftCmd] = useState("");
  // 悬浮工具条胶囊若常驻右下角，状态栏时钟要往左让位（见 footer 里 clock 的 margin）
  const ttyRail = useTtyRailState();
  const pillAtBottomRight =
    ttyRail.visible &&
    ttyRail.mode === "float" &&
    ttyRail.collapsed &&
    (ttyRail.px ?? window.innerWidth - 100) > window.innerWidth - 240 &&
    (ttyRail.py ?? window.innerHeight - 26) > window.innerHeight - 140;
  useEffect(() => {
    if (flash === "") return;
    const t = window.setTimeout(() => setFlash(""), 1800);
    return () => window.clearTimeout(t);
  }, [flash]);
  const say = (m: string) => setFlash(m);

  /* ── 状态栏 : 命令行 ── */
  const runCommand = () => {
    const q = draftCmd.trim().replace(/^:/, "").toLowerCase();
    setDraftCmd("");
    if (!q) return;
    if ("sandbox".startsWith(q)) {
      const order = TTY_SCOPES as readonly string[];
      const next = order[(order.indexOf(chat.sandboxScope) + 1) % order.length] as UiSandboxScope;
      props.onSandboxScopeChange(next);
      say(`sandbox = ${next}`);
      return;
    }
    // :rail —— 撕离活动栏隐藏/唤回；:rail reset —— 清坐标回默认右下角
    if ("rail".startsWith(q)) {
      if (q === "rail reset" || q === "rail r") {
        resetTtyRailPosition();
        say("rail — reset to default (bottom-right)");
        return;
      }
      const visible = toggleTtyRailVisible();
      say(`rail — ${visible ? "shown" : "hidden"}`);
      return;
    }
    // :parallel / :queue —— 忙时策略切换：parallel=运行中发送变多任务并行分支，
    // queue=本地排队串行放行（默认）。与设置面板「Composer 忙时策略」同一字段。
    if ("parallel".startsWith(q) || "queue".startsWith(q)) {
      const next = "parallel".startsWith(q) ? "parallel" : "queue";
      void (async () => {
        try {
          const current = await invoke("settings:get", {});
          if (current.composerBusyPolicy === next) {
            say(`busy policy = ${next} (unchanged)`);
            return;
          }
          const saved = await invoke("settings:set", { settings: { ...current, composerBusyPolicy: next } });
          say(`busy policy = ${saved.composerBusyPolicy}${next === "parallel" ? " · 多任务并行" : " · 排队串行"}`);
        } catch (e) {
          say(`busy policy failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      })();
      return;
    }
    const table: [string, TtyPickMenuKind][] = [
      ["model", "model"], ["mode", "mode"], ["expert", "expert"], ["mcp", "mcp"], ["skill", "skill"], ["sandbox", "sandbox"], ["memory", "memory"],
    ];
    const hit = table.find(([name]) => name.startsWith(q));
    if (hit) {
      pickApi.current?.open(hit[1]);
      return;
    }
    say(`unknown command — :model :mode :expert :mcp :skill :sandbox :memory :rail :parallel :queue`);
  };

  return (
    <div className="tty-page">
      <div className="tty-main">
        <main className="tty-stage">
          <TerminalStreamView
            {...props}
            pickbar={
              <TtyPickbar
                ref={pickApi}
                locked={live}
                modelId={modelId}
                modelLabel={modelLabel || "—"}
                models={chat.config?.models ?? []}
                modelContexts={props.modelContexts}
                mode={chat.mode}
                experts={props.experts}
                currentExpertId={props.defaultExperts?.[0] ?? ""}
                skills={props.skills}
                connectors={props.connectors}
                defaultSkills={props.defaultSkills}
                defaultConnectors={props.defaultConnectors}
                defaultExperts={props.defaultExperts}
                sandboxScope={chat.sandboxScope}
                memoryPolicy={props.onMemoryPolicyChange ? chat.memoryPolicy : undefined}
                onModelChange={props.onModelChange}
                onModeChange={props.onModeChange}
                onSandboxScopeChange={props.onSandboxScopeChange}
                onMemoryPolicyChange={props.onMemoryPolicyChange}
                onToolDefaultsChange={props.onToolDefaultsChange}
                onApplied={say}
              />
            }
          />
        </main>
      </div>
      <footer className="tty-statusbar">
        {/* 精简版：:cmd / clock——tok/elapsed 与 ROUND 1 runbar 同源重复，删 */}
        <span className="tty-cmder">
          <span className="tty-cmder__pr">:</span>
          <input
            value={draftCmd}
            placeholder="cmd"
            onChange={(e) => setDraftCmd(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") runCommand();
            }}
          />
        </span>
        {/* 时钟始终贴状态行最右（tmux/vim 惯例）；auto margin 要挂在这个 flex 直接子项上，
            挂内层 .tty-clock 上无效。工具条胶囊占右下角时再往左让出胶囊宽度 */}
        <span style={{ marginLeft: "auto", ...(pillAtBottomRight ? { marginRight: 100 } : {}) }}>
          <TtyClock />
        </span>
      </footer>
      {flash !== "" ? <div className="tty-flash">{flash}</div> : null}
    </div>
  );
}
