// Auto-update via electron-updater against the generic provider declared in
// electron-builder.yml (`publish`), whose URL comes from `NERVE_UPDATE_URL` at
// build time and ends up in `app-update.yml` next to the app resources.
//
// The feed is classified before electron-updater is loaded: a malformed URL
// disables updates with a logged reason shown in Settings, instead of failing on
// the first check. The URL is read from `app-update.yml` rather than
// `autoUpdater.getFeedURL()`, which is deprecated in electron-updater 6 and
// answers with a fixed notice string.
//
// 单一事实来源：更新地址固定为下面的 DEFAULT_UPDATE_FEED。`app-update.yml`
// 存在时优先（允许某条构建指向别的通道），缺失、为空或还是占位符时回落到
// 内置常量——所以打包版和开发壳查到的是同一个地址，不再取决于打包参数。

import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { UpdaterStatus } from "../shared/desktop-messages";
import type { BlockMapJson } from "./update-differential";
import { parseBlockMap, planDifferential } from "./update-differential";
import {
  clearDownloadArtifacts,
  downloadUpdateFile,
  DownloadStopped,
  partFileFor,
  readDownloadState,
  type RangeFetch,
  type Segment,
} from "./update-download";

/** Default injected by the build scripts when no feed is configured. */
const PLACEHOLDER_FEED = "https://updates.example.invalid/";

/** 差量用的上一版安装包前缀；放在 cacheDir 根目录，和 pending 区分开。 */
function seedInstallerName(targetFile: string): string {
  const ext = path.extname(targetFile).toLowerCase() || ".exe";
  return `previous-installer${ext}`;
}

