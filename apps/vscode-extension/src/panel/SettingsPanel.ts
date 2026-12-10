// Cursor 式独立设置页：Code 自己的一块 webview 面板，入口是 `nerve.openSettings`（composer 齿轮 / 命令面板）。
//
// 分节按「谁能写」切，而不是照抄桌面那 9 节：
//   L1 `settings.json`         → 本页 update(Global)，与命令面板、手改 JSON 同一个落点
//   L3 `workspaceState`        → 转成 SessionController 的同一条消息，composer 弹层与本页共用一个写入方
//   L2 `desktop-ui-prefs.json` → 只读镜像。它是 Agent 设置写出的**投影**，本页写会被下一次 publish 覆盖
//   L5 API Key                 → 只给跳转：扩展进程里没有 Electron 的 safeStorage

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import type { UiToolSurface } from "@laji/client-core/shared/model";
import type { UiMemoryPolicy } from "@laji/client-core/shared/run-policy";
import { readDesktopUiPrefs } from "@laji/client-core/shared/desktop-ui-prefs";
import * as vscode from "vscode";

import type { SessionController } from "./SessionController";

export const OPEN_SETTINGS_COMMAND = "nerve.openSettings";

const STATE_KEY_MEMORY = "nerve.chat.memoryPolicy";
const STATE_KEY_TOOL_SURFACE = "nerve.chat.toolSurface";
const CONFIG_PREFIX = "nerve.agent.";
const TARGET = vscode.ConfigurationTarget.Global;

type Value = string | number | boolean;

interface Option {
  value: Value;
  label: string;
}

interface Row {
  key: string;
  label: string;
  hint?: string;
  kind: "enum" | "boolean" | "number" | "text" | "readonly";
  value: Value;
  options?: Option[];
  min?: number;
  max?: number;
}

interface Group {
  title: string;
  /** 左侧导航图标，与 Agent 设置页同名的那几个。 */
  icon: "engine" | "chat" | "workspace" | "model";
  rows: Row[];
}

