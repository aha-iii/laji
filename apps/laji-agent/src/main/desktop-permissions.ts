/**
 * Native macOS desktop automation permission status, one-click request, and relaunch helper.
 * Mirrors the smooth checklist + deep-link UX used by Codex / Antigravity / Raycast.
 */
import { app, desktopCapturer, shell, systemPreferences } from "electron";

export type DesktopPermissionKind = "accessibility" | "screen";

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
