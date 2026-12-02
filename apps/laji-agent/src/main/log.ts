// Process-wide logger implementing the upstream `Logger` contract (daemon
// lifecycle) and used by every main-process module. Lines go to stderr and, when
// a directory is provided, to `<dir>/main.log` (append; rotated by size).

import * as fs from "node:fs";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import { LEGACY_MAIN_LOG_FILE_NAME, MAIN_LOG_FILE_NAME } from "../shared/user-data-layout";

/** Rotate once the log exceeds this size; one previous generation is kept. */
const MAX_LOG_BYTES = 5 * 1024 * 1024;

export type LogLevel = "info" | "warn" | "error";

export interface DesktopLogger extends Logger {
  /** Absolute log file path, or null when file logging is off (smoke / tests). */
  readonly file: string | null;
  child(scope: string): Logger;
}

export function createLogger(dir: string | null): DesktopLogger {
  const file = dir ? path.join(dir, MAIN_LOG_FILE_NAME) : null;
  if (dir) {
    fs.mkdirSync(dir, { recursive: true });
    migrateLegacyLogFile(dir);
  }

  const write = (level: LogLevel, scope: string, msg: string) => {
    const line = `${new Date().toISOString()} ${level.padEnd(5)} ${scope ? `[${scope}] ` : ""}${msg}`;
    if (level === "error") process.stderr.write(`${line}\n`);
    else if (level === "warn") process.stderr.write(`${line}\n`);
    else if (process.env.NERVE_DESKTOP_VERBOSE === "1") process.stderr.write(`${line}\n`);
    if (file) appendRotating(file, `${line}\n`);
  };

  const make = (scope: string): Logger => ({
    info: (m) => write("info", scope, m),
    warn: (m) => write("warn", scope, m),
    error: (m) => write("error", scope, m),
  });
  const root = make("");
  return { ...root, file, child: make };
}

function migrateLegacyLogFile(dir: string): void {
  const next = path.join(dir, MAIN_LOG_FILE_NAME);
  const prev = path.join(dir, LEGACY_MAIN_LOG_FILE_NAME);
  const prevRotated = `${prev}.1`;
  const nextRotated = `${next}.1`;
  try {
    if (!fs.existsSync(next) && fs.existsSync(prev)) fs.renameSync(prev, next);
    if (!fs.existsSync(nextRotated) && fs.existsSync(prevRotated)) fs.renameSync(prevRotated, nextRotated);
  } catch {
    // Best-effort; continue writing to main.log.
  }
}

function appendRotating(file: string, text: string): void {
  try {
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (size > MAX_LOG_BYTES) fs.renameSync(file, `${file}.1`);
    fs.appendFileSync(file, text);
  } catch (e) {
    // Logging must never take the app down; report once on stderr and continue.
    process.stderr.write(`log write failed: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}
