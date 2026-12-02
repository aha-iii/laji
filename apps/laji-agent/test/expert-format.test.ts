import * as fs from "node:fs";
import * as path from "node:path";

import { describe, expect, it } from "vitest";

import {
  compileExpertMarkdown,
  EXPERT_METADATA_FILE,
  parseExpert,
  parseExpertMetadata,
  resolveTeamSpec,
  splitFrontMatter,
  validateExpertMetadata,
} from "../src/shared/expert-format";

function repoExpertsRoot(): string {
  return path.join(__dirname, "..", "..", "..", "packs", "experts");
}

describe("expert-format", () => {
  it("parses front matter and body", () => {
    const raw = `---
id: coach
name: Coach
description: Short answers
---

Be concise.`;
    const { front, body } = splitFrontMatter(raw);
    expect(front).toContain("id: coach");
    expect(body.trim()).toBe("Be concise.");
    const parsed = parseExpert(raw);
    expect(parsed.front.id).toBe("coach");
    expect(parsed.front.name).toBe("Coach");
    expect(parsed.front.description).toBe("Short answers");
    expect(parsed.body).toBe("Be concise.");
  });

  it("requires id in front matter", () => {
    expect(() => parseExpert("# no front matter")).toThrow(/id:/);
  });

  it("parses metadata.json shape", () => {
    const meta = parseExpertMetadata(
      JSON.stringify({
        id: "software-developer",
        name: "软件开发专家",
        description: "全栈协作",
        version: "1.0.0",
        files: { persona: "persona.md" },
        when: ["改仓库内代码"],
        not_when: ["查天气"],
      }),
    );
    expect(meta.id).toBe("software-developer");
    expect(meta.files.persona).toBe("persona.md");
    expect(validateExpertMetadata(meta, "# Persona\n\nHello.")).toBeNull();
  });

  it("compiles metadata + persona to installed markdown", () => {
    const md = compileExpertMarkdown(
      {
        id: "coach",
        name: "Coach",
        description: "Short",
        files: { persona: "persona.md" },
        preset: "read-only-probe",
        when: ["Review tasks"],
        not_when: ["Off-repo chat"],
      },
      "Be concise.",
    );
    expect(md).toContain("id: coach");
    expect(md).toContain("when:");
    expect(md).toContain("not_when:");
    expect(md).toContain("preset: read-only-probe");
    expect(md).not.toContain("kind:");
    expect(parseExpert(md).body).toBe("Be concise.");
  });

  it("bundled packs/experts metadata validates", () => {
    const root = repoExpertsRoot();
    if (!fs.existsSync(root)) return;
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      if (!fs.statSync(dir).isDirectory()) continue;
      const metaPath = path.join(dir, EXPERT_METADATA_FILE);
      if (!fs.existsSync(metaPath)) continue;
      const meta = parseExpertMetadata(fs.readFileSync(metaPath, "utf8"));
      const personaPath = path.join(dir, meta.files.persona);
      const personaBody = splitFrontMatter(fs.readFileSync(personaPath, "utf8")).body;
      expect(validateExpertMetadata(meta, personaBody), name).toBeNull();
    }
  });
});

/** Minimal valid team pack; override one field per case. */
function teamMeta(overrides: Record<string, unknown> = {}) {
  return parseExpertMetadata(
    JSON.stringify({
      id: "demo-team",
      name: "示例团",
      description: "demo",
      kind: "team",
      files: { persona: "members/lead/persona.md" },
      lead: "lead",
      members: [
        { id: "lead", name: "甲", profession: "主理人", role: "lead" },
        { id: "worker", name: "乙", profession: "工程师" },
      ],
      routes: [{ id: "quick", when: "小事", flow: ["worker"] }],
      when: ["需要多人协作"],
      not_when: ["单点问答"],
      ...overrides,
    }),
  );
}

describe("expert-format · teams", () => {
  it("accepts a well-formed team pack", () => {
    expect(validateExpertMetadata(teamMeta(), "# Lead")).toBeNull();
  });

  it("rejects a lead that is not in members", () => {
    expect(validateExpertMetadata(teamMeta({ lead: "ghost" }), "# Lead")).toMatch(/lead `ghost` is not in members/);
  });

  it("rejects duplicate member ids", () => {
    const meta = teamMeta({
      members: [
        { id: "lead", name: "甲", profession: "主理人", role: "lead" },
        { id: "lead", name: "乙", profession: "工程师" },
      ],
    });
    expect(validateExpertMetadata(meta, "# Lead")).toMatch(/duplicated/);
  });

  it("rejects a route step that names no member", () => {
    const meta = teamMeta({ routes: [{ id: "r", when: "x", flow: ["nobody"] }] });
    expect(validateExpertMetadata(meta, "# Lead")).toMatch(/references unknown member `nobody`/);
  });

  it("rejects a team without routes", () => {
    expect(validateExpertMetadata(teamMeta({ routes: [] }), "# Lead")).toMatch(/at least one routes entry/);
  });

  it("rejects a member id colliding with the team id", () => {
    const meta = teamMeta({
      members: [
        { id: "demo-team", name: "甲", profession: "主理人", role: "lead" },
        { id: "worker", name: "乙", profession: "工程师" },
      ],
      lead: "demo-team",
      routes: [{ id: "r", when: "x", flow: ["worker"] }],
    });
    expect(validateExpertMetadata(meta, "# Lead")).toMatch(/collides with the team id/);
  });

  it("leaves single-role packs untouched", () => {
    const solo = parseExpertMetadata(
      JSON.stringify({
        id: "solo",
        name: "Solo",
        description: "d",
        files: { persona: "persona.md" },
        when: ["w"],
        not_when: ["n"],
      }),
    );
    expect(resolveTeamSpec(solo)).toBeNull();
    expect(validateExpertMetadata(solo, "body")).toBeNull();
  });

  it("normalizes roles from the declared lead", () => {
    const spec = resolveTeamSpec(teamMeta());
    expect(spec?.lead).toBe("lead");
    expect(spec?.members.find((m) => m.id === "lead")?.role).toBe("lead");
    expect(spec?.members.find((m) => m.id === "worker")?.role).toBe("member");
  });

  it("stamps member files with the owning team so the hub can hide them", () => {
    const md = compileExpertMarkdown(
      {
        id: "worker",
        name: "乙",
        description: "d",
        files: { persona: "<inline>" },
        when: ["w"],
        not_when: ["n"],
      },
      "body",
      { teamOwner: "demo-team" },
    );
    expect(md).toContain("team: demo-team");
    expect(parseExpert(md).front.team).toBe("demo-team");
    expect(parseExpert(md).front.kind).toBeUndefined();
  });

  it("marks the team's own file with kind: team", () => {
    const md = compileExpertMarkdown(teamMeta(), "# Lead");
    expect(md).toContain("kind: team");
    expect(parseExpert(md).front.kind).toBe("team");
  });
});
