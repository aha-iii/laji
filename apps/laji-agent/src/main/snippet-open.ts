// Save a chat code-fence snippet to a deterministic temp file and open it with
// the OS handler. `browser` mode routes HTML / SVG / ... to the default browser
// via openPathInBrowser; `external` mode uses the system default application;
// `reveal` only highlights the written file in the OS file manager.

import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, shell } from "electron";

import { openPathInBrowser } from "./open-in-browser";

export type SnippetOpenMode = "browser" | "external" | "reveal";

const SNIPPET_DIR = "laji-snippets";

/** Deterministic per-content path so re-opening the same fence overwrites instead of littering. */
export async function writeSnippetFile(text: string, ext: string): Promise<string> {
  const dir = join(app.getPath("temp"), SNIPPET_DIR);
  await mkdir(dir, { recursive: true });
  const hash = createHash("sha1").update(text).digest("hex").slice(0, 12);
  const file = join(dir, `snippet-${hash}.${ext}`);
  await writeFile(file, text, "utf8");
  return file;
}

export async function openSnippet(text: string, ext: string, mode: SnippetOpenMode): Promise<boolean> {
  const file = await writeSnippetFile(text, ext);
  if (mode === "browser") {
    await openPathInBrowser(file);
    return true;
  }
  if (mode === "reveal") {
    shell.showItemInFolder(file);
    return true;
  }
  const err = await shell.openPath(file);
  if (err !== "") throw new Error(err);
  return true;
}
