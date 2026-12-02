// Desktop-side Cursor-format MCP registry (`mcp-custom.json`).
// Enabled entries sync to daemon `config.toml [[mcp.servers]]`; disabled ones stay here only.

import * as fs from "node:fs";
import * as path from "node:path";

import type { McpCustomCard, McpCustomListView, McpCustomSaveResult } from "../shared/desktop-messages";
import type { CursorMcpDocument, CursorMcpServerEntry } from "../shared/mcp-cursor-json";
import {
  cursorEntryToForm,
  emptyCursorDocument,
  endpointSummary,
  formToCursorEntry,
  parseSingleServerJson,
  validateEnabledCursorEntry,
} from "../shared/mcp-cursor-json";
import { parseMcpServerFromConfig } from "../shared/mcp-config";
import type { McpConfigFile } from "./mcp-config-file";

export function mcpCustomStorePath(configToml: string): string {
  return path.join(path.dirname(configToml), "mcp-custom.json");
}

export class McpCustomStore {
  constructor(
    readonly file: string,
    private readonly config: McpConfigFile,
  ) {}

  list(): McpCustomListView {
    const doc = this.readDocument();
    this.migrateFromConfigToml(doc);
    const cards: McpCustomCard[] = Object.entries(doc.mcpServers)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, entry]) => ({
        name,
        entry,
        summary: summarize(entry),
        disabled: entry.disabled === true,
      }));
    return {
      storePath: this.file,
      configPath: this.config.file,
      servers: cards,
    };
  }

  saveJson(text: string, previousName?: string): McpCustomSaveResult {
    const { name, entry } = parseSingleServerJson(text);
    const doc = this.readDocument();
    this.migrateFromConfigToml(doc);

    const cfgBefore = this.config.read();
    const priorName = previousName ?? name;
    const existedInConfig = cfgBefore.names.includes(priorName);
    const renamed = previousName !== undefined && previousName !== name;
    const disabled = entry.disabled === true;

    if (previousName && previousName !== name) {
      delete doc.mcpServers[previousName];
      this.config.removeServer(previousName);
    }

    doc.mcpServers[name] = entry;
    this.writeDocument(doc);
    this.syncOneToConfig(name, entry);

    const needsRestart = disabled || renamed || !existedInConfig;
    return { storePath: this.file, configPath: this.config.file, name, disabled, needsRestart };
  }

  remove(name: string): McpCustomSaveResult {
    const doc = this.readDocument();
    delete doc.mcpServers[name];
    this.writeDocument(doc);
    this.config.removeServer(name);
    return { storePath: this.file, configPath: this.config.file, name, disabled: true, needsRestart: true };
  }

  /** Seed custom store from config.toml blocks not yet present in mcp-custom.json. */
  private migrateFromConfigToml(doc: CursorMcpDocument): void {
    const cfg = this.config.read();
    let changed = false;
    for (const name of cfg.names) {
      if (doc.mcpServers[name] !== undefined) continue;
      const form = parseMcpServerFromConfig(cfg.text, name);
      if (form === null) continue;
      doc.mcpServers[name] = formToCursorEntry(form, false);
      changed = true;
    }
    if (changed) this.writeDocument(doc);
  }

  private syncOneToConfig(name: string, entry: CursorMcpServerEntry): void {
    if (entry.disabled) {
      this.config.removeServer(name);
      return;
    }
    const problem = validateEnabledCursorEntry(name, entry);
    if (problem !== null) {
      throw new Error(`invalid enabled MCP server: ${problem}`);
    }
    this.config.addServer(cursorEntryToForm(name, entry));
  }

  private readDocument(): CursorMcpDocument {
    try {
      const text = fs.readFileSync(this.file, "utf8");
      const parsed = JSON.parse(text) as unknown;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        return emptyCursorDocument();
      }
      const raw = (parsed as Record<string, unknown>).mcpServers;
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        return emptyCursorDocument();
      }
      const mcpServers: Record<string, CursorMcpServerEntry> = {};
      for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
        if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          mcpServers[name] = value as CursorMcpServerEntry;
        }
      }
      return { mcpServers };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return emptyCursorDocument();
      throw e;
    }
  }

  private writeDocument(doc: CursorMcpDocument): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

function summarize(entry: CursorMcpServerEntry): string {
  return endpointSummary(entry);
}
