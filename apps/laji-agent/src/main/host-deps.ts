/**
 * 插件安装前置：宿主认识的依赖安装器。
 *
 * 插件清单只能点名一个 `id`（`[[dependencies]]`），**不能**给下载地址或安装命令。
 * 理由与 AstrBot 的 `MODULE_TO_DIST` 一样：让插件仓库的一句话决定我们执行什么远端
 * 脚本，等于把供应链交给它。这里每一项都是本项目自己实现过、自己写过探测和自检
 * 逻辑的东西，加一项就是一次明确的代码评审。
 *
 * 三种动作分开，是因为它们的失败含义不同：
 *   detect()  —— 已经可用吗？给不出原因就没必要再装。
 *   install() —— 缺了就装。必须幂等，装到一半失败也要能重来。
 *   verify()  —— 装完真的能跑吗？装成功不等于能用（PATH / daemon / 授权都可能没过）。
 * 全部异步：以前用 `spawnSync`，装驱动那一步能把主进程钉死十分钟——期间窗口不响应、
 * 进度事件也发不出去，界面只能显示一个转不完的忙。现在起子进程并等它，主进程照常
 * 干活，装到哪一步可以边装边报。
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { findPython, forgetPython } from "./astrbot-bridge.js";

export interface HostDependencyResult {
  ok: boolean;
  error?: string;
  /** 装完要重启宿主才生效（PATH 变化、daemon 注册之类）。 */
  needsRestart?: boolean;
  /** 安装过程中给用户看的一行进展。 */
  detail?: string;
}

export interface HostDependency {
  id: string;
  /** 给人看的一句话说明。 */
  label: string;
  /** null = 已可用；否则是缺它的原因。 */
  detect(): Promise<string | null>;
  install(onDetail?: (line: string) => void): Promise<HostDependencyResult>;
  /** null = 自检通过；否则是原因。 */
  verify(): Promise<string | null>;
}

/** 一次依赖准备走到哪一步了。renderer 拿它点亮安装弹框的阶段列表。 */
export interface DependencyProgress {
  /** 依赖 id（`cua-driver`）。 */
  dep: string;
  /** 给人看的名字。 */
  label: string;
  phase: "detect" | "install" | "verify" | "ready" | "failed";
  /** 该阶段的一句话，可直接显示。 */
  detail?: string;
}

const IS_WIN = process.platform === "win32";

interface RunOutcome {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/**
 * 起一个子进程并等它结束。
 *
 * `onLine` 拿的是原始输出行：安装器的输出是唯一可信的实时进展，界面照着它显示
 * 比编一条假进度条诚实。
 */
function runAsync(
  command: string,
  args: string[],
  timeoutMs = 20_000,
  onLine?: (line: string) => void,
): Promise<RunOutcome> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (outcome: RunOutcome) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(outcome);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        windowsHide: true,
        // 安装器要往用户 PATH / 用户目录写东西；不要继承可能带代理噪音的 shell 选项。
        env: { ...process.env },
      });
    } catch (e) {
      resolve({ status: null, stdout: "", stderr: "", error: e instanceof Error ? e : new Error(String(e)) });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 已经自己退出了。
      }
      finish({ status: null, stdout, stderr, error: new Error(`超过 ${Math.round(timeoutMs / 1000)}s 未结束`) });
    }, timeoutMs);

    const feed = (chunk: string, sink: "out" | "err") => {
      if (sink === "out") stdout += chunk;
      else stderr += chunk;
      if (onLine === undefined) return;
      for (const rawLine of chunk.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line !== "") onLine(line);
      }
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => feed(chunk, "out"));
    child.stderr?.on("data", (chunk: string) => feed(chunk, "err"));
    child.on("error", (e: Error) => finish({ status: null, stdout, stderr, error: e }));
    child.on("close", (code: number | null) => finish({ status: code, stdout, stderr }));
  });
}

function firstLine(text: string | null | undefined): string {
  const line = (text ?? "")
    .split(/\r?\n/)
    .find((l) => l.trim() !== "");
  return line?.trim() ?? "";
}

