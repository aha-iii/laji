// Desktop side of the astrbot bridge (see `static/bridge/astrbot-bridge.py`).
//
// AstrBot 的插件是 Python（main.py + metadata.yaml），import 的是 AstrBot 框架
// 自己的 `astrbot.*` 模块。桥用 stub 把这套模块装进 sys.modules，让插件以为自己
// 跑在 AstrBot 里，再把 @filter.command / @filter.llm_tool 暴露成 stdio MCP。
// 这里的职责和 dsh-bridge.ts 一致：
//   1. 定位桥脚本与 Python 解释器；
//   2. 依赖（requirements.txt）→ 插件目录内建 venv + pip 安装；
//   3. 安装期 probe：--list 拿 handler 清单，证明"装了真能跑"。

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface BridgeTool {
  name: string;
  description: string;
  inputSchema: unknown;
}

export interface AstrbotProbe {
  ok: boolean;
  tools: BridgeTool[];
  /** 失败时的原因（缺 Python / 依赖缺失 / 没注册出 handler）。 */
  error?: string;
  /** 失败属网络/安装类，重试有意义（区别于插件自身代码问题）。 */
  retryable?: boolean;
}

const SCRIPT_NAME = "astrbot-bridge.py";

/**
 * pip 源候选。
 *
 * 原来写死清华源，结果遇到「清华不通、阿里正常」的网络时，pip 一律回
 * `Could not find a version that satisfies the requirement …` —— 看起来像插件
 * 依赖写错了，其实是索引没连上，插件就永远装不完。跟 GitHub 归档同一个毛病：
 * 单一源就是单点。
 *
 * 第一家当 `-i`，其余作 `--extra-index-url`：pip 会自己降级（实测主源超时、
 * 备用源可用时仍能装上）。顺序按本机实测延迟排。
 */
export const PIP_INDEX_MIRRORS = [
  "https://mirrors.aliyun.com/pypi/simple",
  "https://mirrors.ustc.edu.cn/pypi/simple",
  "https://pypi.org/simple",
];

export const DEFAULT_PIP_INDEX_URL = PIP_INDEX_MIRRORS[0]!;

/** `-i` + 备用源；`LAJI_PIP_INDEX_URL` 显式指定时只认它。 */
function pipIndexArgs(): string[] {
  const override = process.env.LAJI_PIP_INDEX_URL?.trim();
  if (override !== undefined && override !== "") return ["-i", override];
  const [first, ...rest] = PIP_INDEX_MIRRORS;
  return ["-i", first!, ...rest.flatMap((url) => ["--extra-index-url", url])];
}

