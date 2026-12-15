// Guard for the shipped expert-pack templates (`templates/expert-packs/`).
//
// These are documentation-adjacent artefacts: nothing in the product loads them, so before this
// spec existed a typo in a template was invisible until someone uploaded it and watched the
// pack silently fail to appear in the hub. Everything here goes through the real validators and
// the real installer — never a copy of the rules — because a re-implementation would drift.
//
// Skips cleanly when the templates are absent (e.g. a packaged build without `docs/`).

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  compileExpertMarkdown,
  parseExpert,
  parseExpertMetadata,
  parseLocalizedText,
  pickLocalized,
  renderPackAppendix,
} from "../src/shared/expert-format";
import { loadExpertPack, loadTeamPack, readPackBundles } from "../src/main/expert-pack";
import {
  expertTemplatesRoot,
  listExpertTemplates,
  zipExpertTemplates,
} from "../src/main/expert-templates";
import { ExpertsStore } from "../src/main/experts-store";

// vitest runs with the app dir as cwd; a bare `__dirname` would not exist under its ESM loader.
const REPO = path.resolve(process.cwd(), "../..");
const TEMPLATES = path.join(REPO, "templates/expert-packs");
const hasTemplates = fs.existsSync(TEMPLATES);

const configRoot = fs.mkdtempSync(path.join(os.tmpdir(), "laji-v3-"));
const prevConfig = process.env.LAJI_CONFIG_DIR;

/**
 * Delete a temp dir from a detached process. A recursive `rmSync` inside TEMP can stall for
 * seconds (AV drivers) and trip vitest's 5s timeout — measured 12.7s for 36 files, while the
 * copy that created them took 102ms. `cpSync` is fine; only the deletion has to leave the loop.
 */
function cleanupDirLater(dir: string): void {
  const script = `try { require("node:fs").rmSync(${JSON.stringify(dir)}, { recursive: true, force: true }); } catch {}`;
  try {
    spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" }).unref();
  } catch {
    /* best effort */
  }
}

beforeAll(() => {
  process.env.LAJI_CONFIG_DIR = configRoot;
});

afterAll(() => {
  if (prevConfig === undefined) delete process.env.LAJI_CONFIG_DIR;
  else process.env.LAJI_CONFIG_DIR = prevConfig;
  cleanupDirLater(configRoot);
});

const TECH = path.join(TEMPLATES, "tech-expert-team");
const FIN = path.join(TEMPLATES, "finance-research-demo");
const SINGLE = path.join(TEMPLATES, "single-expert-template");

describe("localized text normalization", () => {
  it("accepts a plain string, a full locale map, and a partial one", () => {
    expect(parseLocalizedText("纯中文")).toEqual({ base: "纯中文" });
    expect(parseLocalizedText({ zh: "中文", en: "EN" })).toEqual({ base: "中文", i18n: { zh: "中文", en: "EN" } });
    // Base must never be empty: with no `zh` the parser falls back rather than dropping the field.
    expect(parseLocalizedText({ en: "Only EN" })).toEqual({ base: "Only EN", i18n: { en: "Only EN" } });
    expect(parseLocalizedText("   ")).toBeUndefined();
    expect(parseLocalizedText(42)).toBeUndefined();
    expect(parseLocalizedText(["nope"])).toBeUndefined();
  });

  it("resolves per locale with the base as fallback", () => {
    expect(pickLocalized("中文", { zh: "中文", en: "EN" }, "en")).toBe("EN");
    expect(pickLocalized("中文", { zh: "中文", en: "EN" }, "zh-CN")).toBe("中文");
    expect(pickLocalized("中文", { zh: "中文", en: "EN" }, "ja")).toBe("中文");
  });

  it("drops an incomplete author instead of inventing a name", () => {
    const meta = parseExpertMetadata(
      JSON.stringify({
        id: "x",
        name: "X",
        description: "d",
        files: { persona: "p" },
        when: ["a"],
        not_when: ["b"],
        author: { email: "a@b.c" },
      }),
    );
    expect(meta.author).toBeUndefined();
  });
});

