// 把外部市场（DSH / GitHub 上发布的 skills 包）落地成 Laji 能装的插件包。
//
// 外部市场的条目本身不是 Laji pack：DSH 插件是一个 GitHub 仓库，里面按
// `<任何目录>/<skill>/SKILL.md` 摆着技能（`skills/` 是主技能，`commands/` 是
// 斜杠命令，两者格式都是 Claude 风格的 SKILL.md，与 Laji 的 skill 完全同构）。
// 所以「安装」= 下载仓库归档 → 找出所有合规 SKILL.md → 就地生成
// `laji.plugin.toml` → 交给 PluginStore.installFromDir 走正常安装/注册流程。
//
// 下载走多通道：GitHub 的 codeload / api 在 CN 网络直连超时，所以镜像按序
// 尝试，第一个成功的胜出。纯逻辑部分（找 skill、生成 pack）不碰网络，可单测。

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Readable } from "node:stream";

import * as tar from "tar";

import { parsePluginManifest, type PluginContributions } from "../shared/plugin-manifest";
import { parseSkill, validateSkill } from "../shared/skill-format";
import { prepareAstrbotRuntime } from "./astrbot-bridge";
import { findHostEntryRel, readDshMeta, scanHostModules, scanHostServices, summarizeCordisPatch } from "./dsh-adapt";
import { findStandaloneExecutable, pickWindowsZipAsset, readRepoSlug, type ReleaseAsset } from "./dsh-standalone";
import { probeBridge, scanCredentialHints } from "./dsh-bridge";
import { buildSkinDraft, readDshThemes, skinIdFor } from "./plugin-theme";
import { buildWebExtensionPack, readWebExtension } from "./plugin-web-ext";

export interface GithubRef {
  owner: string;
  repo: string;
  /** Commit SHA or branch; GitHub accepts both in the archive URL. */
  ref?: string;
}

export interface NpmRef {
  /** `name` / `version` as published; scoped names keep the `@scope/` prefix. */
  name: string;
  version: string;
}

/**
 * A GitHub Release asset that *is* the plugin directory (bin/ + lib/ + 素材).
 *
 * The repo-archive path cannot carry these plugins: `buildPackFromTree` only
 * understood skills / theme / web-ext / bridge, so an app-shaped plugin (桌宠、
 * 管家) arrived as a 2 KB shell. Binary payloads never fit in a repo anyway —
 * the onedir build is ~700 MB and lives in `.gitignore`.
 */
export interface ReleaseRef {
  owner: string;
  repo: string;
  /** Release tag; `latest` resolves through the redirect GitHub serves. */
  tag: string;
  /** Exact asset file name, e.g. `laji-pet-1.0.0-win-x64.zip`. */
  asset: string;
  /** Optional lowercase hex digest; a mismatch falls through to the next mirror. */
  sha256?: string;
}

/**
 * Where an external market row can be downloaded from. The DSH catalog is split
 * across two registries (git for repos, npm for published packages), and the UI
 * plugins users actually want — widgets, pets, backgrounds — are npm-only.
 */
export type RemoteInstallPlan =
  | ({ type: "github" } & GithubRef)
  | ({ type: "npm" } & NpmRef)
  | ({ type: "release" } & ReleaseRef);

/** Archive endpoints. They race: whichever answers first wins (see below). */
const ARCHIVE_MIRRORS: Array<(owner: string, repo: string, ref: string) => string> = [
  (o, r, ref) => `https://ghfast.top/https://github.com/${o}/${r}/archive/${ref}.tar.gz`,
  (o, r, ref) => `https://codeload.github.com/${o}/${r}/tar.gz/${ref}`,
  (o, r, ref) => `https://gh-proxy.com/https://github.com/${o}/${r}/archive/${ref}.tar.gz`,
];

/** Release-asset endpoints. Serial, not raced: see `downloadReleaseAsset`. */
const RELEASE_MIRRORS: Array<(owner: string, repo: string, tag: string, asset: string) => string> = [
  (o, r, tag, asset) => `https://ghfast.top/https://github.com/${o}/${r}/releases/download/${tag}/${asset}`,
  (o, r, tag, asset) => `https://github.com/${o}/${r}/releases/download/${tag}/${asset}`,
  (o, r, tag, asset) => `https://gh-proxy.com/https://github.com/${o}/${r}/releases/download/${tag}/${asset}`,
];

const DOWNLOAD_TIMEOUT_MS = 45_000;
/** A 700 MB onedir over a throttled mirror is minutes, not seconds. */
const RELEASE_TIMEOUT_MS = 15 * 60_000;

/** 独立版的体积上限：再大就不是「装个插件」而是「下个安装包」了。 */
const MAX_STANDALONE_BYTES = 400 * 1024 * 1024;
const MAX_SKILLS = 40;
const MAX_SCAN_DEPTH = 5;
const SKIP_DIRS = new Set([".git", ".github", "node_modules", "dist", "build", "__pycache__"]);

/**
 * 桥接包带 `node_modules` 的体积上限。
 *
 * 超过就跳过：有的插件把整套 electron 装进依赖，带上会让安装包体积翻十倍，
 * 而这些依赖本可以在首次启动时补装。小体积的才整包带上。
 */
const MAX_BRIDGE_NODE_MODULES_BYTES = 60 * 1024 * 1024;

/**
 * Why a repo could not be turned into a pack. The kind drives both the message
 * and the "don't offer install again" state: `download` is retryable (network),
 * the other three are permanent properties of the repo.
 */
export type RemoteFailKind = "download" | "no-skills" | "dsh-runtime" | "bot-runtime";

export class RemotePluginError extends Error {
  constructor(
    message: string,
    readonly kind: RemoteFailKind,
  ) {
    super(message);
    this.name = "RemotePluginError";
    /** True when the repo tree itself is fine but carries nothing Laji can run. */
    this.noSkills = kind !== "download";
  }

  /** Same reasoning as `readonly noSkills`, spelled out for callers that branch on it. */
  readonly noSkills: boolean;
}

/**
 * Race the archive mirrors and return the tarball bytes.
 *
 * The mirrors are raced instead of tried in order: GitHub's own codeload is the
 * fastest route where it is reachable, and unusable where it is blocked — trying
 * them serially meant ~30 s of dead waiting on the blocked one before the mirror
 * even started (measured: 34 s vs 15 s). First success wins, the losers are
 * aborted so we do not keep downloading 1 MB three times.
 *
 * Throws a plain `Error` whose message is the per-host reason; callers that know
 * what a download failure means wrap it (`downloadRepoArchive`), and the tree
 * channel needs the raw reasons to build one combined message.
 */
async function raceArchiveMirrors(
  spec: GithubRef,
  fetchImpl: typeof fetch,
  outer?: AbortSignal,
): Promise<Buffer> {
  const ref = (spec.ref ?? "HEAD").trim() || "HEAD";
  const urls = ARCHIVE_MIRRORS.map((mirror) => mirror(spec.owner, spec.repo, ref));
  const controllers = urls.map(() => new AbortController());
  const errors: string[] = [];

  const attempt = (index: number): Promise<Buffer> => {
    const signal = AbortSignal.any([
      controllers[index]!.signal,
      ...(outer ? [outer] : []),
      AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    ]);
    const host = new URL(urls[index]!).host;
    return Promise.resolve()
      .then(() => fetchImpl(urls[index]!, { signal }))
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = Buffer.from(await res.arrayBuffer());
        // A gzip stream starts with 1f 8b; mirror error pages do not.
        if (body.length < 2 || body[0] !== 0x1f || body[1] !== 0x8b) throw new Error("not a gzip archive");
        for (const [i, c] of controllers.entries()) if (i !== index) c.abort();
        return body;
      })
      .catch((e: unknown) => {
        errors.push(`${host}: ${errorText(e)}`);
        throw e;
      });
  };

  try {
    return await Promise.any(urls.map((_, i) => attempt(i)));
  } catch {
    throw new Error(errors.join("；"));
  }
}

export async function downloadRepoArchive(spec: GithubRef, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  try {
    return await raceArchiveMirrors(spec, fetchImpl);
  } catch (e) {
    throw new RemotePluginError(`下载失败：所有下载通道都不可用（${errorText(e)}）`, "download");
  }
}

/* ---------------------------------------------------------------------------
 * 只读文件镜像：GitHub 归档通道全灭时的第三条路
 *
 * 企业网 / 没有梯子的机器上，github.com、codeload、ghfast、gh-proxy 会**全部**
 * 连接超时（实测四家都是 10–20 s 后 UND_ERR_CONNECT_TIMEOUT），而 jsDelivr 和
 * ungh.cc 这类只读镜像还活着。它们不提供 tar.gz，只能「取文件树 + 逐个取文件」
 * 把仓库拼回一个目录 —— 慢一点，但能装。
 *
 * 通道分工：
 *   - 文件树：ungh.cc（GitHub API 镜像，~1 s 返回全树，只有路径）→ jsDelivr 包索引
 *   - 文件内容：raw.githack.com（最快，实测 0.7 s）→ jsDelivr 的三个 CDN 域名
 * ------------------------------------------------------------------------- */

