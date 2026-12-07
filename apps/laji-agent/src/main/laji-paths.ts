// Local laji data/config root — mirrors `laji_core::config_dir()` / `data_dir()`.
//
// The root itself and the shared asset dirs (skills / experts / registries) are defined
// once in `@laji/client-core/shared/laji-assets`, the same module the Laji Code extension
// uses. Only Agent-only locations are defined here.

import * as os from "node:os";
import * as path from "node:path";

import {
  globalExpertsDir as sharedGlobalExpertsDir,
  globalSkillsDir as sharedGlobalSkillsDir,
  expertsRegistryPath as sharedExpertsRegistryPath,
  lajiRoot as sharedLajiRoot,
  skillsRegistryPath as sharedSkillsRegistryPath,
  workspaceSkillsDir as sharedWorkspaceSkillsDir,
  workspaceUserRulesDir as sharedWorkspaceUserRulesDir,
} from "@laji/client-core/shared/laji-assets";

/** Same directory as `config.toml` and daemon state (not `~/.config` on Unix). */
export function lajiRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  return sharedLajiRoot(env, platform, home);
}

export function globalPluginRulesDir(): string {
  return path.join(lajiRoot(), "rules");
}

export function globalExpertsDir(): string {
  return sharedGlobalExpertsDir(lajiRoot());
}

export function globalContextLayersDir(): string {
  return path.join(lajiRoot(), "context-layers");
}

export function expertsRegistryPath(): string {
  return sharedExpertsRegistryPath(lajiRoot());
}

/** Team topology (lead + roster + SOP routes) for installed team packs. */
export function teamsRegistryPath(): string {
  return path.join(lajiRoot(), "teams-registry.json");
}

/** Avatars copied out of expert packs, addressed by file name from compiled front matter. */
export function globalExpertAvatarsDir(): string {
  return path.join(lajiRoot(), "expert-avatars");
}

/** Pack-relative `assets/` folders copied out on install, one directory per expert id. */
export function globalExpertAssetsDir(): string {
  return path.join(lajiRoot(), "expert-assets");
}

/**
 * Pack-relative `bin/` folders copied out on install, one directory per expert id.
 *
 * Deliberately a sibling of `expert-assets/` rather than a subfolder of it: assets are inert
 * reference material the model only reads, while these are executables it may run — keeping
 * them in separate trees means "delete the read-only stuff" can never take out a script.
 */
export function globalExpertBinDir(): string {
  return path.join(lajiRoot(), "expert-bin");
}

/** Ledger of what each installed expert contributed to the skills catalog / assets dir. */
export function expertBundlesRegistryPath(): string {
  return path.join(lajiRoot(), "expert-bundles.json");
}

export function globalSkillsDir(): string {
  return sharedGlobalSkillsDir(lajiRoot());
}

/** 工作区技能目录 `<ws>/.laji/skills`（与 daemon 的 `workspace_laji_skills_dir` 同源）。 */
export function workspaceSkillsDir(workspaceRoot: string): string {
  return sharedWorkspaceSkillsDir(workspaceRoot);
}

export function skillsRegistryPath(): string {
  return sharedSkillsRegistryPath(lajiRoot());
}

export function pluginsInstallRoot(): string {
  return path.join(lajiRoot(), "plugins");
}

/**
 * 插件内嵌独立客户端产物的落盘根。与 `plugins/` 分开：独立客户端可能长期运行、
 * 自己占着目录，放插件版本目录里会让卸载/升级撞上占用；这里按 `apps/<pluginId>/` 隔离。
 */
export function pluginAppsInstallRoot(): string {
  return path.join(lajiRoot(), "apps");
}

export function pluginsRegistryPath(): string {
  return path.join(lajiRoot(), "plugins-registry.json");
}

export function skillHubCacheDir(): string {
  return path.join(lajiRoot(), "skillhub");
}

export function pluginHubCacheDir(): string {
  return path.join(lajiRoot(), "pluginhub");
}

/** Mirrors `laji_core::memory::global_memory_path()` → `data_dir()/memory.md`. */
export function globalMemoryPath(): string {
  return path.join(lajiRoot(), "memory.md");
}

/** Mirrors `laji_core::global_user_rules_dir()` → `config_dir()/user-rules/`. */
export function globalUserRulesDir(): string {
  return path.join(lajiRoot(), "user-rules");
}

export function globalUserRulesDefaultFile(): string {
  return path.join(globalUserRulesDir(), "user.md");
}

/** Mirrors `laji_core::workspace_user_rules_dir()` → `<workspace>/.laji/rules/`. */
export function workspaceUserRulesDir(workspaceRoot: string): string {
  return sharedWorkspaceUserRulesDir(workspaceRoot);
}

export function workspaceUserRulesDefaultFile(workspaceRoot: string): string {
  return path.join(workspaceUserRulesDir(workspaceRoot), "user.md");
}
