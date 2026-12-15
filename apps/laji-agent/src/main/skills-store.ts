// User-installed and workspace skills registry.
//
// Global skills live in `<lajiRoot>/skills/<name>/SKILL.md` (mirrors agentd).
// Workspace skills live in `<workspace>/.laji/skills/<name>/SKILL.md`.
// Enable/disable overrides are stored in `skills-registry.json` beside global skills.

import * as fs from "node:fs";
import * as path from "node:path";

import type { SkillCard, SkillHubSource, SkillHubSyncResult, SkillListView, SkillMarketEntry, SkillMarketView, SkillPackContents, SkillSaveResult, SkillScope, SkillSource } from "../shared/desktop-messages";
import { formatSkill, parseSkill, validateSkill } from "../shared/skill-format";
import { globalSkillsDir, skillsRegistryPath, workspaceSkillsDir } from "./laji-paths";
import { SkillHub, listSkillHubSources, mergeMarketEntries, marketCatalogKind, skillHubPackCacheDir, writeSkillHubSources } from "./skills-hub";
import { listMarketSkillsFromRoots, skillsMarketCandidates, skillsMarketRoot } from "./skills-market";
import { skillTemplatesRoot } from "./skill-templates";

export { globalSkillsDir, skillsRegistryPath };

export interface SkillsStoreOptions {
  appRoot: string;
  packaged: boolean;
}

interface RegistryDoc {
  overrides: Record<string, { enabled: boolean }>;
  installed: Record<string, { source: Exclude<SkillSource, "workspace">; installedAt: string }>;
}

export class SkillsStore {
  private readonly hub: SkillHub;

  constructor(private readonly opts: SkillsStoreOptions) {
    this.hub = new SkillHub(opts);
  }

  /** 随包技能模板目录（「下载模板」打成 zip 的源）；未打包/裁剪构建可能为 null。 */
  templatesRoot(): string | null {
    return skillTemplatesRoot(this.opts.appRoot, this.opts.packaged);
  }

