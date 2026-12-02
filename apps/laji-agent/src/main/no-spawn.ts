/**
 * 进程启动闸门。
 *
 * 背景：某些宿主（Agent 沙箱、CI、部分企业 EDR）用**进程黑名单**阻断程序启动，
 * 而阻断动作不是「子进程启动失败」，而是**把整棵父进程树一起杀掉**——
 * `spawnSync` / `execFileSync` 外层的 try/catch 根本来不及执行。
 *
 * 2026-10-20 实测：dev 栈安稳跑了 46 分钟后，因为一次 `reg.exe` 环境变量探测被整棵树
 * 干掉，日志结尾是 `PROGRAM BLOCKED BY SECURITY POLICY`。而这些被拦的探测全是
 * **可降级**的（读一个 env、列 WSL 发行版），没有一条值得让应用去死。
 *
 * 因此给出显式开关 `LAJI_BLOCKED_PROGRAMS=reg.exe,wsl.exe`：命中就跳过，
 * 走调用方本来就有的 fallback 分支。默认不设 = 行为不变。
 */

import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import { join } from "node:path";

/**
 * 拿到**真正的** `node:child_process` exports 对象。
 *
 * 坑：`import * as cp from "node:child_process"` 在 esbuild 的 CJS 产物里会被
 * `__toESM()` 包成一个**只读副本**（每个属性都是 getter-only），往上面赋值在严格模式下
 * 直接抛 TypeError，或者静默什么都不做——闸门就变成摆设。只有回到 require 才能拿到
 * 所有模块共享的那个可变对象。
 */
function realChildProcess(): Record<string, unknown> {
  const req =
    typeof __filename === "string"
      ? createRequire(__filename)
      : createRequire(join(process.cwd(), "no-spawn.cjs"));
  return req("node:child_process") as Record<string, unknown>;
}

/** 日志出口：默认走 console；Electron 在 Windows 上是 GUI 子系统，console 输出没人收，
 *  所以主进程起来之后会换成应用 logger（`setSpawnGuardReporter`）。 */
type Reporter = (level: "info" | "warn" | "error", message: string) => void;
let reporter: Reporter | null = null;
/** 装好之后、logger 还没就绪时产生的消息，先存着，等 reporter 到位再补打。 */
const pending: Array<["info" | "warn" | "error", string]> = [];

function emit(level: "info" | "warn" | "error", message: string): void {
  if (reporter) {
    reporter(level, message);
    return;
  }
  pending.push([level, message]);
  // 开发终端里还是留一份，方便当场看到。
  if (level === "error") console.error(message);
  else if (level === "warn") console.warn(message);
  else console.log(message);
}

/** 主进程拿到 logger 之后接管闸门的日志（把排队中的消息补打出来）。 */
export function setSpawnGuardReporter(fn: Reporter): void {
  reporter = fn;
  for (const [level, message] of pending.splice(0)) fn(level, message);
}

/** `program` 是否在 `LAJI_BLOCKED_PROGRAMS` 里（大小写不敏感，写 `reg` 或 `reg.exe` 都算）。 */
export function programBlocked(program: string): boolean {
  const raw = process.env.LAJI_BLOCKED_PROGRAMS;
  if (!raw || raw.trim() === "") return false;
  // 两侧都归一化成「basename + 去掉 .exe + 小写」：`reg` / `REG.exe` / 完整路径都能对上。
  const norm = (s: string): string =>
    (s.split(/[\\/]/).pop() ?? s).trim().toLowerCase().replace(/\.exe$/, "");
  const target = norm(program);
  return raw
    .split(",")
    .map(norm)
    .filter((s) => s !== "")
    .some((s) => s === target);
}

/** 调用方位置：跳过本文件与 wrapper 自身的两帧，拿到真正的调用点。 */
function callerFrame(): string {
  const lines = (new Error().stack ?? "").split("\n");
  const hit = lines.slice(1).find((l) => !l.includes("no-spawn"));
  return (hit ?? "").trim();
}

function noteBlocked(program: string): void {
  // 只写一行、带调用点：下次再有程序被拦，日志里直接看到是谁在调，不用再猜。
  emit("warn", `[no-spawn] skipped blocked program: ${program} (${callerFrame()})`);
}

/** `spawn()` 的替身：不产生子进程，但仍按 Node 的约定异步给出 error/close。 */
function blockedChildProcess(program: string): unknown {
  const ee = new EventEmitter() as EventEmitter & Record<string, unknown>;
  ee.pid = undefined;
  ee.killed = false;
  ee.exitCode = null;
  ee.signalCode = null;
  ee.stdin = null;
  ee.stdout = null;
  ee.stderr = null;
  ee.kill = () => false;
  process.nextTick(() => {
    const err = Object.assign(
      new Error(`[no-spawn] ${program} is on LAJI_BLOCKED_PROGRAMS and was not started`),
      { code: "EBLOCKED" },
    );
    // 没有 error 监听者时 emit("error") 会变成未捕获异常——那等于我们自己把主进程弄死。
    if (ee.listenerCount("error") > 0) ee.emit("error", err);
    ee.emit("close", null, null);
  });
  return ee;
}