/** 单文件只读镜像；顺序即优先级。 */
const RAW_MIRRORS: Array<(owner: string, repo: string, ref: string, file: string) => string> = [
  (o, r, ref, p) => `https://raw.githack.com/${o}/${r}/${ref}/${encodeRepoPath(p)}`,
  (o, r, ref, p) => `https://cdn.jsdelivr.net/gh/${o}/${r}@${ref}/${encodeRepoPath(p)}`,
  (o, r, ref, p) => `https://fastly.jsdelivr.net/gh/${o}/${r}@${ref}/${encodeRepoPath(p)}`,
  (o, r, ref, p) => `https://testingcf.jsdelivr.net/gh/${o}/${r}@${ref}/${encodeRepoPath(p)}`,
  // jsDelivr 屏蔽可执行文件（.bat/.exe 等一律 403），三个域名全试也是白试；
  // 直连 GitHub raw 是唯一的兜底——CN 网络下它常连不上，但只在这种文件上花 6 s 超时。
  (o, r, ref, p) => `https://raw.githubusercontent.com/${o}/${r}/${ref}/${encodeRepoPath(p)}`,
];

const TREE_INDEX_TIMEOUT_MS = 20_000;
const TREE_FILE_TIMEOUT_MS = 6_000;
const TREE_CONCURRENCY = 6;
/** 一个插件仓库远小于这个量级；超过就是选错了仓库，不如报错。 */
const TREE_MAX_FILES = 1500;
const TREE_MAX_BYTES = 80 * 1024 * 1024;
/** 装进插件包也没用的重物，提前剪掉省下几百个请求。 */
const TREE_SKIP_EXT = new Set([
  ".zip", ".7z", ".rar", ".gz", ".tar", ".exe", ".dll", ".so", ".dylib", ".node",
  ".pdb", ".pyc", ".pyo", ".whl", ".jar", ".class", ".onnx", ".pt", ".pth", ".bin",
  ".mp4", ".mov", ".avi", ".iso", ".dmg", ".woff2", ".ttf",
]);

interface RepoTreeFile {
  path: string;
  size: number;
}

export interface RepoMaterial {
  /** 已经铺好的仓库目录（调用方负责搬走或删掉）。 */
  dir: string;
  /** 哪条通道成的：`archive` / `tree`。写进错误与日志便于排查。 */
  via: "archive" | "tree";
}

function errorText(e: unknown): string {
  if (e instanceof AggregateError) return e.errors.map(errorText).join("；");
  return e instanceof Error ? (e.cause instanceof Error ? `${e.message} (${e.cause.message})` : e.message) : String(e);
}

/** 每段单独转义，保留分隔符：仓库里有 `a b/c#d.py` 这种名字。 */
function encodeRepoPath(p: string): string {
  return p.split("/").map((seg) => encodeURIComponent(seg)).join("/");
}

/**
 * 树里的路径要能安全拼进目录：拒绝绝对路径、`..`、空段。
 * 归档通道由 tar 的 `preservePaths: false` 兜着，这条通道得自己兜。
 */
function safeRepoPath(p: string): string | null {
  const clean = p.replace(/\\/g, "/").replace(/^\/+/, "");
  if (clean === "") return null;
  const segs = clean.split("/");
  if (segs.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  return clean;
}

function shouldKeepRepoFile(p: string): boolean {
  const safe = safeRepoPath(p);
  if (safe === null) return false;
  if (safe.split("/").some((seg) => SKIP_DIRS.has(seg))) return false;
  return !TREE_SKIP_EXT.has(path.posix.extname(safe).toLowerCase());
}

/** jsDelivr 包索引是嵌套结构，摊平成 `a/b/c` 的路径表。 */
function flattenJsdelivr(files: unknown, prefix: string, out: RepoTreeFile[]): void {
  if (!Array.isArray(files)) return;
  for (const node of files) {
    if (node === null || typeof node !== "object") continue;
    const rec = node as { type?: unknown; name?: unknown; size?: unknown; files?: unknown };
    if (typeof rec.name !== "string" || rec.name === "") continue;
    const p = prefix === "" ? rec.name : `${prefix}/${rec.name}`;
    if (rec.type === "directory") flattenJsdelivr(rec.files, p, out);
    else out.push({ path: p, size: typeof rec.size === "number" ? rec.size : 0 });
  }
}

/**
 * 仓库的默认分支：清单里的行通常不带 ref，而只读镜像要一个具体名字
 * （`HEAD` 只对 codeload 有效）。
 */
async function resolveRepoRef(spec: GithubRef, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string[]> {
  const given = (spec.ref ?? "").trim();
  if (given !== "" && given !== "HEAD") return [given];
  const tried: string[] = [];
  try {
    const res = await fetchImpl(`https://ungh.cc/repos/${spec.owner}/${spec.repo}`, {
      signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(8_000)]),
    });
    if (res.ok) {
      const doc = (await res.json()) as { repo?: { defaultBranch?: unknown } };
      const branch = doc.repo?.defaultBranch;
      if (typeof branch === "string" && branch !== "") tried.push(branch);
    }
  } catch {
    /* 索引挂了就靠下面的常规分支名兜底 */
  }
  for (const guess of ["main", "master"]) if (!tried.includes(guess)) tried.push(guess);
  return tried;
}

/** 文件树：ungh.cc 优先（一次全给），jsDelivr 包索引兜底。 */
async function listRepoFiles(
  spec: GithubRef,
  ref: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<RepoTreeFile[]> {
  const errors: string[] = [];
  const timeout = (): AbortSignal =>
    AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(TREE_INDEX_TIMEOUT_MS)]);

  try {
    const res = await fetchImpl(`https://ungh.cc/repos/${spec.owner}/${spec.repo}/files/${ref}`, { signal: timeout() });
    if (res.ok) {
      const doc = (await res.json()) as { files?: unknown };
      const out: RepoTreeFile[] = [];
      for (const node of Array.isArray(doc.files) ? doc.files : []) {
        const rec = node as { path?: unknown; size?: unknown };
        if (typeof rec.path !== "string" || rec.path === "") continue;
        out.push({ path: rec.path, size: typeof rec.size === "number" ? rec.size : 0 });
      }
      if (out.length > 0) return out;
      errors.push("ungh.cc: 空文件树");
    } else {
      errors.push(`ungh.cc: HTTP ${res.status}`);
    }
  } catch (e) {
    errors.push(`ungh.cc: ${errorText(e)}`);
  }

  try {
    const res = await fetchImpl(`https://data.jsdelivr.com/v1/packages/gh/${spec.owner}/${spec.repo}@${ref}`, {
      signal: timeout(),
    });
    if (res.ok) {
      const doc = (await res.json()) as { files?: unknown };
      const out: RepoTreeFile[] = [];
      flattenJsdelivr(doc.files, "", out);
      if (out.length > 0) return out;
      errors.push("jsdelivr: 空文件树");
    } else {
      errors.push(`jsdelivr: HTTP ${res.status}`);
    }
  } catch (e) {
    errors.push(`jsdelivr: ${errorText(e)}`);
  }

  throw new Error(errors.join("；"));
}

/**
 * 单个文件：按 `RAW_MIRRORS` 顺序试，每个镜像最多等 `TREE_FILE_TIMEOUT_MS`。
 *
 * 试过两种策略：先「依次试 25 s」——遇到连得上但很慢的镜像时，每个文件都要等满
 * 超时（5 个文件的仓库 69 s）；再「四家同时竞速」——一个文件 4 条连接、8 个文件
 * 并行就是 32 条 TLS，本机网络直接全军覆没（5/5 文件失败）。折中成本最低：
 * 顺序试、超时压到 6 s，最坏 24 s 一个文件，正常情况第一或第二家就中。
 */
async function fetchRepoFile(
  spec: GithubRef,
  ref: string,
  file: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  const errors: string[] = [];
  for (const mirror of RAW_MIRRORS) {
    const url = mirror(spec.owner, spec.repo, ref, file);
    const host = new URL(url).host;
    try {
      const res = await fetchImpl(url, {
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(TREE_FILE_TIMEOUT_MS)]),
      });
      if (!res.ok) {
        errors.push(`${host}: HTTP ${res.status}`);
        continue;
      }
      return Buffer.from(await res.arrayBuffer());
    } catch (e) {
      errors.push(`${host}: ${errorText(e)}`);
    }
  }
  throw new Error(errors.join("；"));
}

/** 固定并发跑一遍任务；抛出第一个失败的任务，其余尽快结束。 */
async function forEachLimited<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failed: unknown = null;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      if (failed !== null) return;
      const index = next++;
      if (index >= items.length) return;
      try {
        await worker(items[index]!);
      } catch (e) {
        if (failed === null) failed = e;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (failed !== null) throw failed;
}

/**
 * 用只读镜像把仓库铺成目录。
 *
 * 任何文件取不到都直接失败：半套文件拼出来的插件在运行时才炸，比装不上更难查
 * （上一个「装了没生效」就是这么来的）。
 */
