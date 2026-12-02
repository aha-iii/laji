// Daemon child environment: case-safe merging and search-path handling.
//
// Windows environment blocks are case-insensitive, but Node keeps whatever
// spelling it inherited (`Path`) while hosts usually assign the uppercase
// `PATH`. A plain `{ ...process.env, ...spawnEnv }` then emits *both* variables;
// the OS keeps whichever it writes last, and the child can silently lose the
// inherited search path. Inside `run_terminal` that shows up as every bare-name
// executable (`python`, `node`, `git`, …) failing with
// "not recognized as the name of a cmdlet" — while absolute paths still work,
// which makes the failure look unrelated to the environment.
//
// These helpers treat variable names case-insensitively and preserve the
// inherited spelling, so exactly one `PATH`-style entry reaches the child.
// Pure with respect to the filesystem so they can be unit-tested.

import * as path from "node:path";

/** Spelling actually used for `name` in `env` (`Path` on Windows), if present. */
export function envKeyOf(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const lower = name.toLowerCase();
  return Object.keys(env).find((key) => key.toLowerCase() === lower);
}

/** Value of `name` in `env`, matched case-insensitively. */
export function envValueOf(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = envKeyOf(env, name);
  return key === undefined ? undefined : env[key];
}

/**
 * Prefix `dir` onto a search-path value, keeping the inherited entries.
 *
 * Returns the value unchanged when `dir` is blank or already present, so a
 * re-resolved sidecar directory does not accumulate duplicates across restarts.
 */
export function prependPathValue(current: string, dir: string, delimiter: string = path.delimiter): string {
  const entry = dir.trim();
  const base = current.trim();
  if (entry === "") return current;
  if (base === "") return entry;
  const parts = base.split(delimiter).filter((p) => p !== "");
  if (parts.includes(entry)) return base;
  return `${entry}${delimiter}${base}`;
}

/**
 * Merge `overrides` onto `base` with case-insensitive key identity, yielding at
 * most one entry per variable name.
 *
 * Two separate hazards are covered:
 * - `base` itself may already carry duplicates (`Path` *and* `PATH` — seen in
 *   the wild when a launcher copies the environment). The first spelling wins
 *   and the last value wins, matching how the OS applies an environment block.
 * - an override spelled differently from the inherited key replaces it instead
 *   of sitting beside it, so the child never receives both `Path` and `PATH`.
 *
 * `undefined` values are ignored (they mean "not set", not "clear").
 */
export function mergeSpawnEnv(
  base: NodeJS.ProcessEnv,
  overrides?: Record<string, string | undefined> | null,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const spellings = new Map<string, string>();

  for (const [name, value] of Object.entries(base)) {
    const lower = name.toLowerCase();
    const first = spellings.get(lower);
    if (first === undefined) {
      spellings.set(lower, name);
      out[name] = value;
    } else {
      out[first] = value;
    }
  }

  if (!overrides) return out;
  for (const [name, value] of Object.entries(overrides)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    const existing = spellings.get(lower);
    if (existing !== undefined && existing !== name) delete out[existing];
    spellings.set(lower, name);
    out[name] = value;
  }
  return out;
}
