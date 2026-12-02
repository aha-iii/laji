// DSH 包的「先读后装」：安装前从包里读出它会要求什么。
//
// 三件事都不执行插件代码：
//   1. `readDshMeta` —— package.json 的 `dsh` 字段（客户端入口、profile patch、
//      兼容性声明），决定这个包有没有浏览器半、要不要挂常驻宿主；
//   2. `summarizeCordisPatch` —— 上游 `cordis.patch.yml` 做的是「往 profile 名单
//      里插一条」，等价于 Laji 的 workbench 条目；插进来的 config 能当 settings
//      默认值用，其余动作（update / remove / 带 service 的 insert）我们做不了，
//      得如实记账而不是静默丢掉；
//   3. `scanHostServices` —— 宿主半用到的 `ctx.*` 服务，与桥真正提供的面对比。
//
// 为什么全静态：安装时跑一次插件是另一种代价（它可能读盘、联网、最长 30s），
// 而这里只要回答「装了之后会不会有一个按钮永远是黑的」。

import * as fs from "node:fs";
import * as path from "node:path";

import { BRIDGE_HOST_SERVICES } from "./dsh-bridge";

/** `package.json` 的 `dsh` 字段，宽松解析：上游没有 schema，字段名各版本不一。 */
export interface DshMeta {
  /** 原始字段；没写就是 null。 */
  raw: Record<string, unknown> | null;
  /** 浏览器半声明的客户端服务（`@deepseek-ai/dsh-client-*`）。 */
  clientInject: string[];
  /** `dsh.client.entry` 明确指了文件时用它，否则交给入口探测。 */
  clientEntry: string | null;
  /** profile patch 的相对路径（`dsh.bundle.patch`）。 */
  bundlePatch: string | null;
  /** `dsh.compatibility.dsh` 之类的版本声明，只用于提示。 */
  compatibility: Record<string, string>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
  } catch {
    return null;
  }
}

function strList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === "string" && v.trim() !== "");
}

export function readDshMeta(root: string): DshMeta {
  const pkg = readJson(path.join(root, "package.json"));
  const dsh = isRecord(pkg) && isRecord(pkg.dsh) ? pkg.dsh : null;
  if (dsh === null) {
    return { raw: null, clientInject: [], clientEntry: null, bundlePatch: null, compatibility: {} };
  }
  const client = isRecord(dsh.client) ? dsh.client : null;
  const bundle = isRecord(dsh.bundle) ? dsh.bundle : null;
  const compat = isRecord(dsh.compatibility) ? dsh.compatibility : null;
  const compatibility: Record<string, string> = {};
  for (const [key, value] of Object.entries(compat ?? {})) {
    if (typeof value === "string") compatibility[key] = value;
  }
  // `dsh.client.entry` / `dsh.client.main` / `dsh.client.import` 三种写法都见过，
  // 也见过 `dsh.client` 直接是字符串（就是入口路径）。
  const clientEntry =
    typeof dsh.client === "string"
      ? dsh.client
      : typeof client?.entry === "string"
        ? client.entry
        : typeof client?.main === "string"
          ? client.main
          : typeof client?.import === "string"
            ? client.import
            : null;
  return {
    raw: dsh,
    clientInject: strList(client?.inject),
    clientEntry,
    bundlePatch: typeof bundle?.patch === "string" ? bundle.patch : null,
    compatibility,
  };
}

export type PatchScalar = string | number | boolean;

/**
 * 宿主入口（相对包根）。与 `plugin-remote.ts` 的 findHostEntry 同一套候选，
 * 但返回相对路径 —— 清单和 keep 集合都按相对路径讲话。
 */
export function findHostEntryRel(root: string): string | null {
  const pkg = readJson(path.join(root, "package.json"));
  const main = isRecord(pkg) && typeof pkg.main === "string" ? pkg.main : "";
  const candidates = [main, "index.js", "index.mjs", "lib/index.js", "dist/index.js", "server.js"].filter(
    (c): c is string => typeof c === "string" && c !== "",
  );
  for (const rel of candidates) {
    const file = path.resolve(root, rel);
    try {
      if (fs.statSync(file).isFile()) return rel;
    } catch {
      /* try next */
    }
  }
  return null;
}

