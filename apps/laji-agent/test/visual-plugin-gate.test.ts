import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PluginStore } from "../src/main/plugin-store";
import { pluginsRegistryPath } from "../src/main/laji-paths";

/**
 * The renderer only ever sees plugins the user explicitly trusted. This pins the
 * gate itself (enabled && workbenchTrusted) and the URL the renderer will import.
 */
describe("PluginStore.visualPlugins", () => {
  let root: string;
  let prevConfig: string | undefined;
  let prevData: string | undefined;

  const record = (entry: string) => ({
    installed: {
      "com.nerve.dsh-whale-pond": {
        version: "1.2.0",
        path: path.join(root, "plugins", "com.nerve.dsh-whale-pond", "1.2.0"),
        installedAt: "2026-01-01T00:00:00.000Z",
        contributions: {
          skills: [],
          mcp: [],
          rules: [],
          experts: [],
          context_layers: [],
          workbench: [{ id: "whale-pond", title: "小鲸鱼壁纸", entry }],
        },
      },
    },
    enabled: { "com.nerve.dsh-whale-pond": true },
  });

  const write = (doc: unknown) => {
    fs.mkdirSync(path.dirname(pluginsRegistryPath()), { recursive: true });
    fs.writeFileSync(pluginsRegistryPath(), JSON.stringify(doc, null, 2));
  };

  const store = () =>
    new PluginStore({ appRoot: root, packaged: false }, { list: () => [] } as never);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "laji-visual-plugin-"));
    prevConfig = process.env.LAJI_CONFIG_DIR;
    prevData = process.env.LAJI_DATA_DIR;
    delete process.env.LAJI_DATA_DIR;
    process.env.LAJI_CONFIG_DIR = root;
  });

  afterEach(() => {
    if (prevConfig === undefined) delete process.env.LAJI_CONFIG_DIR;
    else process.env.LAJI_CONFIG_DIR = prevConfig;
    if (prevData === undefined) delete process.env.LAJI_DATA_DIR;
    else process.env.LAJI_DATA_DIR = prevData;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("withholds a plugin nobody approved yet", () => {
    write(record("lib/client.js"));
    expect(store().visualPlugins()).toEqual([]);
  });

  it("returns the laji-plugin:// url once trusted", () => {
    write({ ...record("lib/client.js"), workbenchTrusted: { "com.nerve.dsh-whale-pond": true } });
    expect(store().visualPlugins()).toEqual([
      {
        id: "com.nerve.dsh-whale-pond",
        title: "小鲸鱼壁纸",
        url: "laji-plugin://com.nerve.dsh-whale-pond/lib/client.js",
        skin: null,
      },
    ]);
  });

  it("stops injecting as soon as the plugin is disabled", () => {
    write({
      ...record("lib/client.js"),
      enabled: { "com.nerve.dsh-whale-pond": false },
      workbenchTrusted: { "com.nerve.dsh-whale-pond": true },
    });
    expect(store().visualPlugins()).toEqual([]);
  });

  it("skips legacy records that only carry a workbench id", () => {
    write({ ...record(""), workbenchTrusted: { "com.nerve.dsh-whale-pond": true } });
    expect(store().visualPlugins()).toEqual([]);
  });

  it("revoking trust takes the plugin back out of the injection list", () => {
    write({ ...record("lib/client.js"), workbenchTrusted: { "com.nerve.dsh-whale-pond": true } });
    const s = store();
    expect(s.visualPlugins()).toHaveLength(1);
    s.trustWorkbench("com.nerve.dsh-whale-pond", false);
    expect(s.visualPlugins()).toEqual([]);
  });

  it("remembers the skin it was approved on, so it only loads there", () => {
    write(record("lib/client.js"));
    const s = store();
    s.trustWorkbench("com.nerve.dsh-whale-pond", true, "whale-pond");
    expect(s.visualPlugins()[0]?.skin).toBe("whale-pond");
  });

  it("drops the skin binding together with the trust", () => {
    write(record("lib/client.js"));
    const s = store();
    s.trustWorkbench("com.nerve.dsh-whale-pond", true, "whale-pond");
    s.trustWorkbench("com.nerve.dsh-whale-pond", false);
    s.trustWorkbench("com.nerve.dsh-whale-pond", true);
    expect(s.visualPlugins()[0]?.skin).toBeNull();
  });
});
