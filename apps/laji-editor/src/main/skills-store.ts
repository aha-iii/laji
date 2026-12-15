// User-installed and workspace skills registry.
//
// Global skills live in `<lajiRoot>/skills/<name>/SKILL.md` (mirrors agentd).
// Workspace skills live in `<workspace>/.cursor/skills/<name>/SKILL.md`.
// Enable/disable overrides are stored in `skills-registry.json` beside global skills.

import * as fs from "node:fs";
import * as path from "node:path";

import type { SkillCard, SkillListView, SkillMarketEntry, SkillMarketView, SkillSaveResult, SkillScope } from "../shared/desktop-messages";
import { formatSkill, parseSkill, validateSkill } from "../shared/skill-format";
import { globalSkillsDir, skillsRegistryPath } from "./laji-paths";
import { SkillHub, mergeMarketEntries, marketCatalogKind } from "./skills-hub";
import { listMarketSkillsFromRoots, skillsMarketCandidates, skillsMarketRoot } from "./skills-market";

export { globalSkillsDir, skillsRegistryPath };

export interface SkillsStoreOptions {
  appRoot: string;
  packaged: boolean;
}

interface RegistryDoc {
  overrides: Record<string, { enabled: boolean }>;
  installed: Record<string, { source: "market" | "custom"; installedAt: string }>;
}

export class SkillsStore {
  private readonly hub: SkillHub;

  constructor(private readonly opts: SkillsStoreOptions) {
    this.hub = new SkillHub(opts);
  }

