// Local HTTP bridge: daemon tools call `/lsp`, `/diagnostics`, `/fix-lints`, `/browser/*`.

import * as http from "node:http";
import * as vscode from "vscode";

import { BrowserBridge } from "./browserBridge";

export interface IdeBridgeLocation {
  path: string;
  line: number;
  column: number;
  preview: string;
}

const MAX_LOCATIONS = 24;

export class IdeBridgeServer implements vscode.Disposable {
  private server: http.Server | null = null;
  private port = 0;
  private browser = new BrowserBridge();

  async start(): Promise<void> {
    if (this.server) return;
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = this.server.address();
    this.port = typeof addr === "object" && addr ? addr.port : 0;
  }

  url(): string {
    return this.port > 0 ? `http://127.0.0.1:${this.port}` : "";
  }

  dispose(): void {
    this.browser.dispose();
    this.server?.close();
    this.server = null;
    this.port = 0;
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      if (!req.url) {
        res.writeHead(404);
        res.end();
        return;
      }
      const path = req.url.split("?")[0] ?? req.url;
      if (req.method === "GET" && path.startsWith("/diagnostics")) {
        await this.handleDiagnostics(req, res);
        return;
      }
      if (req.method === "GET" && path.startsWith("/lsp")) {
        await this.handleLsp(req, res);
        return;
      }
      if (req.method === "POST" && path === "/fix-lints") {
        await this.handleFixLints(req, res);
        return;
      }
      if (req.method === "POST" && path.startsWith("/browser/")) {
        await this.handleBrowser(req, res, path);
        return;
      }
      res.writeHead(404);
      res.end();
    } catch (e) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: String(e) }));
    }
  }

  private async handleLsp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url!, "http://127.0.0.1");
    const relPath = u.searchParams.get("path") ?? "";
    const line = Math.max(1, parseInt(u.searchParams.get("line") ?? "1", 10) || 1);
    const column = Math.max(1, parseInt(u.searchParams.get("column") ?? "1", 10) || 1);
    const query = (u.searchParams.get("query") ?? "definition").toLowerCase();
    const locations = await this.queryLsp(relPath, line, column, query);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ locations }));
  }

  private async handleBrowser(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    path: string,
  ): Promise<void> {
    const body = await readJsonBody(req);
    if (path === "/browser/navigate") {
      const snap = await this.browser.navigate(String(body.url ?? ""));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snap));
      return;
    }
    if (path === "/browser/snapshot") {
      const snap = await this.browser.snapshot();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(snap));
      return;
    }
    if (path === "/browser/click") {
      const message = await this.browser.click(String(body.selector ?? ""));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message }));
      return;
    }
    if (path === "/browser/type") {
      const message = await this.browser.type(String(body.selector ?? ""), String(body.text ?? ""));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message }));
      return;
    }
    res.writeHead(404);
    res.end();
  }

  private async handleFixLints(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const body = await readJsonBody(req);
    const pathFilter = String(body.path ?? "").trim();
    const severityFilter = String(body.severity ?? "").trim().toLowerCase();
    const maxFixes = Math.min(100, Math.max(1, Number(body.max_fixes ?? 20) || 20));
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ fixed: 0, remaining: 0, messages: [] }));
      return;
    }
    const wsRoot = root.fsPath.replace(/\\/g, "/");
    const messages: string[] = [];
    let fixed = 0;
    let remaining = 0;

    const entries: Array<[vscode.Uri, vscode.Diagnostic[]]> = [];
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      const full = uri.fsPath.replace(/\\/g, "/");
      const rel = full.startsWith(wsRoot + "/") ? full.slice(wsRoot.length + 1) : full;
      if (pathFilter && rel !== pathFilter.replace(/\\/g, "/")) continue;
      const filtered = diags.filter((d) => {
        if (d.severity === vscode.DiagnosticSeverity.Hint) return false;
        if (!severityFilter) return true;
        const sev =
          d.severity === vscode.DiagnosticSeverity.Error
            ? "error"
            : d.severity === vscode.DiagnosticSeverity.Warning
              ? "warning"
              : "info";
        return sev === severityFilter;
      });
      if (filtered.length) entries.push([uri, filtered]);
    }

    for (const [uri, diags] of entries) {
      for (const d of diags) {
        if (fixed >= maxFixes) break;
        const actions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
          "vscode.executeCodeActionProvider",
          uri,
          d.range,
          { only: vscode.CodeActionKind.QuickFix },
        );
        const action = actions?.find((a) => a.edit || a.command);
        if (!action) {
          remaining += 1;
          continue;
        }
        try {
          if (action.edit) {
            const ok = await vscode.workspace.applyEdit(action.edit);
            if (!ok) {
              remaining += 1;
              continue;
            }
          } else if (action.command) {
            await vscode.commands.executeCommand(action.command.command, ...(action.command.arguments ?? []));
          }
          fixed += 1;
          messages.push(`fixed: ${uri.fsPath}:${d.range.start.line + 1}`);
        } catch (e) {
          remaining += 1;
          messages.push(`failed: ${String(e)}`);
        }
      }
    }

    if (fixed < maxFixes) {
      for (const [, diags] of entries) {
        remaining += diags.length;
      }
      remaining = Math.max(0, remaining - fixed);
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ fixed, remaining, messages: messages.slice(0, 40) }));
  }

  private async queryLsp(
    relPath: string,
    line: number,
    column: number,
    query: string,
  ): Promise<IdeBridgeLocation[]> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root || !relPath.trim()) return [];
    const uri = vscode.Uri.joinPath(root, relPath.replace(/\\/g, "/"));
    const pos = new vscode.Position(line - 1, column - 1);
    const locs =
      query === "references"
        ? await vscode.commands.executeCommand<vscode.Location[]>(
            "vscode.executeReferenceProvider",
            uri,
            pos,
          )
        : await vscode.commands.executeCommand<vscode.LocationLink[] | vscode.Location[]>(
            "vscode.executeDefinitionProvider",
            uri,
            pos,
          );
    if (!locs?.length) return [];
    const out: IdeBridgeLocation[] = [];
    for (const item of locs.slice(0, MAX_LOCATIONS)) {
      const loc = "targetUri" in item ? item.targetUri : item.uri;
      const range = "targetRange" in item ? item.targetRange : item.range;
      if (!loc || !range) continue;
      const preview = await this.previewLine(loc, range.start.line);
      const wsRoot = root.fsPath.replace(/\\/g, "/");
      const full = loc.fsPath.replace(/\\/g, "/");
      const path = full.startsWith(wsRoot + "/") ? full.slice(wsRoot.length + 1) : full;
      out.push({
        path,
        line: range.start.line + 1,
        column: range.start.character + 1,
        preview,
      });
    }
    return out;
  }

  private async handleDiagnostics(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const u = new URL(req.url!, "http://127.0.0.1");
    const max = Math.min(200, Math.max(1, parseInt(u.searchParams.get("max") ?? "40", 10) || 40));
    const pathFilter = (u.searchParams.get("path") ?? "").trim();
    const severityFilter = (u.searchParams.get("severity") ?? "").trim().toLowerCase();
    const root = vscode.workspace.workspaceFolders?.[0]?.uri;
    if (!root) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ diagnostics: [] }));
      return;
    }
    const wsRoot = root.fsPath.replace(/\\/g, "/");
    const diagnostics: Array<{
      path: string;
      line: number;
      column: number;
      severity: string;
      message: string;
      source: string;
    }> = [];
    for (const [uri, diags] of vscode.languages.getDiagnostics()) {
      const full = uri.fsPath.replace(/\\/g, "/");
      const rel = full.startsWith(wsRoot + "/") ? full.slice(wsRoot.length + 1) : full;
      if (pathFilter && rel !== pathFilter.replace(/\\/g, "/")) continue;
      for (const d of diags) {
        if (d.severity === vscode.DiagnosticSeverity.Hint) continue;
        const sev =
          d.severity === vscode.DiagnosticSeverity.Error
            ? "error"
            : d.severity === vscode.DiagnosticSeverity.Warning
              ? "warning"
              : "info";
        if (severityFilter && sev !== severityFilter) continue;
        diagnostics.push({
          path: rel,
          line: d.range.start.line + 1,
          column: d.range.start.character + 1,
          severity: sev,
          message: d.message,
          source: d.source ?? "",
        });
      }
    }
    diagnostics.sort(
      (a, b) =>
        (a.severity === "error" ? 0 : a.severity === "warning" ? 1 : 2) -
          (b.severity === "error" ? 0 : b.severity === "warning" ? 1 : 2) ||
        a.path.localeCompare(b.path) ||
        a.line - b.line,
    );
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ diagnostics: diagnostics.slice(0, max) }));
  }

  private async previewLine(uri: vscode.Uri, line: number): Promise<string> {
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      return doc.lineAt(line).text.trim().slice(0, 120);
    } catch {
      return "";
    }
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw) as Record<string, unknown>;
}
