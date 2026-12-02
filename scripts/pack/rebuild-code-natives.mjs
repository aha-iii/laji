// Rebuild the native addons that end up inside the embedded Laji Code pack for one
// darwin arch.
//
// vendor/vscode/node_modules in this repo was installed on Windows, so every compiled
// addon there is a PE32+ DLL (@vscode/spdlog, @vscode/sqlite3, node-pty,
// native-watchdog, @vscode/policy-watcher, ...). Packaging copies node_modules as-is,
// which would ship win32 binaries into the mac app: Code's storage, terminal and
// policy layers would then fail at require() time.
//
// Usage: node scripts/pack/rebuild-code-natives.mjs --arch x64|arm64
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const agentRequire = createRequire(join(repoRoot, "apps/laji-agent/package.json"));
const { rebuild } = agentRequire("@electron/rebuild");

const argv = process.argv.slice(2);
let arch = process.arch === "arm64" ? "arm64" : "x64";
for (let i = 0; i < argv.length; i++) {
	if (argv[i] === "--arch") arch = argv[++i];
	else if (argv[i].startsWith("--arch=")) arch = argv[i].slice("--arch=".length);
}
if (arch !== "x64" && arch !== "arm64") {
	console.error(`unknown arch: ${arch}`);
	process.exit(1);
}

const vscodeDir = join(repoRoot, "vendor/vscode");
const codePkg = JSON.parse(readFileSync(join(vscodeDir, "package.json"), "utf8"));
const electronVersion = String(codePkg.devDependencies?.electron ?? "").replace(/^[^0-9]*/, "");
if (!electronVersion) {
	console.error("vendor/vscode/package.json has no electron devDependency - cannot pick the ABI");
	process.exit(1);
}

// Rebuilt for darwin. The @vscode/windows-* / windows-* addons are win32-only and are
// never required on darwin, so leaving their DLLs in place is harmless.
const MODULES = ["@vscode/spdlog", "@vscode/sqlite3", "node-pty", "native-watchdog", "@vscode/policy-watcher"];
// Without these two the app cannot open its state DB or a terminal.
const FATAL = new Set(["@vscode/sqlite3", "node-pty"]);

console.log(`rebuilding ${MODULES.length} Code native addons for darwin-${arch} (electron ${electronVersion})`);

let failed = [];
for (const name of MODULES) {
	try {
		await rebuild({ buildPath: vscodeDir, electronVersion, arch, onlyModules: [name], force: true });
		console.log(`  ok   ${name}`);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		console.error(`  FAIL ${name}: ${msg.split("\n")[0]}`);
		failed.push(name);
	}
}

const fatal = failed.filter((name) => FATAL.has(name));
if (fatal.length) {
	console.error(`critical Code addons failed to rebuild for darwin-${arch}: ${fatal.join(", ")}`);
	process.exit(1);
}
if (failed.length) {
	console.warn(`warning: ${failed.join(", ")} did not rebuild; that Code feature stays disabled.`);
}
console.log(`Code native addons ready for darwin-${arch}`);
