// terminal 皮肤 · 选择器条（model / mode / expert / mcp / skill / sandbox / memory）。
// 会话页（TerminalStreamView 输入框上方）与 HomeView 开屏共用；
// 点段弹菜单（portal 到 body 防裁剪），ref.open(kind) 供 :cmd 命令行打开。
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from "react";
import { createPortal } from "react-dom";

export type TtyPickMenuKind = "model" | "mode" | "expert" | "mcp" | "skill" | "sandbox" | "memory";
export type TtyPickbarHandle = { open: (kind: TtyPickMenuKind) => void };

export const TTY_SCOPES = ["workspace", "read_only", "unrestricted"] as const;
const TTY_MODES = ["ask", "auto", "readonly", "plan", "debug"] as const;
const TTY_POLICIES = ["inherit", "write_only", "off"] as const;
const TTY_SANDBOX_META: Record<string, string> = {
  workspace: "限工作区写",
  read_only: "只读沙箱",
  unrestricted: "全盘（慎用）",
};
const TTY_MEMORY_META: Record<string, string> = {
  inherit: "继承会话设置",
  write_only: "只写不读",
  off: "不写记忆",
};

type ModelOpt = { id: string; label?: string };
type ExpertOpt = { id: string; name: string; kind?: string; description: string };
type NameDesc = { name: string; description: string };

type Props = {
  /** 运行中锁定（不可切换）。 */
  locked?: boolean;
  modelId: string;
  modelLabel: string;
  models: ReadonlyArray<ModelOpt>;
  modelContexts?: Record<string, number>;
  mode: string;
  experts?: ReadonlyArray<ExpertOpt>;
  currentExpertId: string;
  skills?: ReadonlyArray<NameDesc>;
  connectors?: ReadonlyArray<NameDesc>;
  defaultSkills?: string[];
  defaultConnectors?: string[];
  defaultExperts?: string[];
  sandboxScope: string;
  /** 传入才显示 memory 段。 */
  memoryPolicy?: string;
  onModelChange: (id: string) => void;
  onModeChange: (m: (typeof TTY_MODES)[number]) => void;
  onSandboxScopeChange: (s: (typeof TTY_SCOPES)[number]) => void;
  onMemoryPolicyChange?: (p: (typeof TTY_POLICIES)[number]) => void;
  onToolDefaultsChange?: (patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }) => void;
  /** 应用后的回执文案（会话页接 :cmd flash；HomeView 无 flash 可不传）。 */
  onApplied?: (msg: string) => void;
};

function modelContextsLabel(id: string, contexts: Record<string, number> | undefined): string {
  const ctx = contexts?.[id];
  return ctx ? `ctx ${Math.round(ctx / 1024)}k` : "";
}