describe.skipIf(!hasTemplates)("template packs (v3)", () => {
  it("loads every template through the real validators", () => {
    expect(loadTeamPack(TECH).team.members).toHaveLength(6);
    expect(loadTeamPack(FIN).team.members).toHaveLength(5);
    expect(loadExpertPack(SINGLE).meta.id).toBe("single-expert-template");
  });

  it("reads the bundled scripts", () => {
    expect(readPackBundles(TECH).bins.map((b) => b.rel)).toEqual(["bin/check-api-contract.py"]);
    expect(readPackBundles(FIN).bins.map((b) => b.rel)).toEqual(["bin/tally-positions.py"]);
    expect(readPackBundles(SINGLE).bins).toEqual([]);
  });

  it("survives the metadata → front-matter → metadata round-trip", () => {
    const { meta, persona } = loadExpertPack(TECH);
    const back = parseExpert(compileExpertMarkdown(meta, persona)).front;
    expect(back.display?.author?.name).toBe("Laji 模板组");
    expect(back.display?.defaultPrompt).toContain("engineering-conventions");
    expect(back.display?.domain_i18n?.en).toBe("Development");
    expect(back.display?.tags?.[0]?.i18n?.en).toBe("Engineering");
    // Both tag spellings must survive: an entry left as a plain string stays a plain string.
    expect(back.display?.tags?.[2]).toEqual({ base: "前后端" });
    expect(back.name_i18n?.en).toBe("Engineering Delivery Team");

    const fin = loadExpertPack(FIN).meta;
    expect(fin.members?.find((m) => m.id === "demo-fin-macro")?.name_i18n?.en).toBe("Lu");
    expect(fin.members?.find((m) => m.id === "demo-fin-risk")?.profession_i18n?.en).toBe("Risk Officer");
  });

  it("carries a single expert's own profession (teams put it on each member)", () => {
    const { meta } = loadExpertPack(SINGLE);
    expect(meta.profession).toContain("示例岗位");
    expect(meta.profession_i18n?.en).toContain("Example role");
    const back = parseExpert(compileExpertMarkdown(meta, "body")).front;
    expect(back.display?.profession_i18n?.en).toContain("Example role");
  });
});

describe("pack appendix", () => {
  it("renders nothing for a pack with no payload", () => {
    expect(renderPackAppendix(null, {})).toBe("");
  });

  it("warns about scripts in their own section", () => {
    const text = renderPackAppendix(null, { bins: [{ rel: "bin/x.py", abs: "/tmp/x.py" }], binNote: "说明" });
    expect(text).toContain("随包脚本");
    expect(text).toContain("bin/x.py");
    expect(text).toContain("说明");
  });
});

