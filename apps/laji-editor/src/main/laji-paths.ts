// Local laji data/config root — mirrors `laji_core::config_dir()` / `data_dir()`.

import * as os from "node:os";
import * as path from "node:path";

/** Same directory as `config.toml` and daemon state (not `~/.config` on Unix). */
export function lajiRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = os.homedir(),
): string {
  const override = env.LAJI_CONFIG_DIR?.trim() || env.LAJI_DATA_DIR?.trim();
  if (override) return override;
  if (platform === "win32") {
    const root =
      env.LOCALAPPDATA && env.LOCALAPPDATA !== ""
        ? env.LOCALAPPDATA
        : env.USERPROFILE && env.USERPROFILE !== ""
          ? path.join(env.USERPROFILE, "AppData", "Local")
          : os.tmpdir();
    return path.join(root, "laji");
  }
  return path.join(home, ".local", "share", "laji");
}

export function globalPluginRulesDir(): string {
  return path.join(lajiRoot(), "rules");
}

export function globalExpertsDir(): string {
  return path.join(lajiRoot(), "experts");
}

export function globalContextLayersDir(): string {
  return path.join(lajiRoot(), "context-layers");
}

export function expertsRegistryPath(): string {
  return path.join(lajiRoot(), "experts-registry.json");
}

export function globalSkillsDir(): string {
  return path.join(lajiRoot(), "skills");
}

export function skillsRegistryPath(): string {
  return path.join(lajiRoot(), "skills-registry.json");
}

export function pluginsInstallRoot(): string {
  return path.join(lajiRoot(), "plugins");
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
