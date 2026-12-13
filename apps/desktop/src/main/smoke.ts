// End-to-end smoke harness for the daemon module without a display: drives the
// same `DesktopDaemon` the app uses against a real `lajid` in an isolated
// data directory (set up by scripts/desktop-smoke.mjs via environment variables),
// then Ping / ListTools / CreateRun / StreamRun / ListRuns / Shutdown. Runs under
// `electron` with ELECTRON_RUN_AS_NODE=1 or plain `node`; no Electron API is used.
//
// Exit codes: 0 all steps passed · 1 a step failed · 2 setup error.

import * as path from "node:path";

import { describeError } from "@laji/client-core/daemon/errors";
import { normalizeRunEvent, isTerminalStatus } from "@laji/client-core/shared/events";
import type { RunEvent } from "@laji/client-core/shared/events";

import { DesktopDaemon } from "./daemon";
import { createLogger } from "./log";
import { devReleaseDirs } from "./sidecar";

/** A run without model credentials fails fast at the first model call; this bounds the wait when it does not. */
const STREAM_TIMEOUT_MS = 60_000;

interface StepResult {
  step: string;
  ok: boolean;
  detail: unknown;
  ms: number;
}

async function main(): Promise<number> {
  const appRoot = path.resolve(__dirname, "..");
  const workspace = process.env.NERVE_SMOKE_WORKSPACE;
  if (!workspace) {
    process.stderr.write("NERVE_SMOKE_WORKSPACE is required (an existing directory used as workspace_root)\n");
    return 2;
  }
  const log = createLogger(null);
  const daemon = new DesktopDaemon({
    protoRoot: path.join(appRoot, "dist", "proto"),
    sidecar: { resourcesBinDir: process.env.NERVE_SMOKE_BIN_DIR ?? null, devReleaseDirs: devReleaseDirs(appRoot) },
    settings: () => ({ daemonPath: process.env.NERVE_SMOKE_DAEMON_PATH ?? "", autoStart: true }),
    spawnEnv: (): Record<string, string> => {
      const key = process.env.NERVE_SMOKE_API_KEY ?? "";
      return key !== "" ? { LAJI_API_KEY: key } : {};
    },
    log,
  });
  const results: StepResult[] = [];
  const step = async <T>(name: string, fn: () => Promise<T>, summarize: (v: T) => unknown = (v) => v): Promise<T | null> => {
    const t0 = Date.now();
    try {
      const v = await fn();
      results.push({ step: name, ok: true, detail: summarize(v), ms: Date.now() - t0 });
      return v;
    } catch (e) {
      results.push({ step: name, ok: false, detail: describeError(e), ms: Date.now() - t0 });
      return null;
    }
  };

  process.stdout.write(`runtime: ${process.versions.electron ? `electron ${process.versions.electron} (run-as-node)` : `node ${process.versions.node}`}\n`);
  process.stdout.write(`launcher: ${daemon.launcherDisplay() ?? "(none found)"}\n`);
  process.stdout.write(`endpoint file: ${daemon.endpointPaths.endpointFile}\n`);

  const client = await step("ensureClient (start daemon)", () => daemon.ensureClient(), (c) => ({ endpoint: c.display, owned: daemon.ownsDaemon }));
  if (!client) return finish(results, daemon);

  await step("Ping", () => client.ping(), (p) => ({ version: p.version, socket_path: p.socket_path }));
  await step("ListTools", () => client.listTools(), (t) => ({ tools: t.tools.length, mcp_servers: t.mcp_servers.length, names: t.tools.map((x) => x.name).slice(0, 6) }));
  const created = await step(
    "CreateRun",
    () =>
      client.createRun({
        workspace_root: workspace,
        user_prompt: "smoke: list the top-level entries of this workspace",
        mode: "RUN_MODE_AGENT",
        hints: { open_files: [], explicit_paths: [], selections: [], diagnostics: [], terminals: [] },
        budget: { max_tool_calls: 0, max_output_tokens: 0, max_wall_seconds: 0 },
        model: { provider: "", model_id: "", base_url: "" },
        parent_run_id: "",
        approval_mode: "APPROVAL_MODE_READ_ONLY",
      }),
    (r) => ({ run_id: r.run_id, status: r.status }),
  );
  if (created) {
    await step(
      "StreamRun (to terminal status)",
      () =>
        new Promise<{ events: number; kinds: Record<string, number>; final: string }>((resolve, reject) => {
          const kinds: Record<string, number> = {};
          let events = 0;
          let final = "none";
          const timer = setTimeout(() => {
            stream.cancel();
            reject(new Error(`no terminal status within ${STREAM_TIMEOUT_MS / 1000}s (${events} events)`));
          }, STREAM_TIMEOUT_MS);
          const stream = client.streamRun(created.run_id, 0, {
            onEvent: (raw) => {
              const ev: RunEvent | null = normalizeRunEvent(raw);
              if (!ev) return;
              events += 1;
              kinds[ev.kind] = (kinds[ev.kind] ?? 0) + 1;
              if (ev.kind === "status" && isTerminalStatus(ev.status)) final = ev.status;
            },
            onEnd: () => {
              clearTimeout(timer);
              resolve({ events, kinds, final });
            },
            onError: (err) => {
              clearTimeout(timer);
              reject(err);
            },
          });
        }),
    );
  }
  await step("ListRuns", () => client.listRuns(10), (runs) => ({ count: runs.length, first: runs[0] ? { run_id: runs[0].run_id, status: runs[0].status } : null }));
  return finish(results, daemon);
}

async function finish(results: StepResult[], daemon: DesktopDaemon): Promise<number> {
  const t0 = Date.now();
  try {
    await daemon.shutdownIfOwned();
    results.push({ step: "Shutdown (owned daemon)", ok: true, detail: { owned: daemon.ownsDaemon }, ms: Date.now() - t0 });
  } catch (e) {
    results.push({ step: "Shutdown (owned daemon)", ok: false, detail: describeError(e), ms: Date.now() - t0 });
  }
  daemon.dispose();
  for (const r of results) {
    process.stdout.write(`${r.ok ? "PASS" : "FAIL"}  ${r.step.padEnd(32)} ${String(r.ms).padStart(6)} ms  ${JSON.stringify(r.detail)}\n`);
  }
  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(`\n${results.length - failed}/${results.length} steps passed\n`);
  return failed === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
    // grpc-js keeps handles alive briefly after close; exit explicitly once the event loop drains.
    setTimeout(() => process.exit(code), 200).unref();
  },
  (e) => {
    process.stderr.write(`smoke harness crashed: ${describeError(e)}\n`);
    process.exit(2);
  },
);
