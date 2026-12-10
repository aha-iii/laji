// Cursor 式设置页的宿主壳：页面本身是 webview/src/settings.tsx，直接复用 Agent 的
// SettingsShell / SettingsView（同一份 React 代码 + 同一份 CSS）。
// 这里只做三件事：给出 CSP/资源地址、把 webview 的 invoke 转成宿主能力、持久化设置。
import * as vscode from "vscode";

import type { Logger } from "@laji/client-core/daemon/lifecycle";
import type { DaemonManager } from "@laji/client-core/daemon/lifecycle";
import { DEFAULT_SETTINGS, normalizeSettings, toModelSettings } from "@laji/agent-shared/settings";
import { applySharedSettingsToSettings, sharedSettingsFromSettings } from "@laji/agent-shared/settings";
import type { DesktopSettings } from "@laji/agent-shared/settings";
import { patchSharedSettings, readSharedSettings } from "@laji/client-core/shared/shared-settings";
import type { SharedSettingsDocument } from "@laji/client-core/shared/shared-settings";
import { readDesktopThemeSync } from "@laji/client-core/shared/desktop-theme-sync";
import { probeModelProvider } from "@laji/agent-main/model-probe";
import type { ModelProbeRequest } from "@laji/agent-shared/providers";
import { applyLajiThemePreference } from "../theme-sync";
import { publishLocale } from "../locale-sync";
import { entryFromUserModelRef, type UserModelEntry } from "@laji/agent-shared/user-models";
import {
  emptyDesktopUserModelsFile,
  readDesktopUserModels,
  writeDesktopUserModels,
} from "@laji/client-core/shared/desktop-user-models";

const STORE_KEY = "laji.settings";
/**
 * 密钥存 VS Code SecretStorage（OS 凭据库），与 Agent 的 `secrets.bin` 各自独立：
 * 两端都能读写自己那份，真正生效的那份由 daemon 内存持有，靠 `SetModelKey` 推送。
 */
const MODEL_KEY_PREFIX = "laji.modelKey.";
/** 全局 key = `config.toml` 未声明 `api_key_env` 时的回退位置。 */
const GLOBAL_KEY_NAME = "laji.apiKey";
/** 上次没推成 daemon 的 modelId（只存 id，不存 key）；设置页打开时重试。 */
const PENDING_KEY_PUSH = "laji.pendingKeyPush";
const modelKeyName = (modelId: string): string => `${MODEL_KEY_PREFIX}${modelId}`;

/** 只看 picker 要的那两半（`toModelSettings` 已经就是它们）；名称/启用位变了也算变。 */
function userModelsChanged(a: DesktopSettings, b: DesktopSettings): boolean {
  const key = (s: DesktopSettings): string =>
    JSON.stringify([toModelSettings(s).userModels ?? [], [...s.disabledDaemonProfiles]]);
  return key(a) !== key(b);
}

interface InvokeMessage {
  type: "invoke";
  id: number;
  method: string;
  params?: unknown;
}

/** 扩展自己存的那份设置（`globalState`）。语言等只有宿主认的字段与聊天面板共用这一份。 */
export function storedSettings(context: vscode.ExtensionContext): DesktopSettings {
  const raw = context.globalState.get<unknown>(STORE_KEY);
  return raw ? normalizeSettings(raw) : DEFAULT_SETTINGS;
}

