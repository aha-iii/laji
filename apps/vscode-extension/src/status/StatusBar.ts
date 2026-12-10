// Status bar item: daemon connectivity, version, run activity and token usage of
// the current conversation.

import * as vscode from "vscode";

import type { ConnectionState, TokenUsage } from "../shared/model";
import { ZERO_USAGE, formatUsd } from "../shared/model";

const STATUS_BAR_PRIORITY = 50;
const THOUSAND = 1_000;

export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private connection: ConnectionState | null = null;
  private runActive = false;
  private usage: TokenUsage = ZERO_USAGE;

  constructor() {
    this.item = vscode.window.createStatusBarItem("nerve.status", vscode.StatusBarAlignment.Left, STATUS_BAR_PRIORITY);
    this.item.name = "Laji Workspace";
    this.item.command = "nerve.openChat";
    this.item.show();
    this.render();
  }

  setConnection(state: ConnectionState): void {
    this.connection = state;
    this.render();
  }

  setRunActive(active: boolean): void {
    this.runActive = active;
    this.render();
  }

  setUsage(usage: TokenUsage): void {
    this.usage = usage;
    this.render();
  }

  private render(): void {
    const c = this.connection;
    const u = this.usage;
    const costText = u.costUsdMicros > 0 ? ` ${formatUsd(u.costUsdMicros)}` : "";
    const usageText = u.runs > 0 ? ` ${formatTokens(u.inputTokens)}↑ ${formatTokens(u.outputTokens)}↓${costText}` : "";
    const usageTooltip =
      u.runs > 0
        ? `\n\nThis conversation: ${u.inputTokens} in / ${u.outputTokens} out tokens over ${u.runs} run(s)` +
          (u.cacheReadTokens > 0 ? `, ${u.cacheReadTokens} from prompt cache` : "") +
          (u.costUsdMicros > 0 ? `\n\nEstimated cost: ${formatUsd(u.costUsdMicros)} (daemon price table)` : "") +
          `\n\n*Laji: Show Usage* prints the per-day / per-model breakdown.`
        : "";

    if (!c) {
      this.item.text = "$(sync~spin) Laji";
      this.item.tooltip = "Laji: 正在启动…";
      this.item.backgroundColor = undefined;
      return;
    }
    switch (c.status) {
      case "connecting":
        this.item.text = "$(sync~spin) Laji";
        this.item.tooltip = `Laji: ${c.detail ?? "连接中…"}`;
        this.item.backgroundColor = undefined;
        break;
      case "connected":
        this.item.text = `${this.runActive ? "$(sync~spin)" : "$(plug)"} Laji${this.runActive ? ": running" : ""}${usageText}`;
        this.item.tooltip = new vscode.MarkdownString(
          `**Laji** — 已就绪\n\n` +
            `引擎 \`${c.version ?? "?"}\`` +
            (this.runActive ? "\n\nRun in progress" : "") +
            usageTooltip,
        );
        this.item.backgroundColor = undefined;
        break;
      case "starting":
        this.item.text = "$(sync~spin) Laji";
        this.item.tooltip = `Laji: 正在启动…${c.detail ? `\n\n${c.detail}` : ""}`;
        this.item.backgroundColor = undefined;
        break;
      case "disconnected":
        this.item.text = "$(debug-disconnect) Laji";
        this.item.tooltip = new vscode.MarkdownString(
          `**Laji** — 引擎未就绪\n\n${c.detail ?? ""}\n\n打开面板后使用 *Laji: Recover Connection* 或等待自动恢复。`,
        );
        this.item.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
        break;
    }
  }

  dispose(): void {
    this.item.dispose();
  }
}

function formatTokens(n: number): string {
  return n >= THOUSAND ? `${(n / THOUSAND).toFixed(1)}k` : String(n);
}
