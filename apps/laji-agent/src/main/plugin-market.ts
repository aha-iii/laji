// Bundled plugin packs under `packs/plugins/<dir>/`.

import * as fs from "node:fs";
import * as path from "node:path";

import type { PluginMarketEntry } from "../shared/desktop-messages";
import { parsePluginManifest, pluginManifestFileName } from "../shared/plugin-manifest";

export function pluginPackCandidates(appRoot: string, packaged: boolean): string[] {
  const out: string[] = [];
  const push = (p: string) => {
    const norm = path.normalize(p);
    if (!out.includes(norm)) out.push(norm);
  };

  if (packaged) {
    push(path.join(process.resourcesPath ?? "", "packs", "plugins"));
    // 品牌化的 dev exe 也报 `isPackaged = true`（见 runtime-mode），但 packs 留在
    // 仓库 / dev 目录旁而不是 electron 的 resources 里，所以不能在这里 return；
    // 正式安装包里那条上层路径不存在，后面会被 existsSync 过滤掉。
  }

  const repo = process.env.LAJI_DEV_REPO?.trim();
  if (repo) push(path.join(repo, "packs", "plugins"));

  push(path.join(appRoot, "..", "..", "packs", "plugins"));

  let dir = appRoot;
  for (let i = 0; i < 8; i++) {
    push(path.join(dir, "packs", "plugins"));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return out;
}

export function pluginPackRoot(appRoot: string, packaged: boolean): string {
  for (const c of pluginPackCandidates(appRoot, packaged)) {
    if (fs.existsSync(c)) return c;
  }
  const [first] = pluginPackCandidates(appRoot, packaged);
  return first ?? path.join(appRoot, "..", "..", "packs", "plugins");
}

export function listBundledPluginPacks(roots: string[]): Map<string, { dir: string; manifestPath: string }> {
  const byId = new Map<string, { dir: string; manifestPath: string }>();
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const name of fs.readdirSync(root).sort()) {
      const dir = path.join(root, name);
      if (!fs.statSync(dir).isDirectory()) continue;
      const manifestPath = path.join(dir, pluginManifestFileName());
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const m = parsePluginManifest(fs.readFileSync(manifestPath, "utf8"));
        if (!byId.has(m.plugin.id)) byId.set(m.plugin.id, { dir, manifestPath });
      } catch {
        /* skip invalid pack */
      }
    }
  }
  return byId;
}

export function bundledEntryFromPack(
  id: string,
  pack: { dir: string; manifestPath: string },
  catalogRow?: Partial<PluginMarketEntry>,
): PluginMarketEntry {
  const m = parsePluginManifest(fs.readFileSync(pack.manifestPath, "utf8"));
  return {
    id: m.plugin.id,
    name: catalogRow?.name ?? m.plugin.name,
    description: catalogRow?.description ?? m.plugin.description ?? "",
    version: m.plugin.version,
    category: catalogRow?.category ?? "general",
    kind: catalogRow?.kind ?? ["bundle"],
    trust: catalogRow?.trust ?? "L3",
    featured: catalogRow?.featured ?? false,
    order: catalogRow?.order,
    publisher: catalogRow?.publisher ?? "Local",
    permissions: catalogRow?.permissions ?? m.permissions?.network ?? [],
    catalog: "bundled",
    source: catalogRow?.source,
    dir: pack.dir,
    downloads: catalogRow?.downloads ?? 0,
    homepage: catalogRow?.homepage ?? "",
    size: catalogRow?.size,
    updated: catalogRow?.updated,
    release: catalogRow?.release,
    preview: catalogRow?.preview,
    installable: true,
  };
}
