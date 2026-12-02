import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

import { loadExpertPack, loadTeamPack } from "../src/main/expert-pack";
import { listMarketExpertsFromRoots } from "../src/main/experts-market";

function repoExpertsRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 8; i++) {
    const candidate = path.join(dir, "packs", "experts");
    if (fs.existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  return "";
}

const root = repoExpertsRoot();

describe("bundled packs (real load path)", () => {
  it("every pack loads and every team member persona exists", () => {
    const problems: string[] = [];
    for (const name of fs.readdirSync(root)) {
      const dir = path.join(root, name);
      if (!fs.statSync(dir).isDirectory()) continue;
      if (!fs.existsSync(path.join(dir, "metadata.json"))) continue;
      const { meta } = loadExpertPack(dir);
      if (meta.members) {
        try {
          const pack = loadTeamPack(dir);
          for (const m of meta.members) {
            const body = pack.memberPersonas.get(m.id);
            if (!body || body.trim() === "") problems.push(`${meta.id}: member ${m.id} persona missing`);
          }
        } catch (e) {
          problems.push(`${meta.id}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (!meta.domain) problems.push(`${meta.id}: missing domain`);
    }
    expect(problems).toEqual([]);
  });

  it("market ids are globally unique and domains are passed through", () => {
    const entries = listMarketExpertsFromRoots([root]);
    const seen = new Set<string>();
    const dupes: string[] = [];
    for (const e of entries) {
      if (seen.has(e.id)) dupes.push(e.id);
      seen.add(e.id);
    }
    expect(dupes).toEqual([]);
    expect(entries.length).toBeGreaterThanOrEqual(20);
    // Member-only ids must never appear as standalone market entries.
    const leaked = entries.filter((e) => /-team-(lead|macro|equity|fundamental|risk|pm|ux|ui|research|meeting|writer|scheduler|researcher|system|numerics|level|narrative|art)$/.test(e.id));
    expect(leaked).toEqual([]);
    const domains = new Set(entries.map((e) => e.domain).filter(Boolean));
    expect(domains).toEqual(new Set(["开发", "财经", "日常工作", "产品设计", "游戏"]));
  });

  it("team ids never collide with member ids across all packs", () => {
    const entries = listMarketExpertsFromRoots([root]);
    const ids = new Set(entries.map((e) => e.id));
    const collisions: string[] = [];
    for (const e of entries) {
      for (const m of e.members ?? []) {
        if (ids.has(m.id)) collisions.push(`${e.id} -> ${m.id}`);
      }
    }
    expect(collisions).toEqual([]);
  });
});
