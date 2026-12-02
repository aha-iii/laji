// Detected integrated-terminal shells (VS Code-style profiles). Used by the
// Editor bottom panel profile picker; spawn args stay in main process only.

import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";

import { programBlocked } from "./no-spawn";
export interface TerminalProfile {
  /** Stable id passed from renderer on `terminal:create`. */
  id: string;
  /** User-visible label in the profile dropdown. */
  label: string;
  /** Executable passed to node-pty `spawn`. */
  file: string;
  args: string[];
}

export interface TerminalProfilesView {
  profiles: TerminalProfile[];
  /** First profile used when `terminal:create` omits `profileId`. */
  defaultProfileId: string;
}

function existsExecutable(path: string): boolean {
  try {
    return fs.existsSync(path);
  } catch {
    return false;
  }
}

function decodeWslListOutput(buf: Buffer): string[] {
  let text = buf.toString("utf16le").replace(/\0/g, "");
  if (!text.trim()) text = buf.toString("utf8").replace(/\0/g, "");
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "" && line !== "Windows Subsystem for Linux has no installed distributions.");
}

function listWslDistros(): string[] {
  if (process.platform !== "win32") return [];
  // 黑名单环境下 `wsl.exe` 会连累整棵进程树被杀；少几个 WSL  profile 而已，不值得。
  if (programBlocked("wsl.exe")) return [];
  try {
    const res = spawnSync("wsl.exe", ["-l", "-q"], { windowsHide: true, encoding: "buffer" });
    if (res.error || res.status !== 0) return [];
    return decodeWslListOutput(res.stdout as Buffer);
  } catch {
    return [];
  }
}

function windowsProfiles(): TerminalProfile[] {
  const profiles: TerminalProfile[] = [
    { id: "powershell", label: "PowerShell", file: "powershell.exe", args: ["-NoLogo"] },
    { id: "cmd", label: "Command Prompt", file: "cmd.exe", args: [] },
  ];

  const gitBashCandidates = [
    process.env.ProgramFiles ? `${process.env.ProgramFiles}\\Git\\bin\\bash.exe` : "",
    process.env["ProgramFiles(x86)"] ? `${process.env["ProgramFiles(x86)"]}\\Git\\bin\\bash.exe` : "",
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files (x86)\\Git\\bin\\bash.exe",
  ].filter(Boolean);
  for (const bash of gitBashCandidates) {
    if (existsExecutable(bash)) {
      profiles.push({ id: "git-bash", label: "Git Bash", file: bash, args: ["--login", "-i"] });
      break;
    }
  }

  for (const distro of listWslDistros()) {
    profiles.push({
      id: `wsl:${distro}`,
      label: `${distro} (WSL)`,
      file: "wsl.exe",
      args: ["-d", distro],
    });
  }

  return profiles;
}

function unixProfiles(env: NodeJS.ProcessEnv = process.env): TerminalProfile[] {
  const profiles: TerminalProfile[] = [];
  const shell = env.SHELL && env.SHELL !== "" ? env.SHELL : "/bin/sh";
  const shellName = shell.split("/").pop() ?? "shell";
  profiles.push({ id: "default", label: shellName, file: shell, args: ["-l"] });

  const extras: Array<{ id: string; label: string; path: string; args: string[] }> = [
    { id: "bash", label: "bash", path: "/bin/bash", args: ["-l"] },
    { id: "zsh", label: "zsh", path: "/bin/zsh", args: ["-l"] },
    { id: "fish", label: "fish", path: "/usr/bin/fish", args: ["-l"] },
  ];
  for (const extra of extras) {
    if (extra.path === shell) continue;
    if (existsExecutable(extra.path)) {
      profiles.push({ id: extra.id, label: extra.label, file: extra.path, args: extra.args });
    }
  }
  return profiles;
}

/** Profiles available on this machine (best effort; missing shells are omitted). */
export function listTerminalProfiles(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): TerminalProfilesView {
  const profiles = platform === "win32" ? windowsProfiles() : unixProfiles(env);
  const defaultProfileId = profiles[0]?.id ?? "default";
  return { profiles, defaultProfileId };
}

/** Resolve a profile id to spawn args; unknown ids fall back to the platform default shell. */
export function resolveTerminalProfile(profileId: string | undefined, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): TerminalProfile {
  const view = listTerminalProfiles(platform, env);
  const id = profileId?.trim();
  if (id) {
    const hit = view.profiles.find((p) => p.id === id);
    if (hit) return hit;
  }
  return view.profiles[0] ?? { id: "default", label: "shell", file: platform === "win32" ? "powershell.exe" : "/bin/sh", args: platform === "win32" ? ["-NoLogo"] : ["-l"] };
}

/** @deprecated Use `resolveTerminalProfile` — kept for tests and legacy callers. */
export function defaultShell(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): { file: string; args: string[] } {
  const p = resolveTerminalProfile(undefined, platform, env);
  return { file: p.file, args: p.args };
}

/** Probe whether `file` resolves on PATH (Windows: where.exe). */
export function shellOnPath(file: string): boolean {
  if (file.includes("/") || file.includes("\\")) return existsExecutable(file);
  try {
    if (process.platform === "win32") {
      execFileSync("where.exe", [file], { stdio: "ignore", windowsHide: true });
      return true;
    }
    execFileSync("which", [file], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