export interface CordisPatchSummary {
  /** 名册插入项 id —— 这些正是 Laji 用 workbench 条目承载的东西。 */
  inserts: string[];
  /**
   * 能直接当桥 settings 默认值的标量，按 patch 条目 id 分组：
   * `{ "<id>": { key: value } }`，落盘成包内的 `dsh-settings.json`。
   * 分组而不是平铺，是因为插件读的是自己的 namespace。
   */
  settings: Record<string, Record<string, PatchScalar>>;
  /** 我们做不了的 patch 动作，写进清单让卡片说明。 */
  unsupported: string[];
}

/**
 * 解析 `cordis.patch.yml`。
 *
 * 不引 YAML 依赖：这个文件在本项目见过的所有样本里只有「- insert: → - id/name
 * [+ config] 」这一层。行解析器对更复杂的形式只会少认几个键，不会误转 ——
 * 认不出的整行进 unsupported，宁可少转也不假装转对了。
 */
export function summarizeCordisPatch(root: string, rel: string | null): CordisPatchSummary {
  const out: CordisPatchSummary = { inserts: [], settings: {}, unsupported: [] };
  if (rel === null || rel === "") return out;
  const file = path.resolve(root, rel);
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    out.unsupported.push(`cordis.patch.yml 缺失（声明的是 ${rel}）`);
    return out;
  }

  let action = "";
  /** config 块的缩进，>=0 时表示正处在 config 里。 */
  let configIndent = -1;
  /** config 内部键的缩进；比它更深的行是嵌套结构，不是本层标量。 */
  let keyIndent = -1;
  let currentId = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\t/g, "  ");
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();

    if (configIndent >= 0) {
      if (indent > configIndent) {
        if (keyIndent < 0) keyIndent = indent;
        const hit = /^([A-Za-z_][\w.-]*)\s*:\s*(.*?)\s*$/.exec(body);
        const key = hit?.[1];
        const raw = hit?.[2] ?? "";
        // 只收本层键。深层子键拍平上去会让插件读到多出来的扁平键，而它真正
        // 读的 `a.b` 仍然不存在 —— 比少转更糟，所以整块记缺口。
        if (key !== undefined && indent === keyIndent) {
          const scalar = raw === "" ? null : scalarOf(raw);
          if (scalar !== null) {
            const bucket = (out.settings[currentId || "default"] ??= {});
            bucket[key] = scalar;
          } else {
            out.unsupported.push(`${currentId}.${key} 不是标量，无法转成 settings 默认值`);
          }
        }
        continue;
      }
      configIndent = -1;
      keyIndent = -1;
    }

    const actionHit = /^-\s*([A-Za-z_][\w-]*)\s*:\s*$/.exec(body);
    if (actionHit !== null && actionHit[1] !== undefined) {
      action = actionHit[1];
      if (action !== "insert") out.unsupported.push(`patch 动作 ${action}（只支持 insert）`);
      continue;
    }
    const idHit = /^-\s*id\s*:\s*(.+?)\s*$/.exec(body);
    if (idHit !== null && idHit[1] !== undefined) {
      currentId = scalarOf(idHit[1])?.toString() ?? idHit[1];
      if (action === "insert") out.inserts.push(currentId);
      continue;
    }
    if (/^config\s*:\s*$/.test(body)) {
      configIndent = indent;
      continue;
    }
  }
  return out;
}

