// DSH 桌宠的事件桥：把本应用的 Agent 事件按上游 `docs/AGENT_LINK_PROTOCOL.md`
// 的 `agent-event/v1` 六态契约**追加**到 `userData/pet-link/laji.jsonl`；
// 只写状态 / 事件名 / 工具名 / 任务标签，绝不写正文。
//
// 桌宠进程归插件：`plugin-registry/plugins/laji-pet/laji.plugin.toml` 的
// `[[contributions.apps]]` 装了就起、禁用或卸载即停。宿主因此不再 spawn 桌宠、
// 也不再往 DSH 的 `config.json` 里登记监听（本仓构建的桌宠有内置 `laji` 通道，
// 自己去 tail 上面那个文件）。这里只剩文件桥，外加给插件填
// `LAJI_PET_EXE` 用的可执行文件探测。

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

export type PetLinkState = "thinking" | "working" | "attention" | "error" | "idle";

/** 任务标签落盘上限：一整段提示词不往事件文件里塞，只留能认出来的一行。 */
const PET_LINK_TASK_MAX = 80;

/** 会话发往 webview 的消息里，本模块关心的这几种（其余一律忽略）。 */
export interface PetLinkMessage {
  type?: string;
  active?: boolean;
  error?: unknown;
  level?: string;
  /** 当前会话的任务标签（会话标题，工作区名兜底）：桌宠据此说出"在干什么"。 */
  task?: string;
  event?: {
    kind?: string;
    status?: string;
    toolName?: string;
  };
}

export interface DshPetBridgeOptions {
  userDataDir: string;
  log: Logger;
}

export interface DshPetBridge {
  /** 会话事件入口；只有状态真的变了才落盘。 */
  push(msg: PetLinkMessage): void;
  /**
   * 宿主要她动手（用户在聊天框里说了「打开 X」）：把**应用名**写进指令行，
   * 由桌宠走过去、在桌面/开始菜单里点亮它。返回 false = 没写进去。
   */
  openApp(name: string): boolean;
  /** 事件文件位置（排障用）。 */
  status(): { eventsFile: string };
  dispose(): void;
}

const AGENT_KEY = "laji";
const ROTATE_BYTES = 1024 * 1024;
/* 上游读方每次最多读 64KB，且**不回放历史**；同态重复行会占住换帧节流位，
   所以这里按「状态 + 工具名」去重，不接受逐 token 边写。 */
/* `laji-pet` 是本仓 fork 的产物名，排在最前；上游名 `dsh-pet` 留着认旧构建，
   否则装成上游名的人还得手动改名才能被接上。
   `lajipet` 是 macOS `.app` 里那个可执行的名字（`LajiPet`，PyInstaller 把连字符
   去了）：不带这一项，mac 装完永远探测不到，桌宠就是个不启动。 */
const EXE_NAME_HINTS = ["laji-pet", "laji_pet", "lajipet", "dsh-pet", "dsh_pet"];