/* ---------------------------------------------------------------------------
 * cua-driver —— 桌面感知与操作驱动（cua.ai，MIT）
 *
 * 官方安装器：macOS/Linux `curl … install.sh | bash`，Windows PowerShell
 * `irm https://cua.ai/driver/install.ps1`。都不需要管理员权限；Windows 版会把
 * 自己的目录加进**用户** PATH——这也意味着当前进程的 PATH 不会更新，
 * 装完必须 `needsRestart`，让新进程继承到。
 * ------------------------------------------------------------------------- */

/** PATH 里没有时的候选位置。安装器写用户 PATH，重启前只能靠猜目录。 */
function cuaBinCandidates(): string[] {
  const names = IS_WIN ? ["cua-driver.exe", "cua-driver.cmd", "cua-driver.bat"] : ["cua-driver"];
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const dirs = IS_WIN
    ? [
        path.join(local, "cua-driver"),
        path.join(local, "Programs", "cua-driver"),
        path.join(local, "cua", "driver"),
        path.join(os.homedir(), ".cua", "bin"),
      ]
    : [path.join(os.homedir(), ".local", "bin"), path.join(os.homedir(), ".cua", "bin")];
  const out: string[] = [];
  for (const dir of dirs) {
    for (const name of names) out.push(path.join(dir, name));
  }
  return out;
}

