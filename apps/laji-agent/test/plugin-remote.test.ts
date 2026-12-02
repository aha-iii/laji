import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildPackFromTree, findSkillFiles, renderManifest, RemotePluginError } from "../src/main/plugin-remote";

const roots: string[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "laji-remote-"));
  roots.push(dir);
  return dir;
}

function writeSkill(file: string, name: string, description = "does a thing"): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nSteps.\n`, "utf8");
}

afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("findSkillFiles", () => {
  it("finds skills and commands, skips vendor dirs", () => {
    const root = tmp();
    writeSkill(path.join(root, "skills", "academic-paper", "SKILL.md"), "academic-paper");
    writeSkill(path.join(root, "commands", "ars-plan", "SKILL.md"), "ars-plan");
    writeSkill(path.join(root, "node_modules", "dep", "SKILL.md"), "vendor");
    writeSkill(path.join(root, ".git", "x", "SKILL.md"), "gitdir");

    const found = findSkillFiles(root).map((f) => path.relative(root, f).replace(/\\/g, "/"));
    expect(found).toEqual(["commands/ars-plan/SKILL.md", "skills/academic-paper/SKILL.md"]);
  });
});

describe("buildPackFromTree", () => {
  it("writes a manifest and copies each skill directory whole", () => {
    const root = tmp();
    writeSkill(path.join(root, "skills", "academic-paper", "SKILL.md"), "academic-paper");
    fs.writeFileSync(path.join(root, "skills", "academic-paper", "references.md"), "refs", "utf8");
    writeSkill(path.join(root, "commands", "ars-plan", "SKILL.md"), "ars-plan");
    fs.writeFileSync(path.join(root, "package.json"), "{}", "utf8");

    const out = path.join(tmp(), "pack");
    const res = buildPackFromTree(
      root,
      { id: "dsh-academic", name: "Academic", version: "0.1.0", description: "papers" },
      out,
    );

    // Directory order: `commands/` sorts before `skills/`.
    expect(res.skills).toEqual(["ars-plan", "academic-paper"]);
    // Sidecar files travel with the skill — the body references them.
    expect(fs.existsSync(path.join(out, "skills", "academic-paper", "references.md"))).toBe(true);
    // Another ecosystem's runtime files are not copied.
    expect(fs.existsSync(path.join(out, "package.json"))).toBe(false);

    const manifest = fs.readFileSync(path.join(out, "laji.plugin.toml"), "utf8");
    expect(manifest).toContain('id = "dsh-academic"');
    expect(manifest).toContain('path = "skills/academic-paper/SKILL.md"');
    expect(manifest).toContain('path = "skills/ars-plan/SKILL.md"');
  });

  it("skips SKILL.md files that break the format instead of failing the whole pack", () => {
    const root = tmp();
    writeSkill(path.join(root, "skills", "good", "SKILL.md"), "good");
    fs.mkdirSync(path.join(root, "skills", "bad"), { recursive: true });
    fs.writeFileSync(path.join(root, "skills", "bad", "SKILL.md"), "no front matter at all", "utf8");

    const out = path.join(tmp(), "pack");
    const res = buildPackFromTree(root, { id: "x", name: "X", version: "1", description: "" }, out);
    expect(res.skills).toEqual(["good"]);
    expect(res.skipped).toHaveLength(1);
    expect(res.skipped[0]?.reason).toContain("front matter");
  });

  it("refuses a repo with no runnable skill", () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, "main.py"), "print(1)", "utf8");
    expect(() =>
      buildPackFromTree(root, { id: "astrbot-plugin-x", name: "X", version: "1", description: "" }, path.join(tmp(), "pack")),
    ).toThrow(RemotePluginError);
  });

  it("converts a theme plugin into a skin pack instead of refusing it", () => {
    const root = tmp();
    // The real shape: a DSH npm package (so `isDshRuntimeRepo` matches) whose
    // only payload is a table of CSS variables.
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "dsh-angelina-themes", main: "lib/index.js", dsh: { client: { platform: "web" } } }),
      "utf8",
    );
    fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "src", "themes.json"),
      JSON.stringify({
        "angelina-dark": {
          colorScheme: "dark",
          tokens: {
            "--dsw-alias-bg-base": "#16151a",
            "--dsw-alias-bg-layer-1": "#1d1b21",
            "--dsw-alias-bg-layer-2": "#26232b",
            "--dsw-alias-border-l2": "rgba(255,255,255,0.12)",
            "--dsw-alias-label-primary": "#f2eff5",
            "--dsw-alias-label-secondary": "#a79fae",
            "--dsw-alias-brand-primary": "#e8685f",
            "--dsw-alias-state-error-primary": "#f2655d",
          },
        },
      }),
      "utf8",
    );

    const out = path.join(tmp(), "pack");
    const res = buildPackFromTree(
      root,
      { id: "hub.dsh-angelina-themes", name: "angelina-themes", version: "0.1.0", description: "glass themes" },
      out,
    );

    expect(res.skills).toEqual([]);
    expect(res.skins).toEqual(["hub-dsh-angelina-themes"]);
    const skin = JSON.parse(fs.readFileSync(path.join(out, "skin", "skin.json"), "utf8")) as {
      id: string;
      theme?: string;
    };
    expect(skin.id).toBe("hub-dsh-angelina-themes");
    expect(skin.theme).toBe("dark");
    const css = fs.readFileSync(path.join(out, "skin", "skin.css"), "utf8");
    expect(css).toContain(':root[data-workbench-skin="hub-dsh-angelina-themes"]');
    expect(css).toContain("--nd-bg: #16151a;");
    // The pack is a skin, not a skill: no skills/ directory may be advertised.
    expect(fs.readFileSync(path.join(out, "laji.plugin.toml"), "utf8")).not.toContain("[contributions.skills]");
  });

  it("names the runtime when a DSH plugin carries neither skills nor a theme", () => {
    const root = tmp();
    fs.writeFileSync(
      path.join(root, "package.json"),
      JSON.stringify({ name: "dsh-win-notify", main: "lib/index.js", dsh: { client: {} } }),
      "utf8",
    );
    fs.mkdirSync(path.join(root, "lib"), { recursive: true });
    fs.writeFileSync(path.join(root, "lib", "index.js"), "export default {};", "utf8");

    try {
      buildPackFromTree(root, { id: "hub.dsh-win-notify", name: "notify", version: "1", description: "" }, path.join(tmp(), "p"));
      expect.unreachable("should have refused");
    } catch (e) {
      expect(e).toBeInstanceOf(RemotePluginError);
      expect((e as RemotePluginError).kind).toBe("dsh-runtime");
      // The message has to explain *why*, not just report "no SKILL.md".
      expect((e as Error).message).toContain("DeepSeek Harness");
    }
  });

  it("labels AstrBot repos as another runtime", () => {
    const root = tmp();
    fs.writeFileSync(path.join(root, "main.py"), "print(1)", "utf8");
    fs.writeFileSync(path.join(root, "metadata.yaml"), "name: x\n", "utf8");
    try {
      buildPackFromTree(root, { id: "hub.astrbot-x", name: "X", version: "1", description: "" }, path.join(tmp(), "p"));
      expect.unreachable("should have refused");
    } catch (e) {
      expect((e as RemotePluginError).kind).toBe("bot-runtime");
    }
  });
});

describe("renderManifest", () => {
  it("escapes quotes and newlines instead of mangling them", () => {
    // The regex parser forced quotes/newlines to be stripped; now both ends use a
    // real TOML reader, so the value survives verbatim.
    const text = renderManifest(
      { id: "a.b", name: 'He said "hi"', version: "1.0.0", description: "line1\nline2" },
      ["s1"],
    );
    expect(text).toContain('name = "He said \\"hi\\""');
    expect(text).toContain('description = "line1\\nline2"');
    expect(text).toContain('path = "skills/s1/SKILL.md"');
  });
});
