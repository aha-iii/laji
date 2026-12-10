// Status bar item for the daemon code index (`IndexStatus` / `RebuildIndex`).
//
// Shows files / symbols and the index state for the first workspace folder;
// clicking runs `nerve.rebuildIndex`. Polling only happens while the daemon is
// connected (never starts it) and speeds up while an index build is in progress.

import * as vscode from "vscode";

import { describeError, GrpcCode, isGrpcError } from "@laji/client-core/daemon/errors";
import type { DaemonManager, Logger } from "@laji/client-core/daemon/lifecycle";
import { workspaceRoot } from "../panel/context";
import { formatDuration, renderIndexView } from "../shared/indexView";
import type { IndexView } from "../shared/indexView";

/** Right of the main Nerve item (higher priority sorts further left). */
const STATUS_BAR_PRIORITY = 49;
/** Refresh cadence while the daemon reports `indexing`. */
const POLL_INDEXING_MS = 2_000;
/** Refresh cadence when the index is idle; runs also trigger an immediate refresh. */
const POLL_IDLE_MS = 60_000;

export class IndexStatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private view: IndexView = { kind: "hidden" };
  private timer: NodeJS.Timeout | null = null;
  private inFlight: Promise<void> | null = null;
  private disposed = false;

  constructor(
    private readonly daemon: DaemonManager,
    private readonly log: Logger,
  ) {
    this.item = vscode.window.createStatusBarItem("nerve.index", vscode.StatusBarAlignment.Left, STATUS_BAR_PRIORITY);
    this.item.name = "Laji: code index";
    this.item.command = "nerve.rebuildIndex";
    this.render();
  }

  /** Re-query now (connection change, run finished, rebuild done) and re-arm the poll timer. */
  refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.doRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async doRefresh(): Promise<void> {
    if (this.disposed) return;
    const root = workspaceRoot();
    if (!root || this.daemon.connection.status !== "connected") {
      this.setView({ kind: "hidden" });
      this.arm(POLL_IDLE_MS);
      return;
    }
    try {
      // Connected: ensureClient() only pings, it does not spawn the daemon.
      const client = await this.daemon.ensureClient();
      const status = await client.indexStatus(root);
      this.setView(status.enabled ? { kind: "status", status } : { kind: "disabled" });
      this.arm(status.enabled && status.indexing ? POLL_INDEXING_MS : POLL_IDLE_MS);
    } catch (e) {
      if (isGrpcError(e) && e.code === GrpcCode.UNIMPLEMENTED) {
        this.setView({ kind: "unsupported" });
      } else {
        this.setView({ kind: "error", detail: describeError(e) });
      }
      this.arm(POLL_IDLE_MS);
    }
  }

  /** `RebuildIndex` with a progress notification; the daemon rebuilds synchronously. */
  async rebuild(): Promise<void> {
    const root = workspaceRoot();
    if (!root) {
      void vscode.window.showInformationMessage("Nerve: open a folder to index.");
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `Nerve: rebuild the code index for ${root}? The current index is cleared first; large repositories take a while.`,
      { modal: true },
      "Rebuild",
    );
    if (confirm !== "Rebuild") return;
    const client = await this.daemon.ensureClient();
    const res = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: "Nerve: rebuilding code index…" },
      () => client.rebuildIndex(root),
    );
    this.log.info(`index rebuilt: ${res.files_indexed} files indexed, ${res.files_skipped} skipped, ${res.duration_ms} ms`);
    if (res.status) this.setView({ kind: "status", status: res.status });
    void vscode.window.showInformationMessage(
      `Nerve: index rebuilt — ${res.files_indexed} files, ${res.status ? `${res.status.symbol_count} symbols` : "done"} (${formatDuration(res.duration_ms)}).`,
    );
    await this.refresh();
  }

  currentView(): IndexView {
    return this.view;
  }

  private setView(view: IndexView): void {
    this.view = view;
    this.render();
  }

  private arm(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    if (this.disposed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, ms);
  }

  private render(): void {
    const v = this.view;
    if (v.kind === "hidden") {
      this.item.hide();
      return;
    }
    const { text, tooltip } = renderIndexView(v);
    this.item.text = text;
    this.item.tooltip = new vscode.MarkdownString(tooltip);
    this.item.backgroundColor = v.kind === "error" ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    this.item.show();
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.item.dispose();
  }
}