export class SettingsPanel {
  private static current: SettingsPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  static show(
    context: vscode.ExtensionContext,
    controller: SessionController,
    log: Logger,
  ): void {
    if (SettingsPanel.current) {
      SettingsPanel.current.panel.reveal();
      SettingsPanel.current.postState();
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      "nerve.settings",
      "Laji 设置",
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, "media")],
      },
    );
    SettingsPanel.current = new SettingsPanel(panel, context, controller, log);
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly controller: SessionController,
    private readonly log: Logger,
  ) {
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "laji.svg");
    panel.webview.html = settingsHtml(panel.webview);
    panel.webview.onDidReceiveMessage(
      (raw: unknown) => void this.onMessage(raw),
      undefined,
      this.disposables,
    );
    // 同一批键也可能在命令面板或 settings.json 里被改，页面得跟着走，否则两处显示不一致。
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration("nerve.agent")) this.postState();
    }, undefined, this.disposables);
    panel.onDidDispose(() => {
      SettingsPanel.current = undefined;
      for (const d of this.disposables.splice(0)) d.dispose();
    });
  }

  private postState(): void {
    void this.panel.webview.postMessage({
      type: "state",
      groups: this.groups(),
      mirror: this.mirror(),
    });
  }

  private async onMessage(raw: unknown): Promise<void> {
    if (typeof raw !== "object" || raw === null) return;
    const msg = raw as Record<string, unknown>;
    switch (msg.type) {
      case "ready":
        this.postState();
        return;
      case "openAgent":
        await vscode.commands.executeCommand("nerve.openAgentWindow");
        return;
      case "set": {
        const key = typeof msg.key === "string" ? msg.key : "";
        const row = this.groups().flatMap((g) => g.rows).find((r) => r.key === key);
        if (!row) {
          this.log.warn(`settings panel: unknown row ${key}`);
          return;
        }
        if (!isAllowed(row, msg.value)) {
          this.log.warn(`settings panel: rejected ${key}=${JSON.stringify(msg.value)}`);
          return;
        }
        try {
          await this.apply(row, msg.value);
        } catch (e) {
          this.log.error(`settings panel: ${key} failed: ${e instanceof Error ? e.message : String(e)}`);
          void vscode.window.showErrorMessage(`Laji: 保存 ${row.label} 失败。`);
        }
        this.postState();
        return;
      }
      default:
        return;
    }
  }

  private async apply(row: Row, value: Value): Promise<void> {
    if (row.key.startsWith(CONFIG_PREFIX)) {
      await vscode.workspace
        .getConfiguration("nerve.agent")
        .update(row.key.slice(CONFIG_PREFIX.length), value, TARGET);
      return;
    }
    // L3 不直写 memento：控制器内存里那份才是渲染端的真相，走它自己的消息才只有一处写入方。
    if (row.key === STATE_KEY_MEMORY) {
      await this.controller.handle({ type: "setMemoryPolicy", memoryPolicy: value as UiMemoryPolicy });
      return;
    }
    if (row.key === STATE_KEY_TOOL_SURFACE) {
      await this.controller.handle({ type: "setToolSurface", toolSurface: value as UiToolSurface });
      return;
    }
  }

  private groups(): Group[] {
    const c = vscode.workspace.getConfiguration("nerve.agent");
    const read = <T extends Value>(key: string, fallback: T): T => c.get<T>(key) ?? fallback;
    const state = this.context.workspaceState;
    return [
      {
        title: "引擎",
        icon: "engine",
        rows: [
          {
            key: `${CONFIG_PREFIX}daemonPath`,
            label: "引擎路径",
            hint: "留空则依次查 PATH 与 workspace 的 target/release。改完立即重连。",
            kind: "text",
            value: read("daemonPath", ""),
          },
          {
            key: `${CONFIG_PREFIX}autoStartDaemon`,
            label: "由 Code 启动引擎",
            hint: "已废弃：Harness 一体，需先打开 Laji Agent；仅 LAJI_ALLOW_ENGINE_SPAWN=1 时用于调试。",
            kind: "readonly",
            value: read("autoStartDaemon", false),
          },
        ],
      },
      {
        title: "对话",
        icon: "chat",
        rows: [
          {
            key: `${CONFIG_PREFIX}defaultApprovalMode`,
            label: "默认审批模式",
            hint: "新会话在 composer 里预选的模式。",
            kind: "enum",
            value: read("defaultApprovalMode", "ask"),
            options: [
              { value: "ask", label: "ask — 每次写入前询问" },
              { value: "auto", label: "auto — 除硬拒绝外全通过" },
              { value: "plan", label: "plan — 先出计划再执行" },
              { value: "debug", label: "debug — 读与终端自动，写入需批" },
              { value: "readonly", label: "readonly — 只读工具" },
            ],
          },
          {
            key: `${CONFIG_PREFIX}includeOpenFiles`,
            label: "附带打开的文件",
            hint: "默认关闭：打开一个标签页不会自动进入上下文。",
            kind: "boolean",
            value: read("includeOpenFiles", false),
          },
          {
            key: `${CONFIG_PREFIX}historyLimit`,
            label: "侧栏会话条数",
            hint: "1–200。",
            kind: "number",
            value: read("historyLimit", 100),
            min: 1,
            max: 200,
          },
          {
            key: `${CONFIG_PREFIX}openChatOnStartup`,
            label: "启动时打开 Laji 视图",
            kind: "boolean",
            value: read("openChatOnStartup", true),
          },
          {
            key: `${CONFIG_PREFIX}tabCompletion`,
            label: "内联补全",
            hint: "编辑器里的 tab 补全建议。",
            kind: "boolean",
            value: read("tabCompletion", true),
          },
        ],
      },
      {
        title: "本工作区",
        icon: "workspace",
        rows: [
          {
            key: STATE_KEY_MEMORY,
            label: "记忆策略",
            hint: "与 composer 弹层同一个值；按工作区记住。",
            kind: "enum",
            value: state.get<UiMemoryPolicy>(STATE_KEY_MEMORY) ?? "inherit",
            options: [
              { value: "inherit", label: "inherit — 继承会话默认" },
              { value: "write_only", label: "write_only — 只写不读" },
              { value: "off", label: "off — 完全关闭" },
            ],
          },
          {
            key: STATE_KEY_TOOL_SURFACE,
            label: "工具面",
            hint: "与 composer 弹层同一个值；按工作区记住。",
            kind: "enum",
            value: state.get<UiToolSurface>(STATE_KEY_TOOL_SURFACE) ?? "auto",
            options: [
              { value: "auto", label: "auto — 自动" },
              { value: "chat", label: "chat — 仅对话工具" },
              { value: "code", label: "code — 含编码工具" },
            ],
          },
        ],
      },
      {
        title: "模型默认值",
        icon: "model",
        rows: [
          {
            key: `${CONFIG_PREFIX}model.provider`,
            label: "Provider",
            hint: "留空沿用 Agent 的当前模型。",
            kind: "text",
            value: read("model.provider", ""),
          },
          {
            key: `${CONFIG_PREFIX}model.id`,
            label: "模型 ID",
            kind: "text",
            value: read("model.id", ""),
          },
          {
            key: `${CONFIG_PREFIX}model.baseUrl`,
            label: "Base URL",
            kind: "text",
            value: read("model.baseUrl", ""),
          },
        ],
      },
    ];
  }

  /** Agent 写出的视图开关：只读展示，写入方只有 Agent。 */
  private mirror(): { label: string; value: string }[] {
    let prefs: Record<string, unknown>;
    try {
      prefs = readDesktopUiPrefs() as unknown as Record<string, unknown>;
    } catch {
      return [];
    }
    return MIRROR_LABELS.filter(([key]) => prefs[key] !== undefined).map(([key, label]) => ({
      label,
      value: formatValue(prefs[key]),
    }));
  }
}