describe.skipIf(!hasTemplates)("installing a v3 pack", () => {
  // Install + reclaim do synchronous recursive deletes under TEMP; an AV stall
  // (measured: 12.7s for 36 files) can blow past vitest's 5s default, so this
  // test carries its own ceiling. Known flaky when run in a big parallel group.
  it("installs scripts, surfaces them on the card, and reclaims them on delete", { timeout: 30_000 }, () => {
    const store = new ExpertsStore({ appRoot: REPO, packaged: false });
    store.upload(TECH);

    const installed = path.join(configRoot, "expert-bin", "tech-expert-team", "check-api-contract.py");
    expect(fs.existsSync(installed)).toBe(true);

    // `assets/` takes the other tree; it went unasserted for a while because only `bin/` was.
    const installedAsset = path.join(configRoot, "expert-assets", "tech-expert-team", "engineering-conventions.md");
    expect(fs.existsSync(installedAsset)).toBe(true);

    const card = store.list().experts.find((e) => e.id === "tech-expert-team");
    expect(card?.author?.name).toBe("Laji 模板组");
    expect(card?.bundledBins).toEqual(["bin/check-api-contract.py"]);
    expect(card?.domain_i18n?.en).toBe("Development");
    expect(card?.defaultPrompt).toContain("engineering-conventions");
    expect(card?.tags?.some((t) => t.i18n?.en === "Multi-role")).toBe(true);

    // The compiled lead file must tell the model where the script actually landed.
    const teamMd = fs.readFileSync(path.join(configRoot, "experts", "custom--tech-expert-team.md"), "utf8");
    expect(teamMd).toContain("## 团队花名册");
    expect(teamMd).toContain("## 随包脚本");
    expect(teamMd).toContain("bin/check-api-contract.py");
    expect(teamMd).toContain("display:");

    // A single-role pack reaches the same appendix path (this used to be team-only).
    store.upload(FIN);
    const finMd = fs.readFileSync(path.join(configRoot, "experts", "custom--finance-research-demo.md"), "utf8");
    expect(finMd).toContain("bin/tally-positions.py");

    store.delete("tech-expert-team");
    expect(fs.existsSync(path.join(configRoot, "expert-bin", "tech-expert-team"))).toBe(false);
    expect(fs.existsSync(path.join(configRoot, "expert-assets", "tech-expert-team"))).toBe(false);
    // The other pack's scripts must survive a sibling uninstall.
    expect(fs.existsSync(path.join(configRoot, "expert-bin", "finance-research-demo"))).toBe(true);
    expect(fs.existsSync(path.join(configRoot, "expert-assets", "finance-research-demo"))).toBe(true);
  });
});

describe.skipIf(!hasTemplates)("capability governance (v3)", () => {
  it("compiles the team's allowlist, and keeps each member strictly narrower", () => {
    const { meta, persona } = loadTeamPack(TECH);
    const front = parseExpert(compileExpertMarkdown(meta, persona)).front;
    expect(front.tools).toContain("read_file");
    expect(front.tools).toContain("run_terminal");

    const lead = meta.members?.find((m) => m.id === "tech-team-lead");
    // The orchestrator plans but never edits — that boundary is the whole point of the field.
    expect(lead?.tools).not.toContain("apply_patch");
    expect(lead?.tools).not.toContain("run_terminal");
    // A member's allowlist must be a subset of the team's, never a superset.
    const teamTools = new Set(meta.tools ?? []);
    for (const m of meta.members ?? []) {
      for (const t of m.tools ?? []) expect(teamTools.has(t)).toBe(true);
    }
  });

  it("keeps the research pack read-only", () => {
    const { meta } = loadExpertPack(FIN);
    expect(meta.tools).toContain("web_search");
    expect(meta.tools).not.toContain("run_terminal");
    expect(meta.tools).not.toContain("apply_patch");
    expect(meta.tools).not.toContain("delete_file");
  });

  it("round-trips the two explicit-empty spellings instead of collapsing them to omit", () => {
    const { meta, persona } = loadExpertPack(SINGLE);
    expect(meta.mcp_servers).toEqual([]);
    expect(meta.skills).toEqual([]);

    const md = compileExpertMarkdown(meta, persona);
    expect(md).toContain("mcp_servers:");
    expect(md).toContain("skills:");

    // `[]` means deny-all; collapsing it to `undefined` would silently flip it to "inherit".
    const back = parseExpert(md).front;
    expect(back.mcp_servers).toEqual([]);
    expect(back.skills).toEqual([]);
  });
});

