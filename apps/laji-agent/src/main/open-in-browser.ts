// Open a local file with the OS URL handler so HTML / PDF / images go to the
// default browser. Electron's shell.openExternal rejects file: URLs.

import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";

/** `abs` is an absolute filesystem path already checked against the workspace. */
export function openPathInBrowser(abs: string): Promise<void> {
  const url = pathToFileURL(abs).href;
  if (process.platform === "win32") {
    // Separate argv: the path is not parsed by cmd, so `&` in a filename cannot inject.
    return spawnDetached("rundll32.exe", ["url.dll,FileProtocolHandler", url]);
  }
  if (process.platform === "darwin") return spawnDetached("open", [url]);
  return spawnDetached("xdg-open", [url]);
}

function spawnDetached(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}
