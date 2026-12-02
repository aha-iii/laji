// Free the Vite dev port before starting a new dev session (stale node/vite from prior runs).
import { spawnSync } from "node:child_process";
import { join } from "node:path";

const DEFAULT_PORT = 5173;

function log(msg) {
  console.log(`[dev] ${msg}`);
}

function freePortWindows(port, env) {
  const netstat = join(env.SystemRoot ?? "C:\\Windows", "System32", "netstat.exe");
  const taskkill = join(env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
  const r = spawnSync(netstat, ["-ano"], { encoding: "utf8", env, shell: false });
  if (r.status !== 0) return;

  const pids = new Set();
  const needle = `:${port}`;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.includes(needle) || !/LISTENING/i.test(line)) continue;
    const pid = line.trim().split(/\s+/).at(-1);
    if (pid && /^\d+$/.test(pid) && pid !== String(process.pid)) {
      pids.add(pid);
    }
  }

  for (const pid of pids) {
    log(`freeing port ${port}: stopping PID ${pid}`);
    spawnSync(taskkill, ["/PID", pid, "/F", "/T"], { stdio: "ignore", env, shell: false });
  }
}

function freePortUnix(port) {
  const script = `
    pids=$(ss -ltnp 2>/dev/null | grep ":${port}" | grep -o 'pid=[0-9]*' | cut -d= -f2 | sort -u)
    if [ -z "$pids" ]; then
      pids=$(lsof -ti :${port} -sTCP:LISTEN 2>/dev/null || true)
    fi
    for pid in $pids; do
      [ "$pid" = "$$" ] && continue
      echo "[dev] freeing port ${port}: stopping PID $pid"
      kill -9 "$pid" 2>/dev/null || true
    done
  `;
  spawnSync("bash", ["-lc", script], { stdio: "inherit" });
}

/** @param {number} [port] @param {NodeJS.ProcessEnv} [env] */
export function freeDevPort(port = DEFAULT_PORT, env = process.env) {
  if (process.platform === "win32") {
    freePortWindows(port, env);
  } else {
    freePortUnix(port);
  }
}
