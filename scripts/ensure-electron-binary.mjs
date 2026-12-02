#!/usr/bin/env node
/**
 * Download Electron prebuilt binary when electron/install.js cannot require()
 * ESM-only @electron/get (electron >=42 on Node <22.12).
 *
 * Usage: node scripts/ensure-electron-binary.mjs [devRoot]
 *   devRoot defaults to repo root (parent of scripts/).
 */

import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const devRoot = path.resolve(process.argv[2] ?? path.join(scriptDir, ".."));
const electronDir = path.join(devRoot, "node_modules", "electron");

if (!fs.existsSync(path.join(electronDir, "package.json"))) {
  console.error(`ensure-electron-binary: missing ${electronDir}`);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(path.join(electronDir, "package.json"), "utf8"));
const version = pkg.version;
const platformPath = getPlatformPath();

if (isInstalled()) {
  process.exit(0);
}

const platform =
  process.env.ELECTRON_INSTALL_PLATFORM || process.env.npm_config_platform || process.platform;
let arch = process.env.ELECTRON_INSTALL_ARCH || process.env.npm_config_arch || process.arch;

if (
  platform === "darwin" &&
  process.platform === "darwin" &&
  arch === "x64" &&
  process.env.npm_config_arch === undefined
) {
  try {
    const output = childProcess.execSync("sysctl -in sysctl.proc_translated");
    if (output.toString().trim() === "1") {
      arch = "arm64";
    }
  } catch {
    // ignore
  }
}

function resolvePkgEntry(name, subpath = "package.json") {
  const candidates = [
    path.join(electronDir, "node_modules", name, subpath),
    path.join(devRoot, "node_modules", name, subpath),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return path.dirname(candidate);
    }
  }
  return null;
}

const getDir = resolvePkgEntry("@electron/get");
let getImport;
if (getDir) {
  const getEntries = ["dist/index.js", "dist/esm/index.js", "dist/cjs/index.js"];
  const getEntry = getEntries.find((rel) => fs.existsSync(path.join(getDir, rel)));
  if (!getEntry) {
    throw new Error(`ensure-electron-binary: no entry in ${getDir}`);
  }
  getImport = import(pathToFileURL(path.join(getDir, getEntry)).href);
} else {
  getImport = import("@electron/get");
}
const { downloadArtifact } = await getImport;

try {
  const zipPath = await downloadArtifact({
    version,
    artifactName: "electron",
    force: process.env.force_no_cache === "true",
    cacheRoot: process.env.electron_config_cache,
    checksums:
      process.env.electron_use_remote_checksums || process.env.npm_config_electron_use_remote_checksums
        ? undefined
        : JSON.parse(fs.readFileSync(path.join(electronDir, "checksums.json"), "utf8")),
    platform,
    arch,
  });
  await extractFile(zipPath);
} catch (err) {
  console.error(err?.stack ?? err);
  process.exit(1);
}

function isInstalled() {
  try {
    if (
      fs.readFileSync(path.join(electronDir, "dist", "version"), "utf8").replace(/^v/, "") !==
      version
    ) {
      return false;
    }
    if (fs.readFileSync(path.join(electronDir, "path.txt"), "utf8") !== platformPath) {
      return false;
    }
  } catch {
    return false;
  }

  const electronPath =
    process.env.ELECTRON_OVERRIDE_DIST_PATH ||
    path.join(electronDir, "dist", platformPath);
  return fs.existsSync(electronPath);
}

async function extractFile(zipPath) {
  const extractZipDir = resolvePkgEntry("@electron-internal/extract-zip");
  if (!extractZipDir) {
    throw new Error("ensure-electron-binary: missing @electron-internal/extract-zip");
  }
  const extractZipEntry = ["index.js", "dist/index.js"].find((rel) =>
    fs.existsSync(path.join(extractZipDir, rel)),
  );
  if (!extractZipEntry) {
    throw new Error(`ensure-electron-binary: no entry in ${extractZipDir}`);
  }
  const { extract } = await import(pathToFileURL(path.join(extractZipDir, extractZipEntry)).href);

  const distPath = process.env.ELECTRON_OVERRIDE_DIST_PATH || path.join(electronDir, "dist");
  await extract(zipPath, { dir: path.join(electronDir, "dist") });

  const srcTypeDefPath = path.join(distPath, "electron.d.ts");
  const targetTypeDefPath = path.join(electronDir, "electron.d.ts");
  if (fs.existsSync(srcTypeDefPath)) {
    fs.renameSync(srcTypeDefPath, targetTypeDefPath);
  }

  await fs.promises.writeFile(path.join(electronDir, "path.txt"), platformPath);
}

function getPlatformPath() {
  const p = process.env.ELECTRON_INSTALL_PLATFORM || process.env.npm_config_platform || os.platform();
  switch (p) {
    case "mas":
    case "darwin":
      return "Electron.app/Contents/MacOS/Electron";
    case "freebsd":
    case "openbsd":
    case "linux":
      return "electron";
    case "win32":
      return "electron.exe";
    default:
      throw new Error(`Electron builds are not available on platform: ${p}`);
  }
}
