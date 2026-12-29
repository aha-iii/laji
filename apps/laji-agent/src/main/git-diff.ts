// Git fallback when run checkpoint base is unavailable: compare HEAD (or empty for new files)
// against the working tree so edits are visible like in Cursor / VS Code.

import { execFile, spawn } from "node:child_process";
import { rm, readFile, appendFile, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, dirname } from "node:path";
import { promisify } from "util";
import { gitBinary } from "./git-binary";
import { isValidRefName, parsePushRefspec } from "./git-refname";

const execFileAsync = promisify(execFile);
/** Real git binary, resolved once — `git` on PATH is the Git for Windows launcher,
 *  which spawns the actual git and therefore doubles the process-creation tax on
 *  every call. See git-binary.ts for the measurements. */
const GIT_BIN = gitBinary();

/** stdout of a git command, or null when it fails — for probes that are allowed
 *  to come back empty (missing refs, no stash, unborn branch, …). */
async function gitQuiet(repoRoot: string, args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, ...args], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

/** Read `git show HEAD:path` for a workspace-relative path; null when not a git repo or path invalid. */
export async function gitHeadFileText(
  repoRoot: string,
  relPath: string,
  maxBytes: number,
): Promise<string | null> {
  const gitPath = relPath.replace(/\\/g, "/");
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "show", `HEAD:${gitPath}`], {
      maxBuffer: maxBytes,
      encoding: "utf8",
    });
    return stdout;
  } catch {
    return null;
  }
}

/** True when `repoRoot` is inside a git work tree. */
export async function isGitRepo(repoRoot: string): Promise<boolean> {
  try {
    await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8" });
    return true;
  } catch {
    return false;
  }
}

export interface GitFileChange {
  /** Workspace-relative path (forward slashes). */
  path: string;
  /** Two-letter porcelain status, e.g. `M `, `??`, `A `. */
  status: string;
}

export interface GitStatusSummary {
  isRepo: boolean;
  branch: string | null;
  changes: GitFileChange[];
  /** Set when the status read itself failed. `changes` is then empty because the
   *  answer is unknown, not because the tree is clean — the commit tab must show
   *  the failure instead of "no changes to commit". */
  error?: string;
}

/** Current branch name. Falls back to the symbolic ref so an unborn branch (a repo
 *  with no commits yet) still reports `main` instead of nothing. */
async function currentBranch(repoRoot: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8",
      maxBuffer: 4096,
    });
    const name = stdout.trim();
    if (name !== "" && name !== "HEAD") return name;
  } catch {
    // Unborn branch: HEAD points at a ref that has no commit yet.
  }
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "symbolic-ref", "--short", "HEAD"], {
      encoding: "utf8",
      maxBuffer: 4096,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/** Tags whose commit HEAD sits on. Only consulted on a detached HEAD: IDEA's
 *  widget shows the checked-out tag's name instead of "(no branch)". */
async function tagsAtHead(repoRoot: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "tag", "--points-at", "HEAD"], {
      encoding: "utf8",
      maxBuffer: 65536,
    });
    return stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l !== "");
  } catch {
    return [];
  }
}

const shortHash = (s: string): string => (/^[0-9a-f]{40}$/.test(s) ? s.slice(0, 8) : s);

/** An in-progress operation — IDEA's branch widget says "Rebasing <branch>"
 *  instead of "(no branch)" while the operation detached HEAD. */
export interface GitOperationState {
  kind: "rebase" | "merge" | "cherry-pick" | "revert";
  /** The other side: branch name (rebase/merge) or short hash (pick/revert). */
  label: string;
}

/** State files git uses to mark an in-progress operation. */
const OP_STATE_FILES = [
  "rebase-merge/head-name",
  "rebase-apply/head-name",
  "MERGE_HEAD",
  "MERGE_MSG",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
] as const;

/** Everything the fused probe resolves. HEAD rides along (one extra argv entry,
 *  no extra process) so callers can read the current branch off disk instead of
 *  paying a separate `rev-parse --abbrev-ref` spawn. */
const PROBE_PATHS = [...OP_STATE_FILES, "HEAD"] as const;

export interface RepoProbe {
  isRepo: boolean;
  /** `--git-path` resolution per state file — existence is not checked; fs decides. */
  gitPaths: Record<string, string>;
}

/** One `rev-parse` spawn resolves repo-ness and every gitdir state-file path.
 *  Each git spawn costs ~1s on this machine (Windows process creation, not git
 *  itself — `git rev-parse` shows ~0.1s user CPU but ~1s wall), so probes are
 *  fused into a single invocation and everything else runs in parallel. */
async function probeRepo(repoRoot: string): Promise<RepoProbe> {
  const args = ["-C", repoRoot, "rev-parse", "--is-inside-work-tree"];
  for (const f of PROBE_PATHS) args.push("--git-path", f);
  try {
    const { stdout } = await execFileAsync(GIT_BIN, args, { encoding: "utf8", maxBuffer: 8192 });
    const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => l !== "");
    const gitPaths: Record<string, string> = {};
    PROBE_PATHS.forEach((f, i) => {
      gitPaths[f] = lines[i + 1] ?? "";
    });
    return { isRepo: lines[0] === "true", gitPaths };
  } catch {
    return { isRepo: false, gitPaths: {} };
  }
}

/** fs read of a probe-resolved gitdir path — no git spawn. */
async function readGitPath(repoRoot: string, p: string): Promise<string | null> {
  if (p === "") return null;
  try {
    return (await readFile(isAbsolute(p) ? p : join(repoRoot, p), "utf8")).trim() || null;
  } catch {
    return null;
  }
}

/** Current branch straight from the probe-resolved HEAD file — zero spawns.
 *  `ref: refs/heads/main` → `main`; a bare hash means a detached HEAD → null
 *  (callers that need the tag/operation name resolve that separately).
 *  This is the same answer `rev-parse --abbrev-ref HEAD` gives, including for an
 *  unborn branch (`ref: refs/heads/main` with no commit yet). */
async function branchFromProbe(repoRoot: string, gitPaths: Record<string, string>): Promise<string | null> {
  const head = await readGitPath(repoRoot, gitPaths["HEAD"] ?? "");
  if (head === null) return null;
  const m = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
  return m?.[1]?.trim() || null;
}

/** Detect the in-progress operation from git's state files (the same markers
 *  `git status` reports as "interactive rebase in progress", etc.). Takes the
 *  paths pre-resolved by {@link probeRepo} — pure fs reads, zero spawns. */
async function gitOperationState(repoRoot: string, gitPaths: Record<string, string>): Promise<GitOperationState | null> {
  const [rebaseMergeHead, rebaseApplyHead] = await Promise.all([
    readGitPath(repoRoot, gitPaths["rebase-merge/head-name"] ?? ""),
    readGitPath(repoRoot, gitPaths["rebase-apply/head-name"] ?? ""),
  ]);
  const rebaseHead = rebaseMergeHead ?? rebaseApplyHead;
  if (rebaseHead !== null) {
    return { kind: "rebase", label: rebaseHead.replace(/^refs\/heads\//, "") };
  }
  const mergeHead = await readGitPath(repoRoot, gitPaths["MERGE_HEAD"] ?? "");
  if (mergeHead !== null) {
    const quoted = /'([^']+)/.exec((await readGitPath(repoRoot, gitPaths["MERGE_MSG"] ?? "")) ?? "");
    return { kind: "merge", label: quoted?.[1] ?? shortHash(mergeHead) };
  }
  const cherry = await readGitPath(repoRoot, gitPaths["CHERRY_PICK_HEAD"] ?? "");
  if (cherry !== null) return { kind: "cherry-pick", label: shortHash(cherry) };
  const revert = await readGitPath(repoRoot, gitPaths["REVERT_HEAD"] ?? "");
  if (revert !== null) return { kind: "revert", label: shortHash(revert) };
  return null;
}

/** Everything the topbar branch chip shows, without a log page: one probe spawn
 *  (branch + operation read off disk) and, on a detached HEAD, one tag lookup.
 *  The chip used to run a full `gitLogSummary(1)` — six spawns — every time the
 *  window gained focus. */
export interface GitBranchInfo {
  isRepo: boolean;
  branch: string | null;
  /** Rebase / merge / cherry-pick in progress — the chip names it, IDEA style. */
  operation: GitOperationState | null;
  /** Tags pointing at HEAD: a detached HEAD shows "4.3.0" instead of "no branch". */
  headTags: string[];
}

export async function gitBranchInfo(repoRoot: string): Promise<GitBranchInfo> {
  const probe = await probeRepo(repoRoot);
  if (!probe.isRepo) return { isRepo: false, branch: null, operation: null, headTags: [] };
  const branch = await branchFromProbe(repoRoot, probe.gitPaths);
  const [operation, headTags] = await Promise.all([
    gitOperationState(repoRoot, probe.gitPaths),
    branch === null ? tagsAtHead(repoRoot) : Promise.resolve<string[]>([]),
  ]);
  return { isRepo: true, branch, operation, headTags };
}

/** Run git and collect every byte it prints — no size ceiling.
 *
 *  `execFile`'s `maxBuffer` is a hard kill, not a truncation: past the budget the
 *  call rejects with ERR_CHILD_PROCESS_STDIO_MAXBUFFER and drops the output
 *  entirely. A work tree with a few thousand untracked files (AI tool dirs like
 *  `.claude/`, `.trae/`, `agent/` are ~1.2 k files each) pushes
 *  `status -uall -z` past 512 KB, and the Source Control tab then claimed "no
 *  changes to commit" over a dirty tree. A streamed read cannot hit that cliff and
 *  allocates only what git actually printed. */