export function isPetBinaryPath(file: string, platform = process.platform): boolean {
  const base = path.basename(file).toLowerCase();
  if (base.startsWith("unins") || base.includes("ffmpeg") || base.includes("ffprobe")) return false;
  if (!EXE_NAME_HINTS.some((hint) => base.includes(hint))) return false;
  // Windows 只有 `.exe`；mac/Linux 的 onedir 入口叫 `laji-pet`，没扩展名，靠可执行位认。
  // 同目录里的 `.dylib`/`.so`/`.py` 名字也能撞上 hint，扩展名这道闸把它们挡掉。
  if (platform === "win32") return base.endsWith(".exe");
  if (/\.[a-z0-9]+$/.test(base)) return false;
  try {
    return (fs.statSync(file).mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** `.app` 是目录：可执行文件在 `Contents/MacOS/` 下，比 bundle 深三层。 */
function scanAppBundle(dir: string): string | null {
  let names: string[] = [];
  try {
    names = fs.readdirSync(path.join(dir, "Contents", "MacOS"));
  } catch {
    return null;
  }
  for (const name of names) {
    const file = path.join(dir, "Contents", "MacOS", name);
    if (isPetBinaryPath(file)) return file;
  }
  return null;
}

function scanForExe(root: string, depth: number): string | null {
  if (depth < 0) return null;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  const files = entries.filter((e) => e.isFile()).map((e) => path.join(root, e.name));
  const hit = files.find((f) => isPetBinaryPath(f));
  if (hit) return hit;
  for (const dir of entries.filter((e) => e.isDirectory())) {
    const full = path.join(root, dir.name);
    if (dir.name.toLowerCase().endsWith(".app")) {
      const inner = scanAppBundle(full);
      if (inner) return inner;
      continue;
    }
    const found = scanForExe(full, depth - 1);
    if (found) return found;
  }
  return null;
}

function detectExe(extraRoots: readonly string[], log: Logger): string | null {
  // 从托盘/自启/精简 shell 拉起的进程常常没有 LOCALAPPDATA，而便携版就装在它下面；
  // 缺这个变量时整个探测会静默失手，只能从用户目录把路径推回来。
  const home = os.homedir();
  const rawRoots: Array<string | undefined> = [
    ...extraRoots,
    // macOS 上手装的 .app 只会在两个 Applications 里；Windows 那套 AppData 路径在
    // 这里一个都不存在，不补这两行就等于放弃「自己装了一份」的用户。
    ...(process.platform === "darwin" ? [path.join(home, "Applications"), "/Applications"] : []),
    process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"),
    process.env.APPDATA ?? path.join(home, "AppData", "Roaming"),
    process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"],
    home,
  ];
  const roots = [...new Set(rawRoots.filter((p): p is string => Boolean(p)))];
  for (const root of roots) {
    const found = scanForExe(root, 2);
    if (found) {
      log.info(`laji pet: detected executable ${found}`);
      return found;
    }
  }
  return null;
}

/** 插件 manifest 里 `${env:LAJI_PET_EXE}` 的取值来源：装好插件就能直接拉起。 */
export function findDshPetExe(extraRoots: readonly string[], log: Logger): string | null {
  return detectExe(extraRoots, log);
}

export function petLinkStateFor(msg: PetLinkMessage): { state: PetLinkState; tool?: string; task?: string } | null {
  const next = petLinkStateCore(msg);
  if (!next) return null;
  const task = (msg.task ?? "").trim();
  return task === "" ? next : { ...next, task: task.slice(0, PET_LINK_TASK_MAX) };
}

function petLinkStateCore(msg: PetLinkMessage): { state: PetLinkState; tool?: string } | null {
  /* active=false 只是 CreateRun 拿到了 run_id，回答还没开始回：这里不能回 idle，
     否则整段生成（尤其不调工具的纯聊天）桌宠都停在空闲，看上去完全没反应。
     收尾交给 streamEnded / 终态 runEvent；发送失败由下面 notice 兜住。 */
  if (msg.type === "sending") return msg.active ? { state: "thinking" } : null;
  if (msg.type === "streamEnded") return { state: msg.error ? "error" : "idle" };
  if (msg.type === "notice") return msg.level === "error" ? { state: "error" } : null;
  if (msg.type !== "runEvent") return null;
  const ev = msg.event;
  if (!ev) return null;
  switch (ev.kind) {
    case "toolStarted": {
      const tool = (ev.toolName ?? "").toLowerCase();
      return tool ? { state: "working", tool } : { state: "working" };
    }
    case "approval":
      return { state: "attention" };
    case "error":
      return { state: "error" };
    case "status": {
      if (ev.status === "failed") return { state: "error" };
      if (ev.status === "completed" || ev.status === "cancelled") return { state: "idle" };
      if (ev.status === "executing") return { state: "working" };
      if (ev.status === "awaiting") return { state: "attention" };
      return null;
    }
    default:
      return null;
  }
}

export function createDshPetBridge(opts: DshPetBridgeOptions): DshPetBridge {
  const { log } = opts;
  const eventsFile = path.join(opts.userDataDir, "pet-link", "laji.jsonl");
  /* 只和「上一条状态行」比：指令行不参与去重，也不能把状态去重位弄脏。 */
  let lastStateLine = "";
  let disposed = false;

  /** 真正落盘；联动是锦上添花，写失败绝不影响宿主。 */
  const appendRecord = (record: Record<string, unknown>): boolean => {
    try {
      fs.mkdirSync(path.dirname(eventsFile), { recursive: true });
      if (fs.existsSync(eventsFile) && fs.statSync(eventsFile).size > ROTATE_BYTES) {
        fs.renameSync(eventsFile, `${eventsFile}.1`);
      }
      fs.appendFileSync(eventsFile, `${JSON.stringify(record)}\n`, "utf8");
      return true;
    } catch (err) {
      log.warn(`dsh pet: append failed: ${String(err)}`);
      return false;
    }
  };

  const appendEvent = (state: PetLinkState, tool?: string, task?: string): void => {
    const record: Record<string, unknown> = { ts: Date.now() / 1000, agent: AGENT_KEY, state };
    if (tool) record.tool = tool;
    if (task) record.task = task;
    const line = JSON.stringify(record);
    if (line === lastStateLine) return;
    lastStateLine = line;
    appendRecord(record);
  };

  return {
    push(msg: PetLinkMessage): void {
      if (disposed) return;
      const next = petLinkStateFor(msg);
      if (next) appendEvent(next.state, next.tool, next.task);
    },
    openApp(name: string): boolean {
      if (disposed) return false;
      const app = String(name ?? "").trim().slice(0, 40);
      if (!app) return false;
      /* 指令行不是状态：状态去重位不参与，所以「再开一次豆包」不会被吞。 */
      return appendRecord({ ts: Date.now() / 1000, agent: AGENT_KEY, event: "pet/open-app", app });
    },
    status() {
      return { eventsFile };
    },
    dispose(): void {
      disposed = true;
    },
  };
}