/** 被拦程序的同步返回值：形状与真实 `spawnSync` 失败一致，调用方的降级分支可直接吃下。 */
export function blockedSpawnSyncResult(program: string): Record<string, unknown> {
  return {
    pid: -1,
    output: [null, null, null],
    stdout: null,
    stderr: null,
    status: null,
    signal: null,
    error: Object.assign(new Error(`[no-spawn] ${program} blocked`), { code: "EBLOCKED" }),
  };
}

let guardInstalled = false;

/**
 * 把闸门抬到 `child_process` 边界：任何调用方（含打包进主进程的第三方依赖）在真正
 * spawn 之前就被挡下。逐点加 if 的做法永远会漏——2026-10-20 就漏了第四次。
 *
 * 未设置 `LAJI_BLOCKED_PROGRAMS` 时**完全不动** child_process，行为与之前一致。
 */
export function installBlockedProgramGuard(): void {
  if (guardInstalled) return;
  if (!process.env.LAJI_BLOCKED_PROGRAMS?.trim()) return;
  guardInstalled = true;

  // 所有模块（含打包进主进程的第三方依赖）最终都从同一个 exports 对象取 `spawnSync`，
  // 所以改这个对象等于在全进程范围内生效。
  const cp = realChildProcess();
  const original = {
    spawn: cp.spawn,
    spawnSync: cp.spawnSync,
    execFileSync: cp.execFileSync,
    execSync: cp.execSync,
    execFile: cp.execFile,
    exec: cp.exec,
  };

  cp.spawnSync = (program: string, ...rest: unknown[]): unknown => {
    if (!programBlocked(String(program))) {
      return (original.spawnSync as (...a: unknown[]) => unknown)(program, ...rest);
    }
    noteBlocked(String(program));
    // 调用方普遍只看 status/error/stdout，给它们一个「失败但没有输出」的结果即可降级。
    return blockedSpawnSyncResult(String(program));
  };

  cp.spawn = (program: string, ...rest: unknown[]): unknown => {
    if (!programBlocked(String(program))) {
      return (original.spawn as (...a: unknown[]) => unknown)(program, ...rest);
    }
    noteBlocked(String(program));
    return blockedChildProcess(String(program));
  };

  // 同步 / 回调式 API 的约定就是「失败即抛/即回调」，这里保持一致。
  const fail = (program: string): Error =>
    Object.assign(new Error(`[no-spawn] ${program} blocked`), { code: "EBLOCKED" });

  cp.execFileSync = (program: string, ...rest: unknown[]): unknown => {
    if (!programBlocked(String(program))) {
      return (original.execFileSync as (...a: unknown[]) => unknown)(program, ...rest);
    }
    noteBlocked(String(program));
    throw fail(String(program));
  };

  cp.execSync = (command: string, ...rest: unknown[]): unknown => {
    // execSync 收的是整行命令：只看首词，`reg query ...` 也算命中。
    const head = String(command).trim().split(/\s+/)[0] ?? "";
    if (!programBlocked(head)) {
      return (original.execSync as (...a: unknown[]) => unknown)(command, ...rest);
    }
    noteBlocked(head);
    throw fail(head);
  };

  cp.execFile = (program: string, ...rest: unknown[]): unknown => {
    if (!programBlocked(String(program))) {
      return (original.execFile as (...a: unknown[]) => unknown)(program, ...rest);
    }
    noteBlocked(String(program));
    const cb = rest[rest.length - 1];
    if (typeof cb === "function") process.nextTick(() => cb(fail(String(program)), "", ""));
    return blockedChildProcess(String(program));
  };

  cp.exec = (command: string, ...rest: unknown[]): unknown => {
    const head = String(command).trim().split(/\s+/)[0] ?? "";
    if (!programBlocked(head)) {
      return (original.exec as (...a: unknown[]) => unknown)(command, ...rest);
    }
    noteBlocked(head);
    const cb = rest[rest.length - 1];
    if (typeof cb === "function") process.nextTick(() => cb(fail(head), "", ""));
    return blockedChildProcess(head);
  };

  // 自检：赋值没生效就当场喊出来。上一次就是「以为装上了、其实只改了一份副本」，
  // 结果整棵进程树被宿主带走，日志里连一句解释都没有。
  if (cp.spawnSync === original.spawnSync) {
    emit(
      "error",
      `[no-spawn] spawn guard FAILED to install — child_process is not writable here; ${process.env.LAJI_BLOCKED_PROGRAMS} will NOT be skipped`,
    );
  } else {
    emit("info", `[no-spawn] spawn guard armed (blocked: ${process.env.LAJI_BLOCKED_PROGRAMS})`);
  }
}