export async function downloadRepoTree(
  spec: GithubRef,
  destDir: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<{ files: number; via: string }> {
  const refs = await resolveRepoRef(spec, fetchImpl, signal);
  const errors: string[] = [];
  let ref = "";
  let files: RepoTreeFile[] = [];
  for (const candidate of refs) {
    try {
      files = await listRepoFiles(spec, candidate, fetchImpl, signal);
      ref = candidate;
      break;
    } catch (e) {
      errors.push(`${candidate}: ${errorText(e)}`);
    }
  }
  if (ref === "") throw new Error(`取不到文件树（${errors.join("；")}）`);

  const kept = files.filter((f) => shouldKeepRepoFile(f.path));
  if (kept.length === 0) throw new Error("文件树里没有可下载的文件");

  // 体积超预算时按「路径浅的先来」剪：入口文件都在浅层，深层的多半是示例/资产。
  const budgeted: RepoTreeFile[] = [];
  let bytes = 0;
  for (const f of [...kept].sort((a, b) => a.path.split("/").length - b.path.split("/").length)) {
    if (budgeted.length >= TREE_MAX_FILES) break;
    if (bytes + f.size > TREE_MAX_BYTES && budgeted.length > 0) break;
    budgeted.push(f);
    bytes += f.size;
  }

  // 这个网络时好时坏（同一仓库上一分钟 3 s 铺完，下一分钟 5/5 文件全超时），
  // 所以失败的文件再补一轮：只重试失败的那几个，成本低，能把瞬时抖动挡掉。
  const failures: string[] = [];
  const downloadInto = async (files: RepoTreeFile[]): Promise<RepoTreeFile[]> => {
    const failed: RepoTreeFile[] = [];
    await forEachLimited(files, TREE_CONCURRENCY, async (f) => {
      const rel = safeRepoPath(f.path);
      if (rel === null) return;
      const target = path.join(destDir, rel);
      const body = await fetchRepoFile(spec, ref, rel, fetchImpl, signal).catch((e: unknown) => {
        failures.push(`${rel} (${errorText(e)})`);
        failed.push(f);
        return null;
      });
      if (body === null) return;
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, body);
    });
    return failed;
  };

  const retry = await downloadInto(budgeted);
  if (retry.length > 0) {
    failures.length = 0;
    await downloadInto(retry);
  }
  if (failures.length > 0) {
    throw new Error(
      `${failures.length}/${budgeted.length} 个文件下载失败（${failures.slice(0, 2).join("；")}${failures.length > 2 ? " 等" : ""}）`,
    );
  }
  return { files: budgeted.length, via: `tree:${ref}` };
}

/**
 * 把仓库弄进 `stagingDir` 下的某个子目录，归档通道与只读镜像通道**同时**起跑。
 *
 * 同时起跑是关键：被墙的网络里归档三通道要各自耗满 45 s 才认输，串行等于让用户
 * 盯着 2 分钟；而只读镜像 2–5 s 就有结果。谁先成功用谁，输的那边被 abort。
 */
export async function materializeRepo(
  spec: GithubRef,
  stagingDir: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RepoMaterial> {
  const archiveDir = path.join(stagingDir, "repo-archive");
  const treeDir = path.join(stagingDir, "repo-tree");
  fs.rmSync(archiveDir, { recursive: true, force: true });
  fs.rmSync(treeDir, { recursive: true, force: true });
  const treeAbort = new AbortController();
  const archiveAbort = new AbortController();

  const viaArchive = async (): Promise<RepoMaterial> => {
    const bytes = await raceArchiveMirrors(spec, fetchImpl, archiveAbort.signal);
    await extractArchive(bytes, archiveDir);
    treeAbort.abort();
    fs.rmSync(treeDir, { recursive: true, force: true });
    return { dir: archiveDir, via: "archive" };
  };
  const viaTree = async (): Promise<RepoMaterial> => {
    await downloadRepoTree(spec, treeDir, fetchImpl, treeAbort.signal);
    archiveAbort.abort();
    return { dir: treeDir, via: "tree" };
  };

  try {
    return await Promise.any([viaArchive(), viaTree()]);
  } catch (e) {
    fs.rmSync(archiveDir, { recursive: true, force: true });
    fs.rmSync(treeDir, { recursive: true, force: true });
    throw new RemotePluginError(
      `下载失败：GitHub 归档通道与只读镜像都不可用（${errorText(e)}）`,
      "download",
    );
  }
}


/**
 * npm tarball for one exact version. Scoped packages drop the scope from the
 * file name (`@scope/pkg` → `pkg-1.0.0.tgz`) but keep it in the path.
 *
 * Two registries, raced for the same reason the GitHub mirrors are: the upstream
 * registry is slow or unreachable from CN networks while npmmirror is not, and
 * serial attempts waste the full timeout on the dead one.
 */
export async function downloadNpmTarball(
  spec: NpmRef,
  fetchImpl: typeof fetch = fetch,
): Promise<Buffer> {
  const bare = spec.name.includes("/") ? spec.name.slice(spec.name.lastIndexOf("/") + 1) : spec.name;
  const file = `${bare}-${spec.version}.tgz`;
  const urls = [
    `https://registry.npmjs.org/${spec.name}/-/${file}`,
    `https://registry.npmmirror.com/${spec.name}/-/${file}`,
  ];
  const controllers = urls.map(() => new AbortController());
  const errors: string[] = [];

  const attempt = (index: number): Promise<Buffer> => {
    const signal = AbortSignal.any([controllers[index]!.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)]);
    const host = new URL(urls[index]!).host;
    return Promise.resolve()
      .then(() => fetchImpl(urls[index]!, { signal }))
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = Buffer.from(await res.arrayBuffer());
        if (body.length < 2 || body[0] !== 0x1f || body[1] !== 0x8b) throw new Error("not a gzip archive");
        for (const [i, c] of controllers.entries()) if (i !== index) c.abort();
        return body;
      })
      .catch((e: unknown) => {
        errors.push(`${host}: ${e instanceof Error ? e.message : String(e)}`);
        throw e;
      });
  };

  try {
    return await Promise.any(urls.map((_, i) => attempt(i)));
  } catch {
    throw new RemotePluginError(
      `下载失败：npm 包 ${spec.name}@${spec.version} 两个源都不可用（${errors.join("；")}）`,
      "download",
    );
  }
}

/** Unpack a .tar.gz into `destDir`, dropping the single top-level folder GitHub adds. */
export async function extractArchive(buffer: Buffer, destDir: string): Promise<void> {
  fs.mkdirSync(destDir, { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const source = Readable.from(buffer);
    const sink = tar.x({ cwd: destDir, strip: 1, preservePaths: false });
    source.on("error", reject);
    sink.on("error", reject);
    sink.on("close", () => resolve());
    source.pipe(sink);
  });
}

/**
 * 下载 Release 资产。
 *
 * 与仓库归档不同，这里**串行**而不竞速：桌宠 700 MB 的 onedir 一竞速
 * 就是三份流量，而镜像共享带宽，并发只会把它们都拖成超时。按序试，
 * 第一个整包收完且 sha256 对得上的胜出。
 */
