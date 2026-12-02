// 随包技能模板 —— 「下载模板」导出的标准技能包（`templates/skill-packs/`）。
//
// 与专家模板（`expert-templates.ts`）同构：源只有一份放在仓库顶层 `templates/`，
// 打包时经 electron-builder `extraResources` 落到 `resources/templates/skill-packs`
// （同一相对路径），下载时整体打成 zip，用户在另存为对话框里自选位置，解压后按模板改再上传。
// 放 `docs/` 下是不行的：`docs/` 不进开发镜像、也不是装机版资产，会让按钮在真实安装上落空。
//
// 为什么不是「另存为一个 SKILL.md」：技能包是**目录**——`references/`（模型按需读的
// 长文）、`assets/`（只读资料）、`scripts/`（安装后落 skill-bin 的执行层）都靠目录
// 结构表达，单个 md 文件承载不了，用户还得自己猜目录名。zip 才是能直接改、直接上传的形态。

import * as fs from "node:fs";
import * as path from "node:path";

import {
  resolveTemplateRoot,
  templateDirCandidates,
  zipTemplateDir,
  type DownloadedTemplateArchive,
} from "./template-packs";

/** 技能包的唯一必选文件；上传 / 安装 / daemon 发现都以它为准。 */
const SKILL_MD_FILE = "SKILL.md";

/**
 * 模板源目录：仓库顶层 `templates/skill-packs`，打包后落在 `resources/templates/skill-packs`
 * （同一个相对路径）。与专家模板同理：这是要发给用户真实下载的产品资产，不进 `docs/`。
 */
export const SKILL_TEMPLATES_DIR = path.join("templates", "skill-packs");

export function skillTemplatesCandidates(appRoot: string, packaged: boolean): string[] {
  return templateDirCandidates(appRoot, packaged, SKILL_TEMPLATES_DIR);
}

/** 模板包目录的标志：子目录里有 `SKILL.md`——技能包的唯一必选文件。 */
function hasSkillPack(dir: string): boolean {
  return (
    fs.existsSync(dir) &&
    fs
      .readdirSync(dir, { withFileTypes: true })
      .some((e) => e.isDirectory() && fs.existsSync(path.join(dir, e.name, SKILL_MD_FILE)))
  );
}

/** 第一个**真的含模板包**的候选目录；一个都没有时返回 null。 */
export function skillTemplatesRoot(appRoot: string, packaged: boolean): string | null {
  return resolveTemplateRoot(skillTemplatesCandidates(appRoot, packaged), hasSkillPack);
}

/** 模板目录里可直接打包的包名（含 `SKILL.md` 的子目录），已排序。 */
export function listSkillTemplateNames(root: string | null): string[] {
  if (!root) return [];
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && fs.existsSync(path.join(root, e.name, SKILL_MD_FILE)))
      .map((e) => e.name)
      .sort();
  } catch {
    return [];
  }
}

/**
 * 把模板目录里的所有技能包打进 `zipPath`；zip 顶层是各包目录 + `怎么改.md`，
 * 解压即得可编辑、可直接上传的包结构。
 */
export function zipSkillTemplates(root: string, zipPath: string): DownloadedTemplateArchive {
  return zipTemplateDir(root, zipPath, listSkillTemplateNames(root));
}