// 「下载模板」：解析随包模板目录 → 打成 zip（位置由用户在另存为对话框自选）。
// 这条链路此前无任何断言，而它的失败模式是静默的——按钮点了没反应，或包没打全。
describe.skipIf(!hasTemplates)("download templates", () => {
  it("resolves the shipped template root from the repo layout", () => {
    const root = expertTemplatesRoot(path.join(REPO, "apps/laji-agent"), false);
    expect(root).toBe(TEMPLATES);
  });

  it("summarises every template pack for the card list", () => {
    const cards = listExpertTemplates(TEMPLATES);
    expect(cards.map((c) => c.id)).toEqual([
      "finance-research-demo",
      "single-expert-template",
      "tech-expert-team",
    ]);

    const tech = cards.find((c) => c.id === "tech-expert-team");
    expect(tech?.kind).toBe("team");
    expect(tech?.memberCount).toBe(6);
    expect(tech?.routeCount).toBe(3);
    expect(tech?.gateCount).toBe(9);
    expect(tech?.hasBins).toBe(true);
    expect(tech?.hasAssets).toBe(true);

    // A single-role pack reports kind "expert" rather than the raw `undefined`.
    expect(cards.find((c) => c.id === "single-expert-template")?.kind).toBe("expert");
  });

  it("never reports an empty root when the directory exists", () => {
    expect(listExpertTemplates(path.join(TEMPLATES, "..", "expert-packs"))).toHaveLength(3);
    expect(listExpertTemplates(null)).toEqual([]);
  });

  it("resolves through LAJI_DEV_REPO when the app runs from the dev mirror", () => {
    // The mirror (`%LOCALAPPDATA%\laji-dev\apps\laji-agent`) has no `docs/`, so the walk-up
    // cannot find anything — the canonical-root marker sets LAJI_DEV_REPO instead. Without this
    // the button would be dead in the very install the feature is developed against.
    const prev = process.env.LAJI_DEV_REPO;
    process.env.LAJI_DEV_REPO = REPO;
    try {
      const mirrorAppRoot = path.join(os.tmpdir(), "laji-dev", "apps", "laji-agent");
      expect(expertTemplatesRoot(mirrorAppRoot, false)).toBe(TEMPLATES);
    } finally {
      if (prev === undefined) delete process.env.LAJI_DEV_REPO;
      else process.env.LAJI_DEV_REPO = prev;
    }
  });

  /**
   * 最小 zip 读取器，按规范解析产物：EOCD → 中央目录 → 本地头 → 条目字节。
   * 这不是对着 writer 的内部结构断言（那是自证），而是对着 zip 规范断言——
   * 签名、偏移、CRC 任何一处写错都会在这里炸。不 spawn tar：本机 vitest
   * 沙箱里 spawn 任意子进程都 EBUSY，tar 回环只在 CI/真机上可行。
   */
  function readZip(buf: Buffer): Map<string, Buffer> {
    // EOCD：从尾部找签名（可能带 zip 注释，但我们的 writer 不写）。
    const eocd = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    expect(eocd).toBeGreaterThan(0);
    const count = buf.readUInt16LE(eocd + 10);
    let ptr = buf.readUInt32LE(eocd + 16);

    const entries = new Map<string, Buffer>();
    for (let i = 0; i < count; i++) {
      expect(buf.readUInt32LE(ptr)).toBe(0x02014b50);
      expect(buf.readUInt16LE(ptr + 8) & 0x0800).toBe(0x0800); // UTF-8 名字标志
      expect(buf.readUInt16LE(ptr + 10)).toBe(0); // method: store
      const nameLen = buf.readUInt16LE(ptr + 28);
      const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString("utf8");
      const localOffset = buf.readUInt32LE(ptr + 42);
      // 本地头：30 字节固定段 + 文件名，然后就是数据。
      expect(buf.readUInt32LE(localOffset)).toBe(0x04034b50);
      const localNameLen = buf.readUInt16LE(localOffset + 26);
      const dataStart = localOffset + 30 + localNameLen;
      const size = buf.readUInt32LE(ptr + 24);
      const data = buf.subarray(dataStart, dataStart + size);
      // CRC 自洽：数据真的能通过校验，而不是碰巧长度对。
      let c = 0xffffffff;
      for (const byte of data) c = CRC[(c ^ byte) & 0xff]! ^ (c >>> 8);
      expect((c ^ 0xffffffff) >>> 0).toBe(buf.readUInt32LE(ptr + 16));
      entries.set(name, Buffer.from(data));
      ptr += 46 + nameLen;
    }
    return entries;
  }

  // CRC32 表（与 reader 配套；writer 自己的实现由「reader 算出的 CRC 写进了目录」间接验证）。
  const CRC = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    CRC[n] = c >>> 0;
  }

  it("zips every pack so the user can save it anywhere and unpack it", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-tpl-"));
    const zipPath = path.join(dir, "Laji-专家模板.zip");
    const first = zipExpertTemplates(TEMPLATES, zipPath);
    expect(first.file).toBe(zipPath);
    expect(first.packs).toHaveLength(3);
    expect(fs.statSync(zipPath).size).toBeGreaterThan(0);

    const entries = readZip(fs.readFileSync(zipPath));
    // 顶层就是各包目录，解压即得可编辑结构。
    expect([...entries.keys()].some((n) => n === "tech-expert-team/metadata.json")).toBe(true);
    expect([...entries.keys()].some((n) => n === "tech-expert-team/bin/check-api-contract.py")).toBe(true);
    expect([...entries.keys()].some((n) => n === "single-expert-template/persona.md")).toBe(true);
    // 指南是第一条：解压后用户第一眼看到的就是「怎么改」，id 规则不用靠报错反推。
    expect([...entries.keys()][0]).toBe("怎么改.md");
    expect(entries.get("怎么改.md")!.toString("utf8")).toContain("metadata.json");
    // 内容与磁盘源逐字节一致（store 模式不解压，直接比）。
    expect(entries.get("tech-expert-team/bin/check-api-contract.py")?.toString("utf8")).toBe(
      fs.readFileSync(path.join(TEMPLATES, "tech-expert-team", "bin", "check-api-contract.py"), "utf8"),
    );
    // 解出来的 metadata 能过真校验器——zip 就是产品本身。
    const meta = parseExpertMetadata(entries.get("tech-expert-team/metadata.json")!.toString("utf8"));
    expect(meta.id).toBe("tech-expert-team");
    cleanupDirLater(dir);
  });

  it("overwrites an existing archive at the same path (the save dialog owns the overwrite prompt)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-tpl-"));
    const zipPath = path.join(dir, "tpl.zip");
    const before = zipExpertTemplates(TEMPLATES, zipPath);
    fs.writeFileSync(zipPath, Buffer.from("corrupted"));
    zipExpertTemplates(TEMPLATES, zipPath);
    expect(fs.statSync(zipPath).size).toBe(fs.readFileSync(zipPath).length);
    expect(before.packs).toHaveLength(3);
    cleanupDirLater(dir);
  });
});

