import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import * as tar from "tar";

import { downloadRepoTree, materializeRepo, RemotePluginError } from "../src/main/plugin-remote";

/**
 * GitHub 在被墙的网络里一个入口都不通时，下载只能靠「只读镜像」把仓库拼回目录。
 * 这些用例用一个假 fetch 把各条通道的行为固定下来：哪家返回什么、谁先失败、
 * 缺一个文件时该怎么办。
 */

const roots: string[] = [];
function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-dl-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const ok = (body: string): Response => new Response(body, { status: 200 });
const status = (code: number): Response => new Response("", { status: code });

interface FakeNet {
  /** 每个 host 上出现过的 path，用来断言"只发了该发的请求"。 */
  seen: string[];
  fetch: typeof fetch;
}

/**
 * @param routes host → (pathname) => Response | null（null = 连接失败）
 */
function fakeNet(routes: Record<string, (p: string) => Response | null | Promise<Response | null>>): FakeNet {
  const seen: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    seen.push(`${url.host}${url.pathname}`);
    const handler = routes[url.host];
    if (handler === undefined) throw new TypeError("fetch failed");
    const res = await handler(url.pathname);
    if (res === null) throw new TypeError("fetch failed");
    return res;
  }) as typeof fetch;
  return { seen, fetch: impl };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 造一个真 tar.gz，给「归档通道胜出」那条用例用。 */