/** Locate the bundled bridge script — same layout rules as the dsh bridge. */
export function resolveAstrbotBridgeScript(): string {
  const override = process.env.LAJI_ASTRBOT_BRIDGE_SCRIPT;
  if (override !== undefined && override.trim() !== "" && fs.existsSync(override)) return override;
  const candidates = [
    path.join(__dirname, "..", "bridge", SCRIPT_NAME),
    // Dev: `src/main` is the module dir, the source tree keeps the script in static/.
    path.join(__dirname, "..", "..", "static", "bridge", SCRIPT_NAME),
    path.join(__dirname, "..", "..", "bridge", SCRIPT_NAME),
  ].map((p) => p.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`));
  return candidates.find((p) => fs.existsSync(p)) ?? candidates[0]!;
}

export interface PythonCommand {
  command: string;
  /** `py -3` 这类启动器需要的前置参数；普通解释器为空。 */
  args: string[];
}

function tryPython(command: string, args: string[]): PythonCommand | null {
  try {
    const res = spawnSync(command, [...args, "--version"], {
      timeout: 10_000,
      encoding: "utf8",
      windowsHide: true,
    });
    // `python --version` 打到 stdout（新）或 stderr（老）；进程能跑、版本号出现即算数。
    const text = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    if (res.error !== undefined || !/Python\s+\d/.test(text)) return null;
    return { command, args };
  } catch {
    return null;
  }
}

let pythonCache: PythonCommand | null | undefined;

/**
 * Windows 上 python.org 安装器默认落的目录。很多人在官方安装器里没勾
 * "Add python.exe to PATH"：`where python` 什么都没有，解释器却好好躺在
 * `%LOCALAPPDATA%\Programs\Python\Python312` 里。只查 PATH 会得出「本机没
 * Python」的错误结论，插件 MCP 就带着 `program not found` 挂掉。
 */
function windowsPythonCandidates(): PythonCommand[] {
  const { LOCALAPPDATA, ProgramFiles } = process.env;
  const roots: string[] = [];
  if (LOCALAPPDATA !== undefined) roots.push(path.join(LOCALAPPDATA, "Programs", "Python"));
  if (ProgramFiles !== undefined) roots.push(ProgramFiles);
  roots.push("C:\\");

  const hits: { version: number; cmd: PythonCommand }[] = [];
  for (const root of roots) {
    let names: string[];
    try {
      names = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      const m = /^Python(3\d{2})$/i.exec(name);
      if (m === null) continue;
      const exe = path.join(root, name, "python.exe");
      if (!fs.existsSync(exe)) continue;
      hits.push({ version: Number(m[1]), cmd: { command: exe, args: [] } });
    }
  }
  // 3.12 先来（wheel 覆盖最全），其余按版本从低到高：3.14 这类太新的兜底，
  // 但别抢在稳定版前面。
  hits.sort((a, b) => (a.version === 312 ? -1 : b.version === 312 ? 1 : a.version - b.version));

  const out = hits.map((h) => h.cmd);
  // py 启动器（有的机器只装了 Launcher）。它自己会挑 3.x。
  for (const launcher of [
    LOCALAPPDATA === undefined ? null : path.join(LOCALAPPDATA, "Programs", "Python", "Launcher", "py.exe"),
    path.join(process.env.SystemRoot ?? "C:\\Windows", "py.exe"),
  ]) {
    if (launcher !== null && fs.existsSync(launcher)) out.push({ command: launcher, args: ["-3"] });
  }
  return out;
}

/** 系统里找一个可用的 Python 3。LAJI_PYTHON 覆盖一切。 */
export function findPython(): PythonCommand | null {
  if (pythonCache !== undefined) return pythonCache;
  const override = process.env.LAJI_PYTHON?.trim();
  if (override !== undefined && override !== "") {
    pythonCache = { command: override, args: [] };
    return pythonCache;
  }
  const candidates: PythonCommand[] = [
    { command: "python3", args: [] },
    { command: "python", args: [] },
  ];
  if (process.platform === "win32") {
    candidates.push({ command: "py", args: ["-3"] });
    // PATH 上没有再看安装目录：漏勾 "Add python.exe to PATH" 是常见情况。
    candidates.push(...windowsPythonCandidates());
  }
  for (const candidate of candidates) {
    const hit = tryPython(candidate.command, candidate.args);
    if (hit !== null) {
      pythonCache = hit;
      return pythonCache;
    }
  }
  pythonCache = null;
  return null;
}

/**
 * 忘掉上一次的探测结论：装完 Python 或改了 LAJI_PYTHON 必须调一次，
 * 否则缓存里的 null 会让新装的解释器一直看不见。
 */
export function forgetPython(): void {
  pythonCache = undefined;
}

/** 插件 venv 里的解释器；venv 不存在时返回 null。 */
export function venvPython(pluginDir: string): PythonCommand | null {
  const rel =
    process.platform === "win32" ? path.join(".venv", "Scripts", "python.exe") : path.join(".venv", "bin", "python");
  const abs = path.join(pluginDir, rel);
  return fs.existsSync(abs) ? { command: abs, args: [] } : null;
}

/** 优先用插件 venv（依赖装在里面），没有 venv 才落到系统 Python。 */
export function pythonForPlugin(pluginDir: string): PythonCommand {
  return venvPython(pluginDir) ?? findPython() ?? { command: "python", args: [] };
}

export interface EnsureVenvResult {
  ok: boolean;
  error?: string;
}

function lastLines(text: string, count = 4): string {
  const lines = (text ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  return lines.slice(-count).join("；");
}

/**
 * AstrBot 本体自带、插件默认当「一定有」的包：import 名 → pip 包名。
 *
 * 插件作者不会把这些写进 requirements.txt（AstrBot 镜像里本来就有），可我们的
 * venv 是空的，缺一个就在 import 阶段炸。桥报出缺谁之后，按这张表补装。
 * 只认白名单：让插件仓库的一句话决定装什么包，等于把供应链交给它。
 */
const MODULE_TO_DIST: Record<string, string> = {
  yaml: "pyyaml",
  PIL: "pillow",
  cv2: "opencv-python-headless",
  Crypto: "pycryptodome",
  dateutil: "python-dateutil",
  aiohttp: "aiohttp",
  bs4: "beautifulsoup4",
  lxml: "lxml",
  requests: "requests",
  httpx: "httpx",
  mcp: "mcp",
  aiosqlite: "aiosqlite",
  apscheduler: "apscheduler",
  quart: "quart",
  uvicorn: "uvicorn",
};

/**
 * AstrBot 运行时自带的「基础依赖」：插件几乎都默认它们在，谁也不会写进
 * requirements.txt。
 *
 * 只在**第二轮**补装时使用。插件缺宿主依赖往往不是一个两个（大香蕉实测：
 * yaml → aiohttp → PIL → bs4 一轮一个），一次一个 pip 装法要反复 probe 四五轮，
 * 每轮都得重跑插件 import（大插件几秒起步）。第二轮起一把装齐，通常两轮收敛。
 *
 * 第一批仍只装当前那一个 —— 只缺 yaml 的小插件不该为此多装十个包。
 */
export const ASTRBOT_BASELINE_MODULES = [
  "yaml",
  "aiohttp",
  "PIL",
  "bs4",
  "requests",
  "dateutil",
  "httpx",
  "apscheduler",
  "aiosqlite",
  "mcp",
  "quart",
];

/** 从桥的报错里认出「缺哪个顶层模块」；`astrbot.*` 是 stub 缺口，装包解决不了。 */
export function missingPythonModule(error: string | undefined): string | null {
  if (error === undefined) return null;
  const match = /No module named '([A-Za-z0-9_.]+)'/.exec(error);
  if (match === null) return null;
  const top = match[1]!.split(".")[0]!;
  return top === "astrbot" || top === "laji_astrbot_plugin" ? null : top;
}

/** 建 `.venv`（幂等）。没有 Python 时给出能看懂的原因。 */
function createVenv(pluginDir: string): EnsureVenvResult {
  if (venvPython(pluginDir) !== null) return { ok: true };
  const base = findPython();
  if (base === null) {
    return {
      ok: false,
      error: "没有找到可用的 Python 3（PATH 上没有 python/python3/py）。装一个 Python 或用 LAJI_PYTHON 指定路径后重试。",
    };
  }
  const mk = spawnSync(base.command, [...base.args, "-m", "venv", ".venv"], {
    cwd: pluginDir,
    timeout: 180_000,
    encoding: "utf8",
    windowsHide: true,
  });
  if (mk.error !== undefined || venvPython(pluginDir) === null) {
    return { ok: false, error: `venv 创建失败：${mk.error?.message ?? (lastLines(mk.stderr ?? "") || "未知原因")}` };
  }
  return { ok: true };
}

/** 在插件的 venv 里 pip install 一小组参数；失败原因带索引列表。 */
function runPip(pluginDir: string, args: string[], what: string): EnsureVenvResult {
  const venv = venvPython(pluginDir);
  if (venv === null) return { ok: false, error: "插件 venv 不可用" };
  const pip = spawnSync(
    venv.command,
    [
      "-m",
      "pip",
      "install",
      "--disable-pip-version-check",
      ...pipIndexArgs(),
      // 主源挂了别干等：pip 自己会转去 extra-index，这里只负责把单次等待压住。
      "--retries",
      "2",
      "--timeout",
      "15",
      ...args,
    ],
    {
      cwd: pluginDir,
      timeout: 600_000,
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    },
  );
  if (pip.error !== undefined || pip.status !== 0) {
    return {
      ok: false,
      error: `${what} 失败（索引：${process.env.LAJI_PIP_INDEX_URL?.trim() || PIP_INDEX_MIRRORS.join(" / ")}）：${pip.error?.message ?? (lastLines(pip.stderr ?? "") || lastLines(pip.stdout ?? "") || `exit ${pip.status}`)}`,
    };
  }
  return { ok: true };
}

/**
 * `requirements.txt` 存在时：在插件目录建 `.venv` 并 pip install。
 * 已建好（重装/续装）直接返回 ok，幂等。
 *
 * 没有 requirements.txt 就什么都不做 —— 建 venv 要几秒到几十秒，正常插件不该
 * 为「可能缺 yaml」先付这笔钱；真缺的时候由 `installPythonModule` 按需补。
 */
export function ensureAstrbotVenv(pluginDir: string): EnsureVenvResult {
  if (!fs.existsSync(path.join(pluginDir, "requirements.txt"))) return { ok: true };
  if (venvPython(pluginDir) !== null) return { ok: true };
  const made = createVenv(pluginDir);
  if (!made.ok) return made;
  return runPip(pluginDir, ["-r", "requirements.txt"], "pip install -r requirements.txt");
}

/**
 * 按需补装一个缺失模块（建 venv + pip install）。只认 `MODULE_TO_DIST` 白名单。
 */
export function installPythonModule(pluginDir: string, module: string): EnsureVenvResult {
  return installPythonModules(pluginDir, [module]);
}

/** 一次 pip 装多个（白名单外的模块直接跳过）。省的是 pip 启动和解析时间。 */
export function installPythonModules(pluginDir: string, modules: string[]): EnsureVenvResult {
  const dists: string[] = [];
  for (const module of modules) {
    const dist = MODULE_TO_DIST[module];
    if (dist !== undefined && !dists.includes(dist)) dists.push(dist);
  }
  if (dists.length === 0) {
    return { ok: false, error: `${modules.join(" / ")} 都不在可自动补装的清单里` };
  }
  const made = createVenv(pluginDir);
  if (!made.ok) return made;
  return runPip(pluginDir, dists, `pip install ${dists.join(" ")}`);
}

/**
 * 把插件目录准备到「桥能跑起来」的状态：装 requirements、缺宿主依赖就补、再探测。
 *
 * 逻辑放在这里而不是 plugin-remote：补什么、补几轮、什么时候换基线批量装，都是
 * 依赖管理的事，跟"从哪下载"无关。
 */
export function prepareAstrbotRuntime(pluginDir: string, timeoutMs = 60_000): AstrbotProbe {
  const venv = ensureAstrbotVenv(pluginDir);
  if (!venv.ok) {
    // 网络类失败可重试，不要永久记死在 probes 里。
    return { ok: false, tools: [], error: `AstrBot 插件依赖安装失败：${venv.error ?? "未知原因"}`, retryable: true };
  }
  let probe = probeAstrbotBridge(pluginDir, timeoutMs);
  // 封顶 6 轮：第一轮补单个，之后每轮把基线也带上，实测两轮内收敛。
  for (let round = 0; round < 6 && !probe.ok; round++) {
    const missing = missingPythonModule(probe.error);
    if (missing === null) break;
    const fix = installPythonModules(pluginDir, round === 0 ? [missing] : [missing, ...ASTRBOT_BASELINE_MODULES]);
    if (!fix.ok) {
      return { ...probe, error: `${probe.error}；自动补装 ${missing} 也失败：${fix.error ?? "未知原因"}` };
    }
    probe = probeAstrbotBridge(pluginDir, timeoutMs);
  }
  return probe;
}

/**
 * Run the plugin's main.py behind the Python bridge and report what it registers.
 * 与 dsh 的 probeBridge 同一个目的：在安装时证明"装了真能跑"，失败带出桥自己的报错。
 */
export function probeAstrbotBridge(pluginDir: string, timeoutMs = 60_000): AstrbotProbe {
  const script = resolveAstrbotBridgeScript();
  if (!fs.existsSync(script)) {
    return { ok: false, tools: [], error: `bridge script missing: ${script}` };
  }
  const py = pythonForPlugin(pluginDir);
  const res = spawnSync(py.command, [...py.args, script, "--root", pluginDir, "--list"], {
    cwd: pluginDir,
    timeout: timeoutMs,
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: "utf-8" },
  });
  if (res.error !== undefined) {
    return { ok: false, tools: [], error: res.error.message };
  }
  const stdout = res.stdout ?? "";
  const start = stdout.indexOf("{");
  if (start < 0) {
    return {
      ok: false,
      tools: [],
      error: lastLines(res.stderr ?? "") || (py.command.includes(".venv") ? "桥没有输出结果" : "桥没有输出结果（Python 环境可能缺依赖，检查 venv/requirements）"),
    };
  }
  try {
    const parsed = JSON.parse(stdout.slice(start)) as { ok?: boolean; tools?: BridgeTool[]; error?: string };
    const tools = Array.isArray(parsed.tools) ? parsed.tools : [];
    if (parsed.ok === false) return { ok: false, tools: [], error: parsed.error ?? "unknown bridge error" };
    return { ok: tools.length > 0, tools, error: tools.length === 0 ? "插件没有注册出任何可暴露的工具" : undefined };
  } catch {
    return { ok: false, tools: [], error: lastLines(res.stderr ?? "") || "桥的输出不是合法 JSON" };
  }
}

/** 展开用：`${python}` 解析结果（venv 优先）。找不到 Python 时不抛——运行期引擎配置
 * 构建不能被一个桥插件拖垮，引擎对这条 MCP 启动失败自会记账；安装期的明确报错由
 * `ensureAstrbotVenv` / probe 负责。 */
export function pythonLaunchForPlugin(pluginDir: string): PythonCommand {
  const py = pythonForPlugin(pluginDir);
  if (py.command === "python" && findPython() === null) {
    console.error(
      "[plugin] 没有找到 Python 3：PATH、%LOCALAPPDATA%\\Programs\\Python 和 py 启动器里都没有。" +
        "这个插件的 MCP server 起不来（界面上的报错就是 `program not found`）——装一个 Python 3，" +
        "或把解释器路径写进 LAJI_PYTHON。",
    );
  }
  return py;
}

/** 测试/排查用：桥是否可定位（打包遗漏时快速失败）。 */
export function astrbotBridgeAvailable(): boolean {
  return fs.existsSync(resolveAstrbotBridgeScript());
}
