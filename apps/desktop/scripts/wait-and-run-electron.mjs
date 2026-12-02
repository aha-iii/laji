// Dev helper: wait for the Vite dev server, then start Electron pointed at it.
import { spawnElectron } from "./electron-launch.mjs";
import { normalizeDevServerUrl, waitForVite } from "./wait-for-vite.mjs";

const rawUrl = process.env.VITE_DEV_SERVER_URL ?? "http://127.0.0.1:5173/";

let url;
try {
  url = await waitForVite(rawUrl);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

if (url !== normalizeDevServerUrl(rawUrl)) {
  console.log(`[electron] using dev server ${url}`);
}

const child = await spawnElectron({ VITE_DEV_SERVER_URL: url });
child.on("exit", (code) => process.exit(code ?? 0));