const MIRROR_LABELS: readonly (readonly [string, string])[] = [
  ["showMemoryRows", "显示记忆行"],
  ["showCompactRows", "显示压缩行"],
  ["showRunStatusBar", "显示运行状态条"],
  ["conversationUsageSummary", "会话用量摘要"],
  ["conversationRenderMode", "会话渲染模式"],
  ["conversationLazyHistory", "历史懒加载"],
  ["conversationImmediateTurns", "立即渲染轮数"],
  ["processDefaultCollapsed", "过程默认折叠"],
  ["processKeepRecentTurns", "过程保留轮数"],
  ["showTurnNav", "显示轮次导航"],
  ["composerEnterWithCtrl", "Ctrl+Enter 发送"],
  ["composerBusyPolicy", "忙碌时提交策略"],
  ["composerQueuedSendPolicy", "排队发送策略"],
  ["parallelQueueMode", "并行队列模式"],
  ["planApproveAutoExecute", "计划通过后自动执行"],
];

function formatValue(v: unknown): string {
  if (typeof v === "boolean") return v ? "开" : "关";
  return String(v);
}

function isAllowed(row: Row, value: unknown): value is Value {
  switch (row.kind) {
    case "readonly":
      return false;
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        (row.min === undefined || value >= row.min) &&
        (row.max === undefined || value <= row.max)
      );
    case "text":
      return typeof value === "string" && value.length <= 400;
    case "enum":
      return row.options?.some((o) => o.value === value) ?? false;
    default:
      return false;
  }
}

