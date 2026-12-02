import * as fs from "node:fs";
import * as path from "node:path";

import { patchRuntimeBudget, patchTomlTable, type SubagentRuntimeBudget } from "../shared/runtime-config";
import type { DesktopSettings } from "../shared/settings";
import { daemonConfigPath } from "./mcp-config-file";

/** Write subagent limits into daemon `config.toml` `[runtime]`. */
export function writeRuntimeBudget(budget: SubagentRuntimeBudget, file = daemonConfigPath()): void {
  let current = "";
  try {
    current = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = patchRuntimeBudget(current, budget);
  if (next === current) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export interface ContextBudget {
  compactPressurePct: number;
  compactKeepRecentTurns: number;
  toolResultInlineMaxBytes: number;
  toolResultSpillPreviewBytes: number;
  readPageMaxChars: number;
}

/** Write context budgets into daemon `config.toml` `[context]` (percent → pressure ratio). */
export function writeContextBudget(b: ContextBudget, file = daemonConfigPath()): void {
  let current = "";
  try {
    current = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = patchTomlTable(current, "context", {
    compact_pressure_ratio: Math.round((b.compactPressurePct / 100) * 100) / 100,
    compact_keep_recent_turns: b.compactKeepRecentTurns,
    side_inline_max_bytes: b.toolResultInlineMaxBytes,
    side_spill_preview_bytes: b.toolResultSpillPreviewBytes,
    read_page_max_chars: b.readPageMaxChars,
  });
  if (next === current) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** Write the memory profile-induction knobs into daemon `config.toml` `[memory]`. */
export function writeMemoryInduction(s: DesktopSettings, file = daemonConfigPath()): void {  let current = "";
  try {
    current = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = patchTomlTable(current, "memory", {
    induction_enabled: s.memoryInductionEnabled,
    induction_min_sessions: s.memoryInductionMinSessions,
    induction_interval_hours: s.memoryInductionIntervalHours,
    induction_daily_max_runs: 1,
  });
  if (next === current) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Write the todo hint tier into daemon `config.toml` `[hints.todos]`.
 *
 * `patchTomlTable` takes a dotted table name, so `hints.todos` creates the nested
 * table on first write and then replaces its two keys in place — user comments
 * elsewhere in the file survive.
 */
export function writeHintsSection(s: DesktopSettings, file = daemonConfigPath()): void {
  let current = "";
  try {
    current = fs.readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const next = patchTomlTable(current, "hints.todos", {
    mode: s.todosHint,
    min_steps: s.todosMinSteps,
  });
  if (next === current) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, next, { mode: 0o600 });
  fs.renameSync(tmp, file);
}