  /** SKILL.md body for market detail (bundled / installed / remote cache). */
  async readMarketBody(id: string, workspaceRoot: string | null): Promise<string> {
    const readBodyAt = (skillPath: string): string | null => {
      try {
        if (!fs.existsSync(skillPath)) return null;
        return parseSkill(fs.readFileSync(skillPath, "utf8")).body;
      } catch {
        return null;
      }
    };

    const view = await this.market(false);
    const entry = view.skills.find((s) => s.id === id || s.name === id);
    const candidates: string[] = [];
    if (entry?.path) candidates.push(entry.path);
    for (const scope of ["global", "workspace"] as const) {
      const p = this.skillPath(id, scope, workspaceRoot);
      if (p) candidates.push(p);
    }
    for (const p of candidates) {
      const body = readBodyAt(p);
      if (body) return body;
    }

    if (entry) {
      try {
        const roots = skillsMarketCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => {
          try {
            return fs.existsSync(r);
          } catch {
            return false;
          }
        });
        const bundled = listMarketSkillsFromRoots(roots);
        const bundledById = new Map(bundled.map((b) => [b.id, b]));
        const dir = await this.hub.materializePack(id, this.hub.getInstallSpec(id), bundledById);
        const body = readBodyAt(path.join(dir, "SKILL.md"));
        if (body) return body;
      } catch {
        // preview is best-effort
      }
    }
    return "";
  }

  /**
   * Payload file lists for the detail sheet's sections (references / scripts / assets).
   * Best-effort like `readMarketBody`: a pack without payload dirs yields empty lists
   * rather than an error, so the sheet simply shows no sections.
   */
  async packContents(id: string, workspaceRoot: string | null): Promise<SkillPackContents> {
    const dir = await this.resolvePackDir(id, workspaceRoot);
    if (!dir) return { references: [], scripts: [], assets: [] };
    return {
      references: listPayloadFiles(dir, "references"),
      scripts: listPayloadFiles(dir, "scripts"),
      assets: listPayloadFiles(dir, "assets"),
    };
  }

  /**
   * Read one file from a skill pack for the in-place viewer. The allowlist is the
   * point: relative paths must resolve inside the pack **and** land in a payload
   * dir (or be SKILL.md) — a renderer-supplied `rel` never reads arbitrary files.
   */
  readPackFile(id: string, rel: string, workspaceRoot: string | null): Promise<string> {
    return (async () => {
      const dir = await this.resolvePackDir(id, workspaceRoot);
      if (!dir) throw new Error(`skill pack not found: ${id}`);
      const root = path.resolve(dir);
      const abs = path.resolve(root, rel);
      if (abs !== root && !abs.startsWith(root + path.sep)) {
        throw new Error(`path escapes the skill pack: ${rel}`);
      }
      const relNorm = path.relative(root, abs).replace(/\\/g, "/");
      const allowed =
        relNorm === "SKILL.md" ||
        relNorm.startsWith("references/") ||
        relNorm.startsWith("scripts/") ||
        relNorm.startsWith("assets/");
      if (!allowed) throw new Error(`not a readable skill-pack file: ${rel}`);
      const stat = fs.statSync(abs);
      if (!stat.isFile()) throw new Error(`not a file: ${rel}`);
      if (stat.size > 512 * 1024) throw new Error("file too large to preview (>512KB)");
      return fs.readFileSync(abs, "utf8");
    })();
  }

  /** Same candidate chain as `readMarketBody`: market entry first, then installed copies. */
  private async resolvePackDir(id: string, workspaceRoot: string | null): Promise<string | null> {
    let entry: SkillMarketEntry | undefined;
    try {
      const view = await this.market(false);
      entry = view.skills.find((s) => s.id === id || s.name === id);
    } catch {
      // market scan is best-effort; installed copies below still resolve
    }
    const candidates: string[] = [];
    if (entry?.dir) candidates.push(entry.dir);
    if (entry?.path) candidates.push(path.dirname(entry.path));
    // Hub pack cache: synced/installed-before packs live here even when the
    // market entry itself has no filesystem location (pure remote rows).
    candidates.push(skillHubPackCacheDir(id, entry?.version ?? "1.0.0"));
    for (const scope of ["global", "workspace"] as const) {
      const p = this.skillPath(id, scope, workspaceRoot);
      if (p) candidates.push(path.dirname(p));
    }
    for (const c of candidates) {
      try {
        if (c && fs.existsSync(path.join(c, "SKILL.md"))) return c;
      } catch {
        // try next candidate
      }
    }
    return null;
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

  list(workspaceRoot: string | null, opts: { includeExpertScoped?: boolean } = {}): SkillListView {
    const registry = this.readRegistry();
    const cards: SkillCard[] = [];

    for (const c of this.scanDir(globalSkillsDir(), "global", registry)) {
      // Expert-scoped skills stay out of the hub: they belong to the expert pack that shipped
      // them (the pack installs, updates and reclaims them itself), so listing them here made
      // the hub show rows the user never asked for and must not manage from this page.
      // The expert store passes `includeExpertScoped` when it needs the pack skills' metadata.
      if (c.source === "expert" && !opts.includeExpertScoped) continue;
      cards.push(c);
    }
    if (workspaceRoot) {
      const wsDir = workspaceSkillsDir(workspaceRoot);
      for (const c of this.scanDir(wsDir, "workspace", registry)) {
        cards.push(c);
      }
    }

    cards.sort((a, b) => a.name.localeCompare(b.name));
    return {
      globalDir: globalSkillsDir(),
      workspaceDir: workspaceRoot ? workspaceSkillsDir(workspaceRoot) : null,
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

  /**
   * One-click local mirror of the catalog: prefetch every remote pack into the
   * hub cache so install/detail/offline use never needs the network. Best-effort
   * per pack — one bad row must not sink the whole sync.
   */
  async syncAllLocal(): Promise<SkillHubSyncResult> {
    const view = await this.market(true);
    const roots = skillsMarketCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => fs.existsSync(r));
    const bundledById = new Map(listMarketSkillsFromRoots(roots).map((b) => [b.id, b]));

    const targets = view.skills.filter((e) => e.catalog === "remote");
    const failed: { id: string; error: string }[] = [];
    let ok = 0;
    for (const entry of targets) {
      try {
        await this.hub.materializePack(entry.id, this.hub.getInstallSpec(entry.id), bundledById);
        ok += 1;
      } catch (e) {
        failed.push({ id: entry.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { total: targets.length, ok, failed };
  }

  /** Registered sources (user rows + implicit official), for the sources dialog. */
  listSources(): { sources: SkillHubSource[] } {
    return { sources: listSkillHubSources(this.opts) };
  }

  saveSources(sources: SkillHubSource[]): { sources: SkillHubSource[] } {
    writeSkillHubSources(sources);
    // Re-append the official source so callers can render the effective list.
    return this.listSources();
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

  /**
   * Copy a skill pack directory (`SKILL.md` + optional `references/`, `scripts/`, …).
   * `source` lets the expert installer tag skills it brought in (`"expert"`) so the hub can
   * tell them apart from hand-authored ones.
   */
  upload(
    sourcePath: string,
    scope: SkillScope,
    workspaceRoot: string | null,
    source: Extract<SkillSource, "custom" | "expert"> = "custom",
  ): SkillSaveResult {
    const srcDir = resolveSkillPackDir(sourcePath);
    const skillMdPath = path.join(srcDir, "SKILL.md");
    if (!fs.existsSync(skillMdPath)) {
      throw new Error(`missing SKILL.md in ${srcDir}`);
    }
    const raw = fs.readFileSync(skillMdPath, "utf8");
    const problem = validateSkill(raw);
    if (problem) throw new Error(problem);
    const parsed = parseSkill(raw);
    const name = parsed.front.name;
    const destDir =
      scope === "global" ? path.join(globalSkillsDir(), name) : this.requireWorkspaceDir(workspaceRoot, name);
    const isNew = !fs.existsSync(path.join(destDir, "SKILL.md"));
    if (fs.existsSync(destDir)) {
      fs.rmSync(destDir, { recursive: true, force: true });
    }
    copySkillPack(srcDir, destDir);
    const registry = this.readRegistry();
    if (scope === "global") {
      registry.installed[name] = { source, installedAt: new Date().toISOString() };
    }
    registry.overrides[skillKey(scope, name)] = { enabled: true };
    this.writeRegistry(registry);
    return { name, scope, path: path.join(destDir, "SKILL.md"), enabled: true, isNew };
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
          descriptionI18n: parsed.front.descriptionI18n,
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
    return path.join(workspaceSkillsDir(workspaceRoot), name, "SKILL.md");
  }

  private requireWorkspaceDir(workspaceRoot: string | null, name: string): string {
    if (!workspaceRoot) throw new Error("no workspace selected");
    return path.join(workspaceSkillsDir(workspaceRoot), name);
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

/** Recursive file list under `dir/<sub>/`, pack-relative with `/` separators, sorted. */
function listPayloadFiles(dir: string, sub: string): string[] {
  const root = path.join(dir, sub);
  const out: string[] = [];
  const walk = (cur: string, rel: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const next = rel === "" ? e.name : `${rel}/${e.name}`;
      if (e.isDirectory()) walk(path.join(cur, e.name), next);
      else if (e.isFile()) out.push(`${sub}/${next}`);
    }
  };
  try {
    if (fs.existsSync(root) && fs.statSync(root).isDirectory()) walk(root, "");
  } catch {
    return [];
  }
  // A pack should not ship hundreds of payload files; the cap keeps a pathological
  // pack from flooding the detail sheet.
  return out.slice(0, 100);
}

/** Resolve upload picker path to the skill pack root (directory or parent of SKILL.md). */
function resolveSkillPackDir(sourcePath: string): string {
  const stat = fs.statSync(sourcePath);
  if (stat.isDirectory()) {
    return sourcePath;
  }
  if (stat.isFile() && path.basename(sourcePath).toLowerCase() === "skill.md") {
    return path.dirname(sourcePath);
  }
  throw new Error("skill pack must be a directory containing SKILL.md");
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