async function makeTarGz(files: Record<string, string>): Promise<Buffer> {
  const dir = tmp();
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  const chunks: Buffer[] = [];
  const stream = tar.create({ gzip: true, cwd: dir, portable: true }, ["."]);
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

const UNGH_TREE = JSON.stringify({
  files: [
    { path: "main.py", size: 120 },
    { path: "metadata.yaml", size: 60 },
    { path: "requirements.txt", size: 20 },
    { path: "tests/test_main.py", size: 40 },
    { path: "__pycache__/main.cpython-313.pyc", size: 4000 },
    { path: "vendor.zip", size: 9_000_000 },
    { path: "../escape.py", size: 10 },
  ],
});

function healthyRoutes(overrides: Record<string, (p: string) => Response | null> = {}) {
  return {
    "ungh.cc": () => ok(UNGH_TREE),
    "raw.githack.com": (p: string) => ok(`content:${p}`),
    ...overrides,
  };
}

describe("downloadRepoTree", () => {
  it("lays out the repo from the readonly mirrors and skips junk", async () => {
    const dest = tmp();
    const net = fakeNet(healthyRoutes());
    const res = await downloadRepoTree({ owner: "o", repo: "r", ref: "main" }, dest, net.fetch);

    expect(res.via).toBe("tree:main");
    expect(res.files).toBe(4);
    const written = ["main.py", "metadata.yaml", "requirements.txt", "tests/test_main.py"];
    for (const rel of written) {
      expect(fs.readFileSync(path.join(dest, rel), "utf8")).toBe(`content:/o/r/main/${rel}`);
    }
    // vendor 目录、二进制后缀、越界路径一个都不该落盘
    expect(fs.existsSync(path.join(dest, "__pycache__"))).toBe(false);
    expect(fs.existsSync(path.join(dest, "vendor.zip"))).toBe(false);
    expect(fs.existsSync(path.join(dest, "..", "escape.py"))).toBe(false);
  });

  it("falls back to the jsDelivr index when ungh is down, and to the next CDN per file", async () => {
    const dest = tmp();
    const net = fakeNet({
      "ungh.cc": () => null,
      "data.jsdelivr.com": () =>
        ok(
          JSON.stringify({
            files: [
              { type: "file", name: "main.py", size: 10 },
              { type: "directory", name: "skills", files: [{ type: "file", name: "a.md", size: 5 }] },
            ],
          }),
        ),
      // githack 挂了，jsDelivr 顶上
      "raw.githack.com": () => null,
      "cdn.jsdelivr.net": (p: string) => ok(`jsd:${p}`),
    });
    const res = await downloadRepoTree({ owner: "o", repo: "r", ref: "main" }, dest, net.fetch);

    expect(res.files).toBe(2);
    expect(fs.readFileSync(path.join(dest, "main.py"), "utf8")).toBe("jsd:/gh/o/r@main/main.py");
    expect(fs.readFileSync(path.join(dest, "skills", "a.md"), "utf8")).toBe("jsd:/gh/o/r@main/skills/a.md");
  });

  it("resolves the default branch on its own when the ref is HEAD", async () => {
    const dest = tmp();
    const net = fakeNet({
      ...healthyRoutes(),
      "ungh.cc": (p: string) =>
        p.startsWith("/repos/o/r/files/") ? ok(JSON.stringify({ files: [{ path: "main.py", size: 1 }] })) : ok(
          JSON.stringify({ repo: { name: "r", defaultBranch: "trunk" } }),
        ),
    });
    const res = await downloadRepoTree({ owner: "o", repo: "r" }, dest, net.fetch);
    expect(res.via).toBe("tree:trunk");
  });

  it("refuses to hand back a half-downloaded repo", async () => {
    const dest = tmp();
    const net = fakeNet(
      healthyRoutes({
        "raw.githack.com": (p: string) => (p.endsWith("metadata.yaml") ? status(500) : ok("x")),
        "cdn.jsdelivr.net": () => status(404),
        "fastly.jsdelivr.net": () => null,
        "testingcf.jsdelivr.net": () => null,
      }),
    );
    await expect(downloadRepoTree({ owner: "o", repo: "r", ref: "main" }, dest, net.fetch)).rejects.toThrow(
      /1\/4 个文件下载失败.*metadata\.yaml/,
    );
  });

  it("reports both index channels when neither can list the tree", async () => {
    const dest = tmp();
    const net = fakeNet({});
    await expect(downloadRepoTree({ owner: "o", repo: "r", ref: "main" }, dest, net.fetch)).rejects.toThrow(
      /取不到文件树（main: ungh\.cc: .*；jsdelivr: /,
    );
  });
});

describe("materializeRepo", () => {
  const archiveHosts = ["ghfast.top", "codeload.github.com", "gh-proxy.com"];

  it("uses the readonly mirrors when every archive mirror is blocked", async () => {
    const staging = tmp();
    const net = fakeNet(healthyRoutes());
    const got = await materializeRepo({ owner: "o", repo: "r", ref: "main" }, staging, net.fetch);

    expect(got.via).toBe("tree");
    expect(fs.existsSync(path.join(got.dir, "main.py"))).toBe(true);
    // 归档那三家的请求应该只在输掉前发出过，且不会留下半截目录
    expect(fs.existsSync(path.join(staging, "repo-archive"))).toBe(false);
  });

  it("takes the archive when codeload answers, without touching the mirrors", async () => {
    const staging = tmp();
    const archive = await makeTarGz({ "main.py": "print(1)\n", "metadata.yaml": "name: x\n" });
    const net = fakeNet({
      "codeload.github.com": () => new Response(Uint8Array.from(archive), { status: 200 }),
      // 让只读通道慢一步，模拟真实网络里「离线镜像要逐个取文件」的代价
      "ungh.cc": async () => {
        await sleep(30);
        return ok(UNGH_TREE);
      },
      "raw.githack.com": (p: string) => ok(`content:${p}`),
    });
    const got = await materializeRepo({ owner: "o", repo: "r", ref: "main" }, staging, net.fetch);

    expect(got.via).toBe("archive");
    expect(fs.readFileSync(path.join(got.dir, "main.py"), "utf8")).toBe("print(1)\n");
    expect(net.seen.some((u) => u.startsWith("raw.githack.com"))).toBe(false);
    expect(fs.existsSync(path.join(staging, "repo-tree"))).toBe(false);
  });

  it("reports every channel when both routes fail", async () => {
    const staging = tmp();
    const net = fakeNet({
      "ungh.cc": () => null,
      "data.jsdelivr.com": () => null,
      "raw.githack.com": () => null,
    });
    const err = await materializeRepo({ owner: "o", repo: "r", ref: "main" }, staging, net.fetch).catch((e) => e);
    expect(err).toBeInstanceOf(RemotePluginError);
    expect((err as RemotePluginError).kind).toBe("download");
    for (const host of archiveHosts) expect((err as RemotePluginError).message).toContain(host);
    expect((err as RemotePluginError).message).toContain("ungh.cc");
  });
});