function scalarOf(raw: string): string | number | boolean | null {
  const value = raw.replace(/^["']|["']$/g, "").trim();
  if (value === "") return null;
  if (value === "true") return true;
  if (value === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value);
  if (/^[[{]/.test(value)) return null;
  return value;
}

/**
 * DSH 宿主服务的已知名字。只有出现在这里的 `ctx.<name>` 才会被算成需求 ——
 * 否则插件自己的 `ctx.petState` 也会被当成「缺一个服务」。
 */
const KNOWN_HOST_SERVICES = new Set<string>([
  ...BRIDGE_HOST_SERVICES,
  "agents",
  "sessions",
  "messages",
  "policy",
  "workspace",
  "timeline",
  "net",
  "shell",
  "fs",
  "jobs",
  "tasks",
  "model",
  "prompts",
  "skills",
  "plugins",
  "profiles",
]);

export interface ServiceScan {
  /** 宿主半实际用到的已知服务。 */
  used: string[];
  /** 其中桥接不住、装上就会缺能力的那几个。 */
  missing: string[];
}

/**
/**
 * 桥自带替身的上游包。与 `static/bridge/dsh-bridge.mjs` 的 `STUBS` 键保持同步：
 * 这里多一个，就会把能跑的包报成缺模块；少一个，包会一声不响地 import 失败。
 */
export const BRIDGE_STUB_MODULES = ["@deepseek-ai/schemastery", "@deepseek-ai/dsh-credentials", "@deepseek-ai/cordis"];

export interface ModuleScan {
  /** 入口直接 import 的上游模块。 */
  used: string[];
  /** 其中桥没做替身的。 */
  missing: string[];
}

/**
 * 扫宿主入口 import 了哪些 `@deepseek-ai/*`。
 *
 * 服务层探针看不出这一层：dsh-pet 的入口没用任何 `ctx.xxx` 缺口服务，只在第 3 行
 * `import { resolveDshHome } from "@deepseek-ai/dsh-home-paths"` —— 桥一加载就是
 * ERR_MODULE_NOT_FOUND。只报服务归服务，用户点安装后看到的却是进程立即退出。
 */
export function scanHostModules(root: string, entryRel: string | null): ModuleScan {
  if (entryRel === null || entryRel === "") return { used: [], missing: [] };
  let text: string;
  try {
    const full = path.resolve(root, entryRel);
    if (fs.statSync(full).size > 2 * 1024 * 1024) return { used: [], missing: [] };
    text = fs.readFileSync(full, "utf8");
  } catch {
    return { used: [], missing: [] };
  }

  const used = new Set<string>();
  const patterns = [
    /\bfrom\s*["'](@deepseek-ai\/[\w.-]+)["']/g,
    /\brequire\(\s*["'](@deepseek-ai\/[\w.-]+)["']\s*\)/g,
    /\bimport\(\s*["'](@deepseek-ai\/[\w.-]+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const hit of text.matchAll(pattern)) {
      const name = hit[1];
      if (name !== undefined) used.add(name);
    }
  }

  const stubbed = new Set(BRIDGE_STUB_MODULES);
  const usedList = [...used].sort();
  return { used: usedList, missing: usedList.filter((name) => !stubbed.has(name)) };
}

/** 扫宿主入口用了哪些服务。
 *
 * 只看入口与同目录一层的 JS：`inject = [...]` 一定写在入口里，`ctx.*` 的调用
 * 也绝大多数在那儿。扫整棵树会把 `client.js` 的渲染层服务混进来，那是另一条
 * 通路（dsh-client-services.ts），不该计成宿主缺口。
 */
export function scanHostServices(root: string, entryRel: string | null): ServiceScan {
  const files: string[] = [];
  if (entryRel !== null && entryRel !== "") files.push(path.resolve(root, entryRel));
  try {
    for (const name of fs.readdirSync(root)) {
      if (!/\.(?:m?js|cjs)$/.test(name)) continue;
      const full = path.join(root, name);
      if (!files.includes(full)) files.push(full);
    }
  } catch {
    /* unreadable dir: only the entry is scanned */
  }

  const used = new Set<string>();
  for (const file of files.slice(0, 4)) {
    let text: string;
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024) continue;
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const hit of text.matchAll(/\bctx\.([A-Za-z_$][\w$]*)/g)) {
      const name = hit[1];
      if (name !== undefined && KNOWN_HOST_SERVICES.has(name)) used.add(name);
    }
    for (const hit of text.matchAll(/\binject\s*[:=]\s*\[([^\]]*)\]/g)) {
      const list = hit[1];
      if (list === undefined) continue;
      for (const name of list.split(",")) {
        const clean = name.replace(/["'\s]/g, "");
        if (KNOWN_HOST_SERVICES.has(clean)) used.add(clean);
      }
    }
  }

  const supported = new Set<string>(BRIDGE_HOST_SERVICES);
  const usedList = [...used].sort();
  return { used: usedList, missing: usedList.filter((name) => !supported.has(name)) };
}
