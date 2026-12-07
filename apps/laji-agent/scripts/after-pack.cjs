// electron-builder afterPack hook: node-pty posix_spawn's `spawn-helper`, and the npm
// tarball ships that binary as 0644 — electron-builder copies the mode as-is, so the
// packaged app gets a helper that can never be exec'd and the integrated terminal dies
// with "posix_spawnp failed" on every click.
//
// Runs before code signing, which is required: chmod on a file inside an already signed
// bundle invalidates the signature.
const fs = require("node:fs");
const path = require("node:path");

function helpers(pkgRoot) {
  const out = [path.join(pkgRoot, "build", "Release", "spawn-helper")];
  try {
    for (const dir of fs.readdirSync(path.join(pkgRoot, "prebuilds"))) {
      out.push(path.join(pkgRoot, "prebuilds", dir, "spawn-helper"));
    }
  } catch {
    // No prebuilds directory: the addon was built from source.
  }
  return out;
}

exports.default = async function afterPack(context) {
  // Windows has no spawn-helper (ConPTY is a DLL), and the mac/linux bundles are the
  // only ones shipping the unpacked node_modules.
  if (context.electronPlatformName === "win32") return;
  const resources =
    context.electronPlatformName === "darwin"
      ? path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`, "Contents", "Resources")
      : path.join(context.appOutDir, "resources");
  const pkgRoot = path.join(resources, "app.asar.unpacked", "node_modules", "node-pty");
  let fixed = 0;
  for (const file of helpers(pkgRoot)) {
    if (!fs.existsSync(file)) continue;
    fs.chmodSync(file, 0o755);
    fixed += 1;
  }
  if (fixed === 0) {
    console.log("afterPack: no node-pty spawn-helper found (integrated terminal will be unavailable)");
  } else {
    console.log(`afterPack: chmod 0755 on ${fixed} node-pty spawn-helper binary/binaries`);
  }
};
