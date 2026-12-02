import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { McpConfigFile } from "../src/main/mcp-config-file";
import { McpCustomStore, mcpCustomStorePath } from "../src/main/mcp-custom-store";
import { watchMcpCustomStore } from "../src/main/mcp-custom-watcher";
import type { McpExternalEditResult } from "../src/main/mcp-custom-store";

let dir: string;
let config: McpConfigFile;
let store: McpCustomStore;

function writeDoc(servers: Record<string, unknown>): void {
  fs.writeFileSync(store.file, JSON.stringify({ mcpServers: servers }, null, 2));
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-mcp-watch-"));
  config = new McpConfigFile(path.join(dir, "config.toml"));
  store = new McpCustomStore(mcpCustomStorePath(config.file), config);
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("McpCustomStore.reconcileExternalEdit", () => {
  it("syncs an added HTTP server into config.toml", () => {
    store.primeBaseline();
    writeDoc({ serviceone: { url: "http://127.0.0.1:9000/mcp" } });
    const res = store.reconcileExternalEdit();
    expect(res).toEqual({ synced: ["serviceone"], removed: [], errors: [] });
    expect(config.read().names).toEqual(["serviceone"]);
  });

  it("returns null when the file is unchanged or not yet valid JSON", () => {
    writeDoc({ a: { url: "http://127.0.0.1:9001/mcp" } });
    store.primeBaseline();
    expect(store.reconcileExternalEdit()).toBeNull();
    fs.writeFileSync(store.file, '{"mcpServers": {"a": {');
    expect(store.reconcileExternalEdit()).toBeNull();
  });

  it("removes deleted entries and only rewrites changed ones", () => {
    store.primeBaseline();
    writeDoc({ a: { url: "http://127.0.0.1:9001/mcp" }, b: { url: "http://127.0.0.1:9002/mcp" } });
    store.reconcileExternalEdit();
    writeDoc({ a: { url: "http://127.0.0.1:9001/mcp" } });
    expect(store.reconcileExternalEdit()).toEqual({ synced: [], removed: ["b"], errors: [] });
    expect(config.read().names).toEqual(["a"]);
  });

  it("reports invalid entries without touching config.toml", () => {
    store.primeBaseline();
    writeDoc({ "bad name": { url: "http://x/mcp" }, ok: { url: "http://127.0.0.1:9003/mcp" } });
    const res = store.reconcileExternalEdit();
    expect(res?.synced).toEqual(["ok"]);
    expect(res?.errors.map((e) => e.name)).toEqual(["bad name"]);
    expect(config.read().names).toEqual(["ok"]);
  });

  it("ignores its own writes", () => {
    store.primeBaseline();
    store.saveJson(JSON.stringify({ own: { url: "http://127.0.0.1:9004/mcp" } }));
    expect(store.reconcileExternalEdit()).toBeNull();
  });
});

describe("McpCustomStore.saveJson", () => {
  it("requests daemon reload when only the endpoint changes", () => {
    store.saveJson(JSON.stringify({ svc: { url: "http://127.0.0.1:9000/mcp/a" } }));
    const res = store.saveJson(JSON.stringify({ svc: { url: "http://127.0.0.1:9000/mcp/b" } }), "svc");
    expect(res.needsRestart).toBe(true);
    expect(res.disabled).toBe(false);
  });
});

describe("McpCustomStore.saveDocument", () => {
  it("adds, updates and removes entries in one save", () => {
    store.saveJson(JSON.stringify({ keep: { url: "http://127.0.0.1:9001/mcp" } }));
    store.saveJson(JSON.stringify({ gone: { url: "http://127.0.0.1:9002/mcp" } }));
    const res = store.saveDocument(
      JSON.stringify({
        mcpServers: {
          keep: { url: "http://127.0.0.1:9003/mcp" },
          fresh: { url: "http://127.0.0.1:9004/mcp" },
        },
      }),
    );
    expect(res.changedNames?.sort()).toEqual(["fresh", "keep"]);
    expect(res.needsRestart).toBe(true);
    expect(config.read().names.sort()).toEqual(["fresh", "keep"]);
    const doc = JSON.parse(fs.readFileSync(store.file, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(doc.mcpServers).sort()).toEqual(["fresh", "keep"]);
  });

  it("rejects the whole document when an enabled entry is invalid", () => {
    store.saveJson(JSON.stringify({ ok: { url: "http://127.0.0.1:9001/mcp" } }));
    expect(() => store.saveDocument(JSON.stringify({ ok: { url: "" } }))).toThrow(/url|invalid enabled MCP server/);
    expect(config.read().names).toEqual(["ok"]);
    const doc = JSON.parse(fs.readFileSync(store.file, "utf8")) as { mcpServers: Record<string, unknown> };
    expect(doc.mcpServers.ok).toEqual({ url: "http://127.0.0.1:9001/mcp" });
  });

  it("accepts a bare server map and disabled entries", () => {
    const res = store.saveDocument(
      JSON.stringify({ off: { url: "http://127.0.0.1:9005/mcp", disabled: true } }),
    );
    expect(res.changedNames).toEqual(["off"]);
    expect(config.read().names).toEqual([]);
  });

  it("is a no-op for an identical document", () => {
    const text = JSON.stringify({ same: { url: "http://127.0.0.1:9006/mcp" } });
    store.saveDocument(text);
    const res = store.saveDocument(text);
    expect(res).toMatchObject({ needsRestart: false, changedNames: [] });
  });
});

describe("McpCustomStore.resyncToConfig", () => {
  it("restores a config.toml block that was lost", () => {
    store.saveJson(JSON.stringify({ svc: { url: "http://127.0.0.1:9007/mcp" } }));
    config.removeServer("svc");
    expect(config.read().names).toEqual([]);
    expect(store.resyncToConfig("svc")).toBe(true);
    expect(config.read().names).toEqual(["svc"]);
  });

  it("returns false for unknown or disabled names", () => {
    store.saveJson(JSON.stringify({ off: { url: "http://127.0.0.1:9008/mcp", disabled: true } }));
    expect(store.resyncToConfig("nope")).toBe(false);
    expect(store.resyncToConfig("off")).toBe(false);
    expect(config.read().names).toEqual([]);
  });
});

describe("McpCustomStore.syncMissingToConfig", () => {
  it("restores only the blocks another config.toml writer dropped", () => {
    store.saveJson(JSON.stringify({ a: { url: "http://127.0.0.1:9009/mcp" } }));
    store.saveJson(JSON.stringify({ b: { url: "http://127.0.0.1:9010/mcp" } }));
    store.saveJson(JSON.stringify({ off: { url: "http://127.0.0.1:9011/mcp", disabled: true } }));
    // Simulate a whole-file rewrite by the model/security sync that lost b's block.
    config.removeServer("b");
    expect(config.read().names).toEqual(["a"]);
    expect(store.syncMissingToConfig()).toEqual({ synced: ["b"], errors: [] });
    expect(config.read().names.sort()).toEqual(["a", "b"]);
  });

  it("reports invalid stored entries instead of throwing", () => {
    fs.writeFileSync(store.file, JSON.stringify({ mcpServers: { good: { url: "http://127.0.0.1:9012/mcp" } } }));
    fs.writeFileSync(config.file, "");
    store.primeBaseline();
    const res = store.syncMissingToConfig();
    expect(res.synced).toEqual(["good"]);
    expect(res.errors).toEqual([]);
    expect(config.read().names).toEqual(["good"]);
  });
});

describe("watchMcpCustomStore", () => {
  it("invokes onSynced after an external edit", async () => {
    const seen: McpExternalEditResult[] = [];
    const silent = { info: () => {}, warn: () => {}, error: () => {} };
    let resolve!: () => void;
    const done = new Promise<void>((r) => (resolve = r));
    const watcher = watchMcpCustomStore({
      store,
      log: silent,
      debounceMs: 20,
      onSynced: async (r) => {
        seen.push(r);
        resolve();
      },
    });
    try {
      writeDoc({ serviceone: { url: "http://127.0.0.1:9000/mcp" } });
      await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 5000))]);
      expect(seen[0]?.synced).toEqual(["serviceone"]);
    } finally {
      watcher.dispose();
    }
  });
});
