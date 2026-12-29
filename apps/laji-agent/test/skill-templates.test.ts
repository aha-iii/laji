// Guard for the shipped skill templates (`templates/skill-packs/`).
//
// These are documentation-adjacent artefacts: nothing in the product loads them, so a typo
// would stay invisible until a user unpacked the downloaded zip, uploaded the pack, and watched
// it silently fail to appear in the hub. Everything below goes through the real validator —
// never a copy of the rules — because a re-implementation would drift from `skill-format.ts`.
//
// Skips cleanly when the templates are absent (e.g. a packaged build without `docs/`).

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import { parseSkill, validateSkill } from "../src/shared/skill-format";
import {
  listSkillTemplateNames,
  skillTemplatesRoot,
  zipSkillTemplates,
} from "../src/main/skill-templates";

// vitest runs with the app dir as cwd; a bare `__dirname` would not exist under its ESM loader.
const REPO = path.resolve(process.cwd(), "../..");
const TEMPLATES = path.join(REPO, "templates/skill-packs");
const hasTemplates = fs.existsSync(TEMPLATES);

/**
 * Delete a temp dir from a detached process: a recursive `rmSync` inside TEMP can stall for
 * seconds (AV drivers) and trip vitest's timeout. Copying is fine; only deletion must leave
 * the loop.
 */
function cleanupDirLater(dir: string): void {
  const script = `try { require("node:fs").rmSync(${JSON.stringify(dir)}, { recursive: true, force: true }); } catch {}`;
  try {
    spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" }).unref();
  } catch {
    /* best effort */
  }
}