function gitCapture(
  repoRoot: string,
  args: string[],
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(GIT_BIN, ["-C", repoRoot, ...args], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    // Concat first, decode once: a chunk boundary can split a multi-byte character.
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      resolve({
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        code,
      }),
    );
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Porcelain status for the whole work tree (Source Control sidebar). */
export async function gitStatusSummary(repoRoot: string): Promise<GitStatusSummary> {
  // `--branch` folds the current branch into the same spawn: this used to run
  // three processes back to back (is-inside-work-tree → rev-parse --abbrev-ref
  // → status), which on a Windows box where one spawn costs ~1 s was the whole
  // reason the commit tab sat on a spinner. The `## <branch>` header arrives as
  // its own NUL-terminated field (verified against git 2.55 with `-z`).
  // `-uall` enumerates every file inside untracked directories (a bare
  // `--porcelain` collapses them to `dir/`, which the commit list cannot tick
  // individually); `-z` gives verbatim NUL-separated paths (no core.quotepath
  // escaping for CJK names).
  let captured: { stdout: string; stderr: string; code: number | null };
  try {
    captured = await gitCapture(repoRoot, [
      "status",
      "--porcelain",
      "--branch",
      "--untracked-files=all",
      "-z",
    ]);
  } catch (error) {
    // git itself could not be started (missing binary, EACCES).
    return { isRepo: await isGitRepo(repoRoot), branch: null, changes: [], error: errorText(error) };
  }
  if (captured.code !== 0) {
    // Outside a work tree git exits 128 with "not a git repository" — that is the
    // genuine "no repo here" answer, so the tab flips to its empty state.
    if (!(await isGitRepo(repoRoot))) return { isRepo: false, branch: null, changes: [] };
    // Inside a repo a failed read means the change list is *unknown*. Keeping the
    // tab's shell is right, reporting it as clean is not.
    return {
      isRepo: true,
      branch: null,
      changes: [],
      error: captured.stderr.trim() || `git status exited with code ${captured.code ?? "unknown"}`,
    };
  }
  return parseStatusPorcelain(captured.stdout);
}

/** `## <branch>...<upstream> [ahead 1, behind 2]` — the `--branch` header.
 *  Detached HEAD is `## HEAD (no branch)`; an unborn branch is
 *  `## No commits yet on <branch>` (older gits: `## Initial commit on <branch>`). */
function parseBranchHeader(text: string): string | null {
  if (text.startsWith("HEAD (no branch)")) return null;
  const name = text.replace(/^No commits yet on /, "").replace(/^Initial commit on /, "");
  // Branch names cannot contain "…", so the upstream separator is unambiguous.
  return name.split("...")[0]?.trim() || null;
}

/** NUL-separated `git status --porcelain --branch -z` → summary. */
function parseStatusPorcelain(stdout: string): GitStatusSummary {
  const fields = stdout.split("\0");
  let branch: string | null = null;
  let headerSeen = false;
  const changes: GitFileChange[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i] ?? "";
    if (!headerSeen) {
      headerSeen = true;
      if (entry.startsWith("## ")) {
        branch = parseBranchHeader(entry.slice(3));
        continue;
      }
    }
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const raw = entry.slice(3);
    if (!raw) continue;
    // Renames / copies carry the origin path in a second NUL field — show the target.
    if (status.charAt(0) === "R" || status.charAt(0) === "C") i += 1;
    changes.push({ path: raw.replace(/\\/g, "/"), status });
  }
  return { isRepo: true, branch, changes };
}

/** One-line summary for the FilesChanged footer, e.g. `M path/to/file.rs`. */
export async function gitStatusShort(repoRoot: string, relPath: string): Promise<string | null> {
  const gitPath = relPath.replace(/\\/g, "/");
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "status", "--short", "--", gitPath], {
      encoding: "utf8",
      maxBuffer: 4096,
    });
    const line = stdout.trim().split(/\r?\n/)[0]?.trim();
    return line || null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Git log / commit tool windows (JetBrains-style "Commit" + "Git" tool windows).
// ---------------------------------------------------------------------------

/** Field / commit separators for the single-shot `git log --name-status` parse. */
const COMMIT_SEP = "\u0001";
const FIELD_SEP = "\u0002";

export interface GitCommitFile {
  /** Single-letter porcelain status: A/M/D/R/C… */
  status: string;
  /** Workspace-relative path (forward slashes). */
  path: string;
}

export interface GitCommitEntry {
  hash: string;
  short: string;
  author: string;
  /** Author date, ISO-8601 (`--date=iso-strict`). */
  date: string;
  /** Branch / tag decorations, e.g. `HEAD -> main`, `origin/main`. */
  refs: string[];
  subject: string;
  files: GitCommitFile[];
  /** True when the commit is reachable from no remote-tracking ref (local commit, not pushed). */
  unpushed?: boolean;
}

export interface GitLogSummary {
  isRepo: boolean;
  branch: string | null;
  /** In-progress rebase/merge/cherry-pick/revert — the widget says "Rebasing x". */
  operation: GitOperationState | null;
  localBranches: string[];
  remoteBranches: string[];
  /** Tag names (short, `refs/tags/` stripped) — the log tree's own Tags section. */
  tags: string[];
  /** Tags pointing at HEAD — populated only on a detached HEAD (tag checkout). */
  headTags: string[];
  /** branch → commits ahead of its upstream (`[ahead N]`), IDEA's ↑ badge. */
  aheadCount: Record<string, number>;
  commits: GitCommitEntry[];
}

function parseNameStatus(lines: string[]): GitCommitFile[] {
  const files: GitCommitFile[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    const parts = trimmed.split("\t");
    if (parts.length < 2) continue;
    const rawStatus = parts[0] ?? "";
    const status = rawStatus.trim().charAt(0);
    // Renames / copies carry two paths (`R100\told\tnew`); the destination is last.
    const rawPath = parts[parts.length - 1] ?? "";
    const path = rawPath.trim().replace(/\\/g, "/");
    if (path === "") continue;
    files.push({ status, path });
  }
  return files;
}

/** Branches / remotes / tags + per-branch ahead counts, from one `for-each-ref`. */
async function forEachRefs(repoRoot: string): Promise<{
  localBranches: string[];
  remoteBranches: string[];
  tags: string[];
  aheadCount: Record<string, number>;
}> {
  try {
    const { stdout } = await execFileAsync(
      GIT_BIN,
      [
        "-C",
        repoRoot,
        "for-each-ref",
        `--format=%(refname)${FIELD_SEP}%(upstream:track)`,
        "refs/heads",
        "refs/remotes",
        "refs/tags",
      ],
      { encoding: "utf8", maxBuffer: 256 * 1024 },
    );
    const localBranches: string[] = [];
    const remoteBranches: string[] = [];
    const tags: string[] = [];
    const aheadCount: Record<string, number> = {};
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      const parts = trimmed.split(FIELD_SEP);
      const ref = parts[0] ?? "";
      const track = parts[1] ?? "";
      const ahead = /\[ahead (\d+)/.exec(track);
      if (ref.startsWith("refs/heads/")) {
        const name = ref.slice("refs/heads/".length);
        localBranches.push(name);
        if (ahead) aheadCount[name] = Number(ahead[1]);
      } else if (ref.startsWith("refs/remotes/")) {
        const name = ref.slice("refs/remotes/".length);
        if (name.endsWith("/HEAD")) continue;
        remoteBranches.push(name);
      } else if (ref.startsWith("refs/tags/")) {
        tags.push(ref.slice("refs/tags/".length));
      }
    }
    return { localBranches, remoteBranches, tags, aheadCount };
  } catch {
    return { localBranches: [], remoteBranches: [], tags: [], aheadCount: {} };
  }
}

/** One `git log -n<limit> --name-status` page, parsed into log rows. `ref` picks
 *  the history to walk (a branch the user filtered on); omitted = HEAD. */
async function logPage(repoRoot: string, limit: number, skip: number, ref?: string): Promise<GitCommitEntry[]> {
  const { stdout } = await execFileAsync(
    GIT_BIN,
    [
      "-C",
      repoRoot,
      "log",
      `-n${limit}`,
      ...(skip > 0 ? [`--skip=${skip}`] : []),
      "--date=iso-strict",
      `--pretty=format:${COMMIT_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%an${FIELD_SEP}%ad${FIELD_SEP}%D${FIELD_SEP}%s`,
      "--name-status",
      ...(ref !== undefined ? [assertSafeRevision(ref)] : []),
    ],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  );
  const commits: GitCommitEntry[] = [];
  for (const chunk of stdout.split(COMMIT_SEP)) {
    if (chunk.trim() === "") continue;
    const lines = chunk.split(/\r?\n/);
    const header = lines[0] ?? "";
    const fields = header.split(FIELD_SEP);
    const hash = fields[0];
    const short = fields[1];
    const author = fields[2];
    const date = fields[3];
    const refs = fields[4];
    const subject = fields[5];
    if (hash === undefined || short === undefined || author === undefined || date === undefined || subject === undefined) {
      continue;
    }
    commits.push({
      hash,
      short,
      author,
      date,
      refs: (refs ?? "")
        .split(",")
        .map((r) => r.trim())
        .filter((r) => r !== ""),
      subject,
      files: parseNameStatus(lines.slice(1)),
    });
  }
  return commits;
}

/** Local-only commits: reachable from HEAD but from no remote-tracking ref.
 *  Unpushed commits sit at the top by definition, so capping the probe keeps
 *  it cheap; without remotes everything is equally "unpushed", so mark none. */
async function unpushedSet(repoRoot: string, limit: number): Promise<Set<string>> {
  try {
    const { stdout } = await execFileAsync(
      GIT_BIN,
      ["-C", repoRoot, "rev-list", `-n${Math.max(limit, 500)}`, "HEAD", "--not", "--remotes"],
      { encoding: "utf8", maxBuffer: 1024 * 1024 },
    );
    const out = new Set<string>();
    for (const line of stdout.split(/\r?\n/)) {
      const h = line.trim();
      if (h !== "") out.add(h);
    }
    return out;
  } catch {
    // Probe failed (dubious ownership, packed-ref edge…): leave rows unmarked.
    return new Set();
  }
}

/**
 * Commit history + branch list for the Git tool window. `skip` pages through
 * history: the log loads `limit` at a time and appends the next page when the
 * list is scrolled to the bottom (IDEA's "load more" behaviour).
 *
 * Every git spawn costs hundreds of ms of Windows process creation before git does
 * any work (`rev-parse` measures ~0.9s wall / 0.05s user CPU through the Git for
 * Windows launcher, ~0.35s once the launcher is bypassed — see git-binary.ts), so
 * the summary used to take ~10s by running ~10 spawns back-to-back. Now everything
 * — including the repo probe — runs in ONE parallel wave: wall time is the slowest
 * single command instead of the sum of two waves.
 */
export async function gitLogSummary(repoRoot: string, limit = 200, skip = 0, ref?: string): Promise<GitLogSummary> {
  // The probe rides in the same wave: it only guards `isRepo` and feeds op-state
  // reads from disk, so nothing has to wait for it before starting the rest.
  const [probe, branch, headTags, refs, commits, unpushed] = await Promise.all([
    probeRepo(repoRoot),
    currentBranch(repoRoot),
    // Detached HEAD (tag checkout / mid-rebase): tags at HEAD name the widget
    // (IDEA shows "4.3.0", not "(no branch)"). Fetched unconditionally — the
    // call is free in parallel and branch is not known yet.
    tagsAtHead(repoRoot),
    forEachRefs(repoRoot),
    logPage(repoRoot, limit, skip, ref).catch(() => [] as GitCommitEntry[]),
    unpushedSet(repoRoot, limit),
  ]);
  if (!probe.isRepo) {
    return { isRepo: false, branch: null, operation: null, localBranches: [], remoteBranches: [], tags: [], headTags: [], aheadCount: {}, commits: [] };
  }
  // An in-progress rebase/merge also detaches HEAD — the widget names the
  // operation ("Rebasing bugfix/6.0-…") instead of falling to "no branch".
  const operation = await gitOperationState(repoRoot, probe.gitPaths);
  let { localBranches, remoteBranches, tags, aheadCount } = refs;
  // An unborn branch (no commit yet) has no ref, so `for-each-ref` omits it — surface it
  // anyway so the branch tree shows where the next commit will land.
  if (branch !== null && branch !== "HEAD" && !localBranches.includes(branch)) {
    localBranches = [branch, ...localBranches];
  }
  // Without remotes everything is equally "unpushed", so mark none.
  if (remoteBranches.length > 0) {
    for (const c of commits) c.unpushed = unpushed.has(c.hash);
  }
  return { isRepo: true, branch, operation, localBranches, remoteBranches, tags, headTags, aheadCount, commits };
}