function settingsHtml(webview: vscode.Webview): string {
  const nonce = makeNonce();
  const lang = vscode.env.language.replace(/[^a-zA-Z0-9-]/g, "");
  const csp = [
    "default-src 'none'",
    `style-src ${webview.cspSource} 'unsafe-inline'`,
    `script-src 'nonce-${nonce}'`,
    `img-src ${webview.cspSource} data:`,
  ].join("; ");
  return `<!DOCTYPE html>
<html lang="${lang}" data-laji-host="vscode">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<style>
/* 视觉沿用 Agent 设置页（apps/laji-agent/src/renderer/app.css 的 .nd-settings-*）：左侧图标导航 +
   右侧分节卡片行。颜色全部落在 --vscode-* 上，所以在任何主题里都和宿主编辑器一致。 */
:root{--nd-border:var(--vscode-panel-border,rgba(128,128,128,.28));--nd-desc:var(--vscode-descriptionForeground,#9d9d9d);--nd-fg:var(--vscode-foreground,#ccc);--nd-hover:var(--vscode-list-hoverBackground,rgba(128,128,128,.16));--nd-active:var(--vscode-list-activeSelectionBackground,rgba(128,128,128,.24));--nd-input:var(--vscode-input-background,#3c3c3c);--nd-accent:var(--vscode-button-background,#0e639c);--nd-focus:var(--vscode-focusBorder,#007fd4);--nd-fs:var(--vscode-font-size,13px)}
*{box-sizing:border-box}
html,body{height:100%;margin:0}
body{background:var(--vscode-editor-background,#1e1e1e);color:var(--nd-fg);font:var(--nd-fs)/1.5 var(--vscode-font-family,system-ui);overflow:hidden}
button,input,select{font:inherit;color:inherit}
.shell{display:flex;height:100%}
.nav{width:220px;flex:none;display:flex;flex-direction:column;background:var(--vscode-sideBar-background,#252526);border-right:1px solid var(--nd-border)}
.nav-head{padding:14px 16px;border-bottom:1px solid var(--nd-border)}
.nav-head h2{margin:0;font-size:calc(var(--nd-fs)*1.08);font-weight:600}
.nav-list{list-style:none;margin:0;padding:8px;overflow:auto}
.nav-i{display:flex;align-items:center;gap:8px;width:100%;padding:7px 10px;border:0;border-radius:6px;background:none;color:var(--nd-desc);font-size:calc(var(--nd-fs)*.94);text-align:left;cursor:pointer}
.nav-i:hover{background:var(--nd-hover);color:var(--nd-fg)}
.nav-i.on{background:var(--nd-active);color:var(--vscode-list-activeSelectionForeground,var(--nd-fg));font-weight:500}
.ico{display:inline-flex;flex:none;opacity:.85}
.panel{flex:1;min-width:0;overflow:auto;padding:20px 28px 40px}
.section[hidden]{display:none}
.panel-head{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin:0 0 14px}
.panel-head h2{margin:0;font-size:calc(var(--nd-fs)*1.24);font-weight:600}
.card{border:1px solid var(--nd-border);border-radius:10px;background:var(--vscode-editor-background,#1e1e1e);overflow:hidden}
.row{display:flex;align-items:center;justify-content:space-between;gap:24px;padding:14px 16px;border-top:1px solid var(--nd-border)}
.card>.row:first-child{border-top:none}
.row-l{min-width:0}
.row h4{margin:0 0 4px;font-size:calc(var(--nd-fs)*.94);font-weight:600}
.row p{margin:0;font-size:calc(var(--nd-fs)*.86);line-height:1.45;color:var(--nd-desc);max-width:58ch}
.row-r{display:flex;align-items:center;gap:8px;flex:none}
.sel,.txt,.num{height:calc(var(--nd-fs)*2.14);padding:0 10px;border-radius:8px;border:1px solid var(--nd-border);background:var(--nd-input);color:var(--vscode-input-foreground,var(--nd-fg))}
.sel{min-width:210px;max-width:290px}
.txt{width:240px}
.num{width:88px;text-align:center}
.sel:focus,.txt:focus,.num:focus{outline:1px solid var(--nd-focus);outline-offset:-1px}
.sw{position:relative;display:inline-flex;width:34px;height:19px;flex:none}
.sw input{position:absolute;inset:0;margin:0;opacity:0;cursor:pointer}
.sw-t{width:100%;height:100%;border-radius:999px;background:var(--nd-input);border:1px solid var(--nd-border);transition:background .12s ease}
.sw-t::after{content:"";position:absolute;top:3px;left:3px;width:13px;height:13px;border-radius:50%;background:var(--nd-desc);transition:transform .12s ease,background .12s ease}
.sw input:checked+.sw-t{background:var(--nd-accent);border-color:transparent}
.sw input:checked+.sw-t::after{transform:translateX(15px);background:var(--vscode-button-foreground,#fff)}
.sw input:focus-visible+.sw-t{outline:1px solid var(--nd-focus);outline-offset:2px}
.ro{color:var(--nd-desc);font-size:calc(var(--nd-fs)*.9)}
.pill{display:inline-block;font-size:calc(var(--nd-fs)*.79);padding:1px 7px;border-radius:999px;border:1px solid var(--nd-border);color:var(--nd-desc)}
.note{margin:0 0 12px;font-size:calc(var(--nd-fs)*.86);line-height:1.5;color:var(--nd-desc);max-width:70ch}
.m-k{color:var(--nd-desc);font-size:calc(var(--nd-fs)*.94)}
.m-v{font-family:var(--vscode-editor-font-family,monospace);font-size:calc(var(--nd-fs)*.86)}
.btn{height:calc(var(--nd-fs)*2.14);padding:0 12px;border-radius:6px;border:0;background:var(--nd-accent);color:var(--vscode-button-foreground,#fff);cursor:pointer}
.btn:hover{background:var(--vscode-button-hoverBackground,#1177bb)}
.foot{margin-top:16px}
</style>
</head>
<body>
<div class="shell">
<nav class="nav" aria-label="设置">
<div class="nav-head"><h2>设置</h2></div>
<ul class="nav-list" id="nav"></ul>
</nav>
<main class="panel" id="main"></main>
</div>
<script nonce="${nonce}">
(function () {
  var api = acquireVsCodeApi();
  var state = { groups: [], mirror: [] };

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }

  function control(row) {
    var n;
    if (row.kind === "readonly") {
      return el("span", "ro", row.value ? "开（内置行为）" : "关闭");
    }
    if (row.kind === "boolean") {
      var sw = el("label", "sw");
      n = el("input");
      n.type = "checkbox";
      n.checked = !!row.value;
      n.addEventListener("change", function () {
        api.postMessage({ type: "set", key: row.key, value: n.checked });
      });
      sw.appendChild(n);
      sw.appendChild(el("span", "sw-t"));
      return sw;
    }
    if (row.kind === "number") {
      n = el("input", "num");
      n.type = "number";
      n.value = String(row.value);
      if (row.min !== undefined) n.min = row.min;
      if (row.max !== undefined) n.max = row.max;
      n.addEventListener("change", function () {
        var v = Number(n.value);
        if (isFinite(v)) api.postMessage({ type: "set", key: row.key, value: v });
      });
      return n;
    }
    if (row.kind === "text") {
      n = el("input", "txt");
      n.type = "text";
      n.value = String(row.value);
      n.placeholder = "（空）";
      n.addEventListener("change", function () {
        api.postMessage({ type: "set", key: row.key, value: n.value });
      });
      return n;
    }
    n = el("select", "sel");
    (row.options || []).forEach(function (o) {
      var op = el("option", null, o.label);
      op.value = String(o.value);
      if (String(o.value) === String(row.value)) op.selected = true;
      n.appendChild(op);
    });
    n.addEventListener("change", function () {
      var hit = (row.options || []).filter(function (o) { return String(o.value) === n.value; })[0];
      if (hit) api.postMessage({ type: "set", key: row.key, value: hit.value });
    });
    return n;
  }

  function rowEl(row) {
    var r = el("div", "row");
    var left = el("div", "row-l");
    left.appendChild(el("h4", null, row.label));
    if (row.hint) left.appendChild(el("p", null, row.hint));
    var right = el("div", "row-r");
    right.appendChild(control(row));
    if (row.kind === "readonly") right.appendChild(el("span", "pill", "只读"));
    r.appendChild(left);
    r.appendChild(right);
    return r;
  }

  var ICONS = {
    engine: '<rect x="2.8" y="3.8" width="10.4" height="8.4" rx="2"/><path d="M8 1.5v2.3M8 12.2v2.3M1.5 8h1.3M13.2 8h1.3"/>',
    chat: '<path d="M3.2 3.4h9.6a1.4 1.4 0 0 1 1.4 1.4v5.4a1.4 1.4 0 0 1-1.4 1.4H7.4L4.1 14.1v-2.5H3.2a1.4 1.4 0 0 1-1.4-1.4V4.8a1.4 1.4 0 0 1 1.4-1.4Z"/>',
    workspace: '<path d="M2 4.4A1.2 1.2 0 0 1 3.2 3.2h2.9l1.3 1.5h5.4A1.2 1.2 0 0 1 14 5.9v5.7a1.2 1.2 0 0 1-1.2 1.2H3.2A1.2 1.2 0 0 1 2 11.6Z"/>',
    model: '<path d="M6.6 2.2l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1z"/><path d="M11.6 9.1l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z"/>',
    agent: '<rect x="3.1" y="5.4" width="9.8" height="7.2" rx="1.8"/><path d="M8 2.4v3M6 8.7v1.2M10 8.7v1.2"/>',
  };

  function icon(name) {
    var box = el("span", "ico");
    box.innerHTML =
      '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">' +
      (ICONS[name] || ICONS.engine) +
      "</svg>";
    return box;
  }

  function head(title) {
    var h = el("div", "panel-head");
    h.appendChild(el("h2", null, title));
    return h;
  }

  function card(rows) {
    var box = el("div", "card");
    rows.forEach(function (row) { box.appendChild(rowEl(row)); });
    return box;
  }

  var active = 0;

  function select(i) {
    active = i;
    var nodes = document.getElementById("main").children;
    var items = document.getElementById("nav").children;
    for (var x = 0; x < nodes.length; x += 1) nodes[x].hidden = x !== i;
    for (var y = 0; y < items.length; y += 1) items[y].firstChild.className = "nav-i" + (y === i ? " on" : "");
  }

  function render() {
    var nav = document.getElementById("nav");
    var main = document.getElementById("main");
    nav.textContent = "";
    main.textContent = "";
    var tabs = [];

    state.groups.forEach(function (g) {
      var sec = el("section", "section");
      sec.appendChild(head(g.title));
      sec.appendChild(card(g.rows));
      tabs.push({ icon: g.icon || "engine", title: g.title, node: sec });
    });

    var sec2 = el("section", "section");
    sec2.appendChild(head("由 Agent 管理"));
    sec2.appendChild(
      el(
        "p",
        "note",
        "这些视图开关由 Laji Agent 设置写出成 desktop-ui-prefs.json，Code 侧只读：在这里改会在 Agent 下次保存时被覆盖。",
      ),
    );
    if (!state.mirror.length) {
      sec2.appendChild(el("p", "note", "尚未读到 Agent 的设置文件；打开一次 Laji Agent 后回来刷新。"));
    } else {
      var list = el("div", "card");
      state.mirror.forEach(function (m) {
        var r = el("div", "row");
        r.appendChild(el("span", "m-k", m.label));
        r.appendChild(el("span", "m-v", m.value));
        list.appendChild(r);
      });
      sec2.appendChild(list);
    }
    var foot = el("div", "foot");
    var btn = el("button", "btn", "打开 Laji Agent 设置…");
    btn.type = "button";
    btn.addEventListener("click", function () { api.postMessage({ type: "openAgent" }); });
    foot.appendChild(btn);
    sec2.appendChild(foot);
    tabs.push({ icon: "agent", title: "由 Agent 管理", node: sec2 });

    tabs.forEach(function (t) {
      main.appendChild(t.node);
      var li = el("li");
      var b = el("button", "nav-i");
      b.type = "button";
      b.appendChild(icon(t.icon));
      b.appendChild(el("span", null, t.title));
      b.addEventListener("click", function () {
        select(Array.prototype.indexOf.call(nav.children, li));
      });
      li.appendChild(b);
      nav.appendChild(li);
    });
    select(Math.min(active, tabs.length - 1));
  }

  window.addEventListener("message", function (e) {
    var m = e.data;
    if (m && m.type === "state") {
      state = m;
      render();
    }
  });
  api.postMessage({ type: "ready" });
})();
</script>
</body>
</html>`;
}

function makeNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let out = "";
  for (let i = 0; i < 32; i += 1) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}
