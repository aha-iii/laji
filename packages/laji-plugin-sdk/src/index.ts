/**
 * Laji plugin SDK (v1): manifest shape and `definePlugin` placeholder for pack authors.
 */

export interface PluginMeta {
  id: string;
  name: string;
  version: string;
  min_laji?: string;
  description?: string;
}

export interface PluginPermissions {
  network?: string[];
}

export interface SkillContribution {
  path: string;
}

export interface McpContribution {
  name: string;
  transport?: "http" | "stdio";
  url?: string;
  command?: string;
  args?: string[];
}

export interface RuleContribution {
  path: string;
}

/** P2: Desktop workbench panel — parsed in manifest, UI Host not yet wired. */
export interface WorkbenchContribution {
  id: string;
  title?: string;
  entry?: string;
}

/** P2: Context Plane layer — parsed in manifest, engine hook not yet wired. */
export interface ContextLayerContribution {
  id: string;
  path: string;
}

/** P2: Expert persona pack — parsed in manifest, hub tab not yet wired. */
export interface ExpertContribution {
  id: string;
  path: string;
}

export interface PluginContributions {
  skills?: SkillContribution[];
  mcp?: McpContribution[];
  rules?: RuleContribution[];
  workbench?: WorkbenchContribution[];
  context_layers?: ContextLayerContribution[];
  experts?: ExpertContribution[];
}

export interface PluginManifestDoc {
  plugin: PluginMeta;
  permissions?: PluginPermissions;
  contributions?: PluginContributions;
}

/** Authoring helper; does not write files — use in build scripts or docs. */
export function definePlugin(doc: PluginManifestDoc): PluginManifestDoc {
  const id = doc.plugin.id.trim();
  if (!id.includes(".")) throw new Error("plugin.id must use reverse-DNS form");
  if (doc.plugin.version.trim() === "") throw new Error("plugin.version is required");
  return doc;
}

export const MANIFEST_FILE = "laji.plugin.toml";

/** Global L0 rules dir filename when installed (Desktop applies on enable). */
export function ruleDestFileName(pluginId: string, sourcePath: string): string {
  const base = sourcePath.replace(/\\/g, "/").split("/").pop() ?? "rule.mdc";
  const safeId = pluginId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return `${safeId}--${base}`;
}
