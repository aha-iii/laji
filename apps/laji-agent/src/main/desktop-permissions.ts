/**
 * Native macOS desktop automation permission status, one-click request, and relaunch helper.
 * Mirrors the smooth checklist + deep-link UX used by Codex / Antigravity / Raycast.
 */
import { app, desktopCapturer, shell, systemPreferences } from "electron";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type DesktopPermissionKind = "accessibility" | "screen";

export interface CuApprovalEntry {
  key: string;
  decision: "always" | "denied";
}

export interface DesktopPermissionsStatus {
  platform: string;
  accessibility: boolean;
  screenRecording: boolean;
  /** True when screen recording was not granted at launch (macOS requires app relaunch to take effect). */
  needsRestart: boolean;
}

const initialScreenGranted =
  process.platform !== "darwin"
    ? true
    : systemPreferences.getMediaAccessStatus("screen") === "granted";

let requestedScreenInSession = false;

export function getDesktopPermissionsStatus(): DesktopPermissionsStatus {
  if (process.platform !== "darwin") {
    return {
      platform: process.platform,
      accessibility: true,
      screenRecording: true,
      needsRestart: false,
    };
  }
  const accessibility = systemPreferences.isTrustedAccessibilityClient(false);
  const screenRecording = systemPreferences.getMediaAccessStatus("screen") === "granted";
  const needsRestart = !initialScreenGranted && (screenRecording || requestedScreenInSession);
  return {
    platform: process.platform,
    accessibility,
    screenRecording,
    needsRestart,
  };
}

export async function requestDesktopPermission(
  kind: DesktopPermissionKind,
): Promise<DesktopPermissionsStatus> {
  if (process.platform !== "darwin") {
    return getDesktopPermissionsStatus();
  }
  if (kind === "accessibility") {
    // Passing `true` triggers the native macOS prompt and registers Laji in Accessibility settings.
    systemPreferences.isTrustedAccessibilityClient(true);
    await shell
      .openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
      .catch(() => {});
  } else {
    requestedScreenInSession = true;
    // Trigger a tiny 1x1 screen probe so macOS automatically adds Laji to the Screen Recording list.
    await desktopCapturer
      .getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } })
      .catch(() => {});
    await shell
      .openExternal("x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture")
      .catch(() => {});
  }
  return getDesktopPermissionsStatus();
}

export function relaunchForDesktopPermissions(): boolean {
  app.relaunch();
  app.exit(0);
  return true;
}

function cuPolicyFilePath(): string {
  return path.join(os.homedir(), ".laji", "cu.json");
}

function readCuPolicyObject(): Record<string, unknown> {
  try {
    const raw = fs.readFileSync(cuPolicyFilePath(), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Missing or unreadable file defaults to empty policy.
  }
  return {};
}

function writeCuPolicyObject(obj: Record<string, unknown>): void {
  const file = cuPolicyFilePath();
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.cu.json.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

export function listCuApprovals(): CuApprovalEntry[] {
  const obj = readCuPolicyObject();
  const approvals = obj.approvals;
  if (!approvals || typeof approvals !== "object" || Array.isArray(approvals)) {
    return [];
  }
  const out: CuApprovalEntry[] = [];
  for (const [key, val] of Object.entries(approvals as Record<string, unknown>)) {
    if (val === "always" || val === "denied") {
      out.push({ key, decision: val });
    }
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

export function removeCuApproval(key: string): CuApprovalEntry[] {
  const obj = readCuPolicyObject();
  const approvals =
    obj.approvals && typeof obj.approvals === "object" && !Array.isArray(obj.approvals)
      ? { ...(obj.approvals as Record<string, unknown>) }
      : {};
  delete approvals[key];
  if (Object.keys(approvals).length > 0) {
    obj.approvals = approvals;
  } else {
    delete obj.approvals;
  }
  writeCuPolicyObject(obj);
  return listCuApprovals();
}

export function setCuApproval(key: string, decision: "always" | "denied"): CuApprovalEntry[] {
  const obj = readCuPolicyObject();
  const approvals =
    obj.approvals && typeof obj.approvals === "object" && !Array.isArray(obj.approvals)
      ? { ...(obj.approvals as Record<string, unknown>) }
      : {};
  approvals[key] = decision;
  obj.approvals = approvals;
  writeCuPolicyObject(obj);
  return listCuApprovals();
}

export function clearCuApprovals(): CuApprovalEntry[] {
  const obj = readCuPolicyObject();
  delete obj.approvals;
  writeCuPolicyObject(obj);
  return [];
}