  async market(refresh = false): Promise<SkillMarketView> {
    const roots = skillsMarketCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => {
      try {
        return fs.existsSync(r);
      } catch {
        return false;
      }
    });
    const root = skillsMarketRoot(this.opts.appRoot, this.opts.packaged);
    const bundled = listMarketSkillsFromRoots(roots.length > 0 ? roots : [root]);
    const remoteLoad = await this.hub.loadCatalog(refresh);
    const skills = mergeMarketEntries(bundled, remoteLoad.entries);
    return {
      root,
      catalog: marketCatalogKind(bundled, remoteLoad.entries),
      remote: remoteLoad.status,
      skills,
    };
  }

  list(workspaceRoot: string | null): SkillListView {
    const registry = this.readRegistry();
    const cards: SkillCard[] = [];

    for (const c of this.scanDir(globalSkillsDir(), "global", registry)) {
      cards.push(c);
    }
    if (workspaceRoot) {
      const wsDir = path.join(workspaceRoot, ".cursor", "skills");
      for (const c of this.scanDir(wsDir, "workspace", registry)) {
        cards.push(c);
      }
    }

    cards.sort((a, b) => a.name.localeCompare(b.name));
    return {
      globalDir: globalSkillsDir(),
      workspaceDir: workspaceRoot ? path.join(workspaceRoot, ".cursor", "skills") : null,
      registryPath: skillsRegistryPath(),
      skills: cards,
    };
  }

  async installFromMarket(id: string, scope: SkillScope, workspaceRoot: string | null): Promise<SkillSaveResult> {
    const view = await this.market(false);
    const entry = view.skills.find((s) => s.id === id);
    if (!entry) throw new Error(`market skill not found: ${id}`);

    const roots = skillsMarketCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => fs.existsSync(r));
    const bundled = listMarketSkillsFromRoots(roots);
    const bundledById = new Map(bundled.map((b) => [b.id, b]));

    const spec = this.hub.getInstallSpec(id);
    const srcDir = await this.hub.materializePack(id, spec, bundledById);

    const raw = fs.readFileSync(path.join(srcDir, "SKILL.md"), "utf8");
    const problem = validateSkill(raw);
    if (problem) throw new Error(problem);
    const parsed = parseSkill(raw);
    const name = parsed.front.name;
    const destDir =
      scope === "global" ? path.join(globalSkillsDir(), name) : this.requireWorkspaceDir(workspaceRoot, name);
    const isNew = !fs.existsSync(path.join(destDir, "SKILL.md"));
    copySkillPack(srcDir, destDir);
    const registry = this.readRegistry();
    if (scope === "global") {
      registry.installed[name] = { source: "market", installedAt: new Date().toISOString() };
    }
    registry.overrides[skillKey(scope, name)] = { enabled: true };
    this.writeRegistry(registry);
    return { name, scope, path: path.join(destDir, "SKILL.md"), enabled: true, isNew };
  }

  uninstall(name: string): SkillSaveResult {
    const dir = path.join(globalSkillsDir(), name);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const registry = this.readRegistry();
    delete registry.installed[name];
    delete registry.overrides[skillKey("global", name)];
    this.writeRegistry(registry);
    return { name, scope: "global", path: dir, enabled: false };
  }

  toggle(name: string, scope: SkillScope, enabled: boolean): SkillSaveResult {
    const registry = this.readRegistry();
    registry.overrides[skillKey(scope, name)] = { enabled };
    this.writeRegistry(registry);
    const skillPath = this.skillPath(name, scope, null);
    return { name, scope, path: skillPath ?? "", enabled };
  }

  save(raw: string, scope: SkillScope, workspaceRoot: string | null, previousName?: string): SkillSaveResult {
    const problem = validateSkill(raw);
    if (problem) throw new Error(problem);
    const parsed = parseSkill(raw);
    const name = parsed.front.name;
    if (previousName && previousName !== name) {
      this.delete(previousName, scope, workspaceRoot);
    }
    const dir = scope === "global" ? path.join(globalSkillsDir(), name) : this.requireWorkspaceDir(workspaceRoot, name);
    const isNew = !fs.existsSync(path.join(dir, "SKILL.md"));
    fs.mkdirSync(dir, { recursive: true });
    const skillPath = path.join(dir, "SKILL.md");
    fs.writeFileSync(skillPath, raw, { mode: 0o644 });
    const registry = this.readRegistry();
    if (scope === "global" && !registry.installed[name]) {
      registry.installed[name] = { source: "custom", installedAt: new Date().toISOString() };
    }
    registry.overrides[skillKey(scope, name)] = { enabled: true };
    if (previousName && previousName !== name) {
      delete registry.overrides[skillKey(scope, previousName)];
    }
    this.writeRegistry(registry);
    return { name, scope, path: skillPath, enabled: true, isNew };
  }

  upload(sourcePath: string, scope: SkillScope, workspaceRoot: string | null): SkillSaveResult {
    const raw = fs.readFileSync(sourcePath, "utf8");
    return this.save(raw, scope, workspaceRoot);
  }

  delete(name: string, scope: SkillScope, workspaceRoot: string | null): SkillSaveResult {
    const abs =
      scope === "global"
        ? path.join(globalSkillsDir(), name)
        : path.join(this.requireWorkspaceDir(workspaceRoot, name));
    if (fs.existsSync(abs)) {
      fs.rmSync(abs, { recursive: true, force: true });
    }
    const registry = this.readRegistry();
    if (scope === "global") {
      delete registry.installed[name];
    }
    delete registry.overrides[skillKey(scope, name)];
    this.writeRegistry(registry);
    return { name, scope, path: abs, enabled: false };
  }

  readContent(name: string, scope: SkillScope, workspaceRoot: string | null): string {
    const p = this.skillPath(name, scope, workspaceRoot);
    if (!p || !fs.existsSync(p)) throw new Error(`skill not found: ${name}`);
    return fs.readFileSync(p, "utf8");
  }

  isInstalled(name: string): boolean {
    return fs.existsSync(path.join(globalSkillsDir(), name, "SKILL.md"));
  }

  private scanDir(dir: string, scope: SkillScope, registry: RegistryDoc): SkillCard[] {
    if (!fs.existsSync(dir)) return [];
    const out: SkillCard[] = [];
    for (const entry of fs.readdirSync(dir).sort()) {
      const skillDir = path.join(dir, entry);
      if (!fs.statSync(skillDir).isDirectory()) continue;
      const skillPath = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillPath)) continue;
      try {
        const raw = fs.readFileSync(skillPath, "utf8");
        const parsed = parseSkill(raw);
        const name = parsed.front.name || entry;
        const key = skillKey(scope, name);
        const override = registry.overrides[key];
        const enabled = override ? override.enabled : true;
        const installed = scope === "global" ? registry.installed[name] : undefined;
        out.push({
          name,
          description: parsed.front.description,
          scope,
          path: skillPath,
          enabled,
          source: installed?.source ?? (scope === "workspace" ? "workspace" : "custom"),
          installedAt: installed?.installedAt,
          bodyPreview: previewBody(parsed.body),
        });
      } catch {
        // skip
      }
    }
    return out;
  }

  private skillPath(name: string, scope: SkillScope, workspaceRoot: string | null): string | null {
    if (scope === "global") {
      return path.join(globalSkillsDir(), name, "SKILL.md");
    }
    if (!workspaceRoot) return null;
    return path.join(workspaceRoot, ".cursor", "skills", name, "SKILL.md");
  }

  private requireWorkspaceDir(workspaceRoot: string | null, name: string): string {
    if (!workspaceRoot) throw new Error("no workspace selected");
    return path.join(workspaceRoot, ".cursor", "skills", name);
  }

  private readRegistry(): RegistryDoc {
    const file = skillsRegistryPath();
    try {
      const text = fs.readFileSync(file, "utf8");
      const parsed = JSON.parse(text) as Partial<RegistryDoc>;
      return {
        overrides: parsed.overrides ?? {},
        installed: parsed.installed ?? {},
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return { overrides: {}, installed: {} };
      }
      throw e;
    }
  }

  private writeRegistry(doc: RegistryDoc): void {
    const file = skillsRegistryPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }
}

function skillKey(scope: SkillScope, name: string): string {
  return `${scope}:${name}`;
}

function previewBody(body: string): string {
  const line = body.split(/\r?\n/).find((l) => l.trim() !== "" && !l.startsWith("#"));
  if (!line) return body.slice(0, 120).trim();
  return line.trim().slice(0, 160);
}

/** Copy skill pack directory; skips pack.json metadata. */
function copySkillPack(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir)) {
    if (entry === "pack.json") continue;
    const src = path.join(srcDir, entry);
    const dest = path.join(destDir, entry);
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
      copySkillPack(src, dest);
    } else {
      fs.copyFileSync(src, dest);
    }
  }
}