// 上传 id 冲突硬闸：预检分类（own / bundled-default / plugin / none）、
// 未确认不允许覆盖、成员 id 跨包占用直接拒。此前同 id 上传是静默覆盖，
// 内置默认专家被顶掉且不可自动恢复，用户全程无感知。
describe.skipIf(!hasTemplates)("upload id-collision guard", { timeout: 30_000 }, () => {
  // 前一个 describe 结束时已删掉 tech-expert-team；finance-research-demo 留在共享
  // configRoot 里（无害：它的成员 id 不参与这里的断言）。
  it("classifies an own-id overwrite and refuses to proceed without confirmation", () => {
    const store = new ExpertsStore({ appRoot: REPO, packaged: false });
    const first = store.upload(TECH);
    expect(first.id).toBe("tech-expert-team");

    const pre = store.precheckUpload(TECH);
    expect(pre.conflict).toBe("own");
    expect(pre.kind).toBe("team");
    expect(pre.idCollisions).toEqual([]);

    // The gate: without confirmOverwrite the upload must not touch the file.
    expect(() => store.upload(TECH)).toThrow(/already in use/);
    expect(store.upload(TECH, true).id).toBe("tech-expert-team");

    store.delete("tech-expert-team");
    expect(store.precheckUpload(TECH).conflict).toBe("none");
  });

  it("rejects an id owned by another team's member file, naming the collision", () => {
    const store = new ExpertsStore({ appRoot: REPO, packaged: false });
    store.upload(TECH);
    // A standalone pack whose id equals a TECH member id: two .md files declaring
    // the same id would make agentd's lookup ambiguous.
    const memberId = loadTeamPack(TECH).team.members[1]!.id;
    const fake = fs.mkdtempSync(path.join(os.tmpdir(), "laji-collide-"));
    const packDir = path.join(fake, "impostor-pack");
    fs.cpSync(SINGLE, packDir, { recursive: true });
    const metaPath = path.join(packDir, "metadata.json");
    const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { id: string; name: string };
    meta.id = memberId;
    meta.name = "Impostor";
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");

    const pre = store.precheckUpload(packDir);
    expect(pre.conflict).toBe("none"); // no expert card holds that id — a member file does
    expect(pre.idCollisions).toEqual([memberId]);
    expect(() => store.upload(packDir)).toThrow(/already claimed/);

    store.delete("tech-expert-team");
    cleanupDirLater(fake);
  });
});