function filesUnder(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const next = rel === "" ? entry.name : `${rel}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesUnder(path.join(dir, entry.name), next));
    else out.push(next);
  }
  return out;
}

/** Minimal store-mode zip reader: central directory → 名字 → 数据 + CRC 自洽校验。 */
function readZip(buf: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = buf.readUInt16LE(eocd + 8);
  let ptr = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(ptr)).toBe(0x02014b50);
    expect(buf.readUInt16LE(ptr + 8) & 0x0800).toBe(0x0800); // UTF-8 名字标志
    expect(buf.readUInt16LE(ptr + 10)).toBe(0); // method: store
    const nameLen = buf.readUInt16LE(ptr + 28);
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
    const localOffset = buf.readUInt32LE(ptr + 42);
    expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50);
    const dataStart = localOffset + 30 + buf.readUInt16LE(localOffset + 26);
    const size = buf.readUInt32LE(ptr + 24);
    const data = buf.subarray(dataStart, dataStart + size);
    let c = 0xffffffff;
    for (const byte of data) c = CRC[(c ^ byte) & 0xff]! ^ (c >>> 8);
    expect((c ^ 0xffffffff) >>> 0).toBe(buf.readUInt32LE(ptr + 16));
    entries.set(name, Buffer.from(data));
    ptr += 46 + nameLen;
  }
  return entries;
}

const CRC = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC[n] = c >>> 0;
}

describe.skipIf(!hasTemplates)("skill templates", () => {
  const names = hasTemplates ? listSkillTemplateNames(TEMPLATES) : [];

  it("resolves a template directory that holds the packs", () => {
    // 不断言具体路径：开发环境下 LAJI_DEV_REPO 指向镜像，镜像里的副本同样合法。
    const root = skillTemplatesRoot(REPO, false);
    expect(root).not.toBeNull();
    expect(listSkillTemplateNames(root)).toEqual(names);
    // 技能包靠 SKILL.md 认自己，不靠任何元数据文件。
    expect(names.length).toBeGreaterThan(0);
  });

  it("every template passes the real validator and its id matches its directory", () => {
    for (const name of names) {
      const raw = fs.readFileSync(path.join(TEMPLATES, name, "SKILL.md"), "utf8");
      // 模板上传后 name 即目录名即技能 id，不一致等于用户拿到一个改不动 id 的包。
      expect(validateSkill(raw), `${name} 的 SKILL.md 未通过校验`).toBeNull();
      expect(parseSkill(raw).front.name).toBe(name);
      expect(parseSkill(raw).front.description.length).toBeGreaterThan(0);
    }
    // 名字唯一：两个模板同 id，上传时会互相覆盖。
    expect(new Set(names).size).toBe(names.length);
  });

  it("covers the three payload layers the hub renders as sections", () => {
    const files = names.map((n) => filesUnder(path.join(TEMPLATES, n)));
    // references / assets / scripts 是详情弹框的三个分区，模板至少要各演示一次。
    expect(files.some((f) => f.some((p) => p.startsWith("references/")))).toBe(true);
    expect(files.some((f) => f.some((p) => p.startsWith("assets/")))).toBe(true);
    expect(files.some((f) => f.some((p) => p.startsWith("scripts/")))).toBe(true);
    // 上手说明随 zip 一起发出去；没有它用户只能靠上传报错反推规则。
    expect(fs.existsSync(path.join(TEMPLATES, "怎么改.md"))).toBe(true);
  });

  it("resolves from a dev-mirror layout that has no docs/ tree", () => {
    // 真实镜像布局：`<mirror>/apps/laji-agent` 与 `<mirror>/templates` 同级。模板一旦放回
    // `docs/` 下，镜像里就找不到（镜像没有 docs 树），按钮会报「未找到模板」。
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "laji-mirror-"));
    const mirror = path.join(root, "laji-dev");
    const appRoot = path.join(mirror, "apps", "laji-agent");
    fs.mkdirSync(appRoot, { recursive: true });
    fs.cpSync(TEMPLATES, path.join(mirror, "templates", "skill-packs"), { recursive: true });

    // `LAJI_DEV_REPO` / `NERVE_DEV_ROOT` 优先于布局推断，不摘掉就测不到镜像布局本身。
    const saved = { repo: process.env.LAJI_DEV_REPO, nerve: process.env.NERVE_DEV_ROOT };
    delete process.env.LAJI_DEV_REPO;
    delete process.env.NERVE_DEV_ROOT;
    try {
      expect(fs.existsSync(path.join(mirror, "docs"))).toBe(false);
      const resolved = skillTemplatesRoot(appRoot, false);
      expect(resolved).toBe(path.join(mirror, "templates", "skill-packs"));
      expect(listSkillTemplateNames(resolved)).toEqual(names);
    } finally {
      if (saved.repo !== undefined) process.env.LAJI_DEV_REPO = saved.repo;
      if (saved.nerve !== undefined) process.env.NERVE_DEV_ROOT = saved.nerve;
      cleanupDirLater(root);
    }
  });

  it("zips every template so the user can save it anywhere and unpack it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-skill-tpl-"));
    const zipPath = path.join(dir, "Laji-技能模板.zip");
    const res = zipSkillTemplates(TEMPLATES, zipPath);
    expect(res.file).toBe(zipPath);
    expect(res.packs).toEqual([...names].sort());
    expect(fs.statSync(zipPath).size).toBeGreaterThan(0);

    const entries = readZip(fs.readFileSync(zipPath));
    // 指南是第一条：解压后目录列表里它排最前。
    expect([...entries.keys()][0]).toBe("怎么改.md");
    expect(entries.get("怎么改.md")!.toString("utf8")).toContain("SKILL.md");
    expect(entries.has(`${names[0]}/SKILL.md`)).toBe(true);
    expect([...entries.keys()].some((n) => n.includes("/references/"))).toBe(true);
    expect([...entries.keys()].some((n) => n.includes("/scripts/"))).toBe(true);

    // 内容与磁盘源逐字节一致（store 模式不解压），且解出来的 SKILL.md 能过真校验器。
    const scripted = names.find((n) =>
      filesUnder(path.join(TEMPLATES, n)).some((p) => p.startsWith("scripts/")),
    )!;
    const rel = filesUnder(path.join(TEMPLATES, scripted)).find((p) => p.startsWith("scripts/"))!;
    expect(entries.get(`${scripted}/${rel}`)?.toString("utf8")).toBe(
      fs.readFileSync(path.join(TEMPLATES, scripted, ...rel.split("/")), "utf8"),
    );
    expect(validateSkill(entries.get(`${names[0]}/SKILL.md`)!.toString("utf8"))).toBeNull();
    cleanupDirLater(dir);
  });

  it("refuses to export when the source holds no template pack", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-skill-tpl-empty-"));
    expect(() => zipSkillTemplates(dir, path.join(dir, "out.zip"))).toThrow();
    cleanupDirLater(dir);
  });
});

// 解析器只是功能的一半：模板还得真的到达两个没有 `docs/` 树的安装形态。
// 专家模板当年漏了这两处接线，「下载模板」在装机版上直接报「未附带模板包」——
// 这段就是让同类问题不再静默上线。
describe.skipIf(!hasTemplates)("template delivery wiring", () => {
  const devScript = path.join(REPO, "scripts/dev-windows.ps1");
  const hasWiring = fs.existsSync(devScript);

  it.skipIf(!hasWiring)("ships the top-level templates/ tree on every platform of both apps", () => {
    for (const rel of [
      "apps/desktop/electron-builder.yml",
      "apps/laji-agent/electron-builder.yml",
    ]) {
      const yml = fs.readFileSync(path.join(REPO, rel), "utf8");
      expect(yml, `${rel} 缺 from: ../../templates`).toContain("from: ../../templates");
      // win + mac + linux：漏一个平台，那个平台的用户就少了这个按钮。
      expect(yml.match(/to: templates\b/g) ?? [], rel).toHaveLength(3);
    }
    // 合装包同样要带：win + mac + linux 各一份，否则那条发行线没有模板。
    const combined = fs.readFileSync(
      path.join(REPO, "apps/laji-agent/electron-builder.combined.yml"),
      "utf8",
    );
    expect(combined.match(/to: templates\b/g) ?? []).toHaveLength(3);
  });

  it.skipIf(!hasWiring)("syncs the templates into the dev mirror", () => {
    const ps = fs.readFileSync(devScript, "utf8");
    const packsAt = ps.search(/@\{ From = "packs"; To = "packs"(?:; Exclude = @\([^)]*\))? \}/);
    const tplAt = ps.indexOf('@{ From = "templates"; To = "templates" }');
    expect(packsAt).toBeGreaterThanOrEqual(0);
    // 顺序是承重的：`packs` 那项是 /MIR robocopy，模板项放它前面会在下一次 dev 启动时被清掉。
    expect(tplAt).toBeGreaterThan(packsAt);
    // 镜像里没有 docs/ 树，模板不能再从那里取；它必须跟源码同级同步。
    expect(ps).not.toContain("docs\\templates");
  });
});