async function downloadReleaseAsset(
  spec: ReleaseRef,
  fetchImpl: typeof fetch = fetch,
): Promise<Buffer> {
  const urls = RELEASE_MIRRORS.map((mirror) => mirror(spec.owner, spec.repo, spec.tag, spec.asset));
  const errors: string[] = [];
  for (const url of urls) {
    const host = new URL(url).host;
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS), redirect: "follow" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = Buffer.from(await res.arrayBuffer());
      // zip 魔数：镜像拿到 200 + HTML 错误页是常见失败方式。
      if (body.length < 4 || body[0] !== 0x50 || body[1] !== 0x4b) throw new Error("not a zip archive");
      if (spec.sha256 !== undefined) {
        const got = createHash("sha256").update(body).digest("hex");
        if (got !== spec.sha256) throw new Error(`sha256 mismatch（得到 ${got.slice(0, 16)}…）`);
      }
      return body;
    } catch (e) {
      errors.push(`${host}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  throw new RemotePluginError(
    `下载失败：${spec.owner}/${spec.repo} 的 Release 资产 ${spec.asset} 三个源都不可用（${errors.join("；")}）`,
    "download",
  );
}

/**
 * 解压 Release 资产（zip）到 `destDir`，保留 zip 内的目录结构。
 *
 * Windows / macOS 自带的 bsdtar 能读 zip，Linux 的不行，所以后者回退 `unzip`。
 * 两者都带 `windowsHide`：否则每次安装都闪一个黑框。
 */
export function extractZip(buffer: Buffer, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "laji-release-"));
  const zipPath = path.join(work, "asset.zip");
  try {
    fs.writeFileSync(zipPath, buffer);
    try {
      execFileSync("tar", ["-xf", zipPath, "-C", destDir], { windowsHide: true, stdio: "pipe" });
    } catch (tarError) {
      try {
        execFileSync("unzip", ["-q", zipPath, "-d", destDir], { windowsHide: true, stdio: "pipe" });
      } catch {
        throw new RemotePluginError(
          `解压失败：${tarError instanceof Error ? tarError.message : String(tarError)}`,
          "download",
        );
      }
    }
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

export interface PackMeta {
  id: string;
  name: string;
  version: string;
  description: string;
  /** 来源地址（仓库 / npm 页面），写进 `[x-dsh]` 供排查。 */
  url?: string;
  /** 来源的提交或版本，同上。 */
  ref?: string;
  /** 解包后的源目录：安装前扫描它需要哪些凭据。 */
  srcDir?: string;
}

export interface BuildPackResult {
  /** `<outDir>` — a ready-to-install pack directory. */
  dir: string;
  skills: string[];
  /** 长驻程序（`[[contributions.apps]]`）：桌宠、托盘这类装了就该起的东西。 */
  apps: string[];
  /** Skin packs converted from a theme plugin (one id, or empty). */
  skins: string[];
  /** Web extensions converted from a client-side UI plugin (one id, or empty). */
  web: string[];
  /** 工具桥：插件宿主侧注册的工具名（空 = 这个包没走桥）。 */
  bridge: string[];
  /** SKILL.md files that were rejected (invalid front matter / duplicate name). */
  skipped: Array<{ file: string; reason: string }>;
}

/** Every `SKILL.md` under `root`, depth-limited, without entering vendor dirs. */
export function findSkillFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > MAX_SCAN_DEPTH) return;
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const full = path.join(dir, name);
      let stat: fs.Stats;
      try {
        stat = fs.statSync(full);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        walk(full, depth + 1);
      } else if (name === "SKILL.md") {
        out.push(full);
      }
    }
  };
  walk(root, 0);
  return out;
}

/**
 * Is this repo a DeepSeek Harness *runtime* plugin?
 *
 * DSH plugins are npm packages that get injected into the DSH host
 * (`package.json.dsh.client.inject`, entry `lib/index.js`) — themes, UI slots,
 * tool wrappers. They are not skill folders, and nothing in them can run here.
 * Across a 16-repo sample of the DSH market only 3 carried SKILL.md; the rest
 * were exactly this shape, so recognising it is the common case, not an edge.
 */
export function isDshRuntimeRepo(repoRoot: string): boolean {
  try {
    const pkg: unknown = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
    if (pkg === null || typeof pkg !== "object") return false;
    const rec = pkg as { dsh?: unknown; main?: unknown };
    return rec.dsh !== undefined || typeof rec.main === "string";
  } catch {
    return false;
  }
}

/** AstrBot ships Python plugins (`main.py` + `metadata.yaml`) for its own bot process. */
export function isBotRuntimeRepo(repoRoot: string): boolean {
  return fs.existsSync(path.join(repoRoot, "metadata.yaml")) && fs.existsSync(path.join(repoRoot, "main.py"));
}

export interface AstrbotMetadata {
  name: string;
  desc: string;
  version: string;
  author: string;
}

/**
 * metadata.yaml 的最小行解析。AstrBot 的 metadata 是扁平标量（name/desc/version/
 * author/repo），不值得为它引一个 YAML 依赖；`key: value` / 引号值都认，嵌套结构
 * 一律忽略——桥和 manifest 需要的只有这几个字段。
 */
export function parseAstrbotMetadata(repoRoot: string): AstrbotMetadata {
  const out: AstrbotMetadata = { name: "", desc: "", version: "", author: "" };
  let text = "";
  try {
    text = fs.readFileSync(path.join(repoRoot, "metadata.yaml"), "utf8");
  } catch {
    return out;
  }
  const keys: Array<{ key: keyof AstrbotMetadata; aliases: string[] }> = [
    { key: "name", aliases: ["name", "plugin_name"] },
    { key: "desc", aliases: ["desc", "description", "short_desc"] },
    { key: "version", aliases: ["version"] },
    { key: "author", aliases: ["author"] },
  ];
  for (const line of text.split(/\r?\n/)) {
    const hit = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line.trim());
    if (hit === null) continue;
    const key = hit[1]!;
    const raw = hit[2]!.trim().replace(/^["']|["']$/g, "");
    for (const { key: field, aliases } of keys) {
      if (out[field] === "" && aliases.includes(key)) out[field] = raw;
    }
  }
  return out;
}

/** Turn an unpacked repo into a Laji plugin pack:
 * `<outDir>/laji.plugin.toml` + `<outDir>/skills/<name>/…`.
 *
 * Only skill directories are copied — the rest of the repo (lib/, scripts/,
 * package.json, CI config) is another ecosystem's runtime and would just bloat
 * the install. A repo with nothing skill-shaped is refused, not installed empty.
 */
export function buildPackFromTree(repoRoot: string, meta: PackMeta, outDir: string): BuildPackResult {
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  // 上一次尝试的诊断不能漏到这一次来（同一进程里连续装多个插件）。
  lastBridgeError = "";
  lastBridgeHardFailure = false;

  // 源目录自带 `laji.plugin.toml` = 它已经是一个 Laji 插件包（apps / workbench /
  // lib / 素材都在目录里）。按技能包重渲染会把这些全裁掉：桌宠的
  // `[[contributions.apps]]`、管家的 workbench entry 都会消失，装出来是空壳。
  // 所以这种目录整包透传。
  if (fs.existsSync(path.join(repoRoot, "laji.plugin.toml"))) return adoptPackDir(repoRoot, outDir);

  const skills: string[] = [];
  const skipped: BuildPackResult["skipped"] = [];
  const seen = new Set<string>();

  for (const file of findSkillFiles(repoRoot)) {
    if (skills.length >= MAX_SKILLS) {
      skipped.push({ file: path.relative(repoRoot, file), reason: `over ${MAX_SKILLS} skills` });
      continue;
    }
    let raw: string;
    try {
      raw = fs.readFileSync(file, "utf8");
    } catch (e) {
      skipped.push({ file: path.relative(repoRoot, file), reason: e instanceof Error ? e.message : "unreadable" });
      continue;
    }
    const problem = validateSkill(raw);
    if (problem !== null) {
      skipped.push({ file: path.relative(repoRoot, file), reason: problem });
      continue;
    }
    const name = parseSkill(raw).front.name;
    if (seen.has(name)) {
      skipped.push({ file: path.relative(repoRoot, file), reason: `duplicate skill name: ${name}` });
      continue;
    }
    seen.add(name);
    copyDir(path.dirname(file), path.join(outDir, "skills", name));
    skills.push(name);
  }

  if (skills.length === 0) {
    // No skills — but a *theme* plugin is still installable: DSH themes are a
    // table of CSS variables and Laji skins consume the same kind of table, so
    // the palette carries over (see plugin-theme.ts).
    const themePack = buildThemePack(repoRoot, meta, outDir);
    if (themePack !== null) return themePack;

    // A tool plugin: its capability lives in the host half (`index.js`), which
    // used to be un-runnable here. The bridge runs it and hands the tools over as
    // MCP, so this branch now produces a real pack instead of a refusal.
    const bridgePack = buildBridgePack(repoRoot, meta, outDir);
    if (bridgePack !== null) return bridgePack;
    // 宿主入口在、桥却加载不起来：这里停住。继续走 web 扩展会把它的客户端半包
    // 装进去，运行期必撞 `ctx.effect`，最后卡片上是「未生效」—— 用户看到的是
    // "装好了但不工作"，而不是"这个插件的工具没能在 Laji 里跑起来，原因是 X"。
    if (lastBridgeHardFailure) {
      const why = consumeBridgeError();
      throw new RemotePluginError(
        `这个插件的工具没能在 Laji 里跑起来：${why === "" ? "桥加载失败" : why}${hostGapNote(repoRoot)}`,
        "dsh-runtime",
      );
    }

    // Next: a client-side UI plugin (widget / pet / background). It ships its own
    // browser script and assets, which Laji can load over `laji-plugin://`.
    const webPack = buildWebExtensionPack(repoRoot, meta, outDir);
    if (webPack !== null) {
      return {
        dir: outDir,
        skills: [],
        apps: webPack.appId === null ? [] : [webPack.appId],
        skins: [],
        web: [webPack.extension.id],
        bridge: [],
        skipped,
      };
    }

    // AstrBot Python 插件：Python 桥（stub astrbot.* → stdio MCP）。成功 = 真装；
    // 失败抛带桥报错的 bot-runtime，落到下面的拒装文案上。
    const botPack = buildBotBridgePack(repoRoot, meta, outDir);
    if (botPack !== null) return botPack;

    // Say *why*, and say it in a way that ends the conversation. "找不到合规的
    // SKILL.md" left the user asking "啥意思" — the real answer is that most of
    // this market belongs to another app's runtime, which is a fact about the
    // repo, not a bug in the install.
    if (isBotRuntimeRepo(repoRoot)) {
      throw new RemotePluginError(
        "这是 AstrBot 运行时插件（Python），只能装在 AstrBot 里，Laji 无法运行它。可以打开仓库查看用法。",
        "bot-runtime",
      );
    }
    // 有宿主入口 = 我们试过桥。把桥自己的报错带出来，比一句"没有 SKILL.md"有用得多：
    // 「装了没反应」的答案通常就在这行里（缺宿主服务 / 模块解析失败 / 注册 0 个工具）。
    const bridgeError = consumeBridgeError();
    if (bridgeError !== "") {
      throw new RemotePluginError(
        `这个插件的工具没能在 Laji 里跑起来：${bridgeError}${hostGapNote(repoRoot)}`,
        isDshHostRepo(repoRoot) ? "dsh-runtime" : "no-skills",
      );
    }
    if (isDshRuntimeRepo(repoRoot)) {
      // 旧文案说「只会接管技能包和主题」，那是个连自己都说服不了的结论：真正的拦路虎
      // 是它要在加载时 import DSH 宿主注入的包，我们只替身了三个。把名单说出来，
      // 用户才能判断该等支持，还是去找作者提供的独立版。
      const gaps = scanHostModules(repoRoot, findHostEntryRel(repoRoot)).missing;
      const gapText =
        gaps.length === 0
          ? "它的入口没写任何能直接搬过来的贡献（没有 SKILL.md、主题或浏览器半）"
          : `它加载时要 DSH 宿主提供 ${gaps.join("、")}，Laji 里没有这些包`;
      throw new RemotePluginError(
        `这是 DeepSeek Harness 的插件，依赖 DSH 宿主在运行时注入的模块：${gapText}。`,
        "dsh-runtime",
      );
    }
    throw new RemotePluginError(
      "这个仓库里没有 SKILL.md，也就是没有 Laji 能运行的技能。",
      "no-skills",
    );
  }

  fs.writeFileSync(path.join(outDir, "laji.plugin.toml"), renderManifest(meta, { skills }), {
    mode: 0o644,
  });
  return { dir: outDir, skills, apps: [], skins: [], web: [], bridge: [], skipped };
}

/**
 * 整包透传：源目录已是合法插件包时，只拷贝，不重渲染清单。
 *
 * 拷贝仍然跳过 `SKIP_DIRS`（`.git` / `node_modules` / `dist` / `build`）——
 * 发布包里不该有这些东西，有也不算能力。`lib/`、`src/`、`bin/`、素材一律保留，
 * 因为程序型插件的能力就在里面。
 */
