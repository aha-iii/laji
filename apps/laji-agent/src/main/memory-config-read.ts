// Read [context] memory budgets from daemon config.toml for the memory panel.

import * as fs from "node:fs";

import type { MemoryInjectionInfo } from "../shared/desktop-messages";
import { daemonConfigPath } from "./mcp-config-file";

const DEFAULTS: MemoryInjectionInfo = {
  markdownMemoryTokens: 1_000,
  sessionMemoryTokens: 1_500,
  sessionMemoryMaxSessions: 8,
};

function pickUint(text: string, key: string, fallback: number): number {
  const m = text.match(new RegExp(`^\\s*${key}\\s*=\\s*(\\d+)`, "m"));
  if (!m) return fallback;
  const n = Number.parseInt(m[1] ?? "", 10);
  return Number.isFinite(n) ? n : fallback;
}

export function readMemoryInjectionInfo(): MemoryInjectionInfo {
  try {
    const path = daemonConfigPath();
    if (!fs.existsSync(path)) return DEFAULTS;
    const text = fs.readFileSync(path, "utf8");
    return {
      markdownMemoryTokens: pickUint(text, "memory_tokens", DEFAULTS.markdownMemoryTokens),
      sessionMemoryTokens: pickUint(text, "session_memory_tokens", DEFAULTS.sessionMemoryTokens),
      sessionMemoryMaxSessions: pickUint(
        text,
        "session_memory_max_sessions",
        DEFAULTS.sessionMemoryMaxSessions,
      ),
    };
  } catch {
    return DEFAULTS;
  }
}
