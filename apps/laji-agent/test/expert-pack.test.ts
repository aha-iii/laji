import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { EXPERT_METADATA_FILE } from "../src/shared/expert-format";
import {
  expertPackToMarkdown,
  loadExpertPack,
  loadTeamPack,
  resolveExpertPackDir,
} from "../src/main/expert-pack";

const tmpDirs: string[] = [];

// Cleanup must never block (and never fail) tests: on some Windows setups a
// recursive rmSync inside TEMP can stall for tens of seconds (AV / filter
// drivers), which would trip vitest's hook timeout for an unrelated reason.
// Hand the dirs to a detached child instead — fire-and-forget.
afterEach(() => {
  const dirs = tmpDirs.splice(0);
  if (dirs.length === 0) return;
  const script = `for (const d of ${JSON.stringify(dirs)}) { try { require("node:fs").rmSync(d, { recursive: true, force: true }); } catch {} }`;
  try {
    spawn(process.execPath, ["-e", script], { detached: true, stdio: "ignore" }).unref();
  } catch {
    /* best effort */
  }
});

function mkPack(meta: object, persona: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "expert-pack-"));
  tmpDirs.push(dir);
  fs.writeFileSync(path.join(dir, EXPERT_METADATA_FILE), `${JSON.stringify(meta, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, "persona.md"), persona);
  return dir;
}

describe("expert-pack", () => {
  it("loads directory pack", () => {
    const dir = mkPack(
      {
        id: "software-developer",
        name: "软件开发专家",
        description: "全栈协作",
        version: "1.0.0",
        files: { persona: "persona.md" },
        when: ["改仓库内代码"],
        not_when: ["查天气"],
      },
      "# Persona\n\nShip safely.",
    );
    const loaded = loadExpertPack(dir);
    expect(loaded.meta.id).toBe("software-developer");
    expect(loaded.persona).toContain("Ship safely.");
    expect(expertPackToMarkdown(dir)).toContain("id: software-developer");
  });

  it("resolves pack dir from metadata path", () => {
    const dir = mkPack(
      {
        id: "x",
        name: "X",
        description: "D",
        files: { persona: "persona.md" },
        when: ["w"],
        not_when: ["n"],
      },
      "Body",
    );
    expect(resolveExpertPackDir(path.join(dir, EXPERT_METADATA_FILE))).toBe(dir);
  });

  it("loads every member persona of a team pack", () => {
    const dir = mkTeamPack();
    const loaded = loadTeamPack(dir);
    expect(loaded.team.lead).toBe("lead");
    expect([...loaded.memberPersonas.keys()].sort()).toEqual(["lead", "worker"]);
    expect(loaded.memberPersonas.get("worker")).toContain("writes code");
  });

  it("fails loudly when a member persona file is missing", () => {
    const dir = mkTeamPack("worker");
    expect(() => loadTeamPack(dir)).toThrow(/missing member persona \(worker\)/);
  });

  it("rejects loadTeamPack on a single-role pack", () => {
    const dir = mkPack(
      {
        id: "solo",
        name: "Solo",
        description: "D",
        files: { persona: "persona.md" },
        when: ["w"],
        not_when: ["n"],
      },
      "Body",
    );
    expect(() => loadTeamPack(dir)).toThrow(/not a team/);
  });
});

function mkTeamPack(omitMemberPersona?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "expert-team-"));
  tmpDirs.push(dir);
  fs.writeFileSync(
    path.join(dir, EXPERT_METADATA_FILE),
    `${JSON.stringify(
      {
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
      },
      null,
      2,
    )}\n`,
  );
  for (const [id, body] of [
    ["lead", "orchestrates"],
    ["worker", "writes code"],
  ] as const) {
    if (omitMemberPersona === id) continue;
    const memberDir = path.join(dir, "members", id);
    fs.mkdirSync(memberDir, { recursive: true });
    fs.writeFileSync(path.join(memberDir, "persona.md"), `# ${id}\n\nThis member ${body}.\n`);
  }
  return dir;
}