function adoptPackDir(repoRoot: string, outDir: string): BuildPackResult {
  copyDir(repoRoot, outDir);
  const manifestPath = path.join(outDir, "laji.plugin.toml");
  // 清单带来了 apps / workbench / hooks；装完由 supervisor 读同一份文件，
  // 这里只把它们汇总给市场卡片与探针。
  let contributions: PluginContributions | undefined;
  try {
    contributions = parsePluginManifest(fs.readFileSync(manifestPath, "utf8")).contributions;
  } catch (e) {
    throw new RemotePluginError(
      `插件包里的清单读不动：${e instanceof Error ? e.message : String(e)}`,
      "no-skills",
    );
  }
  const apps = (contributions?.apps ?? []).map((a) => a.id);
  const skillsDir = path.join(outDir, "skills");
  const skills: string[] = [];
  try {
    for (const name of fs.readdirSync(skillsDir).sort()) {
      if (fs.statSync(path.join(skillsDir, name)).isDirectory()) skills.push(name);
    }
  } catch {
    /* 没有 skills/ 也正常：纯程序型插件就是没有技能 */
  }
  return { dir: outDir, skills, apps, skins: [], web: [], bridge: [], skipped: [] };
}

/**
 * 主题插件 → 皮肤包。装完由 `PluginStore.installFromDir` 落到 `<userData>/skins/`
 * 并立刻切过去（和手写皮肤包走同一条路），所以这里是「真装」，不是「只登记」。
 * 转不出来（没主题数据 / 变量太少）返回 null，交给调用方给出对应原因。
 */
function buildThemePack(repoRoot: string, meta: PackMeta, outDir: string): BuildPackResult | null {
  const themes = readDshThemes(repoRoot);
  if (themes.length === 0) return null;
  const skinId = skinIdFor(meta.id);
  const draft = buildSkinDraft(themes, skinId, `${meta.name}（DSH 主题）`);
  if (draft === null) return null;

  const skinDir = path.join(outDir, "skin");
  fs.mkdirSync(skinDir, { recursive: true });
  fs.writeFileSync(path.join(skinDir, "skin.json"), `${JSON.stringify(draft.manifest, null, 2)}\n`, {
    mode: 0o644,
  });
  fs.writeFileSync(path.join(skinDir, "skin.css"), draft.css, { mode: 0o644 });
  fs.writeFileSync(path.join(outDir, "laji.plugin.toml"), renderManifest(meta, { skin: skinId }), { mode: 0o644 });
  return { dir: outDir, skills: [], apps: [], skins: [skinId], web: [], bridge: [], skipped: [] };
}

/**
 * 宿主侧插件：`index.js` 导出 `apply(ctx)` / `inject`，能力注册在 cordis 上下文里。
 * 这类包以前被判成 "dsh-runtime" 直接拒装——真正的原因是没给它一个宿主。
 */