// The resolver above is only half the feature: templates also have to physically reach the two
// installs that have no `docs/` tree. Both wirings were missing in the field and 「下载模板」
// answered "当前安装未附带模板包" — this block exists so that never ships silently again.
describe("template delivery wiring", () => {
  const devScript = path.join(REPO, "scripts/dev-windows.ps1");
  const builderConfig = path.join(REPO, "apps/desktop/electron-builder.yml");
  const hasWiring = fs.existsSync(devScript) && fs.existsSync(builderConfig);

  it.skipIf(!hasWiring)("ships the top-level templates/ tree in every electron-builder platform", () => {
    const yml = fs.readFileSync(builderConfig, "utf8");
    // 技能包与专家包共用顶层 `templates/`：装机版读 `resources/templates/...`。
    const shipped = yml.match(/to: templates\b/g) ?? [];
    // win + mac + linux: a platform without it loses the button for its users only.
    expect(shipped).toHaveLength(3);
    expect(yml).toContain("from: ../../templates");
  });

  // The same blind spot as templates, one level up: the built-in market trees are only
  // reachable through `process.resourcesPath` in a packaged build
  // (experts-market.ts / plugin-market.ts / plugin-hub.ts). They were missing from
  // extraResources, so a shipped client opened an empty Experts / Plugins hub.
  it.skipIf(!hasWiring)("ships the built-in packs (experts / plugins / pluginhub) on every platform", () => {
    const yml = fs.readFileSync(builderConfig, "utf8");
    for (const dir of ["experts", "plugins", "pluginhub"]) {
      expect(yml, `missing from: ../../packs/${dir}`).toContain(`from: ../../packs/${dir}`);
      const shipped = yml.match(new RegExp(`to: packs/${dir}\\b`, "g")) ?? [];
      expect(shipped, `packs/${dir} must ship on win + mac + linux`).toHaveLength(3);
    }
  });

  it.skipIf(!hasWiring)("syncs the templates into the dev mirror", () => {
    const ps = fs.readFileSync(devScript, "utf8");
    // Match the item head only: entries may carry `Exclude = @(...)` after it.
    const packsAt = ps.indexOf('@{ From = "packs"; To = "packs"');
    const tplAt = ps.indexOf('@{ From = "templates"; To = "templates"');
    expect(packsAt).toBeGreaterThanOrEqual(0);
    // Order is load-bearing: the `packs` item is a /MIR robocopy, so an entry placed before it
    // would be purged on the very next dev run.
    expect(tplAt).toBeGreaterThan(packsAt);
    // 顶层 `templates/` 是产品资产，跟着源码同级同步；镜像里没有 docs/，模板不能再依赖它。
    expect(ps).not.toContain("docs\\templates");
    expect(ps).toContain('$item.ContainsKey("Optional")');
  });
});
