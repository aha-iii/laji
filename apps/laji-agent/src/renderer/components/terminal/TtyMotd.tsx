// terminal 皮肤 · 新建任务空态开屏（MOTD）。
// 布局：左=真实照片（原色，细边框+微辉光+极淡扫描线），右=vim `~` 波浪列的 :命令 提示。
// 两处使用：
//   1. TtyMotd —— TerminalStreamView 的 runs 为空分支（流内整屏）；
//   2. TtyMotdRows —— HomeView 在 terminal 皮肤下的开屏（保留 Composer 输入框）。
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { SessionViewProps } from "@laji/ui/session-view-types";

/** vim 波浪列 + 照片 共享的行内容。modelLabel/mode/专家/技能/MCP 由调用方按各自 props 计算。 */
export function TtyMotdRows(props: {
  modelLabel: string;
  mode: string;
  expertName: string;
  skillOn: number;
  skillAll: number;
  mcpOn: number;
  mcpAll: number;
  /** 流内整屏版带 `❯ awaiting input` 尾行；HomeView 版改为传入真实输入行（prompt 槽位）。 */
  showPrompt?: boolean;
  /** HomeView 传入的真实终端 prompt 输入行（渲染在 vim 列底部，与 `~` 行对齐）。 */
  prompt?: ReactNode;
}) {
  return (
    <div className="tty-motd__vim">
      <div className="tty-motd__row"><span className="t">~</span><span className="tx" /></div>
      <div className="tty-motd__row">
        <span className="t">~</span>
        <span className="tx"><b>laji</b> — a terminal for your agent</span>
      </div>
      <div className="tty-motd__row"><span className="t">~</span><span className="tx" /></div>
      <div className="tty-motd__row">
        <span className="t">~</span>
        <span className="tx">type <b>:help</b><span className="d">查看全部命令</span></span>
      </div>
      <div className="tty-motd__row">
        <span className="t">~</span>
        <span className="tx">type <b>:model</b><span className="d">模型 · {props.modelLabel}</span></span>
      </div>
      <div className="tty-motd__row">
        <span className="t">~</span>
        <span className="tx">type <b>:mode</b><span className="d">档位 · {props.mode}</span></span>
      </div>
      <div className="tty-motd__row">
        <span className="t">~</span>
        <span className="tx">type <b>:expert</b><span className="d">{props.expertName ? `专家 · ${props.expertName}` : "专家 · 未挂载"} · skill {props.skillOn}/{props.skillAll} · mcp {props.mcpOn}/{props.mcpAll}</span></span>
      </div>
      <div className="tty-motd__row">
        <span className="t">~</span>
        <span className="tx">or just start typing a request</span>
      </div>
      <div className="tty-motd__row"><span className="t">~</span><span className="tx" /></div>
      {props.showPrompt ? (
        <div className="tty-motd__row">
          <span className="t">❯</span>
          <span className="tx">awaiting input <span className="tty-motd__cursor" /></span>
        </div>
      ) : null}
      {props.prompt}
    </div>
  );
}

/** prompt 行可用的 :命令 清单（desc 由 commandDesc() 动态拼当前值）。 */
const TTY_COMMANDS = [
  { name: ":help", desc: "帮助 · 显示全部命令" },
  { name: ":model", desc: "选模型" },
  { name: ":mode", desc: "选档位" },
  { name: ":expert", desc: "选专家" },
  { name: ":skill", desc: "勾技能" },
  { name: ":mcp", desc: "勾 MCP 连接器" },
  { name: ":sandbox", desc: "选沙箱范围" },
] as const;

/** 档位下拉的行措辞（与会话顶条同款键位，补一句人话说明）。 */
const TTY_MODES = [
  { key: "auto", desc: "自动 · 读写执行" },
  { key: "plan", desc: "计划 · 先出方案再动手" },
  { key: "ask", desc: "问答 · 不改文件" },
  { key: "readonly", desc: "只读 · 只看不动" },
  { key: "debug", desc: "调试" },
] as const;

/** 沙箱范围行（键位/措辞与会话顶条 SANDBOX_META 一致）。 */
const TTY_SANDBOX = [
  { key: "workspace", desc: "限工作区写" },
  { key: "read_only", desc: "只读沙箱" },
  { key: "unrestricted", desc: "全盘（慎用）" },
] as const;