export function isDshHostRepo(repoRoot: string): boolean {
  const entry = findHostEntry(repoRoot);
  if (entry === null) return false;
  try {
    const src = fs.readFileSync(entry, "utf8");
    // cordis function plugin：至少要有 apply，且确实往 ctx 上注册东西，或者声明了 dsh 元数据。
    // Bundled plugins (esbuild / rollup) keep a bare `function apply(ctx)` and re-export it
    // from the module's export list — `export { apply, inject, name }` — so matching only
    // the inline `export function` form rejected every bundled host plugin (dsh-pet 的宿主半
    // 就是这个形式：它 declare 了 function apply(ctx)，导出在文件末尾)。
    // The bridge itself accepts three shapes (see dsh-bridge.mjs `loadPlugin`): `mod.apply`,
    // `mod.default` as a function, and `mod.default.apply` as a cordis object plugin. The
    // detector has to recognise the same three, or an object-form host plugin never reaches
    // the bridge and falls through to the generic "runtime plugin" rejection.
    const hasApply =
      /export\s+(async\s+)?function\s+apply|export\s+const\s+apply|exports\.apply\s*=/.test(src) ||
      (/\bfunction\s+apply\s*\(/.test(src) && /\bexport\s*\{[^}]*\bapply\b/.test(src)) ||
      /export\s+default\s+(async\s+)?function\b/.test(src) ||
      /module\.exports\s*=\s*(async\s+)?function\b/.test(src) ||
      /export\s+default\s*\{[\s\S]{0,2000}?\bapply\s*[\s(:]/.test(src) ||
      /module\.exports\s*=\s*\{[\s\S]{0,2000}?\bapply\s*[\s(:]/.test(src);
    const registers = /ctx\.(tools|webServer|settings|credentials|inject|effect)\b/.test(src);
    return hasApply && registers;
  } catch {
    return false;
  }
}

function findHostEntry(repoRoot: string): string | null {
  let main = "";
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8")) as { main?: unknown };
    if (typeof pkg.main === "string") main = pkg.main;
  } catch {
    /* no package.json: fall through to the conventional names */
  }
  const candidates = [main, "index.js", "index.mjs", "lib/index.js", "dist/index.js", "server.js"].filter(
    (c): c is string => typeof c === "string" && c !== "",
  );
  for (const rel of candidates) {
    const file = path.resolve(repoRoot, rel);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  return null;
}

/**
 * 工具型 dsh 插件 → 桥接包。
 *
 * 整包复制（`index.js` 会 require 自己的 `./src/*`），清单里声明一条 stdio MCP
 * 指向桥；桥在运行时构造假 ctx 加载 `index.js`，把注册到的工具变成 MCP tools。
 * 引擎侧不需要任何改动——它早就会连 MCP server。
 *
 * 只接管「真的注册出工具」的包：只注册 HTTP 路由的（设置页类）走 web 扩展那条
 * 路，界面那半在渲染层，桥给它一个空壳没有意义。
 */
function buildBridgePack(repoRoot: string, meta: PackMeta, outDir: string): BuildPackResult | null {
  if (!isDshHostRepo(repoRoot)) return null;
  // 与技能包不同：`index.js` 会 require 自己的 `./src/*`、`lib/*`，甚至 `dist/*`，
  // 所以整棵树都要带过去。`node_modules` 只有小体积时才带（部分插件靠它跑）。
  const skip = new Set([".git", ".github", "__pycache__", ".laji-bridge"]);
  if (dirSizeBounded(path.join(repoRoot, "node_modules"), MAX_BRIDGE_NODE_MODULES_BYTES) > MAX_BRIDGE_NODE_MODULES_BYTES) {
    skip.add("node_modules");
  }
  copyDir(repoRoot, outDir, skip);
  const probe = probeBridge(outDir);
  const tools = probe.tools.map((t) => t.name);
  if (!probe.ok) {
    // 桥连加载都没过：不能退回 web 扩展装个客户端空壳（见 lastBridgeHardFailure）。
    lastBridgeError = probe.error ?? "桥加载失败";
    lastBridgeHardFailure = true;
    return null;
  }
  if (tools.length === 0) {
    // 桥跑起来了，但只有路由没有工具 —— 这是界面插件，交给 web 扩展分支。
    lastBridgeError = "注册了 0 个工具";
    return null;
  }
  fs.rmSync(path.join(outDir, ".laji-bridge"), { recursive: true, force: true });
  // 工具与路由是两条并行通路：既注册工具又开路由的插件，两边都得接。
  // patch 里能转的默认值同样落盘，与 web 扩展分支保持同一套行为。
  const dshMeta = readDshMeta(repoRoot);
  const patch = summarizeCordisPatch(outDir, dshMeta.bundlePatch);
  if (Object.keys(patch.settings).length > 0) {
    fs.writeFileSync(path.join(outDir, "dsh-settings.json"), `${JSON.stringify(patch.settings, null, 2)}\n`, {
      mode: 0o644,
    });
  }
  const hostId = probe.routes > 0 ? `${meta.id}-host`.replace(/[^\w.@-]+/g, "-") : null;
  fs.writeFileSync(
    path.join(outDir, "laji.plugin.toml"),
    renderManifest(meta, {
      bridge: { tools, routes: probe.routes },
      ...(probe.routes > 0 ? { host: { routes: probe.routes, degraded: probe.degraded ?? [] } } : {}),
      ...(dshMeta.bundlePatch !== null || patch.unsupported.length > 0 ? { patch } : {}),
      origin: { source: "dsh", url: meta.url, ref: meta.ref },
    }),
    { mode: 0o644 },
  );
  return {
    dir: outDir,
    skills: [],
    apps: hostId === null ? [] : [hostId],
    skins: [],
    web: [],
    bridge: tools,
    skipped: [],
  };
}

/**
 * AstrBot Python 插件 → Python 桥接包。
 *
 * 整树复制（main.py 会 import 旁边的模块/资源），stub 掉的 `astrbot.*` 由桥在
 * import 前装进 sys.modules。requirements.txt 存在时先在包里建 `.venv` 并 pip
 * 安装（国内镜像），probe 用 venv 解释器跑。注册出的 @filter.command /
 * @filter.llm_tool 变成 stdio MCP 工具——清单写 `${python}` 占位符，运行期由
 * expandMcpEntry 解析（venv 优先）。
 *
 * 只有桥跑不起来时返回"失败"（抛错）；不是 AstrBot 插件返回 null 走原拒装链。
 */
function buildBotBridgePack(repoRoot: string, meta: PackMeta, outDir: string): BuildPackResult | null {
  if (!isBotRuntimeRepo(repoRoot)) return null;
  const md = parseAstrbotMetadata(repoRoot);
  // 市场条目的 description/version 可能缺失，metadata.yaml 是插件自己的真相。
  const enriched: PackMeta = {
    ...meta,
    name: meta.name || md.name || meta.id,
    description: meta.description || md.desc,
    version: meta.version || md.version || "0.0.0",
  };
  const skip = new Set([".git", ".github", "__pycache__", ".venv", ".laji-data"]);
  copyDir(repoRoot, outDir, skip);

  // 依赖先行 + 缺宿主依赖自动补装，都在 prepareAstrbotRuntime 里（见 astrbot-bridge）。
  const probe = prepareAstrbotRuntime(outDir);
  if (!probe.ok || probe.tools.length === 0) {
    throw new RemotePluginError(
      `AstrBot 插件没能在 Python 桥里跑起来：${probe.error ?? "没有注册出任何可暴露的工具"}`,
      probe.retryable === true ? "download" : "bot-runtime",
    );
  }
  const tools = probe.tools.map((t) => t.name);
  fs.writeFileSync(
    path.join(outDir, "laji.plugin.toml"),
    renderManifest(enriched, {
      bridge: { tools, routes: 0 },
      bridgeRuntime: "python",
      origin: { source: "astrbot", url: meta.url, ref: meta.ref },
    }),
    { mode: 0o644 },
  );
  return { dir: outDir, skills: [], apps: [], skins: [], web: [], bridge: tools, skipped: [] };
}

/** 目录体积，超过 `limit` 就提前返回（只用来判断"要不要带 node_modules"）。 */
function dirSizeBounded(dir: string, limit: number): number {
  let total = 0;
  const walk = (d: string) => {
    if (total > limit) return;
    let names: string[];
    try {
      names = fs.readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      if (total > limit) return;
      const p = path.join(d, name);
      try {
        const st = fs.statSync(p);
        if (st.isDirectory()) walk(p);
        else total += st.size;
      } catch {
        /* racing deletions are not worth an error */
      }
    }
  };
  walk(dir);
  return total;
}

/** 最近一次桥尝试的失败原因；供 `buildPackFromTree` 写进最终错误。 */
/**
 * 拒装时把「差什么」说具体。
 *
 * 桥的报错只说「ctx.agents is not available in Laji」——用户看不懂这是在说服务
 * 缺失还是插件坏了，也不知道到底缺几个。静态扫一遍入口源码，把缺口名单列出来。
 * 扫不到就返回空串，调用方保持原文案。
 */
function hostGapNote(root: string): string {
  const entry = findHostEntryRel(root);
  if (entry === null) return "";
  const scan = scanHostServices(root, entry);
  if (scan.missing.length === 0) return "";
  return `（它还需要 Laji 没有的宿主服务：${scan.missing.join("、")}）`;
}

let lastBridgeError = "";

/**
 * 桥是不是「压根没加载起来」（不是"加载起来了但没注册工具"）。
 *
 * 这两者必须分开：只有路由没有工具的是界面插件（客户端那半才是它的全部），
 * 退回 web 扩展是对的；而 `index.js` 连 require 都过不去时，装下来的客户端
 * 半包必然在运行时撞 `ctx.effect` → 卡片红字「未生效」。这种假成功比明确
 * 拒装更糟，所以一旦是硬失败就不再往下走别的分支。
 */
let lastBridgeHardFailure = false;

export function consumeBridgeError(): string {
  const out = lastBridgeError;
  lastBridgeError = "";
  lastBridgeHardFailure = false;
  return out;
}

/**
 * `laji.plugin.toml` for a converted pack.
 *
 * 这份清单是插件能力的唯一真相，所以每种贡献都要写出来：转换时少写一段，
 * 插件就"变空壳"（`tools` / `mcp` 曾经完全没写，装完模型那边什么也没有）。
 * 值的转义交给 `tomlString`：现在两端都是真解析器，不需要再把引号替换掉。
 */
export interface ManifestPlan {
  skills?: string[];
  /** 皮肤 id（包内 `skin/` 已就绪）。 */
  skin?: string;
  /** Web 扩展 id（包内 `web/web-ext.json` 已就绪）。 */
  web?: string;
  /** 工具桥：工具名 + 路由条数。 */
  bridge?: { tools: string[]; routes: number };
  /** 桥的宿主运行时：node（dsh 插件）或 python（AstrBot 插件）；缺省 node。 */
  bridgeRuntime?: "node" | "python";
  /**
   * 界面插件的「宿主半」：插件自己注册了 HTTP 路由，光有客户端半接不住，
   * 得有个常驻进程跑桥的 `--host`。有这一项就自动生成 `[[contributions.apps]]`。
   */
  host?: { routes: number; degraded?: string[] };
  /**
   * 作者的「独立运行版」：包里已带可执行程序，不依赖 DSH 宿主注入的模块。
   * 与 `host` 互斥——能独立起就不需要再起桥的 `--host`。
   */
  standalone?: { exe: string; name?: string };
  /** 上游 `cordis.patch.yml` 的识别结论：能转的 settings 默认值 + 做不了的项。 */
  patch?: {
    inserts: string[];
    settings: Record<string, Record<string, string | number | boolean>>;
    unsupported: string[];
  };
  origin?: { source: "dsh" | "laji" | "npm" | "astrbot"; url?: string; ref?: string };
}

export function renderManifest(meta: PackMeta, plan: ManifestPlan | string[] = {}): string {
  // 老签名 `renderManifest(meta, skills[])` 仍在用（主题包 / web 扩展包传空数组）。
  const p: ManifestPlan = Array.isArray(plan) ? { skills: plan } : plan;
  const skills = p.skills ?? [];
  const lines: string[] = [
    "# laji.plugin.toml — 能力清单。字段说明见 schemas/laji.plugin.schema.json",
    "schema = 1",
    "",
    "[plugin]",
    `id = ${tomlString(meta.id)}`,
    `name = ${tomlString(meta.name)}`,
    `version = ${tomlString(meta.version || "0.0.0")}`,
    `description = ${tomlString(meta.description)}`,
    "",
  ];

  const permissions: string[] = [];
  if (p.bridge !== undefined || p.host !== undefined) {
    // 桥 = 在用户权限下跑第三方代码，这是必须明说的一条。
    permissions.push(
      p.bridgeRuntime === "python"
        ? "# 桥接插件在本机执行第三方 Python 代码，并可能访问网络"
        : "# 桥接插件在本机执行第三方 Node 代码，并可能访问网络",
    );
    permissions.push("process = true");
    permissions.push(`network = ${tomlArray(["*"])}`);
    const secrets = [...new Set(scanCredentialHints(meta.srcDir ?? ""))];
    if (secrets.length > 0) permissions.push(`secrets = ${tomlArray(secrets)}`);
  }
  if (permissions.length > 0) {
    lines.push("[permissions]", ...permissions, "");
  }

  for (const name of skills) {
    lines.push("[[contributions.skills]]", `path = ${tomlString(`skills/${name}/SKILL.md`)}`, "");
  }

  if (p.skin !== undefined) {
    // 皮肤由 PluginStore 落到 <userData>/skins/；这里声明「装它就装这个皮」。
    lines.push("[[contributions.workbench]]", `id = ${tomlString(`skin-${p.skin}`)}`, `skin = ${tomlString(p.skin)}`, "");
  }

  if (p.bridge !== undefined) {
    const serverName = bridgeServerName(meta.id);
    if (p.bridgeRuntime === "python") {
      lines.push(
        "# AstrBot 工具桥：Laji 起一个 stdio MCP server，由它加载插件 main.py（stub astrbot.*）并暴露工具。",
        "[[contributions.mcp]]",
        `name = ${tomlString(serverName)}`,
        `transport = "stdio"`,
        `command = "\${python}"`,
        `args = ["\${bridge-py}", "--root", "\${plugin}"]`,
        "",
      );
    } else {
      lines.push(
        "# 工具桥：Laji 起一个 stdio MCP server，由它加载插件 index.js 并暴露工具。",
        "[[contributions.mcp]]",
        `name = ${tomlString(serverName)}`,
        `transport = "stdio"`,
        `command = "\${node}"`,
        `args = ["\${bridge}", "--root", "\${plugin}"]`,
        `env = { ELECTRON_RUN_AS_NODE = "1" }`,
        "",
      );
    }
    for (const tool of p.bridge.tools) {
      lines.push(`# 桥暴露的工具：${tool}`);
    }
    if (p.bridge.tools.length > 0) lines.push("");
  }

  if (p.host !== undefined) {
    // 宿主半与工具桥是两条并行通路：工具走 stdio MCP，路由走后常驻进程。
    // 只接工具会让界面插件的面板全亮红字（端口没人监听）。
    const appId = `${meta.id}-host`.replace(/[^\w.@-]+/g, "-");
    lines.push(
      "# 宿主半：插件自己注册了 " + String(p.host.routes) + " 条 HTTP 路由，用常驻进程接住它们。",
      "[[contributions.apps]]",
      `id = ${tomlString(appId)}`,
      `name = ${tomlString(`${meta.name} 本机服务`)}`,
      `command = "\${node}"`,
      `args = ["\${bridge}", "--root", "\${plugin}", "--host"]`,
      `workdir = "\${plugin}"`,
      "autostart = true",
      "",
    );
  }

  if (p.standalone !== undefined) {
    // 独立版自带伪宿主上下文，不装 DSH 也能跑：直接起作者打的 exe。
    // cwd 取 exe 所在目录：Electron 打包的程序会按 cwd 找自己的 resources。
    const appId = standaloneAppId(meta.id);
    const exeRel = p.standalone.exe.replace(/\\/g, "/");
    const exeDir = path.posix.dirname(exeRel);
    lines.push(
      "# 独立运行版：作者打包的可执行程序，不依赖 DSH 宿主。",
      "[[contributions.apps]]",
      `id = ${tomlString(appId)}`,
      `name = ${tomlString(p.standalone.name ?? meta.name)}`,
      `command = ${tomlString(`\${plugin}/${exeRel}`)}`,
      `workdir = ${tomlString(exeDir === "." ? "\${plugin}" : `\${plugin}/${exeDir}`)}`,
      "autostart = true",
      "",
    );
  }

  const origin = p.origin ?? { source: "laji" as const };
  lines.push(
    "# 来源与转换痕迹（读取方忽略，排查时用）",
    "[x-dsh]",
    `source = ${tomlString(origin.source)}`,
  );
  if (origin.url !== undefined && origin.url !== "") lines.push(`url = ${tomlString(origin.url)}`);
  if (origin.ref !== undefined && origin.ref !== "") lines.push(`ref = ${tomlString(origin.ref)}`);
  if (p.bridge !== undefined) {
    lines.push(`bridge_tools = ${tomlArray(p.bridge.tools)}`, `bridge_routes = ${p.bridge.routes}`);
    if (p.bridgeRuntime === "python") lines.push(`bridge_runtime = "python"`);
  }
  if (p.host !== undefined) {
    lines.push(`host_routes = ${p.host.routes}`);
    if ((p.host.degraded ?? []).length > 0) {
      // 接了但语义降级的服务：卡片上直接说，不等到用的时候才报错。
      lines.push(`host_degraded = ${tomlArray(p.host.degraded ?? [])}`);
    }
  }
  if (p.patch !== undefined) {
    lines.push(`patch_inserts = ${tomlArray(p.patch.inserts)}`);
    if (Object.keys(p.patch.settings).length > 0) lines.push(`patch_settings = ${Object.keys(p.patch.settings).length}`);
    if (p.patch.unsupported.length > 0) {
      lines.push(`patch_unsupported = ${tomlArray(p.patch.unsupported)}`);
    }
  }
  if (p.standalone !== undefined) {
    // 记正斜杠：同一个路径在清单里不该出现两种分隔符写法。
    lines.push(`standalone_exe = ${tomlString(p.standalone.exe.replace(/\\/g, "/"))}`);
  }
  return `${lines.join("\n")}\n`;
}

/** 独立版常驻程序的 app id；卡片与 supervisor 都按它认。 */
export function standaloneAppId(pluginId: string): string {
  return `${pluginId}-app`.replace(/[^\w.@-]+/g, "-");
}

/** MCP server 名：引擎侧工具会显示成 `mcp:<name>:<tool>`，保持短且稳定。 */
export function bridgeServerName(pluginId: string): string {
  const slug = pluginId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return `laji-bridge-${slug}`.slice(0, 48);
}

/** 从清单的 `[x-dsh] bridge_tools` 读回工具名（缓存包也要能报出同样的能力）。 */
export function bridgeToolsFromManifest(text: string): string[] {
  const hit = /^\s*bridge_tools\s*=\s*\[([^\]]*)\]\s*$/m.exec(text);
  if (hit === null) return [];
  return [...hit[1]!.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!.replace(/\\(.)/g, "$1"));
}

/** TOML basic string，含转义。 */
function tomlString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r?\n/g, "\\n")
    .replace(/\t/g, "\\t")
    // 控制字符会让解析器直接报错，直接抹平。
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
  return `"${escaped}"`;
}

function tomlArray(values: string[]): string {
  return `[${values.map(tomlString).join(", ")}]`;
}

function copyDir(from: string, to: string, skip: Set<string> = SKIP_DIRS): void {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    if (skip.has(name)) continue;
    const src = path.join(from, name);
    const dest = path.join(to, name);
    const stat = fs.statSync(src);
    if (stat.isDirectory()) copyDir(src, dest, skip);
    else fs.copyFileSync(src, dest);
  }
}

/** Where a converted pack for `id@ref` lives under the hub cache dir. */
export function remotePackCacheDir(cacheRoot: string, id: string, ref?: string): string {
  const raw = ref ?? "HEAD";
  // 只有 40 位 commit sha 能截 12 位：它的差异一定落在前 12 位里。tag 不行——
  // release 型缓存的键是 `<tag>/<asset>`，而 `laji-pet-v1.2.5` / `laji-pet-v1.2.6`
  // 前 12 个字符都是 `laji-pet-v1.`，截断后两个版本撞进同一个缓存目录，装新版
  // 直接复用旧包（市场显示 1.2.6、装进去的还是 1.2.5）。
  const key = /^[0-9a-f]{40}$/i.test(raw) ? raw.slice(0, 12) : raw;
  // Windows 不接受以「.」或空格结尾的目录名：CreateDirectory 会把它们规范化掉，
  // 之后按原样拼出的路径就 chdir 不进去（`laji-pet-v1.1.0` → 截断后 `laji-pet-v1.`）。
  const slug = `${id}@${key}`.replace(/[^\w.@-]+/g, "_").replace(/[. ]+$/, "");
  return path.join(cacheRoot, slug);
}

/**
 * Download + convert + cache. The packed result lives under
 * `<cacheRoot>/<id>` and is reused on reinstall — a 1 MB repo over a mirror can
 * take 15 s, and reinstalling is a normal action (install → uninstall → install).
 */
export async function materializeRemotePack(
  entry: { id: string; name: string; version: string; description: string },
  spec: RemoteInstallPlan,
  cacheRoot: string,
  fetchImpl: typeof fetch = fetch,
): Promise<BuildPackResult> {
  // Cache key: npm is version-pinned, GitHub is commit-pinned, release is
  // tag+asset-pinned. All exact, so a cached pack never has to be re-validated.
  const stamp = spec.type === "npm" ? spec.version : spec.type === "release" ? `${spec.tag}/${spec.asset}` : spec.ref;
  const cacheDir = remotePackCacheDir(cacheRoot, entry.id, stamp);
  const packDir = path.join(cacheDir, "pack");
  const manifest = path.join(packDir, "laji.plugin.toml");

  if (fs.existsSync(manifest)) {
    // 五种形态：skills / 主题 / web 扩展 / 桥接工具包 / 整包（apps + workbench）。
    // 都不能假设别的形态的目录存在。
    const skillsDir = path.join(packDir, "skills");
    const skills = fs.existsSync(skillsDir)
      ? fs
          .readdirSync(skillsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
      : [];
    const skins: string[] = [];
    try {
      const skinManifest = JSON.parse(fs.readFileSync(path.join(packDir, "skin", "skin.json"), "utf8")) as {
        id?: unknown;
      };
      if (typeof skinManifest.id === "string") skins.push(skinManifest.id);
    } catch {
      /* not a theme pack */
    }
    const webExt = readWebExtension(packDir);
    let bridge: string[] = [];
    let apps: string[] = [];
    let cachedVersion = "";
    try {
      const text = fs.readFileSync(manifest, "utf8");
      cachedVersion = parsePluginManifest(text).plugin.version.trim();
      bridge = bridgeToolsFromManifest(text);
      apps = (parsePluginManifest(text).contributions?.apps ?? []).map((a) => a.id);
    } catch {
      /* unreadable manifest: treat as a plain pack */
    }
    // 命中缓存的先决条件是「磁盘上这份包就是本轮要装的那一版」。slug 曾把 tag 截到
    // 12 字符，历史缓存里可能躺着别的版本（市场 1.2.6、包里 1.2.5），照旧复用就会
    // 把旧版装成新版。版本对不上就当没缓存，重新下载覆盖。
    const expectedVersion = entry.version.trim();
    if (expectedVersion === "" || cachedVersion === expectedVersion) {
      return {
        dir: packDir,
        skills,
        apps,
        skins,
        web: webExt === null ? [] : [webExt.id],
        bridge,
        skipped: [],
      };
    }
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }

  const unpacked = path.join(cacheDir, "repo");
  fs.rmSync(unpacked, { recursive: true, force: true });
  if (spec.type === "npm") {
    await extractArchive(await downloadNpmTarball(spec, fetchImpl), unpacked);
  } else if (spec.type === "release") {
    // 资产就是插件目录本身（bin/ + lib/ + 素材），不再走仓库转换。
    extractZip(await downloadReleaseAsset(spec, fetchImpl), unpacked);
  } else {
    // 归档镜像与只读文件镜像并行，谁先成谁铺进 unpacked。
    const got = await materializeRepo(spec, cacheDir, fetchImpl);
    if (got.dir === unpacked) {
      /* 已经就位 */
    } else {
      fs.rmSync(unpacked, { recursive: true, force: true });
      fs.renameSync(got.dir, unpacked);
    }
  }
  // 资产 zip 允许把包内容套在一层目录里（`laji-pet-1.0.0/laji.plugin.toml`）。
  const root = spec.type === "release" ? unwrapSingleDir(unpacked) : unpacked;
  const meta: PackMeta = {
    id: entry.id,
    name: entry.name,
    version: entry.version,
    description: entry.description,
    url:
      spec.type === "npm"
        ? `https://www.npmjs.com/package/${spec.name}`
        : spec.type === "release"
          ? `https://github.com/${spec.owner}/${spec.repo}/releases/tag/${spec.tag}`
          : `https://github.com/${spec.owner}/${spec.repo}`,
    ref: spec.type === "npm" ? spec.version : spec.type === "release" ? spec.tag : spec.ref,
    srcDir: root,
  };
  try {
    try {
      return buildPackFromTree(root, meta, packDir);
    } catch (e) {
      // DSH 插件的宿主半要 import DSH 注入的包，桥替身不出来。这类作者往往另发
      // 一个自带伪宿主上下文的独立版：能装上就不该停在报错上。
      if (!(e instanceof RemotePluginError) || e.kind !== "dsh-runtime") throw e;
      const standalone = await adoptStandalonePack(root, meta, packDir, fetchImpl);
      if (standalone === null) {
        // 到这里说明独立版也找过了：不能让用户去翻 Release 白跑一趟。
        throw new RemotePluginError(
          `${e.message}作者也没发可用的 Windows 独立版（Release 里没有 win-x64 的 zip，或发布页取不到）。`,
          "dsh-runtime",
        );
      }
      return standalone;
    }
  } finally {
    fs.rmSync(unpacked, { recursive: true, force: true });
    // 输掉竞速的那条通道会留下半截目录（tree 的逐个文件、archive 的解包中），
    // 不清掉它们会在 pack 缓存里越堆越多。
    for (const loser of ["repo-archive", "repo-tree"]) {
      fs.rmSync(path.join(cacheDir, loser), { recursive: true, force: true });
    }
  }
}

/**
 * 下载作者的独立版 zip。
 *
 * 这份可能两百多 MB，所以不复用 `downloadReleaseAsset`（它在内存里接整份 zip 的同时
 * 还要过一遍镜像重试）。先看 `content-length`，超上限就不下了 —— 用户没地方取消。
 */
async function downloadStandaloneZip(asset: ReleaseAsset, fetchImpl: typeof fetch): Promise<Buffer> {
  const res = await fetchImpl(asset.url, {
    redirect: "follow",
    headers: { "user-agent": "laji-agent" },
    signal: AbortSignal.timeout(RELEASE_TIMEOUT_MS),
  });
  if (!res.ok) throw new RemotePluginError(`独立版下载失败（HTTP ${res.status}）`, "download");
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > MAX_STANDALONE_BYTES) {
    throw new RemotePluginError(`独立版体积 ${Math.round(declared / 1048576)}MB，超过上限`, "download");
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length < 4 || buf[0] !== 0x50 || buf[1] !== 0x4b) {
    throw new RemotePluginError("独立版返回的不是 zip（可能是镜像错误页）", "download");
  }
  return buf;
}

/**
 * 主机跑不了这个 DSH 插件时，改装作者的独立版。
 *
 * 返回 null = 作者没发独立版（或发布页取不到），调用方继续抛原始错误；
 * 返回结果 = `outDir` 里已经是一份可装的包（清单一层，`[[contributions.apps]]` 指向 exe）。
 */
async function adoptStandalonePack(
  root: string,
  meta: PackMeta,
  outDir: string,
  fetchImpl: typeof fetch,
): Promise<BuildPackResult | null> {
  const slug = readRepoSlug(root);
  if (slug === null) return null;

  let releases: unknown;
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${slug.owner}/${slug.repo}/releases?per_page=10`, {
      headers: { "user-agent": "laji-agent", accept: "application/vnd.github+json" },
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) return null;
    releases = await res.json();
  } catch {
    return null;
  }

  const asset = pickWindowsZipAsset(releases, MAX_STANDALONE_BYTES);
  if (asset === null) return null;

  const body = await downloadStandaloneZip(asset, fetchImpl);
  fs.rmSync(outDir, { recursive: true, force: true });
  extractZip(body, outDir);

  const exe = findStandaloneExecutable(outDir, meta.id);
  if (exe === null) {
    // 解压出一堆文件但没有可执行程序：不是我们能跑的独立版，清干净再说。
    fs.rmSync(outDir, { recursive: true, force: true });
    return null;
  }

  const appId = standaloneAppId(meta.id);
  fs.writeFileSync(
    path.join(outDir, "laji.plugin.toml"),
    renderManifest(meta, {
      origin: { source: "dsh", url: asset.page, ref: asset.tag },
      standalone: { exe, name: meta.name },
    }),
    { mode: 0o644 },
  );
  return { dir: outDir, skills: [], apps: [appId], skins: [], web: [], bridge: [], skipped: [] };
}

/**
 * 发布 zip 常把内容放在一层同名目录里。只有“唯一子目录且没有清单”时才下钻，
 * 避免把真正带子目录的包（`pack/skills/...`）认错。
 */
function unwrapSingleDir(root: string): string {
  const entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.name !== "__MACOSX");
  if (entries.length !== 1 || !entries[0]!.isDirectory()) return root;
  const child = path.join(root, entries[0]!.name);
  return fs.existsSync(path.join(child, "laji.plugin.toml")) ? child : root;
}

/* ---------------------------------------------------------------------------
 * Probe results
 *
 * Whether a repo is convertible is a property of the repo, and a user only ever
 * needs to be told once. Conclusions are persisted next to the pack cache so the
 * market can grey the row out on the next render instead of re-downloading the
 * same 2 MB to re-answer the same question.
 * ------------------------------------------------------------------------- */

/**
 * Bump whenever the converter learns a pack shape it used to refuse (skills →
 * theme → client-side web extension → bridge). A verdict is a property of the
 * repo *and* of the code that judged it: the renderer never re-probes a row it
 * has a stored "no" for, so an old verdict would keep a convertible plugin
 * greyed out forever. Verdicts from an older builder are dropped on read.
 *
 * v3：AstrBot 桥补齐 Star.data_dir / StarTools 返回 Path、宿主依赖改成两轮批量补装
 *     —— 之前判死的插件（缺 aiohttp/PIL 那批）现在能跑，旧结论必须作废。
 * v4：DSH 插件多了两条通路 —— 浏览器半编译成 web extension（`exports["./client"]`
 *     也算入口）、宿主半生成 `[[contributions.apps]]` 常驻。之前判成「只能接技能包和
 *     主题」的那些包（dsh-pet / 挂件类）现在是可转换的，旧结论必须作废。
 */
const PROBE_BUILDER_VERSION = 4;

export interface HubProbe {
  kind: Exclude<RemoteFailKind, "download">;
  reason: string;
  at: string;
  /**
   * Commit the verdict was reached on. Upstream fixing the repo (adding SKILL.md
   * or a theme) ships a new commit, and the stored "no" must not outlive it.
   */
  ref?: string;
  /** Converter generation that reached the verdict — see PROBE_BUILDER_VERSION. */
  builder?: number;
}

export function hubProbePath(cacheRoot: string): string {
  return path.join(cacheRoot, "probes.json");
}

export function readHubProbes(cacheRoot: string): Record<string, HubProbe> {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(hubProbePath(cacheRoot), "utf8"));
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, HubProbe> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      const rec = value as Partial<HubProbe> | null;
      if (rec && typeof rec.reason === "string" && typeof rec.kind === "string") {
        if (rec.builder !== PROBE_BUILDER_VERSION) continue;
        out[id] = {
          kind: rec.kind as HubProbe["kind"],
          reason: rec.reason,
          at: rec.at ?? "",
          ref: typeof rec.ref === "string" ? rec.ref : undefined,
          builder: PROBE_BUILDER_VERSION,
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeHubProbe(cacheRoot: string, id: string, probe: HubProbe): void {
  const all = readHubProbes(cacheRoot);
  all[id] = { ...probe, builder: PROBE_BUILDER_VERSION };
  fs.mkdirSync(cacheRoot, { recursive: true });
  const file = hubProbePath(cacheRoot);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

/** Forget a stored conclusion (e.g. the source republished at a new commit). */
export function clearHubProbe(cacheRoot: string, id: string): void {
  const all = readHubProbes(cacheRoot);
  if (all[id] === undefined) return;
  delete all[id];
  const file = hubProbePath(cacheRoot);
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(tmp, file);
}

export interface ProbeOutcome {
  id: string;
  ok: boolean;
  skills?: number;
  skins?: number;
  /** 1 when the package is a client-side UI plugin converted into a web extension. */
  web?: number;
  /** 桥接包暴露的工具数（0 = 不是工具插件）。 */
  bridge?: number;
  /** 整包插件声明的可执行应用数（桌宠那类带宿主程序的包）。 */
  apps?: number;
  kind?: HubProbe["kind"];
  reason?: string;
}

/**
 * Answer "can Laji install this?" without installing.
 *
 * A successful probe leaves the converted pack in the cache, so the install the
 * user clicks next is instant; a failed probe drops the half-built directory and
 * records why. Download failures are reported but never persisted — the network
 * will be different next time.
 */
export async function probeRemotePack(
  entry: { id: string; name: string; version: string; description: string },
  spec: RemoteInstallPlan,
  cacheRoot: string,
  packCacheRoot: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeOutcome> {
  const stamp =
    spec.type === "npm" ? spec.version : spec.type === "release" ? `${spec.tag}/${spec.asset}` : spec.ref;
  try {
    const built = await materializeRemotePack(entry, spec, packCacheRoot, fetchImpl);
    // A probe that succeeds must erase an older "no" — otherwise a repo that got
    // fixed upstream stays greyed out forever.
    clearHubProbe(cacheRoot, entry.id);
    return {
      id: entry.id,
      ok:
        built.skills.length > 0 ||
        built.skins.length > 0 ||
        built.web.length > 0 ||
        built.bridge.length > 0 ||
        built.apps.length > 0,
      skills: built.skills.length,
      skins: built.skins.length,
      web: built.web.length,
      bridge: built.bridge.length,
      apps: built.apps.length,
    };
  } catch (e) {
    if (e instanceof RemotePluginError && e.kind !== "download") {
      const probe: HubProbe = {
        kind: e.kind,
        reason: e.message,
        at: new Date().toISOString(),
        ref: stamp,
      };
      writeHubProbe(cacheRoot, entry.id, probe);
      // Nothing usable was produced; do not keep an empty pack around.
      fs.rmSync(remotePackCacheDir(packCacheRoot, entry.id, stamp), { recursive: true, force: true });
      return { id: entry.id, ok: false, kind: probe.kind, reason: probe.reason };
    }
    return { id: entry.id, ok: false, reason: e instanceof Error ? e.message : String(e) };
  }
}


