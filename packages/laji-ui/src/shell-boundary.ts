import { parseArgs } from "@laji/client-core/shared/args";

/** Matches `run_terminal` default / max in Rust. */
export const DEFAULT_SHELL_TIMEOUT_MS = 120_000;
const MIN_SHELL_TIMEOUT_MS = 1_000;
const MAX_SHELL_TIMEOUT_MS = 600_000;

export type ShellWaitReason = "oauth" | "password" | "stdin";

/** Model-supplied or default wall timeout for a shell call. */
export function parseShellTimeoutMs(argumentsJson: string): number {
  const v = parseArgs(argumentsJson);
  const raw =
    v && typeof v.timeout_ms === "number" && Number.isFinite(v.timeout_ms)
      ? v.timeout_ms
      : DEFAULT_SHELL_TIMEOUT_MS;
  return Math.min(Math.max(Math.round(raw), MIN_SHELL_TIMEOUT_MS), MAX_SHELL_TIMEOUT_MS);
}

/** Detect output that implies the process is blocked on human interaction. */
export function detectShellWaitReason(output: string): ShellWaitReason | null {
  const s = output.toLowerCase();
  if (
    /\[auth-broker\]|keycloak|opening browser|open browser|oauth|device code|verification code|waiting for authentication|若浏览器|请访问.*\/auth/.test(
      s,
    )
  ) {
    return "oauth";
  }
  if (/password:|passphrase|enter passphrase/.test(s)) return "password";
  if (/press any key|waiting for input|read -p|select .* in /.test(s)) return "stdin";
  return null;
}

export function isShellWallTimeoutOutput(output: string): boolean {
  return /command timed out after \d+ ms and was killed/i.test(output);
}

export function isShellIdlePromptTimeoutOutput(output: string): boolean {
  return /stopped after \d+ ms with no output while waiting for interactive input/i.test(output);
}

export function isShellTimedOutOutput(output: string): boolean {
  return isShellWallTimeoutOutput(output) || isShellIdlePromptTimeoutOutput(output);
}