/**
 * 纯终端 prompt 输入行：单行、回车即发。
 * 敲 `:` 弹命令补全（↑↓/Tab/⏎/Esc）；:model/:mode/:expert 弹**内联下拉**单选（☑ 当前值），
 * :skill/:mcp 弹多选开关（勾完不关菜单，连续勾选），与会话顶条同款数据/行为；
 * :help 打开帮助面板；未知 :命令 不发送；普通文本直接发送。
 */
export function TtyPrompt(props: {
  disabled: boolean;
  onSend(text: string): void;
  /** 模型选择器数据（缺省则 :model 无候选项）。 */
  models?: { id: string; label: string }[];
  modelId?: string;
  mode?: string;
  experts?: { id: string; name: string; description: string; kind?: string }[];
  currentExpertId?: string;
  /** 技能 / MCP 连接器多选数据（缺省则对应命令无候选项）。 */
  skills?: { name: string; description: string }[];
  connectors?: { name: string; description: string }[];
  defaultSkills?: string[];
  defaultConnectors?: string[];
  sandboxScope?: string;
  onModelChange?(id: string): void;
  onModeChange?(mode: string): void;
  onPickExpert?(id: string | null): void;
  onSandboxScopeChange?(scope: string): void;
  onToolDefaultsChange?(patch: { defaultSkills?: string[]; defaultConnectors?: string[]; defaultExperts?: string[] }): void;
}) {
  const [value, setValue] = useState("");
  const [sel, setSel] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [picker, setPicker] = useState<"model" | "mode" | "expert" | "skill" | "mcp" | "sandbox" | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const overlayOpen = picker !== null || helpOpen;

  // 全局 Esc：输入框失焦后（点过别处）Esc 也要能关菜单
  useEffect(() => {
    if (!overlayOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeAll();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlayOpen]);

  // 点击菜单/输入行以外区域 → 关闭
  useEffect(() => {
    if (!overlayOpen) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) closeAll();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [overlayOpen]);

  const closeAll = () => {
    setValue("");
    setSel(0);
    setDismissed(false);
    setPicker(null);
    setHelpOpen(false);
  };

  const runCommand = (name: string) => {
    setValue("");
    setSel(0);
    setDismissed(false);
    setHelpOpen(false);
    if (name === ":help") return setHelpOpen(true);
    if (name === ":model" || name === ":mode" || name === ":expert" || name === ":skill" || name === ":mcp" || name === ":sandbox")
      return setPicker(name.slice(1) as "model" | "mode" | "expert" | "skill" | "mcp" | "sandbox");
  };

  const commandDesc = (name: string) => {
    if (name === ":model")
      return `选模型 · 当前 ${props.models?.find((m) => m.id === props.modelId)?.label ?? props.modelId ?? "—"}`;
    if (name === ":mode") return `选档位 · 当前 ${props.mode ?? "—"}`;
    if (name === ":expert")
      return `选专家 · 当前 ${props.currentExpertId ? (props.experts?.find((x) => x.id === props.currentExpertId)?.name ?? props.currentExpertId) : "未挂载"}`;
    if (name === ":skill") {
      const on = (props.skills ?? []).filter((x) => (props.defaultSkills ?? []).includes(x.name)).length;
      return `勾技能 · 已启 ${on}/${props.skills?.length ?? 0}`;
    }
    if (name === ":mcp") {
      const on = (props.connectors ?? []).filter((x) => (props.defaultConnectors ?? []).includes(x.name)).length;
      return `勾 MCP · 已启 ${on}/${props.connectors?.length ?? 0}`;
    }
    if (name === ":sandbox") return `选沙箱 · 当前 ${props.sandboxScope ?? "—"}`;
    return TTY_COMMANDS.find((c) => c.name === name)?.desc ?? "";
  };

  // 补全菜单：前缀过滤 + 精确匹配置顶（防 :mode 误选 :model 这类前缀包含关系）
  const text = value.trim().toLowerCase();
  const filtered = TTY_COMMANDS.filter((c) => c.name.startsWith(text)).sort(
    (a, b) => Number(b.name === text) - Number(a.name === text),
  );
  const menuVisible = !props.disabled && picker === null && !helpOpen && !dismissed && value.trim().startsWith(":");
  const unknown = menuVisible && filtered.length === 0;

  // 选择器行（与会话顶条同款数据/措辞）
  type PickerRow = { key: string; name: string; desc: string; on: boolean; run: () => void };
  const pickerRows: PickerRow[] =
    picker === "model"
      ? (props.models ?? []).map((m) => ({
          key: m.id,
          name: m.label || m.id,
          desc: m.id,
          on: m.id === props.modelId,
          run: () => props.onModelChange?.(m.id),
        }))
      : picker === "mode"
        ? TTY_MODES.map((m) => ({
            key: m.key,
            name: m.key,
            desc: m.desc,
            on: m.key === props.mode,
            run: () => props.onModeChange?.(m.key),
          }))
        : picker === "expert"
          ? [
              { key: "", name: "（无）", desc: "不挂载专家", on: !props.currentExpertId, run: () => props.onPickExpert?.(null) },
              ...(props.experts ?? []).map((x) => ({
                key: x.id,
                name: x.name,
                desc: x.kind === "team" ? "team" : (x.description || "").slice(0, 40),
                on: x.id === props.currentExpertId,
                // 再点已勾选的专家 = 取消挂载（与会话顶条反选行为一致）
                run: () => props.onPickExpert?.(x.id === props.currentExpertId ? null : x.id),
              })),
            ]
        // 多选开关：点击切换后菜单保持打开，可连续勾选（esc 才关闭）
        : picker === "skill"
          ? (props.skills ?? []).map((s) => {
              const on = (props.defaultSkills ?? []).includes(s.name);
              return {
                key: s.name,
                name: s.name,
                desc: (s.description || "").slice(0, 40),
                on,
                run: () =>
                  props.onToolDefaultsChange?.({
                    defaultSkills: on
                      ? (props.defaultSkills ?? []).filter((n) => n !== s.name)
                      : [...(props.defaultSkills ?? []), s.name],
                  }),
              };
            })
          : picker === "mcp"
            ? (props.connectors ?? []).map((c) => {
                const on = (props.defaultConnectors ?? []).includes(c.name);
                return {
                  key: c.name,
                  name: c.name,
                  desc: (c.description || "").slice(0, 40),
                  on,
                  run: () =>
                    props.onToolDefaultsChange?.({
                      defaultConnectors: on
                        ? (props.defaultConnectors ?? []).filter((n) => n !== c.name)
                        : [...(props.defaultConnectors ?? []), c.name],
                    }),
                };
              })
        : picker === "sandbox"
          ? TTY_SANDBOX.map((s) => ({
              key: s.key,
              name: s.key,
              desc: s.desc,
              on: s.key === props.sandboxScope,
              run: () => props.onSandboxScopeChange?.(s.key),
            }))
            : [];
  // 选择器打开时，输入框里的字当过滤词（去掉前导冒号）
  const pq = value.replace(/^:/, "").trim().toLowerCase();
  const visibleRows = pickerRows.filter((r) => !pq || r.name.toLowerCase().includes(pq) || r.key.toLowerCase().includes(pq));
  const activeList: { name?: string }[] = menuVisible ? filtered : visibleRows;
  const current = activeList[Math.min(sel, Math.max(activeList.length - 1, 0))];

  const submit = () => {
    const t = value.trim();
    if (!t || props.disabled) return;
    if (t.startsWith(":")) {
      // 命令：已知→执行；未知→不发送（终端惯例，避免 :help 这类被当成消息发出去）
      if (filtered[0]) runCommand(filtered[0].name);
      else setDismissed(false);
      return;
    }
    closeAll();
    props.onSend(t);
  };

  // 单选（model/mode/expert）选中即关菜单；多选开关（skill/mcp）保持打开连续勾选
  const pickRow = (row: PickerRow) => {
    row.run();
    if (picker === "skill" || picker === "mcp") {
      setSel(0);
      setValue("");
      return;
    }
    closeAll();
  };

  return (
    <div className="tty-motd__row tty-prompt" ref={rootRef}>
      <span className="t">❯</span>
      <input
        className="tx tty-prompt__input"
        value={value}
        placeholder={props.disabled ? "no workspace — pick one first" : "awaiting input — 敲 : 弹命令菜单"}
        disabled={props.disabled}
        autoFocus
        spellCheck={false}
        autoComplete="off"
        onChange={(e) => {
          setValue(e.target.value);
          setSel(0);
          setDismissed(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            closeAll();
            return;
          }
          if (menuVisible && filtered.length > 0) {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => (s + 1) % filtered.length);
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => (s - 1 + filtered.length) % filtered.length);
              return;
            }
            if (e.key === "Tab") {
              e.preventDefault();
              setValue(current && "name" in current && typeof current.name === "string" ? current.name : "");
              return;
            }
          }
          if (picker !== null && visibleRows.length > 0) {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setSel((s) => (s + 1) % visibleRows.length);
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setSel((s) => (s - 1 + visibleRows.length) % visibleRows.length);
              return;
            }
          }
          if (e.key === "Enter") {
            e.preventDefault();
            if (picker !== null) {
              const row = visibleRows[Math.min(sel, visibleRows.length - 1)];
              if (row) pickRow(row);
              return;
            }
            if (helpOpen) return setHelpOpen(false);
            submit();
          }
        }}
      />
      {menuVisible && (
        <div className="tty-cmdmenu" role="listbox">
          {unknown ? (
            <div className="tty-cmdmenu__item is-unknown">unknown command — 检查拼写，或直接输入请求</div>
          ) : (
            filtered.map((c, i) => (
              <div
                key={c.name}
                role="option"
                aria-selected={i === sel}
                className={`tty-cmdmenu__item${i === sel ? " is-active" : ""}`}
                // mousedown 先于 input blur，保住焦点
                onMouseDown={(e) => {
                  e.preventDefault();
                  runCommand(c.name);
                }}
              >
                <span className="t">{c.name}</span>
                <span className="d">{commandDesc(c.name)}</span>
              </div>
            ))
          )}
        </div>
      )}
      {picker !== null && (
        <div className="tty-cmdmenu" role="listbox">
          <div className="tty-help__head">
            {picker === "model"
              ? "SELECT MODEL"
              : picker === "mode"
                ? "SELECT MODE"
                : picker === "expert"
                  ? "SELECT EXPERT"
                  : picker === "skill"
                    ? "SKILLS"
                    : picker === "mcp"
                      ? "MCP CONNECTORS"
                      : "SANDBOX SCOPE"}
            <span className="h">
              {picker === "skill" || picker === "mcp" ? "点击/⏎ 切换 · esc 关闭" : "↑↓ 选择 · ⏎ 确认 · esc 关闭"}
            </span>
          </div>
          {visibleRows.length === 0 ? (
            <div className="tty-cmdmenu__item is-unknown">无候选项</div>
          ) : (
            visibleRows.map((r, i) => (
              <div
                key={r.key || "(none)"}
                role="option"
                aria-selected={i === sel}
                className={`tty-cmdmenu__item${i === sel ? " is-active" : ""}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pickRow(r);
                }}
              >
                <span className="c">{r.on ? "☑" : "☐"}</span>
                <span className="t">{r.name}</span>
                <span className="d">{r.desc}</span>
              </div>
            ))
          )}
        </div>
      )}
      {helpOpen && (
        <div className="tty-cmdmenu tty-help" role="dialog" onMouseDown={(e) => e.preventDefault()}>
          <div className="tty-help__head">
            commands
            <span className="h">⏎ 执行 · esc 关闭</span>
          </div>
          {TTY_COMMANDS.map((c) => (
            <div
              key={c.name}
              className="tty-cmdmenu__item"
              onMouseDown={(e) => {
                e.preventDefault();
                runCommand(c.name);
              }}
            >
              <span className="t">{c.name}</span>
              <span className="d">{commandDesc(c.name)}</span>
            </div>
          ))}
          <div className="tty-help__foot">普通文本回车直接发送 · esc 关闭</div>
        </div>
      )}
    </div>
  );
}

/** 从任意 props 形状里取 MOTD 需要的展示数据（SessionView 与 HomeView 的字段名不同）。 */

export function TtyMotd(props: SessionViewProps) {
  const { chat } = props;
  const modelLabel = chat.config?.models.find((o) => o.id === chat.modelId)?.label ?? chat.modelId;
  const skillsAll = props.skills ?? [];
  const skillOn = skillsAll.filter((x) => (props.defaultSkills ?? []).includes(x.name));
  const mcpAll = props.connectors ?? [];
  const mcpOn = mcpAll.filter((x) => (props.defaultConnectors ?? []).includes(x.name));
  const expertId = props.defaultExperts?.[0] ?? "";
  const expertName = expertId ? (props.experts?.find((x) => x.id === expertId)?.name ?? expertId) : "";

  return (
    <div className="tty-motd">
      <div className="tty-motd__photo">
        <img src="/laji-cat.jpg" alt="" draggable={false} />
      </div>
      <TtyMotdRows
        modelLabel={modelLabel}
        mode={chat.mode}
        expertName={expertName}
        skillOn={skillOn.length}
        skillAll={skillsAll.length}
        mcpOn={mcpOn.length}
        mcpAll={mcpAll.length}
        showPrompt
      />
    </div>
  );
}