/** IDEA's "Compare with '<current>'": the two commit sets that differ between
 *  HEAD and a ref (log entries only — no file lists, that is a separate view). */
export interface GitCompareResult {
  ok: boolean;
  error?: string;
  /** Current branch name; null on a detached HEAD (HEAD still works as a ref). */
  current: string | null;
  /** The ref that was compared against HEAD. */
  ref: string;
  /** Commits reachable from `ref` but not from HEAD (`HEAD..ref`). */
  onlyRef: GitCommitEntry[];
  /** Commits reachable from HEAD but not from `ref` (`ref..HEAD`). */
  onlyCurrent: GitCommitEntry[];
}

/** One `git log <range>` reduced to the log-row fields (no per-commit files). */
async function logRange(repoRoot: string, range: string, limit: number): Promise<GitCommitEntry[]> {
  const { stdout } = await execFileAsync(
    GIT_BIN,
    [
      "-C",
      repoRoot,
      "log",
      `-n${limit}`,
      "--date=iso-strict",
      `--pretty=format:${COMMIT_SEP}%H${FIELD_SEP}%h${FIELD_SEP}%an${FIELD_SEP}%ad${FIELD_SEP}%D${FIELD_SEP}%s`,
      range,
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  const out: GitCommitEntry[] = [];
  for (const chunk of stdout.split(COMMIT_SEP)) {
    if (chunk.trim() === "") continue;
    const fields = (chunk.split(/\r?\n/)[0] ?? "").split(FIELD_SEP);
    const hash = fields[0];
    const short = fields[1];
    const author = fields[2];
    const date = fields[3];
    const refs = fields[4];
    const subject = fields[5];
    if (hash === undefined || short === undefined || author === undefined || date === undefined || subject === undefined) {
      continue;
    }
    out.push({
      hash,
      short,
      author,
      date,
      refs: (refs ?? "")
        .split(",")
        .map((r) => r.trim())
        .filter((r) => r !== ""),
      subject,
      files: [],
    });
  }
  return out;
}

/**
 * Commit-level comparison against HEAD (IDEA's branch-menu "Compare with …").
 * Both sides are capped: a compare view is a summary, not a full history walk.
 */
export async function gitCompareRefs(repoRoot: string, ref: string): Promise<GitCompareResult> {
  const empty: GitCompareResult = { ok: false, current: null, ref, onlyRef: [], onlyCurrent: [] };
  if (!(await isGitRepo(repoRoot))) return { ...empty, error: "not a git repository" };
  let safe: string;
  try {
    safe = assertSafeRevision(ref);
  } catch (err) {
    return { ...empty, error: gitErrorMessage(err) };
  }
  const current = await currentBranch(repoRoot);
  try {
    // Both ends must resolve to commits: an unborn HEAD (empty repo) or a stale
    // remote ref would otherwise surface as a raw git error mid-dialog.
    await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${safe}^{commit}`], {
      encoding: "utf8",
      maxBuffer: 4096,
    });
    try {
      await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
        encoding: "utf8",
        maxBuffer: 4096,
      });
    } catch {
      return { ...empty, current, error: "no commits yet" };
    }
    const LIMIT = 500;
    const [onlyRef, onlyCurrent] = await Promise.all([
      logRange(repoRoot, `HEAD..${safe}`, LIMIT),
      logRange(repoRoot, `${safe}..HEAD`, LIMIT),
    ]);
    return { ok: true, current, ref: safe, onlyRef, onlyCurrent };
  } catch (err) {
    return { ...empty, current, error: gitErrorMessage(err) };
  }
}

export interface GitCommitResult {
  ok: boolean;
  /** git's own message when the commit failed (nothing staged, no identity, hook rejection…). */
  error?: string;
  hash?: string;
  short?: string;
  /** Ticked paths that were dropped because they exist neither on disk nor in the
   *  index any more (e.g. a paste image cleaned up after the list was rendered). */
  skipped?: string[];
  /** Aborted from the bottom task bar (✕). */
  cancelled?: boolean;
}

/**
 * Commit the ticked paths — IDEA's "commit selected" semantics:
 * only `paths` are staged and committed; other working-tree edits stay untouched.
 */
export async function gitCommit(
  repoRoot: string,
  opts: { message: string; paths: string[]; amend?: boolean },
  signal?: AbortSignal,
): Promise<GitCommitResult> {
  const message = opts.message.trim();
  if (message === "") return { ok: false, error: "empty message" };
  const requested = opts.paths.map((p) => p.replace(/\\/g, "/")).filter((p) => p !== "");
  // Drop phantom paths (listed a moment ago, gone from both disk and the index
  // since): `git add -- <phantom>` dies with "pathspec did not match any files"
  // and would abort the whole commit. A deleted-but-tracked path still matches
  // the index, so it is kept — its deletion is exactly what gets committed.
  const paths: string[] = [];
  const skipped: string[] = [];
  for (const p of requested) {
    const onDisk = await stat(join(repoRoot, p)).then(
      () => true,
      () => false,
    );
    if (onDisk) {
      paths.push(p);
      continue;
    }
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "ls-files", "--", p], {
      encoding: "utf8",
    });
    if (stdout.trim() !== "") paths.push(p);
    else skipped.push(p);
  }
  if (requested.length > 0 && paths.length === 0) {
    return { ok: false, error: "all selected files no longer exist", skipped };
  }
  try {
    if (paths.length > 0) {
      await execFileAsync(GIT_BIN, ["-C", repoRoot, "add", "-A", "--", ...paths], {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        signal,
      });
    }
    const args = ["-C", repoRoot, "commit", "-m", message];
    if (opts.amend) args.push("--amend", "--only");
    else args.push("--only");
    if (paths.length > 0) args.push("--", ...paths);
    await execFileAsync(GIT_BIN, args, { encoding: "utf8", maxBuffer: 4 * 1024 * 1024, signal });
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "HEAD", "HEAD^{commit}"], {
      encoding: "utf8",
      maxBuffer: 4096,
    });
    const hash = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
    return skipped.length > 0 ? { ok: true, hash, short: hash.slice(0, 8), skipped } : { ok: true, hash, short: hash.slice(0, 8) };
  } catch (err) {
    if (isAbortError(err)) return { ok: false, cancelled: true, error: "cancelled" };
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** `execFile` failures carry git's stderr on the error object; surface it verbatim. */
function gitErrorMessage(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const stderr = (err as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim() !== "") return stderr.trim();
    const message = (err as { message?: unknown }).message;
    if (typeof message === "string" && message.trim() !== "") return message.trim();
  }
  return "git failed";
}

/** `execFile` rejects with AbortError once the task bar's ✕ aborts its signal. */
function isAbortError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    ((err as { name?: unknown }).name === "AbortError" || (err as { code?: unknown }).code === "ABORT_ERR")
  );
}

export interface GitPushResult {
  ok: boolean;
  /** git's own stderr when the push failed (no upstream, rejected, auth…). */
  error?: string;
  /** Aborted from the bottom task bar (✕) — the renderer shows an info toast, not an error. */
  cancelled?: boolean;
}

/**
 * `git pull` for the current branch ("Update Project"). Default mode is
 * fast-forward only (a diverged branch reports `diverged: true` instead of
 * surprising the user with a merge commit — the renderer then asks Merge or
 * Rebase like IDEA's Update Project dialog). Credential prompts are disabled
 * like in `gitPush`.
 */
export async function gitPull(
  repoRoot: string,
  mode: "ff" | "merge" | "rebase" = "ff",
  signal?: AbortSignal,
): Promise<GitPushResult & { diverged?: boolean }> {
  const args = ["-C", repoRoot, "pull"];
  if (mode === "ff") args.push("--ff-only");
  else if (mode === "rebase") args.push("--rebase");
  else args.push("--no-rebase");
  try {
    await execFileAsync(GIT_BIN, args, {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 120_000,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
    });
    return { ok: true };
  } catch (err) {
    if (isAbortError(err)) return { ok: false, cancelled: true, error: "cancelled" };
    const error = gitErrorMessage(err);
    const diverged = mode === "ff" && /Not possible to fast-forward|Diverging branches/i.test(error);
    return diverged ? { ok: false, diverged, error } : { ok: false, error };
  }
}

/**
 * `git push` for the current branch. Credential prompts are disabled
 * (`GIT_TERMINAL_PROMPT=0`) so a missing credential fails fast instead of
 * hanging the main process waiting on a stdin that will never come.
 */
export async function gitPush(repoRoot: string, signal?: AbortSignal): Promise<GitPushResult> {
  try {
    await execFileAsync(GIT_BIN, ["-C", repoRoot, "push"], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 60_000,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
    });
    return { ok: true };
  } catch (err) {
    if (isAbortError(err)) return { ok: false, cancelled: true, error: "cancelled" };
    return { ok: false, error: gitErrorMessage(err) };
  }
}

export interface GitPushCommit {
  hash: string;
  subject: string;
  /** Full commit message body (%b), IDEA's Push dialog shows it in the middle pane. */
  body: string;
  /** Changed files (`--name-status`), IDEA shows the selected commit's tree on the right. */
  files: GitCommitFile[];
}

export interface GitPushPreview {
  branch: string | null;
  /** The branch tracks an upstream — commits below are `@{u}..HEAD`. */
  hasUpstream: boolean;
  /** Unpushed commits, oldest first. */
  commits: GitPushCommit[];
}

/** IDEA "Push" dialog data: the commits the current branch is ahead of its upstream. */
export async function gitPushPreview(repoRoot: string): Promise<GitPushPreview> {
  const branch = await currentBranch(repoRoot);
  if (branch === null) return { branch: null, hasUpstream: false, commits: [] };
  /* Commit range to push, mirroring IDEA:
     - upstream set            → @{u}..HEAD
     - no upstream, but
       origin/<branch> exists  → origin/<branch>..HEAD (upstream simply unset)
     - brand-new branch        → commits not reachable from ANY remote ("New" badge) */
  let rangeArgs: string[];
  let hasUpstream = true;
  try {
    await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--verify", "--quiet", "@{u}"], {
      encoding: "utf8",
    });
    rangeArgs = ["@{u}..HEAD"];
  } catch {
    hasUpstream = false;
    try {
      await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `origin/${branch}`], {
        encoding: "utf8",
      });
      rangeArgs = [`origin/${branch}..HEAD`];
    } catch {
      /* Brand-new branch: HEAD plus every commit excluded by remote heads.
         (HEAD must be the positive rev — a leading `--not` would flip it too.) */
      rangeArgs = ["HEAD", "--not", "--remotes"];
    }
  }
  try {
    const { stdout } = await execFileAsync(
      GIT_BIN,
      [
        "-C",
        repoRoot,
        "log",
        ...rangeArgs,
        "--reverse",
        `--pretty=format:${COMMIT_SEP}%h${FIELD_SEP}%s${FIELD_SEP}%b`,
        "--name-status",
      ],
      { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
    );
    return { branch, hasUpstream, commits: parsePushLog(stdout) };
  } catch {
    return { branch, hasUpstream, commits: [] };
  }
}

/** A `--name-status` record: status letter(s), TAB, path(s) — contiguous at the
 *  chunk's end. A commit-message body line never starts with that shape, so
 *  scanning from the tail finds where the message ends and the file list begins. */
const NAME_STATUS_RE = /^[ACDMRTUXB][0-9]*\t/;

/** Parse `git log --pretty=format:<COMMIT_SEP>%h<FS>%s<FS>%b --name-status`.
 *  The body (%b) bleeds into line 0 after the second separator and continues
 *  line-by-line until the trailing --name-status block. */
export function parsePushLog(stdout: string): GitPushCommit[] {
  const commits: GitPushCommit[] = [];
  for (const chunk of stdout.split(COMMIT_SEP)) {
    if (chunk.trim() === "") continue;
    const lines = chunk.split(/\r?\n/);
    const parts = (lines[0] ?? "").split(FIELD_SEP);
    const hash = parts[0];
    const subject = parts[1];
    if (hash === undefined || hash === "" || subject === undefined) continue;
    /* git's output ends with "\n", so the chunk carries a trailing empty line
       AFTER the name-status block — strip trailing blanks first, or the tail
       scan below stops immediately and the file list bleeds into the body. */
    let end = lines.length;
    while (end > 1 && (lines[end - 1] ?? "").trim() === "") end -= 1;
    let cut = end;
    while (cut > 1 && NAME_STATUS_RE.test(lines[cut - 1] ?? "")) cut -= 1;
    const body = [parts.slice(2).join(FIELD_SEP), ...lines.slice(1, cut)].join("\n").trim();
    commits.push({ hash, subject, body, files: parseNameStatus(lines.slice(cut, end)) });
  }
  return commits;
}

/** `git push -u <remote> <refspec>` with an explicit target (IDEA editable remote branch). */
export async function gitPushTo(
  repoRoot: string,
  remote: string,
  refspec: string,
  signal?: AbortSignal,
): Promise<GitPushResult> {
  const cleanRemote = remote.trim();
  const cleanRef = refspec.trim();
  if (!isValidRefName(cleanRemote)) {
    return { ok: false, error: `invalid remote: ${remote}` };
  }
  /* Ref names follow git's rules (see git-refname.ts); the old whitelist here
     rejected legal characters like `#`. */
  const parsed = parsePushRefspec(cleanRef);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  try {
    await execFileAsync(GIT_BIN, ["-C", repoRoot, "push", "-u", cleanRemote, cleanRef], {
      encoding: "utf8",
      maxBuffer: 1024 * 1024,
      timeout: 120_000,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
    });
    return { ok: true };
  } catch (err) {
    if (isAbortError(err)) return { ok: false, cancelled: true, error: "cancelled" };
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** Record separator between `%B` bodies in the message-history log format. */
const RECORD_SEP = "\u001e";

/** Recent commit messages for the commit-dialog history popup (IDEA Ctrl+M). */
export async function gitMessageHistory(repoRoot: string, limit = 50): Promise<string[]> {
  if (!(await isGitRepo(repoRoot))) return [];
  try {
    const { stdout } = await execFileAsync(
      GIT_BIN,
      ["-C", repoRoot, "log", "-n", String(limit), `--format=%B${RECORD_SEP}`],
      { encoding: "utf8", maxBuffer: 512 * 1024 },
    );
    const messages: string[] = [];
    for (const raw of stdout.split(RECORD_SEP)) {
      const message = raw.replace(/\r\n/g, "\n").trim();
      // Newest first, duplicates collapsed — history popups read better without repeats.
      if (message !== "" && !messages.includes(message)) messages.push(message);
    }
    return messages;
  } catch {
    return [];
  }
}

export interface GitDiffPayload {
  /** Base side (HEAD for the work tree, `<hash>^` for a commit). Empty for a new file. */
  original: string;
  /** Target side (working tree, or `<hash>` for a commit). Empty when the file is gone. */
  modified: string;
  /** The target side does not exist on disk / in that revision (deleted or created-then-removed). */
  missing?: boolean;
  /** NUL byte seen — the editors must show their binary placeholder instead of text. */
  binary?: boolean;
}

const BINARY_SNIFF_BYTES = 8192;

function looksBinary(text: string): boolean {
  return text.slice(0, BINARY_SNIFF_BYTES).includes("\u0000");
}

async function gitShowText(repoRoot: string, rev: string, gitPath: string, maxBytes: number): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "show", `${rev}:${gitPath}`], {
      maxBuffer: maxBytes,
      encoding: "utf8",
    });
    return stdout;
  } catch {
    return null;
  }
}

/** Working tree vs HEAD for one path (Commit tool window → clicking a changed file). */
export async function gitWorktreeDiff(repoRoot: string, relPath: string, maxBytes: number): Promise<GitDiffPayload> {
  const gitPath = relPath.replace(/\\/g, "/");
  const original = (await gitShowText(repoRoot, "HEAD", gitPath, maxBytes)) ?? "";
  let modified = "";
  let missing = false;
  try {
    const { readFile } = await import("node:fs/promises");
    const { join, resolve } = await import("node:path");
    const abs = resolve(join(repoRoot, relPath));
    const buf = await readFile(abs);
    modified = buf.length > maxBytes ? buf.subarray(0, maxBytes).toString("utf8") : buf.toString("utf8");
  } catch {
    missing = true;
  }
  return { original, modified, missing, binary: looksBinary(original) || looksBinary(modified) };
}

/** A single file inside one commit vs its first parent (Git tool window → clicking a changed file). */
export async function gitCommitFileDiff(
  repoRoot: string,
  hash: string,
  relPath: string,
  maxBytes: number,
): Promise<GitDiffPayload> {
  const gitPath = relPath.replace(/\\/g, "/");
  const original = (await gitShowText(repoRoot, `${hash}^`, gitPath, maxBytes)) ?? "";
  const modified = await gitShowText(repoRoot, hash, gitPath, maxBytes);
  return {
    original,
    modified: modified ?? "",
    missing: modified === null,
    binary: looksBinary(original) || looksBinary(modified ?? ""),
  };
}

/* -------------------------------------------------- Git tool window mutations */

export interface GitMutationResult {
  ok: boolean;
  /** git's own stderr when the operation failed (conflict, bad ref, auth…). */
  error?: string;
  /** Aborted from the bottom task bar (✕). */
  cancelled?: boolean;
  /** Pre-operation HEAD (full SHA) — squash returns it so the UI can offer IDEA's Undo. */
  undoHead?: string;
  /** Checkout only: the local branch the HEAD actually moved to (a remote-tracking
   *  ref resolves to its short-named local branch, like IDEA's remote Checkout). */
  checkedOut?: string;
  /** Checkout only: true when a new tracking branch was created for a remote ref. */
  created?: boolean;
}

/** Refs arrive from the UI; keep them from being parsed as git options. */
function assertSafeRef(name: string): string {
  const v = name.trim();
  if (v === "" || v.startsWith("-") || /\s/.test(v) || v.includes("..")) {
    throw new Error(`invalid ref name: ${v}`);
  }
  return v;
}

function assertSafeHash(hash: string): string {
  const v = hash.trim();
  if (!/^[0-9a-fA-F]{7,40}$/.test(v)) throw new Error(`invalid revision: ${v}`);
  return v;
}

/** Start points can be any single revision — hash, local/remote branch, tag,
 *  `HEAD~1` — so the guard only blocks option-injection (leading dash) and
 *  range syntax (`..`), letting git itself reject a non-existent ref. */
function assertSafeRevision(rev: string): string {
  const v = rev.trim();
  if (v === "" || v.startsWith("-") || /\s/.test(v) || v.includes("..")) {
    throw new Error(`invalid revision: ${v}`);
  }
  return v;
}

/** Run one mutating git command, surfacing git's own stderr verbatim. Ref-name
 *  validation failures come back as `${ok:false}` too, like every git refusal.
 *  The builder may be async (remote-checkout resolution needs ref queries). */
async function gitRun(
  repoRoot: string,
  build: () => string[] | Promise<string[]>,
  signal?: AbortSignal,
): Promise<GitMutationResult> {
  let args: string[];
  try {
    args = await build();
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  try {
    await execFileAsync(GIT_BIN, ["-C", repoRoot, ...args], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true };
  } catch (err) {
    if (isAbortError(err)) return { ok: false, cancelled: true, error: "cancelled" };
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** True when the qualified ref exists (`refs/remotes/...` / `refs/heads/...`). */
async function refExists(repoRoot: string, qualified: string): Promise<boolean> {
  try {
    await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--verify", "--quiet", qualified], {
      encoding: "utf8",
      maxBuffer: 4096,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * IDEA's Checkout semantics for the branch tree. A local ref switches to it; a
 * remote-tracking ref (`origin/bug/x`) checks out the local branch of the same
 * short name when one already exists, otherwise creates that branch as a
 * tracking branch (`checkout -b x --track origin/x`). `force` maps to
 * `--force` (Force Checkout) on either path.
 */
async function planCheckout(
  repoRoot: string,
  ref: string,
  force: boolean,
): Promise<{ args: string[]; created?: boolean; checkedOut?: string }> {
  const base = force ? ["checkout", "--force"] : ["checkout"];
  if (await refExists(repoRoot, `refs/remotes/${ref}`)) {
    const slash = ref.indexOf("/");
    const short = slash > 0 ? ref.slice(slash + 1) : ref;
    if (await refExists(repoRoot, `refs/heads/${short}`)) {
      return { args: [...base, short], checkedOut: short };
    }
    // `origin/HEAD` and other pseudo-refs have no usable branch name — pass the
    // ref through and let git refuse it verbatim.
    if (short === "" || short === "HEAD") return { args: [...base, ref] };
    return { args: [...base, "-b", short, "--track", ref], created: true, checkedOut: short };
  }
  return { args: [...base, ref], checkedOut: ref };
}

/** `git checkout <branch>` — local refs switch; remote-tracking refs check out
 *  like IDEA (switch to the same-named local branch, or create a tracking one). */
export async function gitCheckoutBranch(repoRoot: string, branch: string, signal?: AbortSignal): Promise<GitMutationResult> {
  let plan: Awaited<ReturnType<typeof planCheckout>>;
  try {
    plan = await planCheckout(repoRoot, assertSafeRef(branch), false);
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  const res = await gitRun(repoRoot, () => plan.args, signal);
  return res.ok ? { ...res, checkedOut: plan.checkedOut, created: plan.created } : res;
}

/** `git checkout --detach tags/<tag>` — IDEA's tag-menu Checkout: detached HEAD
 *  at the tag's commit. `tags/` prefix disambiguates from same-named branches. */
export async function gitCheckoutTag(repoRoot: string, tag: string, signal?: AbortSignal): Promise<GitMutationResult> {
  const safe = assertSafeRef(tag);
  const res = await gitRun(repoRoot, () => ["checkout", "--detach", `tags/${safe}`], signal);
  return res.ok ? { ...res, checkedOut: safe } : res;
}

/* -------------------------------------------------- Commit file-row mutations (IDEA context menu) */

/** Paths arrive from the UI; keep them workspace-relative and traversal-free. */
function assertSafeRelPath(raw: string): string {
  const p = raw.replace(/\\/g, "/").trim();
  if (p === "" || p.startsWith("/") || p.includes("..") || p.endsWith("/") || /^[A-Za-z]:/.test(p)) {
    throw new Error(`unsafe path: ${raw}`);
  }
  return p;
}

/** True when the path is tracked in the index or HEAD (vs unversioned). */
async function isTrackedPath(repoRoot: string, p: string): Promise<boolean> {
  const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "ls-files", "--", p], {
    encoding: "utf8",
    maxBuffer: 4096,
  });
  return stdout.trim() !== "";
}

/** True when git can resolve the path as a pathspec: on disk, or known to the index.
 *  A row can outlive its file (deleted outside the panel) and a stale-untracked path
 *  matches nothing — `git add -- <it>` then dies with "pathspec did not match any files". */
async function pathMatchesGit(repoRoot: string, p: string): Promise<boolean> {
  const onDisk = await stat(join(repoRoot, ...p.split("/"))).then(
    () => true,
    () => false,
  );
  return onDisk || (await isTrackedPath(repoRoot, p));
}

/** IDEA "Rollback": tracked files reset to HEAD (index + worktree), unversioned files are deleted. */
export async function gitRollbackFiles(repoRoot: string, relPaths: string[]): Promise<GitMutationResult> {
  try {
    const tracked: string[] = [];
    for (const raw of relPaths) {
      const p = assertSafeRelPath(raw);
      if (await isTrackedPath(repoRoot, p)) tracked.push(p);
      else await rm(join(repoRoot, ...p.split("/")), { force: true });
    }
    if (tracked.length > 0) {
      await execFileAsync(
        GIT_BIN,
        ["-C", repoRoot, "restore", "--source=HEAD", "--staged", "--worktree", "--", ...tracked],
        { encoding: "utf8", maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      );
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** IDEA "Delete": remove the file from disk (tracked files show up as `D` afterwards). */
export async function gitDeleteFiles(repoRoot: string, relPaths: string[]): Promise<GitMutationResult> {
  try {
    const paths: string[] = [];
    for (const raw of relPaths) {
      const p = assertSafeRelPath(raw);
      paths.push(p);
      await rm(join(repoRoot, ...p.split("/")), { force: true });
    }
    // A staged file (git add) keeps its index entry after the disk delete — status
    // turns "AD" and the row never leaves the Changes list. Stage the removal too,
    // so the file disappears for good like IDEA's delete. Paths git cannot resolve
    // (unversioned, and already gone from disk) are left out: `git add -A -- <them>`
    // fails with "pathspec did not match any files" and turns a finished delete into
    // an error toast over a file that is already removed.
    const resolvable: string[] = [];
    for (const p of paths) {
      if (await pathMatchesGit(repoRoot, p)) resolvable.push(p);
    }
    if (resolvable.length > 0) {
      return await gitRun(repoRoot, () => ["add", "-A", "--", ...resolvable]);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** IDEA "Add to VCS": stage unversioned files so they join the Changes group. */
export async function gitAddFiles(repoRoot: string, relPaths: string[]): Promise<GitMutationResult> {
  try {
    const paths: string[] = [];
    for (const raw of relPaths) {
      const p = assertSafeRelPath(raw);
      // Skip rows whose file vanished before the click — same pathspec refusal as above.
      if (await pathMatchesGit(repoRoot, p)) paths.push(p);
    }
    if (paths.length === 0) return { ok: true };
    return await gitRun(repoRoot, () => ["add", "--", ...paths]);
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** IDEA "Add to .gitignore": append the path unless the ignore file already lists it. */
export async function gitIgnoreAdd(repoRoot: string, relPath: string): Promise<GitMutationResult> {
  try {
    const p = assertSafeRelPath(relPath);
    const gitignorePath = join(repoRoot, ".gitignore");
    let existing = "";
    try {
      existing = await readFile(gitignorePath, "utf8");
    } catch {
      existing = "";
    }
    if (existing.split(/\r?\n/).some((line) => line.trim() === p)) return { ok: true };
    const prefix = existing === "" || existing.endsWith("\n") ? "" : "\n";
    await appendFile(gitignorePath, `${prefix}${p}\n`, "utf8");
    return { ok: true };
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** IDEA "Copy as Patch to Clipboard": unified diff vs HEAD for the given paths. */
export async function gitDiffPatch(
  repoRoot: string,
  relPaths: string[],
): Promise<GitMutationResult & { patch?: string }> {
  try {
    const paths = relPaths.map(assertSafeRelPath);
    if (paths.length === 0) return { ok: true, patch: "" };
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "diff", "HEAD", "--", ...paths], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true, patch: stdout };
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** `git branch <name> [<start-point>]` — creates the branch, does not check it out. */
export async function gitBranchCreate(
  repoRoot: string,
  name: string,
  startPoint?: string,
): Promise<GitMutationResult> {
  return gitRun(repoRoot, () => {
    const args = ["branch", assertSafeRef(name)];
    if (startPoint !== undefined && startPoint.trim() !== "") args.push(assertSafeRevision(startPoint.trim()));
    return args;
  });
}

/** `git branch -d` (force = `-D`, needed while the branch is unmerged). */
export async function gitBranchDelete(
  repoRoot: string,
  name: string,
  force = false,
): Promise<GitMutationResult> {
  return gitRun(repoRoot, () => ["branch", force ? "-D" : "-d", assertSafeRef(name)]);
}

/** `git tag <name> [<start-point>]` — lightweight tag, as in the IDE's New Tag. */
export async function gitTagCreate(
  repoRoot: string,
  name: string,
  startPoint?: string,
): Promise<GitMutationResult> {
  return gitRun(repoRoot, () => {
    const args = ["tag", assertSafeRef(name)];
    if (startPoint !== undefined && startPoint.trim() !== "") args.push(assertSafeRevision(startPoint.trim()));
    return args;
  });
}

/** `git cherry-pick <hash>` — stops on conflict with git's message in `error`. */
export async function gitCherryPick(repoRoot: string, hash: string, signal?: AbortSignal): Promise<GitMutationResult> {
  return gitRun(repoRoot, () => ["cherry-pick", assertSafeHash(hash)], signal);
}

/** `git revert --no-edit <hash>` — inverse commit, no editor round-trip. */
export async function gitRevert(repoRoot: string, hash: string, signal?: AbortSignal): Promise<GitMutationResult> {
  return gitRun(repoRoot, () => ["revert", "--no-edit", assertSafeHash(hash)], signal);
}

/** `git merge --no-edit <branch>` — the IDE's "Merge into current". */
export async function gitMerge(repoRoot: string, branch: string, signal?: AbortSignal): Promise<GitMutationResult> {
  return gitRun(repoRoot, () => ["merge", "--no-edit", assertSafeRef(branch)], signal);
}

/** `git rebase <ref>` — IDEA's "Rebase '<current>' onto '<ref>'" from the
 *  branch menu. A stopped rebase (conflict) surfaces git's own stderr. */
export async function gitRebaseOnto(repoRoot: string, ref: string, signal?: AbortSignal): Promise<GitMutationResult> {
  return gitRun(repoRoot, () => ["rebase", assertSafeRef(ref)], signal);
}

/* --------------------------------------------- unmerged files (IDEA Conflicts dialog) */

export interface GitUnmergedFile {
  /** Workspace-relative slash path. */
  path: string;
  /** Porcelain unmerged code: UU AA DD AU UA DU UD. */
  status: string;
}

/** Unmerged (conflicted) paths — what git refuses a checkout over with
 *  "you need to resolve your current index first". Porcelain v1, no untracked
 *  noise, NUL-separated so CJK names survive. */
export async function gitUnmergedFiles(repoRoot: string): Promise<GitUnmergedFile[]> {
  const { stdout } = await execFileAsync(
    GIT_BIN,
    ["-C", repoRoot, "status", "--porcelain", "-z", "--untracked-files=no"],
    { encoding: "utf8", maxBuffer: 512 * 1024 },
  );
  const out: GitUnmergedFile[] = [];
  const fields = stdout.split("\0");
  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i] ?? "";
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const raw = entry.slice(3);
    if (!raw) continue;
    const unmerged =
      status.includes("U") || status === "AA" || status === "DD";
    if (!unmerged) continue;
    if (status.charAt(0) === "R" || status.charAt(0) === "C") i += 1;
    out.push({ path: raw.replace(/\\/g, "/"), status });
  }
  return out;
}

/** IDEA "Accept Yours / Theirs": check out one side of a conflicted file and
 *  stage it — the index entry leaves the unmerged state. */
export async function gitResolveConflict(
  repoRoot: string,
  relPath: string,
  side: "ours" | "theirs",
): Promise<GitMutationResult> {
  let p: string;
  try {
    p = assertSafeRelPath(relPath);
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  const take = await gitRun(repoRoot, () => ["checkout", side === "ours" ? "--ours" : "--theirs", "--", p]);
  if (!take.ok) return take;
  return gitRun(repoRoot, () => ["add", "--", p]);
}

/** Hand-resolved in an editor: just stage the file to clear the unmerged state. */
export async function gitMarkResolved(repoRoot: string, relPath: string): Promise<GitMutationResult> {
  let p: string;
  try {
    p = assertSafeRelPath(relPath);
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  return gitRun(repoRoot, () => ["add", "--", p]);
}

/** Which in-progress operation produced the unmerged index.
 *
 *  The merge view used to label the panes with a bare "对方", which reads as "the
 *  other branch" — but a stash pop conflict (Laji's Smart Checkout: stash →
 *  checkout → pop) puts YOUR OWN uncommitted edits from the branch you left on the
 *  right side. Same file, two completely unrelated revisions, so the two panes can
 *  look nothing alike and the user has no way to tell why. IDEA names the revisions
 *  its merge tool is working on; this is the same information, read from the state
 *  git leaves behind (.git/MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD, the rebase
 *  state dirs, or the stash reflog when no state file exists). */
export interface GitConflictSource {
  /** The operation that left the index unmerged. */
  kind: "merge" | "cherry-pick" | "revert" | "rebase" | "stash" | "unknown";
  /** Ours: the current branch (the branch being rebased while a rebase runs). */
  branch: string | null;
  /** Incoming side: merged branch name, or the short hash of the applied commit. */
  other: string | null;
  /** Subject line of the incoming commit (single-commit operations only). */
  subject: string | null;
  /** stash only: the branch the stashed local changes were made on. */
  stashOn: string | null;
}

export async function gitConflictSource(repoRoot: string): Promise<GitConflictSource> {
  const probe = await probeRepo(repoRoot);
  if (!probe.isRepo) {
    return { kind: "unknown", branch: null, other: null, subject: null, stashOn: null };
  }
  // Branch and every state file come off disk through the probe's resolved paths.
  // The old chain probed repo-ness, asked for the branch, asked for --git-dir and
  // only then stat'ed the files — four spawns deep before reading anything.
  const branch = await branchFromProbe(repoRoot, probe.gitPaths);
  const readText = (name: string): Promise<string | null> => readGitPath(repoRoot, probe.gitPaths[name] ?? "");
  /** short hash + subject of one commit. */
  const commitOf = async (rev: string): Promise<{ short: string | null; subject: string | null }> => {
    const line = await gitQuiet(repoRoot, ["log", "-1", "--format=%h%x01%s", rev]);
    if (line === null || line === "") return { short: null, subject: null };
    const at = line.indexOf("\x01");
    if (at < 0) return { short: line || null, subject: null };
    return { short: line.slice(0, at).trim() || null, subject: line.slice(at + 1).trim() || null };
  };
  const build = (
    kind: GitConflictSource["kind"],
    ours: string | null,
    c: { short: string | null; subject: string | null },
    other: string | null = null,
    stashOn: string | null = null,
  ): GitConflictSource => ({ kind, branch: ours, other: other ?? c.short, subject: c.subject, stashOn });

  // Rebase first: it can also leave a MERGE_HEAD-looking state in some flows.
  // A missing rebase directory makes `--git-path rebase-merge/head-name` unreadable,
  // which is exactly the "no rebase running" answer.
  const [rebaseMergeHead, rebaseApplyHead] = await Promise.all([
    readText("rebase-merge/head-name"),
    readText("rebase-apply/head-name"),
  ]);
  const rebaseHead = rebaseMergeHead ?? rebaseApplyHead;
  if (rebaseHead !== null) {
    const rebasing = rebaseHead.replace(/^refs\/heads\//, "") || branch;
    return build("rebase", rebasing, await commitOf("REBASE_HEAD"));
  }
  const [mergeHead, mergeMsg, cherryHead, revertHead] = await Promise.all([
    readText("MERGE_HEAD"),
    readText("MERGE_MSG"),
    readText("CHERRY_PICK_HEAD"),
    readText("REVERT_HEAD"),
  ]);
  if (mergeHead !== null) {
    let other: string | null = null;
    const m =
      mergeMsg?.match(/^Merge (?:remote-tracking )?branch '([^']+)'/m) ?? mergeMsg?.match(/^Merge commit '([0-9a-f]{7,40})'/m);
    if (m?.[1] !== undefined) other = m[1];
    return build("merge", branch, await commitOf("MERGE_HEAD"), other);
  }
  if (cherryHead !== null) return build("cherry-pick", branch, await commitOf("CHERRY_PICK_HEAD"));
  if (revertHead !== null) return build("revert", branch, await commitOf("REVERT_HEAD"));
  // No state file: a three-way apply straight onto the index — `git stash pop` /
  // `git stash apply` (what Laji's Smart Checkout does) is the common case. The
  // stash reflog subject reads "On <branch>: <message>", which names the source
  // branch of those local edits.
  const stashSubject = await gitQuiet(repoRoot, ["log", "-g", "-1", "--format=%gs", "refs/stash"]);
  if (stashSubject !== null && stashSubject !== "") {
    const m = stashSubject.match(/^On ([^:]+):\s*(.*)$/);
    return {
      kind: "stash",
      branch,
      other: null,
      subject: m?.[2]?.trim() || null,
      stashOn: m?.[1]?.trim() || null,
    };
  }
  return { kind: "unknown", branch, other: null, subject: null, stashOn: null };
}

/** The three conflict stages of one file — IDEA's merge dialog data:
 *  `:1:` common ancestor (base), `:2:` ours, `:3:` theirs. Missing stages
 *  (added/deleted on one side) come back as null. */
export async function gitConflictFileVersions(
  repoRoot: string,
  relPath: string,
): Promise<{
  base: string | null;
  ours: string | null;
  theirs: string | null;
  oursHunks: SideHunks | null;
  theirsHunks: SideHunks | null;
}> {
  const p = assertSafeRelPath(relPath);
  const blob = async (stage: string): Promise<string | null> => {
    try {
      const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "show", `${stage}:${p}`], {
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      return stdout;
    } catch {
      return null;
    }
  };
  const [base, ours, theirs] = await Promise.all([blob(":1"), blob(":2"), blob(":3")]);
  // git's own xdiff hunk boundaries — let the renderer show each pane its OWN
  // file content (a merged ok region is the winner's text, not both sides').
  let oursHunks: SideHunks | null = null;
  let theirsHunks: SideHunks | null = null;
  if (base !== null && ours !== null && theirs !== null) {
    [oursHunks, theirsHunks] = await Promise.all([gitSideHunks(base, ours), gitSideHunks(base, theirs)]);
  }
  return { base, ours, theirs, oursHunks, theirsHunks };
}

/** Change regions against the base, as parsed from `git diff --no-index -U0`. */
export type SideHunks = Array<{ b0: number; b1: number; s0: number; s1: number }>;

/** One unified-diff `@@ -a[,b] +c[,d] @@` header. */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm;

/** Parse git's unified diff into half-open 0-based hunk ranges (base ↔ side). */
export function parseUnifiedHunks(diff: string): SideHunks {
  const out: SideHunks = [];
  for (const m of diff.matchAll(HUNK_HEADER)) {
    const aStart = Number(m[1]);
    const aCount = m[2] === undefined ? 1 : Number(m[2]);
    const bStart = Number(m[3]);
    const bCount = m[4] === undefined ? 1 : Number(m[4]);
    // Unified is 1-based; a zero count marks an insertion "after line a" —
    // 0-based that start index already sits before the insertion point.
    const b0 = aCount === 0 ? aStart : aStart - 1;
    const s0 = bCount === 0 ? bStart : bStart - 1;
    out.push({ b0, b1: b0 + aCount, s0, s1: s0 + bCount });
  }
  return out;
}

/** Change regions of `sideContent` against `baseContent` per git's own xdiff —
 *  `git diff --no-index -U0` over temp files. Diff exits 1 when files differ
 *  (stdout still carries the patch), so stdout is recovered from the error.
 *  Null on any failure — the renderer falls back to its self LCS hunks. */
async function gitSideHunks(baseContent: string, sideContent: string): Promise<SideHunks | null> {
  const dir = join(tmpdir(), `laji-hunks-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    await mkdir(dir, { recursive: true });
    const fb = join(dir, "base");
    const fside = join(dir, "side");
    await writeFile(fb, baseContent, "utf8");
    await writeFile(fside, sideContent, "utf8");
    try {
      const { stdout } = await execFileAsync(
        GIT_BIN,
        ["diff", "--no-index", "-U0", "--no-color", fb, fside],
        { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
      );
      return parseUnifiedHunks(stdout);
    } catch (err) {
      const stdout = (err as { stdout?: string }).stdout;
      return typeof stdout === "string" && stdout.length > 0 ? parseUnifiedHunks(stdout) : null;
    }
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Apply button of the merge view: write the merged content into the file and
 *  stage it — the index entry leaves the unmerged state. */
export async function gitWriteConflictResolution(
  repoRoot: string,
  relPath: string,
  content: string,
): Promise<GitMutationResult> {
  let p: string;
  try {
    p = assertSafeRelPath(relPath);
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  try {
    await writeFile(join(repoRoot, ...p.split("/")), content, "utf8");
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  return gitRun(repoRoot, () => ["add", "--", p]);
}

/**
 * IDEA's "Pull into '<current>' Using Merge/Rebase" for a remote branch: update
 * the remote-tracking ref and integrate it into the current branch in one go
 * (`git pull [--rebase] <remote> <short>`). Network op — same fast-fail env and
 * timeout as `gitPull`, and conflicts surface git's own stderr verbatim.
 */
export async function gitPullBranch(
  repoRoot: string,
  remote: string,
  short: string,
  mode: "merge" | "rebase",
  signal?: AbortSignal,
): Promise<GitMutationResult> {
  let args: string[];
  try {
    args = ["pull", ...(mode === "rebase" ? ["--rebase"] : ["--no-rebase"]), assertSafeRef(remote), assertSafeRef(short)];
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  try {
    await execFileAsync(GIT_BIN, ["-C", repoRoot, ...args], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      timeout: 120_000,
      signal,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" },
    });
    return { ok: true };
  } catch (err) {
    if (isAbortError(err)) return { ok: false, cancelled: true, error: "cancelled" };
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** `git reset --mixed <hash>` — moves the branch, keeps the working tree (IDEA's Mixed). */
export async function gitResetMixed(repoRoot: string, hash: string, signal?: AbortSignal): Promise<GitMutationResult> {
  return gitRun(repoRoot, () => ["reset", "--mixed", assertSafeHash(hash)], signal);
}

/** `git checkout -f <branch>` — IDEA's Force Checkout: local changes to the blocked
 *  files are discarded. The UI must confirm before calling this. Remote refs get
 *  the same tracking-branch resolution as the plain checkout. */
export async function gitCheckoutForce(repoRoot: string, branch: string, signal?: AbortSignal): Promise<GitMutationResult> {
  const safe = assertSafeRef(branch);
  const plan = await planCheckout(repoRoot, safe, true);
  const res = await gitRun(repoRoot, () => plan.args, signal);
  return res.ok ? { ...res, checkedOut: plan.checkedOut, created: plan.created } : res;
}

/**
 * IDEA's Smart Checkout: stash the working tree, switch, then pop. If the switch
 * fails the stash is popped back so nothing is lost. A successful switch with a
 * failed pop (conflict while re-applying) returns `ok: true` plus git's message in
 * `error` — the caller shows it, but the branch has switched.
 */
export async function gitCheckoutSmart(repoRoot: string, branch: string, signal?: AbortSignal): Promise<GitMutationResult> {
  const safe = assertSafeRef(branch);
  let stashed = false;
  try {
    const { stdout } = await execFileAsync(
      GIT_BIN,
      ["-C", repoRoot, "stash", "push", "-m", `laji smart-checkout ${safe}`],
      { encoding: "utf8" },
    );
    // "No local changes to save" leaves no stash entry — popping then would fail.
    stashed = !/no local changes/i.test(stdout);
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  const plan = await planCheckout(repoRoot, safe, false);
  const checkout = await gitRun(repoRoot, () => plan.args, signal);
  if (!checkout.ok) {
    // Put the working tree back exactly as it was before giving up.
    if (stashed) await gitRun(repoRoot, () => ["stash", "pop"]);
    return checkout;
  }
  const refInfo = { checkedOut: plan.checkedOut, created: plan.created };
  if (!stashed) return { ok: true, ...refInfo };
  const pop = await gitRun(repoRoot, () => ["stash", "pop"]);
  if (!pop.ok) return { ok: true, error: pop.error, ...refInfo };
  return { ok: true, ...refInfo };
}

/* ------------------------------------------- history rewriting (IDEA log menu) */

/** True when `hash` is an ancestor of HEAD, i.e. safe to rewrite from the current branch. */
async function isAncestorOfHead(repoRoot: string, hash: string): Promise<boolean> {
  try {
    await execFileAsync(GIT_BIN, ["-C", repoRoot, "merge-base", "--is-ancestor", hash, "HEAD"], {
      encoding: "utf8",
    });
    return true;
  } catch {
    return false;
  }
}

/** Escape hatch after a failed rebase: put the branch back exactly as it was. */
async function abortRebase(repoRoot: string): Promise<void> {
  await gitRun(repoRoot, () => ["rebase", "--abort"]);
}

/** `git format-patch -1 <hash> --stdout` written next to the repo? No — to a temp
 *  folder, then revealed in the OS file manager. Returns the patch path. */
export async function gitCreatePatch(
  repoRoot: string,
  hash: string,
): Promise<GitMutationResult & { path?: string }> {
  const h = assertSafeHash(hash);
  try {
    const { stdout } = await execFileAsync(
      GIT_BIN,
      ["-C", repoRoot, "format-patch", "-1", h, "--stdout"],
      { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } },
    );
    const { writeFile, mkdir } = await import("node:fs/promises");
    const { join } = await import("node:path");
    // `electron` resolves to the API in the main process and to a bare string under
    // vitest — only reveal the file when the shell API is really there.
    const electron = (await import("electron")) as unknown as { default?: { shell?: { showItemInFolder(p: string): void } }; shell?: { showItemInFolder(p: string): void } };
    const shell = electron.shell ?? electron.default?.shell;
    const dir = join(tmpdir(), "laji-patches");
    await mkdir(dir, { recursive: true });
    const short = h.slice(0, 8);
    const subjectLine = stdout.match(/^Subject: \[PATCH\] (.*)$/m)?.[1] ?? short;
    const safe = subjectLine.replace(/[\\/:*?"<>|]+/g, "_").trim().slice(0, 60) || short;
    const path = join(dir, `${safe}-${short}.patch`);
    await writeFile(path, stdout, "utf8");
    if (typeof shell?.showItemInFolder === "function") shell.showItemInFolder(path);
    return { ok: true, path };
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
}

/** IDEA's Drop Commits: `git rebase --onto <hash>^ <hash>` replays everything after
 *  the dropped commit. Requires the commit to sit on the current branch. Failures
 *  abort the rebase so the repository never stays mid-operation. */
export async function gitDropCommit(repoRoot: string, hash: string, signal?: AbortSignal): Promise<GitMutationResult> {
  const h = assertSafeHash(hash);
  if (!(await isAncestorOfHead(repoRoot, h))) {
    return { ok: false, error: "commit is not on the current branch" };
  }
  let parent: string;
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", `${h}^`], {
      encoding: "utf8",
    });
    parent = stdout.trim();
  } catch (err) {
    // Root commit (no parent): rebase onto the empty tree is the only equivalent.
    return { ok: false, error: gitErrorMessage(err) };
  }
  // IDEA drops with a dirty tree too: --autostash parks staged/unstaged edits
  // around the rebase and restores them afterwards (an untracked file like a
  // freshly added aaa.txt never blocks a rebase; a staged one does without this).
  const rebase = await gitRun(repoRoot, () => ["rebase", "--autostash", "--onto", parent, h], signal);
  if (!rebase.ok) await abortRebase(repoRoot);
  return rebase;
}

/** IDEA's Squash Commits: fold a contiguous run of commits into one via an
 *  interactive rebase whose todo editor turns every selected row except the oldest
 *  into `fixup`, then amend the resulting commit with the caller-provided message.
 *  No git editor is ever opened. `hashes` arrives newest-first (log display order);
 *  contiguity is verified over real parent links so a scattered selection fails
 *  here instead of producing a broken history. */
export async function gitSquashCommit(
  repoRoot: string,
  hashes: string[],
  message: string,
  signal?: AbortSignal,
): Promise<GitMutationResult> {
  const msg = message.trim();
  const unique = [...new Set(hashes.map((h) => assertSafeHash(h)))];
  const first = unique[0];
  if (msg === "") return { ok: false, error: "empty commit message" };
  if (first === undefined) return { ok: false, error: "no commits selected" };

  // Follow real parent links down from the newest selection. Every step must land
  // on another selected commit — that is exactly IDEA's "commits must be adjacent".
  const chain: string[] = [first];
  for (let i = 1; i < unique.length; i += 1) {
    let parent: string;
    try {
      const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", `${chain[i - 1]}^`], {
        encoding: "utf8",
      });
      parent = stdout.trim();
    } catch {
      return { ok: false, error: "cannot squash: a selected commit has no parent" };
    }
    if (!unique.includes(parent)) {
      return { ok: false, error: "selected commits are not contiguous" };
    }
    chain.push(parent);
  }
  if (!(await isAncestorOfHead(repoRoot, first))) {
    return { ok: false, error: "commit is not on the current branch" };
  }
  const branch = await currentBranch(repoRoot);
  // Record the branch tip BEFORE rewriting: the UI's Undo restores this with a
  // hard reset (IDEA's "Commits Squashed → Undo").
  let headBefore: string;
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" });
    headBefore = stdout.trim();
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  // The todo must list the absorbing commit AND the commit below it, so the rebase
  // starts one commit lower. A single selected commit is absorbed by its PARENT,
  // hence the grandparent; a run is absorbed by its own oldest member.
  const baseRef = chain.length === 1 ? `${first}^^` : `${chain[chain.length - 1]}^`;
  let base: string;
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", baseRef], {
      encoding: "utf8",
    });
    base = stdout.trim();
  } catch {
    return {
      ok: false,
      error:
        chain.length === 1
          ? "cannot squash: the parent commit has no grandparent"
          : "cannot squash: the oldest selected commit has no parent",
    };
  }
  // 7 chars: the todo list abbreviates to at least this, and the sed pattern is a
  // prefix match, so longer abbreviations still hit. The folded rows become `fixup`:
  // a single commit folds into its PARENT (the parent disappears, IDEA's squash of
  // one commit), while a run folds the newer rows into the oldest selected commit,
  // which keeps its `pick` so the commit below the selection survives.
  const fixups = (chain.length === 1 ? chain : chain.slice(0, -1)).map((h) => h.slice(0, 7));
  // Todo-list editor: rewrite `pick <short>…` → `fixup <short>…` for our commit only.
  // A POSIX sh script (not node — the packaged app's execPath is Electron, and not
  // `sed -i`, whose suffix argument differs between BSD and GNU) keeps this portable
  // across Git-for-Windows' sh and plain POSIX shells.
  const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const editorDir = await mkdtemp(join(tmpdir(), "laji-git-"));
  try {
    const seqScript = join(editorDir, "squash-todo-editor.sh");
    await writeFile(
      seqScript,
      [
        "#!/bin/sh",
        "sed " +
          fixups.map((s) => `-e "s/^pick ${s}/fixup ${s}/"`).join(" ") +
          ' "$1" > "$1.tmp" && mv "$1.tmp" "$1"',
        "",
      ].join("\n"),
      "utf8",
    );
    await execFileAsync(GIT_BIN, ["-C", repoRoot, "rebase", "-i", "--autostash", base], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      signal,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        LAJI_SEQUENCE_SCRIPT: seqScript,
        GIT_SEQUENCE_EDITOR: 'sh "$LAJI_SEQUENCE_SCRIPT"',
      },
    });
  } catch (err) {
    if (isAbortError(err)) return { ok: false, cancelled: true, error: "cancelled" };
    await abortRebase(repoRoot);
    return { ok: false, error: gitErrorMessage(err) };
  } finally {
    await rm(editorDir, { recursive: true, force: true }).catch(() => undefined);
  }
  const amend = await gitRun(repoRoot, () => ["commit", "--amend", "-m", msg]);
  if (!amend.ok) return amend;
  // Persist the undo point in the repo's .git dir: the right-click "Undo Squash"
  // reads it any time later (reflog messages don't distinguish squash from drop
  // on every git build, so a recorded fact beats a parsed guess). The result hash
  // and folded commits let the log badge the squashed commit and say where it came from.
  let result = headBefore;
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" });
    result = stdout.trim();
  } catch {
    // Keep headBefore as a fallback identity.
  }
  const folded: Array<{ hash: string; subject: string }> = [];
  try {
    const { stdout } = await execFileAsync(
      GIT_BIN,
      ["-C", repoRoot, "log", "--no-walk=unsorted", "--format=%H%x01%s", ...chain],
      { encoding: "utf8" },
    );
    for (const line of stdout.split(/\r?\n/)) {
      const i = line.indexOf("\x01");
      if (i <= 0) continue;
      folded.push({ hash: line.slice(0, i), subject: line.slice(i + 1) });
    }
  } catch {
    // Best-effort: an unreadable subject only costs the tooltip detail.
  }
  await writeSquashUndoRecord(repoRoot, {
    branch: branch ?? "",
    headBefore,
    ts: new Date().toISOString(),
    result,
    folded,
  });
  return { ok: true, undoHead: headBefore };
}

/** IDEA's "Edit Commit Message": rewrite one commit's message without touching its
 *  tree. The tip is amended in place (`--only` keeps a staged index out of it, and
 *  it is the only path that also works for a merge commit); anything older is
 *  replayed from its parent with `reword` in the todo list, our text written
 *  straight into the message buffer — no editor window is ever opened. */
export async function gitRewordCommit(
  repoRoot: string,
  hash: string,
  message: string,
  signal?: AbortSignal,
): Promise<GitMutationResult> {
  const msg = message.trim();
  const h = assertSafeHash(hash);
  if (msg === "") return { ok: false, error: "empty commit message" };
  if (!(await isAncestorOfHead(repoRoot, h))) return { ok: false, error: "commit is not on the current branch" };
  // Never rewrite published history: the log menu hides the action for pushed
  // commits, and this guard closes every other way in (stale page, web bridge).
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "branch", "-r", "--contains", h], {
      encoding: "utf8",
    });
    if (stdout.trim() !== "") return { ok: false, error: "commit is already pushed" };
  } catch {
    // No remote-tracking refs → nothing is published.
  }

  let head: string;
  let parent: string | null;
  try {
    head = (await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "HEAD"], { encoding: "utf8" })).stdout.trim();
    const parents = (
      await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-list", "--parents", "-n", "1", h], { encoding: "utf8" })
    )
      .stdout.trim()
      .split(/\s+/)
      .slice(1);
    if (parents.length > 1) return { ok: false, error: "cannot edit the message of a merge commit" };
    parent = parents[0] ?? null;
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  if (h === head) {
    return gitRun(repoRoot, () => ["commit", "--amend", "--only", "-m", msg]);
  }
  if (parent === null) return { ok: false, error: "cannot edit the message of the root commit" };

  // Same POSIX sh approach as the squash todo editor: portable across
  // Git-for-Windows' sh and plain POSIX shells, and it needs no `sed -i`.
  const { writeFile, mkdtemp, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const editorDir = await mkdtemp(join(tmpdir(), "laji-git-"));
  try {
    // The todo list prints each commit with `core.abbrev` characters; matching that
    // length keeps the rewrite exact even when the user configured a longer abbreviation.
    let short = h.slice(0, 7);
    try {
      const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--short", h], { encoding: "utf8" });
      if (stdout.trim() !== "") short = stdout.trim();
    } catch {
      /* keep the 7-char fallback */
    }
    const seqScript = join(editorDir, "reword-todo-editor.sh");
    await writeFile(
      seqScript,
      ["#!/bin/sh", `sed -e "s/^pick ${short}/reword ${short}/" "$1" > "$1.tmp" && mv "$1.tmp" "$1"`, ""].join("\n"),
      "utf8",
    );
    const msgFile = join(editorDir, "reword-message.txt");
    await writeFile(msgFile, `${msg}\n`, "utf8");
    // `--rebase-merges`: history above the edited commit keeps its merge commits
    // instead of being flattened by a plain replay.
    await execFileAsync(GIT_BIN, ["-C", repoRoot, "rebase", "-i", "--autostash", "--rebase-merges", parent], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
      signal,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        LAJI_SEQUENCE_SCRIPT: seqScript,
        GIT_SEQUENCE_EDITOR: 'sh "$LAJI_SEQUENCE_SCRIPT"',
        LAJI_MESSAGE_FILE: msgFile,
        GIT_EDITOR: 'sh -c \'cat "$LAJI_MESSAGE_FILE" > "$1"\' --',
      },
    });
  } catch (err) {
    if (isAbortError(err)) return { ok: false, cancelled: true, error: "cancelled" };
    await abortRebase(repoRoot);
    return { ok: false, error: gitErrorMessage(err) };
  } finally {
    await rm(editorDir, { recursive: true, force: true }).catch(() => undefined);
  }
  return { ok: true };
}

/** Squash-undo record persisted in the repo's .git dir (clone-local, never committed). */
interface SquashUndoRecord {
  branch: string;
  headBefore: string;
  ts: string;
  /** Squash result (full SHA) — the log badges this commit. */
  result?: string;
  /** The commits folded by the squash (newest-first), for the log row tooltip. */
  folded?: Array<{ hash: string; subject: string }>;
}

/** Path of the squash-undo record inside the repo's real .git dir (worktree-safe). */
async function squashUndoRecordPath(repoRoot: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--git-dir"], {
      encoding: "utf8",
    });
    const { join, isAbsolute } = await import("node:path");
    const gitDir = stdout.trim();
    return isAbsolute(gitDir) ? join(gitDir, "laji-squash-undo.json") : join(repoRoot, gitDir, "laji-squash-undo.json");
  } catch {
    return null;
  }
}

/** Same record path, derived from a probe-resolved HEAD instead of a fresh spawn.
 *  `--git-path HEAD` lives in the same directory `--git-dir` names (worktrees
 *  included), so the read path and the write path agree. */
function squashUndoRecordPathFrom(repoRoot: string, gitPaths: Record<string, string>): string | null {
  const headPath = gitPaths["HEAD"] ?? "";
  if (headPath === "") return null;
  const abs = isAbsolute(headPath) ? headPath : join(repoRoot, headPath);
  return join(dirname(abs), "laji-squash-undo.json");
}

async function writeSquashUndoRecord(repoRoot: string, record: SquashUndoRecord): Promise<void> {
  const p = await squashUndoRecordPath(repoRoot);
  if (p === null) return;
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(p, JSON.stringify(record), "utf8");
  } catch {
    // Best effort: an unwritable .git dir only costs the right-click undo.
  }
}

/** What the right-click "Undo Squash" offers: the latest Laji squash on any branch.
 *  `result` + `folded` also feed the log's squash badge/tooltip. */
export async function gitSquashUndoInfo(repoRoot: string): Promise<{
  found: boolean;
  branch?: string;
  headBefore?: string;
  headShort?: string;
  ts?: string;
  /** Squash result (full SHA) — the log row to badge. */
  result?: string;
  /** The commits folded by the squash, for the tooltip. */
  folded?: Array<{ hash: string; subject: string }>;
  /** "none" = no recorded squash; "other-branch" = the squash is on another branch. */
  reason?: "none" | "other-branch";
}> {
  // One probe answers repo-ness, the branch (read off HEAD) and the gitdir the
  // record lives in — the old opening spent two spawns before touching the file,
  // and the log tab calls this on every open.
  const probe = await probeRepo(repoRoot);
  if (!probe.isRepo) return { found: false, reason: "none" };
  const branch = await branchFromProbe(repoRoot, probe.gitPaths);
  const p = squashUndoRecordPathFrom(repoRoot, probe.gitPaths);
  let record: SquashUndoRecord | null = null;
  if (p !== null) {
    try {
      const { readFile } = await import("node:fs/promises");
      record = JSON.parse(await readFile(p, "utf8")) as SquashUndoRecord;
    } catch {
      record = null;
    }
  }
  const resolveTarget = async (
    headBefore: string,
    undoBranch: string,
    ts?: string,
  ): Promise<{
    found: boolean;
    branch?: string;
    headBefore?: string;
    headShort?: string;
    ts?: string;
    result?: string;
    folded?: Array<{ hash: string; subject: string }>;
    reason?: "none" | "other-branch";
  }> => {
    let headShort = headBefore.slice(0, 8);
    try {
      const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "rev-parse", "--short", headBefore], {
        encoding: "utf8",
      });
      headShort = stdout.trim();
    } catch {
      // The recorded commit was pruned — the undo reset would fail anyway.
      return { found: false, reason: "none" };
    }
    return { found: true, branch: undoBranch, headBefore, headShort, ts };
  };
  // Fresh record for the current branch: the exact, preferred source.
  if (record !== null && record.headBefore !== undefined && record.headBefore !== "" && record.branch === branch) {
    const base = await resolveTarget(record.headBefore, record.branch, record.ts);
    if (!base.found) return base;
    if (record.result !== undefined && record.result !== "") {
      return { ...base, result: record.result, folded: record.folded ?? [] };
    }
    // Older record shape (no result/folded): recover the result from the reflog;
    // folded subjects are not reflog-recoverable (see inferSquashFromReflog).
    const inferred = await inferSquashFromReflog(repoRoot, branch);
    return {
      ...base,
      result: inferred?.result ?? record.headBefore,
      folded: record.folded ?? [],
    };
  }
  // Fallback for squashes made before the record file existed (older build): our
  // squash always ends `commit (amend)` immediately before `rebase (finish):
  // returning to refs/heads/<branch>` — a drop never amends, so that pair is the
  // signature. Reflog messages don't mark interactive rebases on every git build,
  // so the pair (not the rebase lines) is what we match.
  const inferred = await inferSquashFromReflog(repoRoot, branch);
  if (inferred !== null) {
    const base = await resolveTarget(inferred.headBefore, inferred.branch);
    if (base.found) {
      // No folded subjects from the reflog — the tooltip shows the "cannot be
      // traced" fallback; the badge (result) is what matters here.
      return { ...base, result: inferred.result, folded: [] };
    }
    return base;
  }
  if (record !== null && record.headBefore !== undefined && record.headBefore !== "") {
    return { found: false, reason: "other-branch", branch: record.branch };
  }
  return { found: false, reason: "none" };
}

/** Newest squash on `current` inferred from HEAD's reflog (amend → rebase finish pair), or null.
 *  Recovers the result hash (the amend entry). The folded commits' subjects are NOT
 *  recoverable here — git's reflog labels a fixup step with the ABSORBING commit's
 *  subject and omits steps that reproduce an identical commit — so the tooltip for
 *  reflog-inferred squashes shows the "cannot be traced" fallback instead. */
async function inferSquashFromReflog(
  repoRoot: string,
  current: string | null,
): Promise<{ branch: string; headBefore: string; result?: string } | null> {
  try {
    const { stdout } = await execFileAsync(
      GIT_BIN,
      ["-C", repoRoot, "log", "-g", "--format=%H%x01%gs", "-n", "300", "HEAD"],
      { encoding: "utf8", maxBuffer: 4 * 1024 * 1024 },
    );
    const entries = stdout
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "")
      .map((l) => {
        const i = l.indexOf("\x01");
        return { sha: l.slice(0, i), msg: l.slice(i + 1) };
      });
    const finishRe = /^rebase \(finish\): returning to (?:refs\/heads\/)?(\S+)$/;
    const startRe = /^rebase \(start\)/;
    for (let i = 0; i + 1 < entries.length; i += 1) {
      if (!entries[i]!.msg.startsWith("commit (amend)")) continue;
      const m = finishRe.exec(entries[i + 1]!.msg);
      if (m === null || (m[1] ?? "") !== current) continue;
      // The entry just below `rebase (start)` holds the state BEFORE the rebase ran.
      for (let j = i + 2; j < entries.length; j += 1) {
        if (startRe.test(entries[j]!.msg)) {
          const pre = entries[j + 1];
          if (pre === undefined) return null;
          return { branch: m[1] ?? "", headBefore: pre.sha, result: entries[i]!.sha };
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Undo a squash (IDEA's "Commits Squashed → Undo"): hard-reset the branch back to
 * the recorded pre-squash HEAD. The tree is autostashed when dirty — the squash
 * itself autostashes, so right after one the tree is typically dirty again and a
 * hard refusal would make Undo unusable in exactly that common case. A stash pop
 * that conflicts keeps the stash entry, so local edits are never lost.
 */
export async function gitUndoSquash(repoRoot: string, headBefore: string, signal?: AbortSignal): Promise<GitMutationResult> {
  const sha = assertSafeHash(headBefore);
  let stashed = false;
  try {
    const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "status", "--porcelain"], {
      encoding: "utf8",
      maxBuffer: 4 * 1024 * 1024,
    });
    if (stdout.trim() !== "") {
      const stash = await gitRun(repoRoot, () => ["stash", "push", "-m", "laji squash undo autostash"]);
      if (!stash.ok) return { ok: false, error: stash.error ?? "cannot stash local changes" };
      stashed = true;
    }
  } catch (err) {
    return { ok: false, error: gitErrorMessage(err) };
  }
  const reset = await gitRun(repoRoot, () => ["reset", "--hard", sha], signal);
  if (!reset.ok) {
    if (stashed) void gitRun(repoRoot, () => ["stash", "pop"]);
    return reset;
  }
  if (stashed) {
    const pop = await gitRun(repoRoot, () => ["stash", "pop"]);
    if (!pop.ok) {
      // History is restored; the conflicting local edits stay in the stash entry.
      return { ok: true, error: `history restored, but local changes are kept in stash: ${pop.error ?? ""}` };
    }
  }
  const p = await squashUndoRecordPath(repoRoot);
  if (p !== null) {
    try {
      const { rm } = await import("node:fs/promises");
      await rm(p, { force: true });
    } catch {
      // One-shot cleanup only; leaving the record just allows another undo.
    }
  }
  return { ok: true };
}

/** Full commit messages (%B, newest-first like the log) for the squash dialog's
 *  combined-message prefill — IDEA stacks every selected commit's message. */
export async function gitCommitMessages(repoRoot: string, hashes: string[]): Promise<string[]> {
  const unique = [...new Set(hashes.map((h) => assertSafeHash(h)))];
  const out: string[] = [];
  for (const h of unique) {
    try {
      const { stdout } = await execFileAsync(GIT_BIN, ["-C", repoRoot, "log", "-n", "1", "--format=%B", h], {
        encoding: "utf8",
      });
      const msg = stdout.trim();
      if (msg !== "") out.push(msg);
    } catch {
      // Skip an unreadable hash; the prefill is best-effort.
    }
  }
  return out;
}
