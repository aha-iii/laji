#!/usr/bin/env node
// Seed Laji Workbench UI demo: marker + sample files + default sidebar selection.
//
//   node scripts/seed-workbench-demo.mjs
//
// Restart Laji (or reload) and open Workbench — sidebar shows 【Demo】 tasks.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const appRoot = join(here, "..");

const MARKER = ".laji/ui-demo.json";
const DEMO_ID_EDIT_FILES = "laji-demo-00000002-0002-4000-8000-000000000002";
const DEMO_ID_FILE_CHANGES_CARD = "laji-demo-00000011-0011-4000-8000-000000000011";

const DEMO_FILES = [
  {
    rel: "demo/hello.ts",
    content: [
      "/** Demo fixture for Laji Workbench UI preview. */",
      "export function greet(name: string): string {",
      '  return `Hello, ${name}!`;',
      "}",
      "",
    ].join("\n"),
  },
  {
    rel: "demo/styles.css",
    content: [
      "/* Demo stylesheet — read-range cards reference lines 1–40 */",
      ".demo-card {",
      "  padding: 12px 16px;",
      "  border-radius: 8px;",
      "  background: var(--surface-1);",
      "}",
      "",
    ].join("\n"),
  },
  {
    rel: "demo/README.md",
    content: "# Workbench UI Demo\n\nThese files exist for Laji interaction previews.\n",
  },
];

/** Electron userData names: dev uses package.json productName; packaged build uses electron-builder productName. */
function defaultUserDataDirs() {
  if (process.env.NERVE_USER_DATA_DIR?.trim()) {
    return [process.env.NERVE_USER_DATA_DIR.trim()];
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (!appData) throw new Error("APPDATA is not set");
    return [join(appData, "Laji"), join(appData, "Laji")];
  }
  if (process.platform === "darwin") {
    const base = join(homedir(), "Library", "Application Support");
    return [join(base, "Laji"), join(base, "Laji")];
  }
  const base = join(homedir(), ".config");
  return [join(base, "Laji"), join(base, "Laji")];
}

function parseState(text) {
  if (!text?.trim()) return { sessions: {}, currentWorkspace: null };
  try {
    return JSON.parse(text);
  } catch {
    return { sessions: {}, currentWorkspace: null };
  }
}

function seedOneUserData(userData) {
  const workbenchPath = join(userData, "workbench");
  const stateFile = join(userData, "state.json");

  mkdirSync(workbenchPath, { recursive: true });
  const markerPath = join(workbenchPath, MARKER);
  mkdirSync(dirname(markerPath), { recursive: true });
  writeFileSync(
    markerPath,
    JSON.stringify({ version: 1, enabled: true, seededAt: new Date().toISOString() }, null, 2),
    { encoding: "utf8", mode: 0o600 },
  );

  const written = [MARKER];
  for (const file of DEMO_FILES) {
    const abs = join(workbenchPath, file.rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, file.content, { encoding: "utf8", mode: 0o644 });
    written.push(file.rel);
  }

  if (existsSync(stateFile)) {
    const state = parseState(readFileSync(stateFile, "utf8"));
    const session = state.sessions?.[workbenchPath] ?? {
      mode: null,
      modelId: null,
      parentRunId: null,
      selectedSessionRootRunId: null,
    };
    state.sessions = state.sessions ?? {};
    state.sessions[workbenchPath] = {
      ...session,
      selectedSessionRootRunId: DEMO_ID_EDIT_FILES,
    };
    if (!state.currentWorkspace) {
      state.currentWorkspace = workbenchPath;
    }
    writeFileSync(stateFile, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  return { userData, workbenchPath, markerPath, written, stateFile };
}

function main() {
  const targets = defaultUserDataDirs();
  const results = targets.map((userData) => seedOneUserData(userData));

  process.stdout.write(`Workbench UI demo seeded (${results.length} userData location(s)).\n\n`);
  for (const r of results) {
    process.stdout.write(`  userData:  ${r.userData}\n`);
    process.stdout.write(`  workbench: ${r.workbenchPath}\n`);
    process.stdout.write(`  marker:    ${r.markerPath}\n`);
    process.stdout.write(`  state:     ${existsSync(r.stateFile) ? "updated" : "(no state.json yet)"}\n\n`);
  }
  process.stdout.write(`  open task: ${DEMO_ID_EDIT_FILES} (file ops showcase)\n`);
  process.stdout.write(`  footer card: ${DEMO_ID_FILE_CHANGES_CARD} (StreamRunChanges)\n`);
  process.stdout.write(`\nRestart Laji and select Workbench to preview all 【Demo】 sidebar tasks.\n`);
  process.stdout.write(`Dev (npm run dev) uses "Laji"; packaged app uses "Laji" — both are seeded.\n`);
}

main();
