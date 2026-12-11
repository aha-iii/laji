/**
 * 会话分支用的 git worktree。
 *
 * 「从此处开分支」有两种语义：共用当前工作目录（改动落在同一处，等于复制上下文），
 * 或者在同一个仓库里另开一个 checkout（`git worktree add`）——分支会话的改动不碰原会话的文件。
 * 本模块只管后者的目录生命周期：创建、记录、按会话根 Run 反查、删除。
 *
 * 记录写在 `{userData}/session-worktrees.json`：worktree 路径由本模块生成，但会话根 Run id
 * 要等分支会话发出第一条消息才存在，所以两者分两步绑定（`create` → `bind`）。
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { gitBinary } from "./git-binary";

const execFileAsync = promisify(execFile);
const GIT_BIN = gitBinary();
const MAX_BUFFER = 8192;

export interface SessionWorktreeRecord {
  /** worktree checkout 的绝对路径。 */
  path: string;
  /** 原仓库根：删除、以及判断「还是同一个仓库」都用它。 */
  repoRoot: string;
  /** 绑定的会话根 Run；创建时还不知道，分支会话首条消息落地时补上。 */
  sessionRootRunId: string | null;
  createdAt: string;
}

export type CreateWorktreeResult =
  | { ok: true; record: SessionWorktreeRecord }
  | { ok: false; reason: string };

function storePath(userDataDir: string): string {
  return join(userDataDir, "session-worktrees.json");
}

async function readStore(userDataDir: string): Promise<SessionWorktreeRecord[]> {
  try {
    const raw = await readFile(storePath(userDataDir), "utf8");
    const parsed: unknown = JSON.parse(raw);
    const list = (parsed as { worktrees?: unknown })?.worktrees;
    if (!Array.isArray(list)) return [];
    return list.filter(
      (row): row is SessionWorktreeRecord =>
        typeof row === "object" &&
        row !== null &&
        typeof (row as SessionWorktreeRecord).path === "string" &&
        typeof (row as SessionWorktreeRecord).repoRoot === "string",
    );
  } catch {
    return [];
  }
}

async function writeStore(userDataDir: string, rows: SessionWorktreeRecord[]): Promise<void> {
  await mkdir(userDataDir, { recursive: true });
  const body = JSON.stringify({ worktrees: rows }, null, 2);
  await writeFile(storePath(userDataDir), `${body}\n`, "utf8");
}

/** 目录名：仓库名 + 时间戳 + 短随机。撞名会让 `git worktree add` 失败，所以不只靠时间。 */
function worktreeDirName(repoRoot: string): string {
  const slug = basename(repoRoot).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "repo";
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");
  const salt = Math.random().toString(36).slice(2, 6);
  return `${slug}-${stamp}-${salt}`;
}

async function isGitRepo(dir: string): Promise<boolean> {
  try {
    await execFileAsync(GIT_BIN, ["-C", dir, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
    });
    return true;
  } catch {
    return false;
  }
}

/** 仓库根（`git worktree add` 也接受子目录，但记录里存根目录更稳）。 */
async function repoRootOf(dir: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", dir, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
    });
    const root = stdout.trim();
    return root === "" ? null : root;
  } catch {
    return null;
  }
}

/** 这个目录能不能开工作树（`git worktree` 只对仓库有效）。 */
export async function canCreateSessionWorktree(dir: string): Promise<boolean> {
  return (await repoRootOf(dir)) !== null;
}

/**
 * 在仓库里另开一个 checkout。detached HEAD，和原会话看到同一份提交，
 * 但不占用任何分支名——分支会话之后怎么改、要不要建分支由用户决定。
 */
export async function createSessionWorktree(opts: {
  repoRoot: string;
  userDataDir: string;
}): Promise<CreateWorktreeResult> {
  const root = (await repoRootOf(opts.repoRoot)) ?? opts.repoRoot;
  if (!(await isGitRepo(root))) {
    return { ok: false, reason: "not_a_git_repo" };
  }
  const parent = join(opts.userDataDir, "session-worktrees");
  const dest = join(parent, worktreeDirName(root));
  try {
    await mkdir(parent, { recursive: true });
    await execFileAsync(GIT_BIN, ["-C", root, "worktree", "add", "--detach", dest, "HEAD"], {
      encoding: "utf8",
      maxBuffer: MAX_BUFFER,
    });
  } catch (e) {
    return { ok: false, reason: `worktree_add_failed: ${e instanceof Error ? e.message : String(e)}` };
  }
  const record: SessionWorktreeRecord = {
    path: dest,
    repoRoot: root,
    sessionRootRunId: null,
    createdAt: new Date().toISOString(),
  };
  const rows = await readStore(opts.userDataDir);
  rows.push(record);
  await writeStore(opts.userDataDir, rows);
  return { ok: true, record };
}

/** 把已创建的 worktree 绑到会话根 Run（分支会话首条消息落地时调用）。 */
export async function bindSessionWorktree(
  userDataDir: string,
  worktreePath: string,
  sessionRootRunId: string,
): Promise<void> {
  const rows = await readStore(userDataDir);
  let touched = false;
  for (const row of rows) {
    if (row.path !== worktreePath) continue;
    row.sessionRootRunId = sessionRootRunId;
    touched = true;
  }
  if (touched) await writeStore(userDataDir, rows);
}

/** 会话根 Run 对应的 worktree；没绑过或目录已被删就返回 null。 */
export async function resolveSessionWorktree(
  userDataDir: string,
  sessionRootRunId: string,
): Promise<string | null> {
  const rows = await readStore(userDataDir);
  const hit = rows.find((row) => row.sessionRootRunId === sessionRootRunId);
  if (!hit || !existsSync(hit.path)) return null;
  return hit.path;
}

/** 删除 checkout 并清记录。目录已不存在时只清记录。 */
export async function removeSessionWorktree(userDataDir: string, worktreePath: string): Promise<void> {
  const rows = await readStore(userDataDir);
  const hit = rows.find((row) => row.path === worktreePath);
  if (hit && existsSync(hit.path)) {
    try {
      await execFileAsync(GIT_BIN, ["-C", hit.repoRoot, "worktree", "remove", "--force", hit.path], {
        encoding: "utf8",
        maxBuffer: MAX_BUFFER,
      });
    } catch {
      // 删不掉就留在记录里，下次再清；这里不把失败当成用户可见错误。
      return;
    }
  }
  await writeStore(
    userDataDir,
    rows.filter((row) => row.path !== worktreePath),
  );
}

export async function listSessionWorktrees(userDataDir: string): Promise<SessionWorktreeRecord[]> {
  return readStore(userDataDir);
}