export const TtyPickbar = forwardRef<TtyPickbarHandle, Props>(function TtyPickbar(props, ref) {
  const [menu, setMenu] = useState<TtyPickMenuKind | null>(null);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const barRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (menu === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menu]);

  useImperativeHandle(ref, () => ({
    // :cmd 命令打开：锚定到对应段（找不到就锚条本身）。选择器条在屏幕底部，菜单向上弹
    open(kind) {
      const seg = barRef.current?.querySelector<HTMLElement>(`[data-kind="${kind}"]`);
      const anchor = seg ?? barRef.current;
      const r = anchor?.getBoundingClientRect();
      setMenuAt(r ? { x: Math.min(r.left, window.innerWidth - 390), y: r.top } : { x: 200, y: window.innerHeight - 120 });
      setMenu(kind);
    },
  }));

  const pick = (m: string) => {
    props.onApplied?.(`applied — ${m}`);
    setMenu(null);
  };
  const toggleDefault = (patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }) =>
    props.onToolDefaultsChange?.(patch);

  const mcpOn = (props.connectors ?? []).filter((x) => (props.defaultConnectors ?? []).includes(x.name));
  const skillOn = (props.skills ?? []).filter((x) => (props.defaultSkills ?? []).includes(x.name));
  const expertName = props.currentExpertId
    ? (props.experts ?? []).find((x) => x.id === props.currentExpertId)?.name ?? props.currentExpertId
    : "";

  const seg = (kind: TtyPickMenuKind, k: string, v: string, warn = false) => (
    <>
      <span
        data-kind={kind}
        className={`tty-seg${menu === kind ? " is-on" : ""}${props.locked ? " is-locked" : ""}`}
        onClick={
          props.locked
            ? undefined
            : (e) => {
                // 菜单 portal 到 body，绕开容器 overflow 裁剪；条在屏幕底部 → 向上弹
                const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
                setMenuAt({ x: Math.min(r.left, window.innerWidth - 390), y: r.top });
                setMenu(menu === kind ? null : kind);
              }
        }
        title={props.locked ? "运行中不可切换" : undefined}
      >
        <span className="tty-seg__k">{k}</span> <span className={`tty-seg__v${warn ? " is-warn" : ""}`}>{v}</span>
        <span className="tty-seg__caret">▾</span>
      </span>
      <span className="tty-sep">│</span>
    </>
  );

  const ddRow = (selected: boolean, name: string, meta: string, onClick: () => void) => (
    <div
      className="tty-dd__row"
      onClick={() => {
        onClick();
      }}
    >
      <span className="tty-dd__chk">{selected ? "☑" : "☐"}</span>
      <span className="tty-dd__nm">{name}</span>
      <span className="tty-dd__meta">{meta}</span>
    </div>
  );
  const ddToggle = (on: boolean, name: string, meta: string, onClick: () => void) => (
    <div
      className={`tty-dd__tg${on ? " is-on" : ""}`}
      onClick={() => {
        onClick();
      }}
    >
      <span className="tty-dd__sw">{on ? "[■]" : "[ ]"}</span>
      <span className="tty-dd__nm">{name}</span>
      <span className="tty-dd__meta">{meta}</span>
    </div>
  );
  const ddHd = (title: string, hint: string) => (
    <div className="tty-dd__hd">
      <span>{title}</span>
      <span>{hint}</span>
    </div>
  );

  const menuNode = (() => {
    if (menu === null) return null;
    if (menu === "model")
      return (
        <div className="tty-dd">
          {ddHd("SELECT MODEL", "⏎ select · esc")}
          {(props.models ?? []).map((o) =>
            ddRow(o.id === props.modelId, o.label || o.id, modelContextsLabel(o.id, props.modelContexts), () => {
              props.onModelChange(o.id);
              pick(`model = ${o.label || o.id}`);
            }),
          )}
          <div className="tty-dd__ft" onClick={() => setMenu(null)}>
            <span> thinker effort → settings</span>
          </div>
        </div>
      );
    if (menu === "mode")
      return (
        <div className="tty-dd">
          {ddHd("SELECT MODE", "⏎ select · esc")}
          {TTY_MODES.map((m) => ddRow(props.mode === m, m, "", () => { props.onModeChange(m); pick(`mode = ${m}`); }))}
        </div>
      );
    if (menu === "expert")
      return (
        <div className="tty-dd">
          {ddHd("SELECT EXPERT", "⏎ select · esc")}
          {ddRow(props.currentExpertId === "", "（无）", "clear", () => { toggleDefault({ defaultExperts: [] }); pick("expert = —"); })}
          {(props.experts ?? []).map((x) =>
            ddRow(props.currentExpertId === x.id, x.name, x.kind === "team" ? "team" : x.description.slice(0, 40), () => {
              // 再点已勾选的专家 = 取消挂载（反选），点未勾选的 = 切换挂载
              const next = props.currentExpertId === x.id ? [] : [x.id];
              toggleDefault({ defaultExperts: next });
              pick(next.length ? `expert = ${x.name}` : "expert = —");
            }),
          )}
        </div>
      );
    if (menu === "mcp")
      return (
        <div className="tty-dd">
          {ddHd("MCP CONNECTORS", "click toggle · esc")}
          {(props.connectors ?? []).map((c) =>
            ddToggle(mcpOn.some((x) => x.name === c.name), c.name, c.description.slice(0, 36), () => {
              const next = (props.defaultConnectors ?? []).includes(c.name)
                ? (props.defaultConnectors ?? []).filter((n) => n !== c.name)
                : [...(props.defaultConnectors ?? []), c.name];
              toggleDefault({ defaultConnectors: next });
              props.onApplied?.(`mcp — ${c.name} ${next.includes(c.name) ? "enabled" : "disabled"}`);
            }),
          )}
        </div>
      );
    if (menu === "skill")
      return (
        <div className="tty-dd">
          {ddHd("SKILLS", "click toggle · esc")}
          {(props.skills ?? []).map((s) =>
            ddToggle(skillOn.some((x) => x.name === s.name), s.name, s.description.slice(0, 36), () => {
              const next = (props.defaultSkills ?? []).includes(s.name)
                ? (props.defaultSkills ?? []).filter((n) => n !== s.name)
                : [...(props.defaultSkills ?? []), s.name];
              toggleDefault({ defaultSkills: next });
              props.onApplied?.(`skill — ${s.name} ${next.includes(s.name) ? "enabled" : "disabled"}`);
            }),
          )}
        </div>
      );
    if (menu === "sandbox")
      return (
        <div className="tty-dd">
          {ddHd("SANDBOX SCOPE", "⏎ select · esc")}
          {TTY_SCOPES.map((s) => ddRow(props.sandboxScope === s, s, TTY_SANDBOX_META[s] ?? "", () => { props.onSandboxScopeChange(s); pick(`sandbox = ${s}`); }))}
        </div>
      );
    return (
      <div className="tty-dd">
        {ddHd("MEMORY POLICY", "⏎ select · esc")}
        {TTY_POLICIES.map((p) => ddRow(props.memoryPolicy === p, p, TTY_MEMORY_META[p] ?? "", () => { props.onMemoryPolicyChange?.(p); pick(`memory = ${p}`); }))}
      </div>
    );
  })();

  const menuPortal =
    menu !== null && menuAt !== null
      ? createPortal(
          <>
            <div className="tty-dd-backdrop" onClick={() => setMenu(null)} />
            {/* 用 bottom 定位：菜单底边贴锚点段上沿，向上展开不被屏幕底缘截断 */}
            <div
              className="tty-dd-layer"
              style={{ top: "auto", bottom: window.innerHeight - menuAt.y + 4, left: menuAt.x }}
            >
              {menuNode}
            </div>
          </>,
          document.body,
        )
      : null;

  return (
    <>
      <div className="tty-pickbar" ref={barRef}>
        {seg("model", "model", props.modelLabel || "—")}
        {seg("mode", "mode", props.mode)}
        {seg("expert", "expert", props.currentExpertId ? expertName.slice(0, 14) : "—")}
        {seg("mcp", "mcp", `${mcpOn.length}/${(props.connectors ?? []).length}`)}
        {seg("skill", "skill", `${skillOn.length}/${(props.skills ?? []).length}`)}
        {seg("sandbox", "sandbox", props.sandboxScope, props.sandboxScope === "unrestricted")}
        {props.memoryPolicy ? seg("memory", "memory", props.memoryPolicy) : null}
      </div>
      {menuPortal}
    </>
  );
});