async function fileSize(file: string): Promise<number> {
  try {
    const stat = await fsp.stat(file);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/**
 * `electron-builder.yml` 的 `publish.url` 是 `${NERVE_UPDATE_URL}/${os}`，`${os}` 在 mac 上是
 * `mac`、win 上是 `win`：这一层同样按平台拼，否则 macOS 会去 win 通道找 `latest-mac.yml`
 * （那里只有 win 的 `latest.yml`），启动检查直接报 ERR_UPDATER_CHANNEL_FILE_NOT_FOUND。
 * 开发壳没有 app-update.yml，走的正是这条回落路径。
 */
export const UPDATE_FEED_OS =
  process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux";

/** 线上更新源；`electron-builder.yml` 的 `publish.url` 也是 `${NERVE_UPDATE_URL}/${os}` 拼到这一层。 */
export const DEFAULT_UPDATE_FEED = `https://www.ahatec.com.cn/laji/${UPDATE_FEED_OS}`;

export interface AutoUpdaterLike {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  logger: unknown;
  /** electron-updater 6；显式给地址后不再依赖 resources/app-update.yml。 */
  setFeedURL(options: { provider: "generic"; url: string }): void;
  /** 让未打包的 electron 也允许 check（否则 isUpdaterActive() 直接返回 false）。 */
  forceDevUpdateConfig?: boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
  /** 内部方法（AppUpdater 上标了 private，运行时仍可调）；用它拿到缓存目录，避免自己推导路径。 */
  getOrCreateDownloadHelper?: () => Promise<DownloadHelperLike>;
}

/** `DownloadedUpdateHelper` 里我们要用到的部分。 */
export interface DownloadHelperLike {
  cacheDir: string;
  cacheDirForPendingUpdate: string;
}

/** electron-updater 的加载口；测试注入假实现，生产走 require。 */
export type UpdaterLoader = () => { autoUpdater: AutoUpdaterLike };

function loadElectronUpdater(): { autoUpdater: AutoUpdaterLike } {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require("electron-updater") as { autoUpdater: AutoUpdaterLike };
}

export class UpdaterService {
  private status: UpdaterStatus;
  private updater: AutoUpdaterLike | null = null;
  /** Version announced by `update-available`; kept so `download-progress` can label its ticks. */
  private pendingVersion = "?";
  /** 最后一次 `download-progress` 的已落盘字节数；仅用于失败时回显，不用于续传。 */
  private lastTransferred = 0;
  /** 清单里待下载的文件；url/sha512/size 是块级下载器与续传的唯一依据。 */
  private pendingFile: PendingFile | null = null;
  /** init() 用的 feed，把清单里的相对 url 拼成绝对地址。 */
  private feed = DEFAULT_UPDATE_FEED;
  /** 当前下载的取消手柄；pause/cancel 共用。 */
  private controller: AbortController | null = null;
  /** 正在跑的下载；pause 后立即 resume 要先等它退出，否则两边同时写同一个 .part。 */
  private running: Promise<UpdaterStatus> | null = null;
  /** cancel() 置位；真正的删除等写入者关闭 fd 后由 runDownload 的 finally 做。 */
  private discarding = false;

  constructor(
    private readonly packaged: boolean,
    /** `<resourcesPath>/app-update.yml`; written by electron-builder when `publish` is configured. */
    private readonly updateConfigPath: string,
    private readonly log: Logger,
    private readonly onStatus: (s: UpdaterStatus) => void,
    private readonly loadUpdater: UpdaterLoader = loadElectronUpdater,
    /** 下载用的字节流入口；主进程注入 Electron `net` 实现，测试注入假实现。 */
    private readonly fetchRange?: RangeFetch,
  ) {
    this.status = { state: "disabled", reason: packaged ? "no update feed configured" : "development build" };
  }

  get current(): UpdaterStatus {
    return this.status;
  }

  /** Load electron-updater lazily; returns false (with a logged reason) when updates cannot run. */
  init(): boolean {
    // 地址是固定的：文件里写了就用文件（允许指到别的通道），没写/占位就用内置常量。
    const configured = readFeedUrl(this.updateConfigPath);
    const feed = configured === null || configured.startsWith(PLACEHOLDER_FEED) ? DEFAULT_UPDATE_FEED : configured;
    const unusable = feedProblem(feed);
    if (unusable !== null) {
      this.set({ state: "disabled", reason: unusable });
      this.log.info(`auto-update disabled: ${unusable}`);
      return false;
    }
    this.feed = feed;
    let mod: { autoUpdater: AutoUpdaterLike };
    try {
      mod = this.loadUpdater();
    } catch (e) {
      this.set({ state: "disabled", reason: `electron-updater unavailable: ${e instanceof Error ? e.message : String(e)}` });
      this.log.warn(this.status.state === "disabled" ? this.status.reason : "");
      return false;
    }
    const u = mod.autoUpdater;
    // 不自动拉包：发现新版本后停在 `available`，由用户点「下载」调用 download()。
    u.autoDownload = false;
    u.autoInstallOnAppQuit = true;
    // 地址直接从代码下发，不再要求安装包里有 app-update.yml。
    try {
      u.setFeedURL({ provider: "generic", url: feed });
    } catch (e) {
      this.log.warn(`updater: setFeedURL(${feed}) failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!this.packaged) {
      // 开发壳同样要能「检查」；下载与安装仍只在打包版里有意义。
      u.forceDevUpdateConfig = true;
      this.log.info(`updater: development build - checking ${feed}, download/install disabled`);
    }
    u.logger = {
      info: (m: unknown) => this.log.info(`updater: ${String(m)}`),
      warn: (m: unknown) => this.log.warn(`updater: ${String(m)}`),
      error: (m: unknown) => this.log.error(`updater: ${String(m)}`),
      debug: () => undefined,
    };
    u.on("checking-for-update", () => this.set({ state: "checking" }));
    u.on("update-available", (info) => {
      this.pendingVersion = versionOf(info);
      this.pendingFile = fileOf(info, this.feed);
      this.set({ state: "available", version: this.pendingVersion, totalBytes: sizeOf(info) });
    });
    u.on("download-progress", (p) => {
      const progress = progressOf(p);
      this.lastTransferred = progress.transferred;
      this.set({ state: "downloading", version: this.pendingVersion, ...progress });
    });
    u.on("update-not-available", () => this.set({ state: "none" }));
    u.on("update-downloaded", (info) => this.set({ state: "downloaded", version: versionOf(info) }));
    u.on("error", (err) => {
      const detail = err instanceof Error ? err.message : String(err);
      this.setError(detail);
    });
    this.updater = u;
    this.set({ state: "none" });
    return true;
  }

  async check(): Promise<UpdaterStatus> {
    if (!this.updater) return this.status;
    try {
      await this.updater.checkForUpdates();
    } catch (e) {
      this.setError(e instanceof Error ? e.message : String(e));
    }
    return this.status;
  }

  /**
   * 用户点「下载」，以及失败条上的「重试」、暂停条上的「继续」：三者最终都进这里。
   *
   * 失败态先重新取一次清单：下载只认 `available`，而 error 态那道门槛会直接把
   * 重试吞掉，用户点了没有任何反应。暂停态**不**重新 check：清单还在手上，
   * 重取只会把断点白白丢掉。
   *
   * 字节流交给 update-download.ts（按块 Range，进度落在 `pending/` 里），
   * 完成后写 `update-info.json` 再让库认领，安装链路仍是 electron-updater 原生那条。
   */
  async download(): Promise<UpdaterStatus> {
    // 暂停后立刻继续时，上一轮可能还在收尾：先等它退出，否则两边同时写同一个 .part。
    const previous = this.running;
    if (previous !== null) await previous.catch(() => undefined);
    const task = this.runDownload();
    this.running = task;
    try {
      return await task;
    } finally {
      if (this.running === task) this.running = null;
    }
  }

  private async runDownload(): Promise<UpdaterStatus> {
    if (!this.updater) return this.status;
    if (!this.packaged) {
      this.log.info("download requested in a development build; ignored");
      return this.status;
    }
    if (this.status.state === "error") {
      this.log.info("download retried after a failure; re-checking the feed first");
      const retried = await this.check();
      if (retried.state !== "available") {
        // 检查仍然失败（error）或清单已无新版本（none）：不下载，界面跟着新状态走。
        this.log.info(`retry ended in state ${retried.state}; download skipped`);
        return retried;
      }
    } else if (this.status.state !== "available" && this.status.state !== "paused") {
      this.log.info(`download requested in state ${this.status.state}; ignored`);
      return this.status;
    }

    const file = this.pendingFile;
    const helper = await this.resolveHelper();
    const fetchRange = this.fetchRange;
    if (file === null || helper === null || fetchRange === undefined) {
      // 清单缺 url/sha512/size，或拿不到库的缓存目录：退回库自带下载（能走通，但不能续传）。
      this.log.info("block download unavailable; falling back to electron-updater's own downloader");
      return this.downloadWithLibrary();
    }

    const dir = helper.cacheDirForPendingUpdate;
    const targetFile = path.join(dir, file.fileName);
    const total = file.size;
    const controller = new AbortController();
    this.controller = controller;
    this.lastTransferred = 0;
    this.set({ state: "downloading", version: this.pendingVersion, percent: 0, bytesPerSecond: 0, transferred: 0, total });

    try {
      const { needs, seedFile } = await this.planDifferentialDownload(file, helper, controller.signal);
      await downloadUpdateFile({
        url: file.url,
        size: total,
        sha512: file.sha512,
        targetFile,
        stateDir: dir,
        fetch: fetchRange,
        signal: controller.signal,
        ...(needs === undefined ? {} : { needs }),
        ...(seedFile === null ? {} : { seedFile }),
        onProgress: (p) => {
          this.lastTransferred = p.transferred;
          this.set({
            state: "downloading",
            version: this.pendingVersion,
            percent: percentOf(p.transferred, total),
            bytesPerSecond: p.bytesPerSecond,
            transferred: p.transferred,
            total,
          });
        },
      });
      await this.preserveSeedInstaller(helper.cacheDir, targetFile);
      await this.writeUpdateInfo(dir, file);
      // 文件已就位：库按 sha512 认领（不再重下），随后照常发 update-downloaded。
      await this.updater.downloadUpdate();
    } catch (e) {
      if (e instanceof DownloadStopped) {
        // pause()/cancel() 已经设好了目标状态，这里不覆盖。
        this.log.info(`download interrupted in state ${this.status.state}`);
        return this.status;
      }
      this.setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (this.controller === controller) this.controller = null;
      // 取消只能在写入者退出后落地：fd 还开着时 Windows 删不掉 .part。
      if (this.discarding) {
        this.discarding = false;
        await this.dropPartial();
      }
    }
    return this.status;
  }

  /** 「暂停」：中断字节流，但保留已下的块与状态文件，继续时从断点接着下。 */
  pause(): UpdaterStatus {
    if (this.status.state !== "downloading") return this.status;
    if (this.controller === null) {
      // 回退到 electron-updater 自带下载时无法中止请求：不要假装暂停后又被进度事件拉回下载态。
      this.log.warn("pause requested during non-cancellable fallback download; ignored");
      return this.status;
    }
    const { version, percent, transferred, total } = this.status;
    this.controller.abort();
    this.set({ state: "paused", version, percent, transferred, total });
    this.log.info(`download paused at ${percent}% (${transferred}/${total} bytes)`);
    return this.status;
  }

  /** 「继续」：同一个下载入口，下载器会读状态文件跳过已完成的块。 */
  resume(): Promise<UpdaterStatus> {
    return this.download();
  }

  /** 「取消」：丢掉半成品，回到「发现新版本」。 */
  cancel(): UpdaterStatus {
    const s = this.status;
    if (s.state !== "downloading" && s.state !== "paused") return this.status;
    this.controller?.abort();
    this.lastTransferred = 0;
    this.discarding = true;
    if (this.running === null) {
      // 已经不在下载：没有打开的 fd，可以立即清。
      this.discarding = false;
      void this.dropPartial();
    }
    this.set({ state: "available", version: this.pendingVersion, totalBytes: this.pendingFile?.size });
    this.log.info("download cancelled; partial file dropped");
    return this.status;
  }

  /** 拿库的缓存目录；拿不到就让调用方退回库自带下载。 */
  private async resolveHelper(): Promise<DownloadHelperLike | null> {
    const updater = this.updater;
    const getHelper = updater?.getOrCreateDownloadHelper;
    if (updater === null || updater === undefined || getHelper === undefined) return null;
    try {
      return await getHelper.call(updater);
    } catch (e) {
      this.log.warn(`updater: cannot resolve the update cache dir: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /**
   * `DownloadedUpdateHelper.setDownloadedFile` 的落盘格式；`getValidCachedUpdateFile`
   * 只校验 fileName、sha512 与文件存在性，三项都对上它就直接认领。
   */
  private async writeUpdateInfo(dir: string, file: PendingFile): Promise<void> {
    await fsp.mkdir(dir, { recursive: true });
    const info = { fileName: file.fileName, sha512: file.sha512, isAdminRightsRequired: false };
    await fsp.writeFile(path.join(dir, "update-info.json"), JSON.stringify(info), "utf8");
  }

  private async dropPartial(): Promise<void> {
    const file = this.pendingFile;
    const helper = await this.resolveHelper();
    if (file === null || helper === null) return;
    const dir = helper.cacheDirForPendingUpdate;
    await clearDownloadArtifacts(path.join(dir, file.fileName), dir).catch(() => undefined);
  }

  /**
   * 算「哪些块必须下载」。拿得到上次安装过的包 + 新包的 blockmap 才做差量；
   * 任一环节不可用就返回空（整份下载），绝不因为差量失败而让更新装不上。
   */
  private async planDifferentialDownload(
    file: PendingFile,
    helper: DownloadHelperLike,
    signal: AbortSignal,
  ): Promise<{ needs?: Segment[]; seedFile: string | null }> {
    // 断点续传：`.part` 已经按上次算好的区间写了一部分，直接沿用，
    // 不要每次都重新读 244MB 旧包算一遍 sha256。
    const pendingDir = helper.cacheDirForPendingUpdate;
    const partFile = partFileFor(path.join(pendingDir, file.fileName));
    if ((await fileSize(partFile)) === file.size) {
      const prior = await readDownloadState(pendingDir, { url: file.url, sha512: file.sha512, size: file.size });
      if (prior !== null && prior.needs.length > 0) {
        this.log.info(`resuming with ${prior.needs.length} previously planned ranges`);
        return { needs: prior.needs, seedFile: null };
      }
    }

    const seedFile = await this.findSeedInstaller(helper.cacheDir, helper.cacheDirForPendingUpdate, file.fileName);
    if (seedFile === null) return { seedFile: null };
    const map = await this.fetchBlockMap(file.url, signal);
    if (map === null) return { seedFile: null };
    try {
      const plan = await planDifferential({ newBlockMap: map, oldFile: seedFile, size: file.size });
      if (plan.reusedBytes <= 0) return { seedFile: null };
      this.log.info(
        `differential: reuse ${plan.reusedBytes} of ${file.size} bytes, download ${plan.missingBytes} in ${plan.needs.length} ranges`,
      );
      return { needs: plan.needs, seedFile };
    } catch (e) {
      this.log.warn(`differential plan failed, downloading in full: ${e instanceof Error ? e.message : String(e)}`);
      return { seedFile: null };
    }
  }

  /** 上一版安装包：优先用我们自己保留的那份，否则看 pending 里还有什么。 */
  private async findSeedInstaller(cacheDir: string, pendingDir: string, fileName: string): Promise<string | null> {
    const ext = path.extname(fileName).toLowerCase();
    const preserved = path.join(cacheDir, seedInstallerName(fileName));
    if ((await fileSize(preserved)) > 0) return preserved;
    try {
      const entries = await fsp.readdir(pendingDir);
      for (const name of entries) {
        if (ext === "" || !name.toLowerCase().endsWith(ext) || name === fileName) continue;
        const candidate = path.join(pendingDir, name);
        if ((await fileSize(candidate)) > 0) return candidate;
      }
    } catch {
      // pending 目录还不存在：首次更新，没有差量可做。
    }
    return null;
  }

  /** 新包的 `.blockmap` 与安装包同目录同名，只是多个后缀；几十 KB，一次读完。 */
  private async fetchBlockMap(url: string, signal: AbortSignal): Promise<BlockMapJson | null> {
    const fetchRange = this.fetchRange;
    if (fetchRange === undefined) return null;
    let blockMapUrl: string;
    try {
      // 走 URL 而不是拼字符串：包名带空格（%20），将来带上 query 也不会拼错。
      const u = new URL(url);
      u.pathname = `${u.pathname}.blockmap`;
      blockMapUrl = u.toString();
    } catch {
      return null;
    }
    try {
      const res = await fetchRange(blockMapUrl, {}, signal);
      if (res.status !== 200) {
        this.log.info(`no blockmap at ${blockMapUrl} (HTTP ${res.status}); downloading in full`);
        return null;
      }
      const parts: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of res.body) {
        bytes += chunk.length;
        if (bytes > 64 * 1024 * 1024) return null;
        parts.push(Buffer.from(chunk));
      }
      const map = parseBlockMap(Buffer.concat(parts));
      if (map === null) this.log.info("blockmap did not parse; downloading in full");
      return map;
    } catch (e) {
      if (signal.aborted) throw e;
      this.log.info(`blockmap fetch failed, downloading in full: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /** 把刚下好的包留一份，下次升级时它就是这个版本（即当时正在运行的版本）。 */
  private async preserveSeedInstaller(cacheDir: string, installer: string): Promise<void> {
    const dest = path.join(cacheDir, seedInstallerName(installer));
    if (path.resolve(dest) === path.resolve(installer)) return;
    try {
      // 同一个包重复下载时不必再抄 244MB 一遍。
      if ((await fileSize(dest)) === (await fileSize(installer))) return;
      await fsp.mkdir(cacheDir, { recursive: true });
      await fsp.copyFile(installer, dest);
    } catch (e) {
      this.log.warn(`could not keep an installer for differential updates: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private async downloadWithLibrary(): Promise<UpdaterStatus> {
    if (!this.updater) return this.status;
    try {
      // 先切到下载态：downloading 事件的首个 tick 可能晚于 Promise 返回。
      this.lastTransferred = 0;
      this.set({ state: "downloading", version: this.pendingVersion, percent: 0, bytesPerSecond: 0, transferred: 0, total: 0 });
      await this.updater.downloadUpdate();
    } catch (e) {
      this.setError(e instanceof Error ? e.message : String(e));
    }
    return this.status;
  }

  install(): void {
    if (!this.packaged) {
      this.log.warn("install requested in a development build; ignored");
      return;
    }
    if (!this.updater || this.status.state !== "downloaded") {
      this.log.warn("install requested but no update is downloaded");
      return;
    }
    this.updater.quitAndInstall(false, true);
  }

  private setError(detail: string): void {
    const signature = isSignatureValidationError(detail);
    this.set({
      state: "error",
      detail,
      ...(signature ? { code: "signature" as const } : {}),
      ...(!signature && this.lastTransferred > 0 ? { transferred: this.lastTransferred } : {}),
    });
  }

  private set(s: UpdaterStatus): void {
    this.status = s;
    this.onStatus(s);
  }
}

/**
 * Reason a feed URL cannot be used, or null when it looks like a real download
 * location. `init()` already substitutes DEFAULT_UPDATE_FEED for a missing or
 * placeholder feed, so the first two branches only fire for callers that probe a
 * raw value (tests, diagnostics).
 */
export function feedProblem(feed: string | null): string | null {
  if (feed === null) return "no update feed in resources/app-update.yml (publish not configured at build time)";
  if (feed.startsWith(PLACEHOLDER_FEED)) return "publish URL is the placeholder (NERVE_UPDATE_URL was not set at build time)";
  if (!/^https?:\/\/[^/]+/.test(feed)) return `publish URL is not an absolute http(s) URL: ${feed}`;
  return null;
}

/** `url` from an `app-update.yml`; null when the key is absent or empty. Quotes are stripped. */
export function parseUpdateFeedUrl(yaml: string): string | null {
  for (const line of yaml.split(/\r?\n/)) {
    const match = /^\s*url:\s*(.*)$/.exec(line);
    if (!match) continue;
    const value = (match[1] ?? "").trim().replace(/^["']|["']$/g, "");
    return value === "" ? null : value;
  }
  return null;
}

function readFeedUrl(configPath: string): string | null {
  try {
    return parseUpdateFeedUrl(fs.readFileSync(configPath, "utf8"));
  } catch {
    // 缺失/不可读都返回 null，调用方回落到 DEFAULT_UPDATE_FEED。
    return null;
  }
}

function versionOf(info: unknown): string {
  const v = (info as { version?: unknown } | null)?.version;
  return typeof v === "string" ? v : "?";
}

/** 清单里第一个文件的字节数；缺失时返回 undefined，界面就不显示体积。 */
function sizeOf(info: unknown): number | undefined {
  const files = (info as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) return undefined;
  for (const f of files) {
    const size = (f as { size?: unknown } | null)?.size;
    if (typeof size === "number" && Number.isFinite(size) && size > 0) return size;
  }
  return undefined;
}

/** 清单里待下载的那个安装包；相对 url 已按 feed 拼成绝对地址。 */
export interface PendingFile {
  url: string;
  sha512: string;
  size: number;
  fileName: string;
}

/** 识别 Squirrel.Mac 签名校验失败：包已下完但当前运行包不认可新包签名，重试无意义。 */
export function isSignatureValidationError(detail: string): boolean {
  return /code signature at url|failed to satisfy specified code requirement|代码未能满足指定的代码要求/i.test(detail);
}

/**
 * 从 `update-available` 的 info 里挑出要下的文件。缺 url/sha512/size 任一项就返回
 * null，调用方退回库自带下载：没有 sha512 就管不了续传的完整性。
 *
 * Windows 取 `.exe`，macOS 取 `.zip`（与 `MacUpdater` 一致，按 CPU 架构偏好 arm64/非 arm64）。
 */
export function fileOf(
  info: unknown,
  feed: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PendingFile | null {
  const files = (info as { files?: unknown } | null)?.files;
  if (!Array.isArray(files)) return null;
  const base = feed.endsWith("/") ? feed : `${feed}/`;
  const targetExt = platform === "darwin" ? ".zip" : ".exe";
  const candidates: PendingFile[] = [];
  for (const entry of files) {
    const f = entry as { url?: unknown; sha512?: unknown; size?: unknown } | null;
    const rawUrl = typeof f?.url === "string" ? f.url : null;
    const sha512 = typeof f?.sha512 === "string" ? f.sha512 : null;
    const size = typeof f?.size === "number" && Number.isFinite(f.size) ? f.size : 0;
    if (rawUrl === null || sha512 === null || size <= 0) continue;
    let url: URL;
    try {
      url = new URL(rawUrl, base);
    } catch {
      continue;
    }
    if (!url.pathname.toLowerCase().endsWith(targetExt)) continue;
    const fileName = decodeURIComponent(url.pathname.split("/").pop() ?? "");
    if (fileName === "") continue;
    candidates.push({ url: url.toString(), sha512, size, fileName });
  }
  if (candidates.length === 0) return null;
  if (platform === "darwin") {
    const isArm64 = (c: PendingFile) => c.fileName.toLowerCase().includes("arm64") || c.url.toLowerCase().includes("arm64");
    const preferred = arch === "arm64" ? candidates.find(isArm64) : candidates.find((c) => !isArm64(c));
    return preferred ?? candidates[0] ?? null;
  }
  return candidates[0] ?? null;
}

function percentOf(transferred: number, total: number): number {
  if (total <= 0) return 0;
  return Math.max(0, Math.min(100, Math.floor((transferred / total) * 100)));
}

/** `download-progress` payload → percent (0-100, floored) 与速度/总量，供侧栏条显示 ETA。 */
function progressOf(progress: unknown): { percent: number; bytesPerSecond: number; transferred: number; total: number } {
  const p = (progress ?? {}) as { percent?: unknown; bytesPerSecond?: unknown; transferred?: unknown; total?: unknown };
  return {
    percent: floorIn(p.percent, 0, 100),
    bytesPerSecond: floorIn(p.bytesPerSecond, 0, Number.POSITIVE_INFINITY),
    transferred: floorIn(p.transferred, 0, Number.POSITIVE_INFINITY),
    total: floorIn(p.total, 0, Number.POSITIVE_INFINITY),
  };
}

function floorIn(raw: unknown, min: number, max: number): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
  return Math.max(min, Math.min(max, Math.floor(n)));
}