/** 找到能用的可执行文件：先信 PATH，再试候选目录。 */
export async function resolveCuaBin(): Promise<string | null> {
  const probe = IS_WIN ? "where" : "which";
  const found = await runAsync(probe, ["cua-driver"], 10_000);
  if (found.status === 0) {
    const hit = (found.stdout ?? "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l !== "");
    if (hit && fs.existsSync(hit)) return hit;
  }
  for (const candidate of cuaBinCandidates()) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

async function cuaStatus(bin: string): Promise<{ ok: boolean; message: string }> {
  // `status` 会连 daemon；daemon 没起时 exit 非 0，正好当作"还不能用"。
  const res = await runAsync(bin, ["status"], 15_000);
  if (res.error) return { ok: false, message: res.error.message };
  const text = firstLine(res.stdout) || firstLine(res.stderr);
  return { ok: res.status === 0, message: text };
}

const cuaDriver: HostDependency = {
  id: "cua-driver",
  label: "Cua Driver（桌面感知与操作驱动）",
  async detect() {
    const bin = await resolveCuaBin();
    if (bin === null) {
      return "没有找到 cua-driver（PATH 和常见安装目录里都没有）";
    }
    const status = await cuaStatus(bin);
    if (!status.ok) {
      return `cua-driver 找到了（${bin}）但 daemon 没在运行：${status.message || "status 返回非 0"}`;
    }
    return null;
  },
  async install(onDetail) {
    const existing = await resolveCuaBin();
    if (existing !== null && (await cuaStatus(existing)).ok) {
      return { ok: true, detail: `已安装：${existing}` };
    }
    // 官方安装器。Windows 用 PowerShell 的 scriptblock 形式，避免管道执行策略差异。
    const res = IS_WIN
      ? await runAsync(
          "powershell",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "& ([scriptblock]::Create((irm https://cua.ai/driver/install.ps1)))",
          ],
          600_000,
          onDetail,
        )
      : await runAsync(
          "bash",
          ["-lc", "curl -fsSL https://cua.ai/driver/install.sh | bash"],
          600_000,
          onDetail,
        );
    if (res.error) {
      return { ok: false, error: `安装器没能启动：${res.error.message}` };
    }
    if (res.status !== 0) {
      const why = firstLine(res.stderr) || firstLine(res.stdout) || `exit ${res.status}`;
      return { ok: false, error: `安装器失败：${why}` };
    }
    const bin = await resolveCuaBin();
    return {
      ok: true,
      needsRestart: true,
      detail: bin === null ? "已安装（需重启才能进入 PATH）" : `已安装：${bin}`,
    };
  },
  async verify() {
    const bin = await resolveCuaBin();
    if (bin === null) return "装完仍然找不到 cua-driver（需要重启宿主，或手动确认安装目录）";
    const res = await runAsync(bin, ["doctor"], 60_000);
    if (res.status !== 0) {
      const why = firstLine(res.stdout) || firstLine(res.stderr) || `exit ${res.status}`;
      return `doctor 未通过：${why}`;
    }
    return null;
  },
};

/** winget 只在 `%LOCALAPPDATA%\Microsoft\WindowsApps` 下带 exe，PATH 里经常没有。 */
function wingetPath(): string | null {
  const { LOCALAPPDATA } = process.env;
  if (LOCALAPPDATA === undefined) return null;
  const exe = path.join(LOCALAPPDATA, "Microsoft", "WindowsApps", "winget.exe");
  return fs.existsSync(exe) ? exe : null;
}

/**
 * Python 3：`command = "${python}"` 那类插件的 MCP server 解释器。
 *
 * 装完不要求重启：`findPython()` 会直接看安装目录（`%LOCALAPPDATA%\Programs\Python\
 * Python312` 这类），不靠 PATH，所以装好下一步就能用。
 */
const python: HostDependency = {
  id: "python",
  label: "Python 3",
  async detect() {
    forgetPython();
    if (findPython() !== null) return null;
    return IS_WIN
      ? "没有找到 Python 3：PATH、%LOCALAPPDATA%\\Programs\\Python 和 py 启动器里都没有"
      : "没有找到 python3（也不会自动安装，请用系统包管理器装）";
  },
  async install(onDetail) {
    forgetPython();
    const before = findPython();
    if (before !== null) return { ok: true, detail: `已就绪：${before.command}` };

    if (!IS_WIN) {
      return {
        ok: false,
        error: "需要手动安装 python3（apt install python3 / brew install python），装好后再试",
      };
    }
    const winget = wingetPath();
    if (winget === null) {
      return {
        ok: false,
        error:
          "没找到 winget。请从 python.org 安装 Python 3.12（安装时勾选 \"Add python.exe to PATH\"），装好后再试",
      };
    }

    onDetail?.("正在用 winget 安装 Python 3.12（可能要几分钟）");
    // 装一个解释器能跑十分钟以上（下载 + 解包 + 预编译），别用默认的 20s。
    const res = await runAsync(
      winget,
      [
        "install",
        "--exact",
        "--id",
        "Python.Python.3.12",
        "--scope",
        "user",
        "--accept-package-agreements",
        "--accept-source-agreements",
        "--disable-interactivity",
      ],
      900_000,
      onDetail,
    );

    // winget 的退出码不可全信（“已存在”也返回非 0），以装完能不能找到为准。
    forgetPython();
    const after = findPython();
    if (after !== null) return { ok: true, detail: `已安装：${after.command}` };

    const tail = (res.stderr.trim() || res.stdout.trim()).split("\n").slice(-3).join(" ");
    return {
      ok: false,
      error: tail === "" ? "winget 装完仍找不到 python.exe" : `winget 装完仍找不到 python.exe：${tail}`,
    };
  },
  async verify() {
    forgetPython();
    return findPython() === null ? "装完仍然找不到 Python 3" : null;
  },
};

/** 唯一的白名单。加一项 = 一次代码评审 + 一组探测/安装/自检实现。 */
export const HOST_DEPENDENCIES: Record<string, HostDependency> = {
  [python.id]: python,
  [cuaDriver.id]: cuaDriver,
};

export interface EnsureDependenciesResult {
  ok: boolean;
  /** 装了什么、重启与否，给界面显示。 */
  notes: string[];
  needsRestart: boolean;
  error?: string;
}

/**
 * 同一个宿主依赖同时只跑一个安装器。
 *
 * 两个插件可以同时在装（各自 await 自己那串依赖），如果它们都要 `node`，两份
 * 安装器会往同一个目录里写，谁后写完谁把前一个的产物覆盖掉。后到的调用只等在
 * 先到的那份上：安装器输出归先到者，后到者拿到同一个结果。
 */
const depInstalls = new Map<string, Promise<HostDependencyResult>>();

function installDepOnce(
  entry: HostDependency,
  onDetail: (line: string) => void,
): Promise<HostDependencyResult> {
  const running = depInstalls.get(entry.id);
  if (running !== undefined) return running;
  const promise = entry.install(onDetail);
  depInstalls.set(entry.id, promise);
  // 成功失败都要摘掉：失败后重试必须能真的重来。
  void promise.then(
    () => depInstalls.delete(entry.id),
    () => depInstalls.delete(entry.id),
  );
  return promise;
}

/**
 * 把清单里的 `[[dependencies]]` 备到位。
 *
 * `required` 的装不上就返回 ok:false —— 装不上的插件不该显示成"装好了"，
 * 用户点进去发现工具是空的比安装失败更糟。
 */
export async function ensureHostDependencies(declared: Array<{ id: string; required?: boolean }> | undefined, opts: {
  /** false = 只检查不安装（重新启用已有插件时用）。 */
  install: boolean;
  /** 每走一步回调一次：界面靠它点亮阶段列表，而不是自己按时长编。 */
  onProgress?: (progress: DependencyProgress) => void;
}): Promise<EnsureDependenciesResult> {
  const notes: string[] = [];
  let needsRestart = false;
  const notify = (progress: DependencyProgress) => {
    try {
      opts.onProgress?.(progress);
    } catch {
      // 界面回调炸了不该带崩安装本身。
    }
  };

  for (const dep of declared ?? []) {
    const entry = HOST_DEPENDENCIES[dep.id];
    if (entry === undefined) {
      // 白名单外：清单要了宿主不认的东西。必需就直接失败，可选就记一笔。
      const message = `依赖 ${dep.id} 不在宿主白名单里，无法自动准备`;
      notify({ dep: dep.id, label: dep.id, phase: "failed", detail: message });
      if (dep.required !== false) return { ok: false, notes, needsRestart, error: message };
      notes.push(message);
      continue;
    }

    notify({ dep: entry.id, label: entry.label, phase: "detect" });
    const missing = await entry.detect();
    if (missing === null) {
      notify({ dep: entry.id, label: entry.label, phase: "ready", detail: "已就绪" });
      notes.push(`${entry.label}：已就绪`);
      continue;
    }
    if (!opts.install) {
      const message = `${entry.label} 不可用：${missing}`;
      notify({ dep: entry.id, label: entry.label, phase: "failed", detail: message });
      if (dep.required !== false) return { ok: false, notes, needsRestart, error: message };
      notes.push(message);
      continue;
    }

    // 已经在装的那一份归先到者，这里只能等：报一句免得弹框看着卡住了。
    const shared = depInstalls.has(entry.id);
    notify({
      dep: entry.id,
      label: entry.label,
      phase: "install",
      detail: shared ? "另一个安装任务正在准备同一依赖，等它完成" : missing,
    });
    notes.push(`${entry.label}：${missing}，开始安装`);
    const installed = await installDepOnce(entry, (line) =>
      notify({ dep: entry.id, label: entry.label, phase: "install", detail: line }),
    );
    if (!installed.ok) {
      const message = `${entry.label} 安装失败：${installed.error ?? "未知原因"}`;
      notify({ dep: entry.id, label: entry.label, phase: "failed", detail: message });
      if (dep.required !== false) return { ok: false, notes, needsRestart, error: message };
      notes.push(message);
      continue;
    }
    if (installed.needsRestart) needsRestart = true;
    notes.push(`${entry.label}：${installed.detail ?? "已安装"}`);

    notify({ dep: entry.id, label: entry.label, phase: "verify" });
    const problem = await entry.verify();
    if (problem !== null) {
      // 装完立刻自检不过，最常见的不是装坏了，而是 PATH 还没刷到**当前进程**
      // （Windows 安装器写的是用户 PATH，已在跑的进程看不到）。这种情况装是成功的，
      // 只是要重启；报成失败会让人白白重装一次。
      if (installed.needsRestart) {
        notify({ dep: entry.id, label: entry.label, phase: "ready", detail: "已安装，重启后生效" });
        notes.push(`${entry.label}：已安装，重启后生效（${problem}）`);
        continue;
      }
      // 真的坏了（网络断在半路、授权没给）：算失败，别当成能用。
      const message = `${entry.label} 装完了但自检没过：${problem}`;
      notify({ dep: entry.id, label: entry.label, phase: "failed", detail: message });
      if (dep.required !== false) return { ok: false, notes, needsRestart, error: message };
      notes.push(message);
      continue;
    }
    notify({ dep: entry.id, label: entry.label, phase: "ready", detail: "自检通过" });
    notes.push(`${entry.label}：自检通过`);
  }
  return { ok: true, notes, needsRestart };
}
