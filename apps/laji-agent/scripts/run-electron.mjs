// Launch Electron against the built renderer (no Vite dev server).
import { spawnElectron } from "./electron-launch.mjs";

const child = await spawnElectron();
child.on("exit", (code) => process.exit(code ?? 0));
