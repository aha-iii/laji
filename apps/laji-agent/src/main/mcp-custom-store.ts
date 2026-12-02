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
  parseDocumentJson,
  parseSingleServerJson,
  validateEnabledCursorEntry,
} from "../shared/mcp-cursor-json";
import { parseMcpServerFromConfig } from "../shared/mcp-config";
import type { McpConfigFile } from "./mcp-config-file";

export function mcpCustomStorePath(configToml: string): string {
  return path.join(path.dirname(configToml), "mcp-custom.json");
}

/** Outcome of syncing an edit made to `mcp-custom.json` outside this store. */
export interface McpExternalEditResult {
  /** Servers upserted into (or, when `disabled`, dropped from) config.toml. */
  synced: string[];
  /** Servers deleted from the JSON and therefore removed from config.toml. */
  removed: string[];
  /** Per-server validation failures; those entries leave config.toml untouched. */
  errors: { name: string; message: string }[];
}

export class McpCustomStore {
  /**
   * File text as of the last write by this store or the last reconciled external edit.
   * External edits are diffed against it so unchanged entries are not rewritten.
   */
  private baselineText: string | null = null;

  constructor(
    readonly file: string,
    private readonly config: McpConfigFile,
  ) {}

  /** Adopt the current file as baseline without syncing (call once before watching). */
  primeBaseline(): void {
    this.baselineText = readTextIfExists(this.file);
  }

  /**
   * Sync the difference between the baseline and the current file into config.toml.
   * Returns null when nothing changed, the file is missing, or the JSON is not parseable yet
   * (a partial write); the baseline only advances on a parseable document.
   */
  reconcileExternalEdit(): McpExternalEditResult | null {
    const text = readTextIfExists(this.file);
    if (text === null || text === this.baselineText) return null;
    const next = rawServers(text);
    if (next === null) return null;
    const prev = (this.baselineText !== null ? rawServers(this.baselineText) : null) ?? {};

    const result: McpExternalEditResult = { synced: [], removed: [], errors: [] };
    for (const name of Object.keys(prev)) {
      if (name in next) continue;
      this.config.removeServer(name);
      result.removed.push(name);
    }
    for (const [name, raw] of Object.entries(next)) {
      if (name in prev && JSON.stringify(prev[name]) === JSON.stringify(raw)) continue;
      try {
        const { entry } = parseSingleServerJson(JSON.stringify({ [name]: raw }));
        this.syncOneToConfig(name, entry);
        result.synced.push(name);
      } catch (e) {
        result.errors.push({ name, message: e instanceof Error ? e.message : String(e) });
      }
    }
    this.baselineText = text;
    return result;
  }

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
    const priorEntry = doc.mcpServers[priorName];
    const existedInConfig = cfgBefore.names.includes(priorName);
    const renamed = previousName !== undefined && previousName !== name;
    const disabled = entry.disabled === true;

    if (previousName && previousName !== name) {
      delete doc.mcpServers[previousName];
      this.config.removeServer(previousName);
    }

    doc.mcpServers[name] = entry;
    // config.toml 先写：校验失败时抛在这里，注册表保持原样，不会留下「注册表有、config 没有」的孤儿条目。
    this.syncOneToConfig(name, entry);
    this.writeDocument(doc);