export class SettingsWebviewPanel {
  private static current: SettingsWebviewPanel | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  static show(context: vscode.ExtensionContext, log: Logger, daemon: DaemonManager): void {
    if (SettingsWebviewPanel.current) {
      SettingsWebviewPanel.current.panel.reveal();
      return;
    }
    const dist = vscode.Uri.joinPath(context.extensionUri, "dist");
    const panel = vscode.window.createWebviewPanel("nerve.settings", "Laji 设置", vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [dist, vscode.Uri.joinPath(context.extensionUri, "media")],
    });
    SettingsWebviewPanel.current = new SettingsWebviewPanel(panel, context, log, daemon);
  }

  /** Desktop wrote the shared document: refresh an open settings page, no-op when closed. */
  static followDesktopSettings(doc: SharedSettingsDocument): void {
    const open = SettingsWebviewPanel.current;
    if (!open) return;
    const next = applySharedSettingsToSettings(open.localSettings(), doc);
    if (JSON.stringify(next) === JSON.stringify(open.localSettings())) return;
    void open.panel.webview.postMessage({ type: "state", settings: next });
  }

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly context: vscode.ExtensionContext,
    private readonly log: Logger,
    private readonly daemon: DaemonManager,
  ) {
    panel.iconPath = vscode.Uri.joinPath(context.extensionUri, "media", "laji.svg");
    panel.webview.html = pageHtml(panel.webview, context, this.stored().theme);
    panel.webview.onDidReceiveMessage((raw: unknown) => void this.onMessage(raw), undefined, this.disposables);
    panel.onDidDispose(() => {
      SettingsWebviewPanel.current = undefined;
      for (const d of this.disposables.splice(0)) d.dispose();
    });
  }

  private stored(): DesktopSettings {
    // 共享文档里的值优先：桌面改过的字段在 Code 设置页立刻是新值，缺键时保留本地值。
    return applySharedSettingsToSettings(this.localSettings(), this.sharedDocument());
  }

  /** Missing/corrupt document just means "no sync" — never a broken settings page. */
  private sharedDocument(): SharedSettingsDocument | null {
    try {
      return readSharedSettings();
    } catch (e) {
      this.log.warn(`shared settings read failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  private localSettings(): DesktopSettings {
    const base = storedSettings(this.context);
    // Code 自己读的三项以 VS Code 配置为准，否则命令面板/settings.json 改了这里不跟随。
    const cfg = vscode.workspace.getConfiguration("nerve.agent");
    const bridged = this.bridgedUserModels();
    return {
      ...base,
      // 主题的真相在桥接文件里（桌面端和本扩展都往里写），否则桌面改的主题在这里看不到。
      theme: this.bridgedTheme() ?? base.theme,
      // `models` / `disabledDaemonProfiles` 只有 Agent 的 settings 有（见 desktop-user-models），
      // 不接这两项「自定义模型」区就永远是空的。
      ...(bridged === null
        ? {}
        : { models: bridged.models, disabledDaemonProfiles: bridged.disabledDaemonProfiles }),
      daemonPath: cfg.get<string>("daemonPath", base.daemonPath),
      autoStartDaemon: cfg.get<boolean>("autoStartDaemon", base.autoStartDaemon),
      tabCompletion: cfg.get<boolean>("tabCompletion", base.tabCompletion),
    };
  }

  /** 桥接文件里的自定义模型；读不到就沿用本地存储（不让一个坏文件把列表清空）。 */
  private bridgedUserModels(): { models: UserModelEntry[]; disabledDaemonProfiles: string[] } | null {
    try {
      const file = readDesktopUserModels();
      return {
        models: file.models
          .map((ref) => entryFromUserModelRef(ref))
          .filter((m): m is UserModelEntry => m !== null),
        disabledDaemonProfiles: [...file.disabledDaemonProfiles],
      };
    } catch (e) {
      this.log.warn(`desktop user models read failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** 桥接文件里的主题；读不到（文件还没出现/损坏）就退回本地存储。 */
  private bridgedTheme(): DesktopSettings["theme"] | null {
    try {
      return readDesktopThemeSync()?.preference ?? null;
    } catch (e) {
      this.log.warn(`desktop theme read failed: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** Code 真正消费的字段写回 VS Code 配置；其余字段本扩展不读，由 Agent 窗口或引擎管。 */
  private async applyL1(next: DesktopSettings): Promise<void> {
    const cfg = vscode.workspace.getConfiguration("nerve.agent");
    const writes: Array<[string, string | boolean]> = [
      ["daemonPath", next.daemonPath],
      ["autoStartDaemon", next.autoStartDaemon],
      ["tabCompletion", next.tabCompletion],
    ];
    for (const [key, value] of writes) {
      if (cfg.get(key) === value) continue;
      await cfg.update(key, value, vscode.ConfigurationTarget.Global);
    }
  }

  private async onMessage(raw: unknown): Promise<void> {
    if (typeof raw !== "object" || raw === null) return;
    const msg = raw as Record<string, unknown>;
    if (msg.type === "close") {
      this.panel.dispose();
      return;
    }
    if (msg.type === "notify") {
      const level = String(msg.level ?? "info");
      const message = String(msg.message ?? "");
      this.log.info(`settings: ${level} ${message}`);
      // 设置页在 Code 里没有自己的 toast：只写日志的话，「测试连接」的结果等于没反应。
      if (message !== "") {
        if (level === "error") void vscode.window.showErrorMessage(message);
        else void vscode.window.showInformationMessage(message);
      }
      return;
    }
    if (msg.type !== "invoke" || typeof msg.id !== "number") return;
    const call = msg as unknown as InvokeMessage;
    try {
      const result = await this.dispatch(call.method, (call.params ?? {}) as Record<string, unknown>);
      void this.panel.webview.postMessage({ type: "invokeResult", id: call.id, ok: true, result });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.log.warn(`settings invoke ${call.method} failed: ${message}`);
      void this.panel.webview.postMessage({ type: "invokeResult", id: call.id, ok: false, error: message });
    }
  }

  /** 第一批只接设置本体的读写；其余通道按批次补，未接的明确报错而不是假装成功。 */
  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "settings:get":
        // daemon 重启后内存表为空，不阻塞首屏：后台补推上次没推成功的 key。
        void this.chasePendingKeyPush().catch(() => {});
        return this.stored();
      case "settings:save": {
        const next = normalizeSettings(params.settings);
        const before = this.stored();
        await this.context.globalState.update(STORE_KEY, next);
        await this.applyL1(next);
        // 只有与宿主无关的字段进共享文档；daemonPath / tabCompletion / 字号等留在本扩展。
        try {
          patchSharedSettings(sharedSettingsFromSettings(next), "vscode");
        } catch (e) {
          // 共享文档写不进去不影响本次保存，只是另一端暂时看不到。
          this.log.warn(`shared settings publish failed: ${e instanceof Error ? e.message : String(e)}`);
        }
        // 主题要落到工作台：设置页里的选值只改了这一页自己的 data-theme，
        // 其它视图（Agent 面板等）跟的是宿主 --vscode-*，不切工作台主题就永远不变。
        if (next.theme !== before.theme) {
          await applyLajiThemePreference(next.theme, this.log).catch((e: unknown) => {
            this.log.warn(`theme apply failed: ${e instanceof Error ? e.message : String(e)}`);
          });
        }
        // 界面语言：面板读的是自己的 `<html lang>`，改完必须主动推一条才会换文案。
        if (next.locale !== before.locale) publishLocale(next.locale);
        // 自定义模型要回到桥接文件：桌面端读它、再写进 config.toml 的 `[[model.profiles]]`。
        // 不写回去的话，这里加的模型只活在本扩展的 globalState 里，下一次发布就被旧值覆盖。
        if (userModelsChanged(before, next)) {
          try {
            writeDesktopUserModels({
              ...emptyDesktopUserModelsFile(),
              models: [...(toModelSettings(next).userModels ?? [])],
              disabledDaemonProfiles: [...next.disabledDaemonProfiles],
            });
          } catch (e) {
            this.log.warn(`desktop user models publish failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
        return this.stored();
      }
      // 引擎生效配置：值来自 daemon 读的那份 config.toml，与 Agent 设置页完全同源。
      case "config:get": {
        const client = await this.daemon.ensureClient();
        const view = await client.getConfig();
        if (!view) return null;
        return {
          configPath: view.config_path,
          entries: view.entries.map((e) => ({
            key: e.key,
            value: e.value,
            kind: e.kind,
            unit: e.unit,
            min: e.min,
            max: e.max,
            readonly: e.readonly,
          })),
        };
      }
      case "config:update": {
        const values = (params.values ?? {}) as Record<string, string>;
        const client = await this.daemon.ensureClient();
        const res = await client.updateConfig(values);
        return {
          entries: res.entries.map((e) => ({
            key: e.key,
            value: e.value,
            kind: e.kind,
            unit: e.unit,
            min: e.min,
            max: e.max,
            readonly: e.readonly,
          })),
          error: res.error,
        };
      }
      // 模型目录：profile 列表与能力来自 daemon（与 Agent 设置页同一份 config.toml）。
      case "models:catalog": {
        const client = await this.daemon.ensureClient();
        return client.listModelProfiles();
      }
      case "secrets:status": {
        const global = await this.context.secrets.get(GLOBAL_KEY_NAME);
        const envPresent = (process.env.LAJI_API_KEY ?? "").trim() !== "";
        const present = (global ?? "").trim() !== "";
        let daemonConfigured = false;
        try {
          const client = await this.daemon.ensureClient();
          const view = await client.describeModelKeys();
          daemonConfigured = view !== null && (view.laji_env_present || view.keys.some((k) => k.present));
        } catch {
          // daemon 不可达：只能按本地凭据库与进程环境判断。
        }
        return { present, envPresent, effective: present || envPresent || daemonConfigured };
      }
      case "secrets:modelKeyStatus": {
        const ids = Array.isArray(params.modelIds)
          ? params.modelIds.filter((id): id is string => typeof id === "string")
          : [];
        const out: Record<string, boolean> = {};
        for (const id of ids) {
          out[id] = ((await this.context.secrets.get(modelKeyName(id))) ?? "").trim() !== "";
        }
        // 真正生效的是 daemon 内存里那份（多为 Agent 推的）；本地凭据库只是 Code 自己存的。
        try {
          const client = await this.daemon.ensureClient();
          const view = await client.describeModelKeys();
          for (const k of view?.keys ?? []) {
            if (k.model === "") continue;
            if (k.present || k.env_present) out[k.model] = true;
          }
        } catch {
          // 同上：daemon 不在就只报本地事实，不要把“未知”说成“已配置”。
        }
        return out;
      }
      case "secrets:setModelApiKey": {
        const modelId = typeof params.modelId === "string" ? params.modelId : "";
        const apiKey = typeof params.apiKey === "string" ? params.apiKey.trim() : "";
        if (apiKey === "") await this.context.secrets.delete(modelKeyName(modelId));
        else await this.context.secrets.store(modelKeyName(modelId), apiKey);
        this.log.info(apiKey === "" ? `model key removed (${modelId})` : `model key stored for ${modelId}`);
        await this.pushModelKey(modelId, apiKey);
        return apiKey !== "";
      }
      case "model:probe": {
        const request = (params.request ?? {}) as ModelProbeRequest;
        let apiKey = (request.apiKey ?? "").trim();
        // 与 Agent 一致：掩码/空值代表“用已存的那把”，按 per-model → 全局 逐级回退。
        if (apiKey === "" && request.secretModelId) {
          apiKey = (await this.context.secrets.get(modelKeyName(request.secretModelId))) ?? "";
        }
        if (apiKey === "") apiKey = (await this.context.secrets.get(GLOBAL_KEY_NAME)) ?? "";
        return probeModelProvider({ ...request, apiKey });
      }
      case "shell:openExternal": {
        const url = typeof params.url === "string" ? params.url : "";
        if (url) await vscode.env.openExternal(vscode.Uri.parse(url));
        return null;
      }
      default:
        throw new Error(`尚未接入 Code 侧：${method}`);
    }
  }

  /**
   * 把 key 推进 daemon 内存，下一轮对话立即用上（无需重启 daemon）。
   *
   * daemon 不可达时只降级为“存在本地凭据库”：不阻断设置保存，也不回退到环境变量
   * （该环境变量会被 daemon spawn 的工具子进程继承），改为记入待重试列表。
   */
  private async pushModelKey(modelId: string, apiKey: string): Promise<boolean> {
    try {
      const client = await this.daemon.ensureClient();
      await client.setModelKey(modelId, apiKey);
      await this.markPendingKeyPush(modelId, false);
      return true;
    } catch (e) {
      this.log.warn(`daemon key push failed (${modelId}): ${e instanceof Error ? e.message : String(e)}`);
      await this.markPendingKeyPush(modelId, true);
      return false;
    }
  }

  /** 只记 modelId，不记值：重试时从凭据库重新读。 */
  private async markPendingKeyPush(modelId: string, pending: boolean): Promise<void> {
    const current = this.context.globalState.get<string[]>(PENDING_KEY_PUSH, []);
    const next = pending ? [...new Set([...current, modelId])] : current.filter((id) => id !== modelId);
    if (next.length !== current.length) await this.context.globalState.update(PENDING_KEY_PUSH, next);
  }

  /** daemon 重启会丢掉内存表：设置页打开时把上次没推成的补一遍。 */
  private async chasePendingKeyPush(): Promise<void> {
    for (const modelId of this.context.globalState.get<string[]>(PENDING_KEY_PUSH, [])) {
      const key = (await this.context.secrets.get(modelKeyName(modelId))) ?? "";
      if (await this.pushModelKey(modelId, key)) this.log.info(`daemon key push retried (${modelId})`);
    }
  }
}

function pageHtml(webview: vscode.Webview, context: vscode.ExtensionContext, theme: string): string {
  // webview 重载会复用同一个资源 URL，样式表因此可能命中旧缓存（改了 CSS 也看不到变化）。
  // 每次重建页面加一个版本标记，强制拉最新的 dist 产物。
  const stamp = `${context.extension.packageJSON.version ?? "0"}.${Date.now()}`;
  const asset = (file: string) =>
    `${webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, "dist", file))}?v=${stamp}`;
  // 首屏就用设置里的主题，别等 webview 挂载后的 effect 再改：否则每次打开面板都会先闪一下宿主色。
  const resolved =
    theme === "light" || theme === "dark"
      ? theme
      : vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Light
        ? "light"
        : "dark";
  const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="${resolved}">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource}; script-src 'nonce-${nonce}' ${webview.cspSource};">
<link rel="stylesheet" href="${asset("settings.css")}">
<title>Laji 设置</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" src="${asset("settings.js")}"></script>
</body>
</html>`;
}
