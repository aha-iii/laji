// 随包专家模板 —— 只读示例包（`templates/expert-packs/`）。
//
// 与市场（`experts-market.ts`）刻意分成两套解析：市场里的包是**可安装**的，
// 模板是**给人抄的**——「下载模板」把它们打成 zip，用户在另存为对话框里自选
// 位置，解压后按模板改，再走上传。
// 源只有一份（仓库顶层 `templates/expert-packs/`），打包时经 electron-builder
// `extraResources` 落到 `resources/templates/expert-packs`；候选链、zip 写入器
// 与技能模板共用 `template-packs.ts`。

import * as fs from "node:fs";
import * as path from "node:path";

import type { ExpertTemplateCard } from "../shared/desktop-messages";
import { EXPERT_METADATA_FILE, parseExpertMetadata, resolveTeamSpec } from "../shared/expert-format";
import { PACK_ASSETS_DIR, PACK_BIN_DIR } from "./expert-pack";
import {
  listPackSrcFiles,
  resolveTemplateRoot,
  templateDirCandidates,
  zipTemplateDir,
  type DownloadedTemplateArchive,
} from "./template-packs";

export { TEMPLATE_GUIDE_FILE } from "./template-packs";

/**
 * 模板源目录：仓库顶层 `templates/expert-packs`，打包后落在
 * `resources/templates/expert-packs`（同一个相对路径）。
 *
 * **刻意不放 `docs/` 下**：这份目录是随安装包发给用户、要被真实下载的产品资产，
 * 不是仓库文档。放 docs 里，开发镜像（没有 docs 树）就会报「未找到模板」。
 */
export const EXPERT_TEMPLATES_DIR = path.join("templates", "expert-packs");

/** 下载结果（zip 路径 + 打进包里的 id），与 `experts:downloadTemplates` 的返回同构。 */
export type DownloadedTemplates = DownloadedTemplateArchive;

export function expertTemplatesCandidates(appRoot: string, packaged: boolean): string[] {
  return templateDirCandidates(appRoot, packaged, EXPERT_TEMPLATES_DIR);
}

/** 模板包目录的标志：子目录里有 `metadata.json`。 */
function hasExpertPack(dir: string): boolean {
  return (
    fs.existsSync(dir) &&
    fs
      .readdirSync(dir, { withFileTypes: true })
      .some((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, EXPERT_METADATA_FILE)))
  );
}

/** 第一个**真的含模板包**的候选目录；一个都没有时返回 null。 */
export function expertTemplatesRoot(appRoot: string, packaged: boolean): string | null {
  return resolveTemplateRoot(expertTemplatesCandidates(appRoot, packaged), hasExpertPack);
}

/**
 * 读模板目录下的包，供界面展示。**不抛异常**：单个模板坏掉只跳过它，
 * 不能让一个手滑的 metadata.json 把整个入口变成空白。
 */
export function listExpertTemplates(root: string | null): ExpertTemplateCard[] {
  if (!root) return [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const out: ExpertTemplateCard[] = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const packDir = path.join(root, e.name);
    const metaPath = path.join(packDir, EXPERT_METADATA_FILE);
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = parseExpertMetadata(fs.readFileSync(metaPath, "utf8"));
      const files = listPackSrcFiles(packDir);
      const spec = resolveTeamSpec(meta);
      const routes = meta.routes ?? spec?.routes ?? [];
      out.push({
        id: meta.id,
        name: meta.name,
        description: meta.description,
        kind: meta.kind ?? "expert",
        memberCount: (meta.members ?? spec?.members ?? []).length,
        routeCount: routes.length,
        gateCount: routes.reduce((n, r) => n + (r.gates?.length ?? 0), 0),
        hasAssets: files.some((f) => f.startsWith(`${PACK_ASSETS_DIR}/`)),
        hasBins: files.some((f) => f.startsWith(`${PACK_BIN_DIR}/`)),
        fileCount: files.length,
      });
    } catch {
      // 模板坏了就跳过，不阻断整个列表。
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * 把模板目录里的所有包打进 `zipPath`（用户在另存为对话框里选的位置），
 * zip 顶层就是各包目录，解压即得可编辑的包结构。
 */
export function zipExpertTemplates(root: string, zipPath: string): DownloadedTemplates {
  return zipTemplateDir(
    root,
    zipPath,
    listExpertTemplates(root).map((c) => c.id),
  );
}
