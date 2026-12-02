import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { materializeRemotePack, remotePackCacheDir } from "../src/main/plugin-remote";

const tmpRoots: string[] = [];
function tmpRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-pack-cache-"));
  tmpRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpRoots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const spec = {
  type: "release" as const,
  owner: "13140983173",
  repo: "laji",
  tag: "laji-pet-v1.2.6",
  asset: "laji-pet-1.2.6-win-x64.zip",
};
const entry = { id: "com.nerve.laji-pet", name: "小小桌宠", version: "1.2.6", description: "" };

function seedCache(cacheRoot: string, version: string): string {
  const dir = path.join(
    remotePackCacheDir(cacheRoot, entry.id, `${spec.tag}/${spec.asset}`),
    "pack",
  );
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "laji.plugin.toml"),
    `[plugin]\nid = "${entry.id}"\nname = "小小桌宠"\nversion = "${version}"\n`,
    "utf8",
  );
  return dir;
}

describe("remotePackCacheDir", () => {
  it("keeps the whole tag so two releases never share a directory", () => {
    // release 型缓存的键是 `<tag>/<asset>`。这两个 tag 的前 12 个字符完全相同，
    // 早先按 12 字符截断时它们会撞进同一个目录，装 1.2.6 直接复用 1.2.5 的包。
    const a = remotePackCacheDir("root", "com.nerve.laji-pet", "laji-pet-v1.2.5/laji-pet-1.2.5-win-x64.zip");
    const b = remotePackCacheDir("root", "com.nerve.laji-pet", "laji-pet-v1.2.6/laji-pet-1.2.6-win-x64.zip");
    expect(a).not.toBe(b);
    expect(a).toContain("laji-pet-v1.2.5");
    expect(b).toContain("laji-pet-v1.2.6");
  });

  it("still shortens commit refs to 12 characters", () => {
    const sha = "0123456789abcdef0123456789abcdef01234567";
    expect(remotePackCacheDir("root", "com.nerve.demo", sha)).toBe(
      path.join("root", "com.nerve.demo@0123456789ab"),
    );
  });

  it("never ends the directory name with a dot or space", () => {
    // Windows 会把结尾的「.」规范化掉，之后按原样拼出的路径 chdir 不进去。
    const dir = remotePackCacheDir("root", "com.nerve.demo", "laji-pet-v1.1.0");
    expect(dir.endsWith(".")).toBe(false);
    expect(dir.endsWith(" ")).toBe(false);
  });
});

describe("materializeRemotePack cache validation", () => {
  it("reuses a cached pack whose manifest matches the market version", async () => {
    const cacheRoot = tmpRoot();
    const packDir = seedCache(cacheRoot, "1.2.6");
    const reuse = await materializeRemotePack(entry, spec, cacheRoot, (() => {
      throw new Error("must not download: cache is valid");
    }) as unknown as typeof fetch);
    expect(reuse.dir).toBe(packDir);
  });

  it("drops a cached pack carrying another version instead of reinstalling it", async () => {
    const cacheRoot = tmpRoot();
    // 这是用户机器上的真实状态：目录键被截断成 `laji-pet-v1`，里面躺的是 1.2.5。
    const packDir = seedCache(cacheRoot, "1.2.5");
    let downloads = 0;
    const failingFetch = (() => {
      downloads += 1;
      throw new Error("network down");
    }) as unknown as typeof fetch;

    await expect(materializeRemotePack(entry, spec, cacheRoot, failingFetch)).rejects.toThrow();
    expect(downloads).toBeGreaterThan(0);
    expect(fs.existsSync(path.dirname(packDir))).toBe(false);
  });
});
