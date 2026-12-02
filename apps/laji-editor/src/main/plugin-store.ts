// Local plugin install dir, registry, and contribution apply (skills + MCP + rules).

import * as fs from "node:fs";
import * as path from "node:path";

import type {
  PluginActionResult,
  PluginCard,
  PluginListView,
  PluginMarketView,
} from "../shared/desktop-messages";
import { formatSingleServerJson } from "../shared/mcp-cursor-json";
import type { CursorMcpServerEntry } from "../shared/mcp-cursor-json";
import { parsePluginManifest, pluginManifestFileName, contextLayerDestFileName, expertDestFileName, ruleDestFileName } from "../shared/plugin-manifest";
import { parseSkill, validateSkill } from "../shared/skill-format";
import { parseExpert } from "../shared/expert-format";
import type { McpCustomStore } from "./mcp-custom-store";
import { ExpertsStore, removeContextLayerFiles, removeExpertFiles } from "./experts-store";
import { globalContextLayersDir, globalExpertsDir, globalPluginRulesDir, pluginsInstallRoot, pluginsRegistryPath } from "./laji-paths";
import { PluginHub, mergePluginCatalogKind } from "./plugin-hub";
import { listBundledPluginPacks, pluginPackCandidates } from "./plugin-market";
import { globalSkillsDir, skillsRegistryPath } from "./skills-store";

export { pluginsInstallRoot, pluginsRegistryPath };

export interface PluginStoreOptions {
  appRoot: string;
  packaged: boolean;
}

interface PluginInstalledRecord {
  version: string;
  path: string;
  installedAt: string;
  contributions: {
    skills: string[];
    mcp: string[];
    rules: string[];
    workbench: string[];
    context_layers: string[];
    experts: string[];
  };
}

interface PluginsRegistryDoc {
  installed: Record<string, PluginInstalledRecord>;
  enabled: Record<string, boolean>;
  /** Console SyncPlan placeholder: org-allowed plugin ids (P2 governance). */
  allowed?: Record<string, boolean>;
}

interface SkillsRegistryDoc {
  overrides: Record<string, { enabled: boolean }>;
  installed: Record<string, { source: string; installedAt: string }>;
}

export class PluginStore {
  private readonly hub: PluginHub;
  private readonly experts = new ExpertsStore();

  constructor(
    private readonly opts: PluginStoreOptions,
    private readonly mcpCustom: McpCustomStore,
  ) {
    this.hub = new PluginHub(opts);
  }

  async market(refresh = false): Promise<PluginMarketView> {
    const { entries, status } = await this.hub.loadCatalog(refresh);
    const bundled = entries.filter((e) => e.catalog === "bundled").length;
    const remote = entries.filter((e) => e.catalog === "remote").length;
    return {
      catalog: mergePluginCatalogKind(bundled, remote),
      remote: status,
      plugins: entries,
    };
  }

  list(): PluginListView {
    const reg = this.readRegistry();
    const cards: PluginCard[] = [];
    for (const [id, rec] of Object.entries(reg.installed)) {
      let name = id;
      let description = "";
      let version = rec.version;
      const contrib = normalizeContributions(rec.contributions);
      try {
        const m = parsePluginManifest(fs.readFileSync(path.join(rec.path, pluginManifestFileName()), "utf8"));
        name = m.plugin.name;
        description = m.plugin.description ?? "";
        version = m.plugin.version;
      } catch {
        /* keep id */
      }
      cards.push({
        id,
        name,
        description,
        version,
        path: rec.path,
        enabled: reg.enabled[id] !== false,
        installedAt: rec.installedAt,
        skillCount: contrib.skills.length,
        mcpCount: contrib.mcp.length,
        ruleCount: contrib.rules.length,
        workbenchCount: contrib.workbench.length,
        contextLayerCount: contrib.context_layers.length,
        expertCount: contrib.experts.length,
      });
    }
    cards.sort((a, b) => a.name.localeCompare(b.name));
    return {
      installRoot: pluginsInstallRoot(),
      registryPath: pluginsRegistryPath(),
      plugins: cards,
    };
  }

  async install(id: string): Promise<PluginActionResult> {
    const view = await this.market(false);
    const entry = view.plugins.find((p) => p.id === id);
    if (!entry) throw new Error(`plugin not found in catalog: ${id}`);

    const roots = pluginPackCandidates(this.opts.appRoot, this.opts.packaged).filter((r) => fs.existsSync(r));
    const bundled = listBundledPluginPacks(roots);
    const srcDir = this.hub.resolveBundledDir(id, bundled) ?? (entry.dir !== "" ? entry.dir : null);
    if (srcDir === null || !fs.existsSync(srcDir)) {
      throw new Error(`install source not available for ${id} (v1 supports bundled packs only)`);
    }

    return this.installFromDir(srcDir);
  }