    const entryChanged =
      existedInConfig &&
      priorEntry !== undefined &&
      JSON.stringify(priorEntry) !== JSON.stringify(entry);
    const needsRestart = disabled || renamed || !existedInConfig || entryChanged;
    return { storePath: this.file, configPath: this.config.file, name, disabled, needsRestart };
  }

  /**
   * Restore `config.toml` blocks for enabled entries whose name is missing there — the state left
   * behind when another config.toml writer (model / security sync) drops the `[[mcp.servers]]`
   * blocks. Invalid entries are reported, not thrown.
   */
  syncMissingToConfig(): { synced: string[]; errors: { name: string; message: string }[] } {
    const doc = this.readDocument();
    const present = new Set(this.config.read().names);
    const synced: string[] = [];
    const errors: { name: string; message: string }[] = [];
    for (const [name, entry] of Object.entries(doc.mcpServers)) {
      if (entry.disabled === true || present.has(name)) continue;
      try {
        this.syncOneToConfig(name, entry);
        synced.push(name);
      } catch (e) {
        errors.push({ name, message: e instanceof Error ? e.message : String(e) });
      }
    }
    return { synced, errors };
  }

  /**
   * Rewrite this server's `config.toml` block from the stored entry — used when the daemon does
   * not know a name that the registry still has (e.g. the block was lost to an external edit).
   * Returns false when the name is unknown or disabled.
   */
  resyncToConfig(name: string): boolean {
    const doc = this.readDocument();
    const entry = doc.mcpServers[name];
    if (entry === undefined || entry.disabled === true) return false;
    this.syncOneToConfig(name, entry);
    return true;
  }

  setDisabledTools(name: string, disabledTools: string[]): McpCustomSaveResult {
    const doc = this.readDocument();
    this.migrateFromConfigToml(doc);
    const entry = doc.mcpServers[name];
    if (entry === undefined) {
      throw new Error(`unknown MCP server "${name}"`);
    }
    const next = [...new Set(disabledTools.map((t) => t.trim()).filter((t) => t !== ""))].sort();
    if (next.length === 0) delete entry.disabled_tools;
    else entry.disabled_tools = next;
    doc.mcpServers[name] = entry;
    // config.toml 先写：校验失败时抛在这里，注册表保持原样，不会留下「注册表有、config 没有」的孤儿条目。
    this.syncOneToConfig(name, entry);
    this.writeDocument(doc);
    return {
      storePath: this.file,
      configPath: this.config.file,
      name,
      disabled: entry.disabled === true,
      needsRestart: false,
    };
  }

  /**
   * Replace the whole `mcpServers` document from a parsed JSON text.
   * Validates every enabled entry before touching disk; changed entries hot-reload, adds and
   * removals go through a daemon config reload.
   */
  saveDocument(text: string): McpCustomSaveResult {
    const next = parseDocumentJson(text);
    for (const [name, entry] of Object.entries(next.mcpServers)) {
      if (entry.disabled) continue;
      const problem = validateEnabledCursorEntry(name, entry);
      if (problem !== null) {
        throw new Error(`invalid enabled MCP server "${name}": ${problem}`);
      }
    }

    const doc = this.readDocument();
    this.migrateFromConfigToml(doc);
    const removed = Object.keys(doc.mcpServers).filter((n) => next.mcpServers[n] === undefined);
    const changedNames: string[] = [];
    for (const [name, entry] of Object.entries(next.mcpServers)) {
      const prior = doc.mcpServers[name];
      if (prior === undefined || JSON.stringify(prior) !== JSON.stringify(entry)) {
        changedNames.push(name);
      }
    }
    if (removed.length === 0 && changedNames.length === 0) {
      return {
        storePath: this.file,
        configPath: this.config.file,
        name: "",
        disabled: false,
        needsRestart: false,
        changedNames,
      };
    }

    for (const n of removed) {
      delete doc.mcpServers[n];
      this.config.removeServer(n);
    }
    doc.mcpServers = next.mcpServers;
    this.writeDocument(doc);
    for (const [name, entry] of Object.entries(next.mcpServers)) {
      this.syncOneToConfig(name, entry);
    }

    return {
      storePath: this.file,
      configPath: this.config.file,
      name: "",
      disabled: false,
      needsRestart: true,
      changedNames,
    };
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
    const text = `${JSON.stringify(doc, null, 2)}\n`;
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.baselineText = text;
  }
}

function summarize(entry: CursorMcpServerEntry): string {
  return endpointSummary(entry);
}

function readTextIfExists(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Raw `mcpServers` map, or null when the text is not a JSON object with that key. */
function rawServers(text: string): Record<string, unknown> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const raw = (parsed as Record<string, unknown>).mcpServers;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
}
