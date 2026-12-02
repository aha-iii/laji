// laji.plugin.toml parser (mirrors crates/laji-plugin).

export interface PluginManifest {
  plugin: {
    id: string;
    name: string;
    version: string;
    min_laji?: string;
    description?: string;
  };
  permissions?: {
    network?: string[];
  };
  contributions?: PluginContributions;
}

export interface PluginContributions {
  skills?: Array<{ path: string }>;
  mcp?: Array<{
    name: string;
    transport?: string;
    url?: string;
    command?: string;
    args?: string[];
  }>;
  rules?: Array<{ path: string }>;
  /** P2: parsed and recorded in registry; runtime apply not yet wired. */
  workbench?: Array<{ id: string; title?: string; entry?: string }>;
  context_layers?: Array<{ id: string; path: string }>;
  experts?: Array<{ id: string; path: string }>;
  /**
   * 长驻外部程序（桌宠 / 托盘 / 后台服务）。主进程 supervisor 托管其生命周期，
   * 与应用同启同停；`command` 支持 `${plugin}` 与 `${env:NAME}` 占位。
   */
  apps?: Array<{
    id: string;
    name?: string;
    command: string;
    args?: string[];
    workdir?: string;
    autostart?: boolean;
  }>;
}

const MANIFEST_NAME = "laji.plugin.toml";

export function pluginManifestFileName(): string {
  return MANIFEST_NAME;
}

/** Parse v1 laji.plugin.toml (array tables via regex). */
export function parsePluginManifest(text: string): PluginManifest {
  const plugin: PluginManifest["plugin"] = { id: "", name: "", version: "" };
  const permissions: NonNullable<PluginManifest["permissions"]> = { network: [] };
  const contributions: PluginContributions = {
    skills: [],
    mcp: [],
    rules: [],
    workbench: [],
    context_layers: [],
    experts: [],
    apps: [],
  };

  for (const block of text.matchAll(/\[plugin\]([\s\S]*?)(?=\[|$)/g)) {
    const body = block[1] ?? "";
    plugin.id = body.match(/id\s*=\s*"([^"]+)"/)?.[1] ?? plugin.id;
    plugin.name = body.match(/name\s*=\s*"([^"]+)"/)?.[1] ?? plugin.name;
    plugin.version = body.match(/version\s*=\s*"([^"]+)"/)?.[1] ?? plugin.version;
    plugin.min_laji = body.match(/min_laji\s*=\s*"([^"]+)"/)?.[1];
    plugin.description = body.match(/description\s*=\s*"([^"]+)"/)?.[1];
  }

  for (const block of text.matchAll(/\[\[contributions\.skills\]\]([\s\S]*?)(?=\[\[|$)/g)) {
    const p = block[1]?.match(/path\s*=\s*"([^"]+)"/)?.[1];
    if (p) contributions.skills!.push({ path: p });
  }
  for (const block of text.matchAll(/\[\[contributions\.mcp\]\]([\s\S]*?)(?=\[\[|$)/g)) {
    const body = block[1] ?? "";
    contributions.mcp!.push({
      name: body.match(/name\s*=\s*"([^"]+)"/)?.[1] ?? "",
      transport: body.match(/transport\s*=\s*"([^"]+)"/)?.[1],
      url: body.match(/url\s*=\s*"([^"]+)"/)?.[1],
      command: body.match(/command\s*=\s*"([^"]+)"/)?.[1],
    });
  }
  for (const block of text.matchAll(/\[\[contributions\.rules\]\]([\s\S]*?)(?=\[\[|$)/g)) {
    const p = block[1]?.match(/path\s*=\s*"([^"]+)"/)?.[1];
    if (p) contributions.rules!.push({ path: p });
  }
  for (const block of text.matchAll(/\[\[contributions\.workbench\]\]([\s\S]*?)(?=\[\[|$)/g)) {
    const body = block[1] ?? "";
    const id = body.match(/id\s*=\s*"([^"]+)"/)?.[1];
    if (id) {
      contributions.workbench!.push({
        id,
        title: body.match(/title\s*=\s*"([^"]+)"/)?.[1],
        entry: body.match(/entry\s*=\s*"([^"]+)"/)?.[1],
      });
    }
  }
  for (const block of text.matchAll(/\[\[contributions\.context_layers\]\]([\s\S]*?)(?=\[\[|$)/g)) {
    const body = block[1] ?? "";
    const id = body.match(/id\s*=\s*"([^"]+)"/)?.[1];
    const p = body.match(/path\s*=\s*"([^"]+)"/)?.[1];
    if (id && p) contributions.context_layers!.push({ id, path: p });
  }
  for (const block of text.matchAll(/\[\[contributions\.experts\]\]([\s\S]*?)(?=\[\[|$)/g)) {
    const body = block[1] ?? "";
    const id = body.match(/id\s*=\s*"([^"]+)"/)?.[1];
    const p = body.match(/path\s*=\s*"([^"]+)"/)?.[1];
    if (id && p) contributions.experts!.push({ id, path: p });
  }

  for (const block of text.matchAll(/\[\[contributions\.apps\]\]([\s\S]*?)(?=\[\[|$)/g)) {
    const body = block[1] ?? "";
    const id = body.match(/id\s*=\s*"([^"]+)"/)?.[1];
    const command = body.match(/command\s*=\s*"([^"]+)"/)?.[1];
    if (!id || !command) continue;
    const argsRaw = body.match(/args\s*=\s*\[([\s\S]*?)\]/)?.[1] ?? "";
    contributions.apps!.push({
      id,
      name: body.match(/name\s*=\s*"([^"]+)"/)?.[1],
      command,
      args: [...argsRaw.matchAll(/"([^"]*)"/g)].map((m) => m[1]!),
      workdir: body.match(/workdir\s*=\s*"([^"]+)"/)?.[1],
      autostart: (body.match(/autostart\s*=\s*(true|false)/)?.[1] ?? "true") === "true",
    });
  }

  const net = text.match(/\[permissions\][\s\S]*?network\s*=\s*\[([\s\S]*?)\]/);
  if (net?.[1]) {
    permissions.network = [...net[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
  }

  validateManifest({ plugin, permissions, contributions });
  return { plugin, permissions, contributions };
}

function validateManifest(m: PluginManifest): void {
  const id = m.plugin.id.trim();
  if (id === "" || !id.includes(".")) throw new Error("plugin.id is required (reverse-DNS form)");
  if (m.plugin.version.trim() === "") throw new Error("plugin.version is required");
}

export function ruleDestFileName(pluginId: string, sourcePath: string): string {
  const base = sourcePath.replace(/\\/g, "/").split("/").pop() ?? "rule.mdc";
  const safeId = pluginId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return `${safeId}--${base}`;
}

export function expertDestFileName(pluginId: string, expertId: string): string {
  const safePlugin = pluginId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const safeExpert = expertId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return `${safePlugin}--${safeExpert}.md`;
}

export function contextLayerDestFileName(pluginId: string, layerId: string): string {
  const safePlugin = pluginId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const safeLayer = layerId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return `${safePlugin}--${safeLayer}.md`;
}
