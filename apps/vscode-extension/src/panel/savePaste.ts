import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

const PASTE_REL_DIR = ".laji/paste";
const PASTE_MAX_BYTES = 15 * 1024 * 1024;

export interface SavePasteItemInput {
  name: string;
  mimeType: string;
  dataBase64: string;
}

/** Persist clipboard / drag-and-drop attachments under `.laji/paste/`. */
export async function saveWorkspacePaste(root: string, items: SavePasteItemInput[]): Promise<string[]> {
  if (items.length === 0) return [];
  const pasteRoot = path.join(root, ...PASTE_REL_DIR.split("/"));
  await fsp.mkdir(pasteRoot, { recursive: true });
  const out: string[] = [];
  for (const item of items) {
    const bytes = Buffer.from(item.dataBase64, "base64");
    if (bytes.length > PASTE_MAX_BYTES) {
      throw new Error(`paste too large (${bytes.length} bytes; max ${PASTE_MAX_BYTES})`);
    }
    const safeName = sanitizePasteName(item.name);
    const abs = uniquePastePath(pasteRoot, safeName);
    await fsp.writeFile(abs, bytes);
    out.push(toPosixRelative(root, abs));
  }
  return out;
}

function sanitizePasteName(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/")).trim();
  const cleaned = base.replace(/[^\w.\-()+@]/g, "_").replace(/^\.+/, "");
  return cleaned === "" ? "paste.bin" : cleaned.slice(0, 180);
}

function uniquePastePath(dir: string, name: string): string {
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  let candidate = path.join(dir, name);
  if (!fs.existsSync(candidate)) return candidate;
  for (let i = 2; i < 10_000; i++) {
    candidate = path.join(dir, `${stem}-${i}${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error("too many paste name collisions");
}

function toPosixRelative(root: string, abs: string): string {
  return path.relative(root, abs).split(path.sep).join("/");
}