  installFromPath(sourcePath: string): PluginActionResult {
    const srcDir = path.resolve(sourcePath);
    if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
      throw new Error(`plugin directory not found: ${srcDir}`);
    }
    const manifestPath = path.join(srcDir, pluginManifestFileName());
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`missing ${pluginManifestFileName()} in ${srcDir}`);
    }
    return this.installFromDir(srcDir);
  }

  private installFromDir(srcDir: string): PluginActionResult {
    const manifest = parsePluginManifest(fs.readFileSync(path.join(srcDir, pluginManifestFileName()), "utf8"));
    const id = manifest.plugin.id;
    const version = manifest.plugin.version;
    const destDir = path.join(pluginsInstallRoot(), id, version);
    copyDirRecursive(srcDir, destDir);

    const reg = this.readRegistry();
    reg.installed[id] = {
      version,
      path: destDir,
      installedAt: new Date().toISOString(),
      contributions: { skills: [], mcp: [], rules: [], workbench: [], context_layers: [], experts: [] },
    };
    reg.enabled[id] = true;
    this.writeRegistry(reg);

    const needsRestart = this.applyContributions(id, destDir);
    return { id, enabled: true, needsRestart };
  }

  enable(id: string): PluginActionResult {
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) throw new Error(`plugin not installed: ${id}`);
    reg.enabled[id] = true;
    this.writeRegistry(reg);
    const needsRestart = this.applyContributions(id, rec.path);
    return { id, enabled: true, needsRestart };
  }

  disable(id: string): PluginActionResult {
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) throw new Error(`plugin not installed: ${id}`);
    reg.enabled[id] = false;
    this.writeRegistry(reg);
    const needsRestart = this.revertContributions(id, rec);
    return { id, enabled: false, needsRestart };
  }

  uninstall(id: string): PluginActionResult {
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) throw new Error(`plugin not installed: ${id}`);
    this.revertContributions(id, rec);
    if (fs.existsSync(rec.path)) {
      fs.rmSync(rec.path, { recursive: true, force: true });
    }
    delete reg.installed[id];
    delete reg.enabled[id];
    this.writeRegistry(reg);
    return { id, enabled: false, needsRestart: true };
  }

  private applyContributions(id: string, packDir: string): boolean {
    const manifest = parsePluginManifest(fs.readFileSync(path.join(packDir, pluginManifestFileName()), "utf8"));
    const reg = this.readRegistry();
    const rec = reg.installed[id];
    if (!rec) return false;
    rec.contributions = normalizeContributions(rec.contributions);

    let needsRestart = false;
    const skills: string[] = [];
    const mcpNames: string[] = [];
    const rules: string[] = [];
    const workbench: string[] = [];
    const contextLayers: string[] = [];
    const experts: string[] = [];

    for (const c of manifest.contributions?.skills ?? []) {
      const skillFile = path.join(packDir, c.path);
      if (!fs.existsSync(skillFile)) continue;
      const raw = fs.readFileSync(skillFile, "utf8");
      const problem = validateSkill(raw);
      if (problem) throw new Error(problem);
      const parsed = parseSkill(raw);
      const name = parsed.front.name;
      const destDir = path.join(globalSkillsDir(), name);
      copyDirRecursive(path.dirname(skillFile), destDir);
      skills.push(name);
      this.markSkillEnabled(name);
    }

    for (const c of manifest.contributions?.mcp ?? []) {
      if (c.name.trim() === "") continue;
      const entry = mcpContributionToEntry(c);
      const text = formatSingleServerJson(c.name, entry);
      const result = this.mcpCustom.saveJson(text);
      if (result.needsRestart) needsRestart = true;
      mcpNames.push(c.name);
    }

    fs.mkdirSync(globalPluginRulesDir(), { recursive: true });
    for (const c of manifest.contributions?.rules ?? []) {
      const ruleFile = path.join(packDir, c.path);
      if (!fs.existsSync(ruleFile)) {
        throw new Error(`rule file not found: ${c.path}`);
      }
      const ext = path.extname(ruleFile).toLowerCase();
      if (ext !== ".mdc" && ext !== ".md") {
        throw new Error(`rule must be .mdc or .md: ${c.path}`);
      }
      const destName = ruleDestFileName(id, c.path);
      const dest = path.join(globalPluginRulesDir(), destName);
      fs.copyFileSync(ruleFile, dest);
      rules.push(destName);
    }

    for (const c of manifest.contributions?.workbench ?? []) {
      if (c.id.trim() !== "") workbench.push(c.id);
    }

    fs.mkdirSync(globalContextLayersDir(), { recursive: true });
    for (const c of manifest.contributions?.context_layers ?? []) {
      const layerFile = path.join(packDir, c.path);
      if (!fs.existsSync(layerFile)) throw new Error(`context layer file not found: ${c.path}`);
      const destName = contextLayerDestFileName(id, c.id);
      fs.copyFileSync(layerFile, path.join(globalContextLayersDir(), destName));
      contextLayers.push(destName);
    }

    fs.mkdirSync(globalExpertsDir(), { recursive: true });
    for (const c of manifest.contributions?.experts ?? []) {
      const expertFile = path.join(packDir, c.path);
      if (!fs.existsSync(expertFile)) throw new Error(`expert file not found: ${c.path}`);
      parseExpert(fs.readFileSync(expertFile, "utf8"));
      const destName = expertDestFileName(id, c.id);
      fs.copyFileSync(expertFile, path.join(globalExpertsDir(), destName));
      experts.push(destName);
    }

    rec.contributions = {
      skills,
      mcp: mcpNames,
      rules,
      workbench,
      context_layers: contextLayers,
      experts,
    };
    reg.installed[id] = rec;
    this.writeRegistry(reg);
    return needsRestart;
  }

  private revertContributions(id: string, rec: PluginInstalledRecord): boolean {
    let needsRestart = false;
    const contrib = normalizeContributions(rec.contributions);
    for (const name of contrib.mcp) {
      try {
        const r = this.mcpCustom.remove(name);
        if (r.needsRestart) needsRestart = true;
      } catch {
        /* already removed */
      }
    }
    for (const name of contrib.skills) {
      const dir = path.join(globalSkillsDir(), name);
      if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      this.markSkillDisabled(name);
    }
    for (const fileName of contrib.rules) {
      const dest = path.join(globalPluginRulesDir(), fileName);
      if (fs.existsSync(dest)) fs.unlinkSync(dest);
    }
    removeContextLayerFiles(contrib.context_layers);
    removeExpertFiles(contrib.experts);
    this.experts.clearActiveIfMissing();
    rec.contributions = { skills: [], mcp: [], rules: [], workbench: [], context_layers: [], experts: [] };
    const reg = this.readRegistry();
    if (reg.installed[id]) reg.installed[id] = rec;
    this.writeRegistry(reg);
    return needsRestart;
  }

  private markSkillEnabled(name: string): void {
    const regPath = skillsRegistryPath();
    const doc = readJsonFile<SkillsRegistryDoc>(regPath, { overrides: {}, installed: {} });
    doc.overrides[`global:${name}`] = { enabled: true };
    doc.installed[name] = { source: "market", installedAt: new Date().toISOString() };
    writeJsonFile(regPath, doc);
  }

  private markSkillDisabled(name: string): void {
    const regPath = skillsRegistryPath();
    const doc = readJsonFile<SkillsRegistryDoc>(regPath, { overrides: {}, installed: {} });
    doc.overrides[`global:${name}`] = { enabled: false };
    writeJsonFile(regPath, doc);
  }

  private readRegistry(): PluginsRegistryDoc {
    return readJsonFile(pluginsRegistryPath(), { installed: {}, enabled: {} });
  }

  private writeRegistry(doc: PluginsRegistryDoc): void {
    fs.mkdirSync(path.dirname(pluginsRegistryPath()), { recursive: true });
    writeJsonFile(pluginsRegistryPath(), doc);
  }
}

function normalizeContributions(raw: PluginInstalledRecord["contributions"] | undefined): PluginInstalledRecord["contributions"] {
  return {
    skills: raw?.skills ?? [],
    mcp: raw?.mcp ?? [],
    rules: raw?.rules ?? [],
    workbench: raw?.workbench ?? [],
    context_layers: raw?.context_layers ?? [],
    experts: raw?.experts ?? [],
  };
}

function mcpContributionToEntry(c: {
  transport?: string;
  url?: string;
  command?: string;
  args?: string[];
}): CursorMcpServerEntry {
  const transport = (c.transport ?? "http").toLowerCase();
  if (transport === "stdio") {
    return {
      command: c.command ?? "",
      args: c.args ?? [],
      env: {},
      disabled: false,
    };
  }
  return {
    url: c.url ?? "",
    headers: {},
    disabled: false,
  };
}

function copyDirRecursive(src: string, dest: string): void {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dest, name);
    if (fs.statSync(s).isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function readJsonFile<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function writeJsonFile(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
}
