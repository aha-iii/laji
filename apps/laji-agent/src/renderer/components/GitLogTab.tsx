// Git tool window, laid out like JetBrains' "Git" tab: nested branch tree on the
// left (Local / Remote, HEAD + ↑n badges), a commit log with a continuous graph line,
// and a details pane for the selected commit. Selecting a file opens its diff in
// the app-wide in-place diff dialog (IDEA-style).

import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { pushNotification } from "../notify";
import { gitTask } from "../git-tasks";
import { useDelayedFlag } from "../use-delayed-flag";
import { buildFileTree, filesUnder, type FileTreeNode } from "../git-file-tree";
import { detectContentRoots, groupFilesByRoots, remapTreePaths, workspaceBaseName } from "../git-content-roots";
import { conflictPaneLabels, type ConflictSourceInfo } from "../conflict-origin";
import { openGlobalRunReview, runReviewFromDiff } from "./runReviewDialogBus";
import { notifyGitChanged, onGitChanged } from "../git-events";
import { ContextMenu } from "./ContextMenu";
import type { ContextMenuItem } from "./ContextMenu";
import { CheckoutProblemFiles } from "./CheckoutProblemFiles";
import { ConflictsDialog, type UnmergedFile } from "./ConflictsDialog";
import { CompareRefsDialog } from "./CompareRefsDialog";
import { ConflictCompareDialog, type ConflictVersions } from "./ConflictCompareDialog";

interface Props {
  workspaceKey: string;
  onError(message: string): void;
  /** Success feedback for git mutations (cherry-pick / checkout / …) — info toast. */
  onNotify?(message: string): void;
}

/** Commits fetched per page; the log appends the next page on scroll-to-bottom. */
const LOG_PAGE = 200;

/** Branch-tree name → git rev: tags are stored as `tag: <name>`, everything else
 *  (local branch, `origin/x`) already is one. null = no filter, walk HEAD. */
function revOf(picked: string | null): string | undefined {
  if (picked === null) return undefined;
  return picked.startsWith("tag: ") ? `refs/tags/${picked.slice(5)}` : picked;
}

/** IDEA's "Don't ask again" for Drop Commit: persisted in localStorage, dropping
 *  then runs straight away without the confirm dialog. */
const DROP_DONT_ASK_KEY = "laji.git.drop.dontAsk";

interface Commit {
  hash: string;
  short: string;
  author: string;
  date: string;
  refs: string[];
  subject: string;
  files: Array<{ status: string; path: string }>;
  /** Local-only commit (not reachable from any remote branch) — green dot + ↑ flag. */
  unpushed?: boolean;
}

interface BranchNode {
  /** Path segment; the leaf carries the full ref name in `branch`. */
  label: string;
  /** Full ref name — set on leaves only (branch or tag). */
  branch?: string;
  /** Leaf is a tag ref (amber tag icon, no context menu). */
  tag?: boolean;
  children: BranchNode[];
  /** Indentation depth for rendering. */
  depth: number;
}

/** IDEA's tree order: prefix folders first, then plain branches, each alphabetical. */
function sortTree(nodes: BranchNode[]): BranchNode[] {
  nodes.sort((a, b) => {
    const fa = a.children.length > 0 ? 0 : 1;
    const fb = b.children.length > 0 ? 0 : 1;
    return fa - fb || a.label.localeCompare(b.label);
  });
  for (const node of nodes) {
    if (node.children.length > 0) sortTree(node.children);
  }
  return nodes;
}

function buildTree(branches: string[], depth = 0, tagNames: ReadonlySet<string> | null = null): BranchNode[] {
  const nodes: BranchNode[] = [];
  for (const name of branches) {
    const parts = name.split("/");
    let level = nodes;
    let full = "";
    for (let i = 0; i < parts.length; i += 1) {
      const part = parts[i] ?? "";
      full = full === "" ? part : `${full}/${part}`;
      let node = level.find((n) => n.label === part);
      if (node === undefined) {
        node = { label: part, children: [], depth: depth + i };
        level.push(node);
      }
      if (i === parts.length - 1) {
        node.branch = full;
        node.tag = tagNames !== null && tagNames.has(full);
      }
      level = node.children;
    }
  }
  return sortTree(nodes);
}

/** Ref chip colour family, mirroring the IDE's log: yellow HEAD, green local,
 *  purple remote, orange tag. */
type RefKind = "head" | "local" | "remote" | "tag";

interface RefChip {
  label: string;
  kind: RefKind;
}

function refKind(ref: string): RefKind {
  if (ref.startsWith("tag:")) return "tag";
  if (ref === "HEAD" || ref.startsWith("HEAD ")) return "head";
  if (ref.startsWith("origin/") || ref.startsWith("remotes/")) return "remote";
  return "local";
}

/** git's checkout refusal lists the blocked files between two fixed lines. */
export function parseOverwriteFiles(err: string): string[] {
  const lines = err.split(/\r?\n/);
  const start = lines.findIndex((l) => /would be overwritten by checkout/i.test(l));
  if (start < 0) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (/please commit|aborting/i.test(line)) break;
    const trimmed = line.trim();
    if (trimmed !== "") out.push(trimmed);
  }
  return out;
}

/** `%D` prints `HEAD -> main, origin/main, tag: 6.0.167` — one short chip per ref,
 *  each coloured by kind and kept in its own column (never inside the subject). */
function refChips(refs: string[]): RefChip[] {
  const out: RefChip[] = [];
  for (const ref of refs) {
    const arrow = ref.match(/^HEAD -> (.+)$/);
    if (arrow !== null) {
      out.push({ label: "HEAD", kind: "head" });
      const rest = arrow[1] ?? "";
      if (rest !== "") out.push({ label: rest, kind: refKind(rest) });
      continue;
    }
    out.push({ label: ref.replace(/^tag:\s*/, ""), kind: refKind(ref) });
  }
  return out;
}

/** The refs track is a narrow grid column, so a long ref list is collapsed into a
 *  `+N` chip (IDEA does the same); the full list rides on the chip's hover card. */
const REFS_INLINE_MAX = 3;
/** Character budget for the inline chips, so three long branch names still collapse. */
const REFS_INLINE_CHARS = 26;

function collapseRefChips(chips: RefChip[]): { inline: RefChip[]; hidden: number } {
  if (chips.length <= 1) return { inline: chips, hidden: 0 };
  const inline: RefChip[] = [];
  let used = 0;
  for (const chip of chips) {
    if (inline.length >= REFS_INLINE_MAX) break;
    const cost = chip.label.length + (inline.length > 0 ? 1 : 0);
    if (inline.length > 0 && used + cost > REFS_INLINE_CHARS) break;
    inline.push(chip);
    used += cost;
  }
  return { inline, hidden: chips.length - inline.length };
}

/** Folded commits listed in the squash hover card before it is cut short. */
const SQUASH_POP_MAX = 8;

/** `Today 13:53` / `Yesterday 09:12` / `2026/9/23 18:18`, as in the IDE log. */
function dateLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, "0");
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (d.toDateString() === today.toDateString()) return `Today ${clock}`;
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday ${clock}`;
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${clock}`;
}

export function GitLogTab({ workspaceKey, onError, onNotify }: Props) {
  const t = useT();
  const [loading, setLoading] = useState(true);
  const [notRepo, setNotRepo] = useState(false);
  const [branch, setBranch] = useState<string | null>(null);
  /** Tags pointing at HEAD (detached checkout) — the top tree row names the tag. */
  const [headTags, setHeadTags] = useState<string[]>([]);
  const [local, setLocal] = useState<string[]>([]);
  const [remote, setRemote] = useState<string[]>([]);
  const [tags, setTags] = useState<string[]>([]);
  const [ahead, setAhead] = useState<Record<string, number>>({});
  const [commits, setCommits] = useState<Commit[]>([]);
  /** History is paged: each scroll to the bottom appends the next `LOG_PAGE` commits. */
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  /** Refresh indicator in the header, shown only once the read has proven slow —
   *  the common refresh lands in a few hundred ms and must not flash a badge. */
  const showSyncBadge = useDelayedFlag(loading && commits.length > 0);
  const [filter, setFilter] = useState("");
  const [activeBranch, setActiveBranch] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  /** Ctrl/Cmd-clicked rows (IDEA's multi-selection), display order. Squash needs ≥2
   *  adjacent ones — a single commit has nothing to fold into, so the menu item stays
   *  disabled until the user picks a second row. */
  const [picked, setPicked] = useState<string[]>([]);
  /** Folder nodes start collapsed (IDEA does the same for a long branch list). */
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  /** IDEA's Git log sidebar: Local / Remote / Tags are collapsible tree nodes,
   *  ALL collapsed by default (IDEA does the same). Choice persists per session
   *  via localStorage. */
  const [topOpen, setTopOpen] = useState<{ local: boolean; remote: boolean; tags: boolean }>(() => {
    try {
      const raw = window.localStorage.getItem("nd.git.topOpen");
      return { local: false, remote: false, tags: false, ...JSON.parse(raw ?? "{}") };
    } catch {
      return { local: false, remote: false, tags: false };
    }
  });
  const toggleTop = (key: "local" | "remote" | "tags") =>
    setTopOpen((open) => {
      const next = { ...open, [key]: !open[key] };
      window.localStorage.setItem("nd.git.topOpen", JSON.stringify(next));
      return next;
    });

  // Right-click actions, IDEA log parity: a commit menu (copy / cherry-pick / revert /
  // reset / new branch / new tag) and a branch menu (checkout / merge / delete).
  type LogMenu =
    | { kind: "commit"; x: number; y: number; commit: Commit }
    | { kind: "branch"; x: number; y: number; name: string; remote: boolean }
    | { kind: "tag"; x: number; y: number; name: string }
    | null;
  const [menu, setMenu] = useState<LogMenu>(null);
  // One literal per member: a member whose `kind` is itself a union ("newBranch" |
  // "newTag") defeats TS's false-branch narrowing, so the else-side of a ternary
  // stops excluding the other variants.
  type LogPrompt =
    | { kind: "newBranch"; startPoint: string; pointLabel: string }
    | { kind: "newTag"; startPoint: string; pointLabel: string }
    | { kind: "reset"; hash: string; short: string }
    | { kind: "drop"; hash: string; short: string }
    | { kind: "squash"; hashes: string[]; short: string }
    | { kind: "reword"; hash: string; short: string }
    | { kind: "undoSquash"; branch: string; head: string; short: string }
    | null;
  const [prompt, setPrompt] = useState<LogPrompt>(null);
  const [promptValue, setPromptValue] = useState("");
  const [busy, setBusy] = useState(false);
  /** Checkbox state inside the drop-confirm dialog (IDEA's "Don't ask again"). */
  const [dropDontAsk, setDropDontAsk] = useState(false);
  /** Latest filtered rows — Go to Parent/Child looks up neighbours here at click time. */
  const visibleRef = useRef<Commit[]>([]);
  /** Checkout refused because it would overwrite local changes → IDEA's three-way choice. */
  const [checkoutProblem, setCheckoutProblem] = useState<{
    branch: string;
    files: string[];
    /** Porcelain status per blocked file — the M/D chips in the dialog's tree. */
    status: Record<string, string>;
  } | null>(null);
  /** Right-click on a blocked file in the dialog: Show Diff / Rollback (IDEA parity). */
  const [problemMenu, setProblemMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  /** Rollback is destructive — confirm like the Changes tool window does. */
  const [problemRollback, setProblemRollback] = useState<string | null>(null);
  /** Checkout refused over an unmerged index → IDEA's Conflicts dialog. */
  const [conflicts, setConflicts] = useState<{ branch: string; files: UnmergedFile[] } | null>(null);
  /** Which operation left the index unmerged (merge / cherry-pick / rebase / stash
   *  pop) — the dialogs name both sides from this instead of a bare "对方". */
  const [conflictSource, setConflictSource] = useState<ConflictSourceInfo | null>(null);
  useEffect(() => {
    if (conflicts === null) {
      setConflictSource(null);
      return;
    }
    let alive = true;
    window.nerve
      .invoke("git:conflictSource", {})
      .then((s) => {
        if (alive) setConflictSource(s as ConflictSourceInfo);
      })
      .catch(() => {
        if (alive) setConflictSource(null);
      });
    return () => {
      alive = false;
    };
  }, [conflicts]);
  /** How to re-run the interrupted checkout once conflicts are all resolved —
   *  tag checkouts must re-detach (`git:checkoutTag`), branch checkouts re-run
   *  `doCheckout`; null falls back to the branch checkout. */
  const conflictRetryRef = useRef<(() => void) | null>(null);
  const checkoutSelfRef = useRef<(name: string) => Promise<void>>(async () => {});
  const checkoutTagSelfRef = useRef<(name: string) => Promise<void>>(async () => {});
  /** Ref opened in IDEA's "Compare with '<current>'" dialog; null = dialog closed. */
  const [compareRef, setCompareRef] = useState<string | null>(null);
  /** Operation holding a detached HEAD (rebase / cherry-pick …) — the tree's top
   *  row names it instead of a bare "未指向分支", like the topbar chip does. */
  const [headSource, setHeadSource] = useState<ConflictSourceInfo | null>(null);
  const resolveProblemSelfRef = useRef<(mode: "smart" | "force") => Promise<void>>(async () => {});
  /** The three-way Base/Yours/Theirs viewer opened from the Conflicts dialog. */
  const [conflictCompare, setConflictCompare] = useState<string | null>(null);
  /** Squash succeeded → IDEA's "Commits Squashed" toast with an Undo link (pre-op HEAD). */
  const [squashUndo, setSquashUndo] = useState<{ head: string } | null>(null);
  /** Latest squash mark: the log badges `result` and lists `folded` in its tooltip. */
  const [squashMark, setSquashMark] = useState<{ result: string; folded: Array<{ subject: string }>; ts?: string } | null>(
    null,
  );

  // Column widths: user-draggable dividers (tree | log | details), like the IDE's
  // splitter. Widths live in a ref and are applied directly to the DOM during the
  // drag; they survive re-renders (e.g. selecting another commit re-creates the
  // details pane) via the style prop.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const widths = useRef<{ tree: number | null; details: number | null }>({ tree: null, details: null });
  const drag = useRef<{ kind: "tree" | "details"; startX: number; startW: number } | null>(null);

  const startDrag = useCallback((kind: "tree" | "details") => (e: React.PointerEvent) => {
    const sel = kind === "tree" ? ".nd-log-tree" : ".nd-log-details";
    const el = rootRef.current?.querySelector<HTMLElement>(sel);
    if (el === null || el === undefined) return;
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { kind, startX: e.clientX, startW: el.getBoundingClientRect().width };
  }, []);

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = drag.current;
      if (d === null) return;
      const total = rootRef.current?.clientWidth ?? 1;
      const delta = e.clientX - d.startX;
      const [min, max] = d.kind === "tree" ? [96, Math.round(total * 0.75)] : [120, Math.round(total * 0.78)];
      const w = d.kind === "tree" ? d.startW + delta : d.startW - delta;
      const clamped = Math.max(min, Math.min(w, max));
      widths.current[d.kind] = clamped;
      const sel = d.kind === "tree" ? ".nd-log-tree" : ".nd-log-details";
      const el = rootRef.current?.querySelector<HTMLElement>(sel);
      if (el !== null && el !== undefined) el.style.width = `${clamped}px`;
    };
    const onUp = () => {
      drag.current = null;
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, []);

  const load = useCallback(async (picked: string | null) => {
    setLoading(true);
    try {
      // Fire all three probes at once — the squash mark and the operation name are
      // independent of the log page, and each git round-trip costs ~1 s of
      // process-spawn overhead, so they must not queue behind each other.
      const ref = revOf(picked);
      const viewP = window.nerve.invoke("git:log", ref === undefined ? { limit: LOG_PAGE } : { limit: LOG_PAGE, ref });
      const infoP = window.nerve.invoke("git:squashUndoInfo", {}).catch(() => null);
      const sourceP = window.nerve.invoke("git:conflictSource", {}).catch(() => null);
      const view = await viewP;
      setNotRepo(!view.isRepo);
      setBranch(view.branch);
      // Detached HEAD with no tag on it: name the in-progress operation (rebase
      // etc.) so the top row matches the chip instead of "未指向分支".
      if (view.branch === null) {
        const s = (await sourceP) as ConflictSourceInfo | null;
        setHeadSource(s !== null && s.kind !== "unknown" ? s : null);
      } else {
        setHeadSource(null);
      }
      setLocal(view.localBranches);
      setRemote(view.remoteBranches);
      setTags(Array.isArray(view.tags) ? view.tags : []);
      setHeadTags(Array.isArray(view.headTags) ? view.headTags : []);
      setAhead(view.aheadCount ?? {});
      setCommits(view.commits as Commit[]);
      setHasMore(view.commits.length >= LOG_PAGE);
      // Squash badge: which commit is a squash result and what was folded into it.
      const info = (await infoP) as {
        found: boolean;
        result?: string;
        folded?: Array<{ subject: string }>;
        ts?: string;
      } | null;
      setSquashMark(
        info !== null && info.found && info.result !== undefined && info.result !== ""
          ? { result: info.result, folded: info.folded ?? [], ts: info.ts }
          : null,
      );
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onError]);

  /** Back to HEAD history after a write: the ref that was being filtered on may be
   *  gone — the operation that just ran may have deleted or renamed that branch. */
  const reloadHead = useCallback(async () => {
    setActiveBranch(null);
    await load(null);
  }, [load]);

  // Infinite scroll: when the list nears the bottom, fetch the next page with
  // --skip=<already loaded> and append it (hash-deduped in case history moved).
  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore) return;
    setLoadingMore(true);
    try {
      const ref = revOf(activeBranch);
      const view = await window.nerve.invoke(
        "git:log",
        ref === undefined ? { limit: LOG_PAGE, skip: commits.length } : { limit: LOG_PAGE, skip: commits.length, ref },
      );
      setCommits((prev) => {
        const seen = new Set(prev.map((c) => c.hash));
        return [...prev, ...(view.commits as Commit[]).filter((c) => !seen.has(c.hash))];
      });
      setHasMore(view.commits.length >= LOG_PAGE);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingMore(false);
    }
  }, [activeBranch, commits.length, hasMore, loadingMore, onError]);

  const onLogScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => {
      const el = e.currentTarget;
      if (el.scrollTop + el.clientHeight >= el.scrollHeight - 64) void loadMore();
    },
    [loadMore],
  );

  useEffect(() => {
    setActiveBranch(null);
    setSelected(null);
    setExpanded(new Set());
    void load(null);
  }, [load, workspaceKey]);

  // Picking a branch changes which history is walked, not merely which rows are
  // shown: filtering the HEAD page by its ref decorations drops the whole list
  // whenever the picked tip is not in the last LOG_PAGE commits of HEAD.
  useEffect(() => {
    void load(activeBranch);
  }, [activeBranch, load]);

  // A branch switch made from the topbar chip reloads this log too: the "^HEAD"
  // marker, the ↑n badges and the commit list all follow the checked-out ref.
  useEffect(
    () =>
      onGitChanged(() => {
        setActiveBranch(null);
        void load(null);
      }),
    [load],
  );

  /** Run one git mutation: success → toast + refresh; failure → git's own stderr.
   *  `onOk` sees the raw result — squash uses it to grab `undoHead` for the Undo toast. */
  const mutate = useCallback(
    async (op: Promise<{ ok: boolean; error?: string; undoHead?: string }>, success: string, onOk?: (res: { ok: boolean; error?: string; undoHead?: string }) => void) => {
      try {
        const res = await op;
        if (res.ok) {
          onOk?.(res);
          onNotify?.(success);
          await reloadHead();
          // The topbar branch chip listens for this: a checkout / merge / delete made
          // here must not leave a stale branch name in the header.
          notifyGitChanged();
        } else {
          onError(res.error ?? "git failed");
        }
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, onNotify, reloadHead],
  );

  /** IDEA's "Commits Squashed → Undo": hard reset back to the pre-squash HEAD. */
  const undoSquash = useCallback(() => {
    if (squashUndo === null || busy) return;
    const head = squashUndo.head;
    void mutate(window.nerve.invoke("git:undoSquash", { head }), t("git.squashUndone"), () => setSquashUndo(null));
  }, [busy, mutate, squashUndo, t]);

  // The toast auto-expires like the IDE's notification (12s) or on the next squash.
  useEffect(() => {
    if (squashUndo === null) return;
    const id = window.setTimeout(() => setSquashUndo(null), 12_000);
    return () => window.clearTimeout(id);
  }, [squashUndo]);

  const copyRevision = useCallback(
    (commit: Commit) => {
      void navigator.clipboard
        .writeText(commit.hash)
        .then(() => onNotify?.(t("git.copied")))
        .catch(() => onError(t("git.copyFailed")));
    },
    [onError, onNotify, t],
  );

  /** IDEA: any checkout flavour (branch / tag / smart / force) that hits an
   *  unmerged index does NOT auto-open the Conflicts dialog — the error balloon
   *  carries a "Resolve conflicts..." action link that opens it on demand.
   *  Returns true when handled; `retry` re-runs the original checkout after the
   *  conflict list drains. */
  const openConflictsOnUnmerged = useCallback(
    async (name: string, error: string, retry: () => void): Promise<boolean> => {
      if (!/resolve your current index|unmerged/i.test(error)) return false;
      try {
        const u = await window.nerve.invoke("git:unmergedFiles", {});
        const list = (u.files ?? []) as UnmergedFile[];
        if (list.length > 0) {
          pushNotification(error, {
            label: t("notif.resolveConflicts"),
            run: () => {
              conflictRetryRef.current = retry;
              setConflicts({ branch: name, files: list });
            },
          });
          return true;
        }
      } catch {
        /* fall through to the raw error */
      }
      return false;
    },
    [t],
  );

  /** Checkout with IDEA's Smart/Force fallback when local changes block the switch. */
  const doCheckout = useCallback(
    async (name: string) => {
      try {
        const res = await gitTask("git:checkout", t("task.checkout", { name }), { branch: name }, t("task.cancelledText"));
        if (res.ok) {
          // A remote ref resolves server-side to its short-named local branch
          // (created as a tracking branch when there was none) — say which.
          if (res.created === true && res.checkedOut !== undefined) {
            onNotify?.(t("git.checkedOutTracking", { remote: name, local: res.checkedOut }));
          } else {
            onNotify?.(t("git.checkedOut", { name: res.checkedOut ?? name }));
          }
          await reloadHead();
          // The topbar branch chip listens for this: without it the header keeps
          // showing the branch we just left (log and chip disagree).
          notifyGitChanged();
          return;
        }
        if (/would be overwritten by checkout/i.test(res.error ?? "")) {
          const files = parseOverwriteFiles(res.error ?? "");
          // The dialog's tree shows M/D chips and per-file diff/rollback, so map the
          // blocked paths to their porcelain statuses (cosmetic if it fails).
          let status: Record<string, string> = {};
          try {
            const st = await window.nerve.invoke("git:status", {});
            for (const c of st.changes ?? []) status[c.path] = c.status;
          } catch {
            /* chips fall back to "M" */
          }
          setCheckoutProblem({ branch: name, files, status });
          return;
        }
        if (await openConflictsOnUnmerged(name, res.error ?? "", () => void checkoutSelfRef.current(name))) return;
        onError(res.error ?? "git failed");
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, onNotify, openConflictsOnUnmerged, reloadHead, t],
  );
  checkoutSelfRef.current = doCheckout;

  /** IDEA's tag-menu Checkout: detached HEAD at the tag's commit. */
  const doCheckoutTag = useCallback(
    async (name: string) => {
      try {
        const res = await gitTask("git:checkoutTag", t("task.checkout", { name }), { tag: name }, t("task.cancelledText"));
        if (!res.ok) {
          // Tags hit the same unmerged-index refusal as branches (e.g. checking
          // out 5.2.15.4 while a merge is mid-conflict) — same dialog, and the
          // retry must re-detach, not doCheckout.
          if (await openConflictsOnUnmerged(name, res.error ?? "", () => void checkoutTagSelfRef.current(name))) return;
          onError(res.error ?? "git failed");
          return;
        }
        onNotify?.(t("git.checkedOutDetached", { name }));
        await reloadHead();
        // Detached HEAD moves HEAD too — the chip must drop the old branch name.
        notifyGitChanged();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, onNotify, openConflictsOnUnmerged, reloadHead, t],
  );
  checkoutTagSelfRef.current = doCheckoutTag;

  const resolveCheckoutProblem = useCallback(
    async (mode: "smart" | "force") => {
      if (checkoutProblem === null) return;
      const { branch: name } = checkoutProblem;
      setCheckoutProblem(null);
      try {
        const res =
          mode === "smart"
            ? await gitTask("git:checkoutSmart", t("task.checkout", { name }), { branch: name }, t("task.cancelledText"))
            : await gitTask("git:checkoutForce", t("task.checkout", { name }), { branch: name }, t("task.cancelledText"));
        // Smart may switch successfully yet fail to re-apply the stash — surface that.
        if (!res.ok) {
          if (await openConflictsOnUnmerged(name, res.error ?? "", () => void resolveProblemSelfRef.current(mode))) return;
          onError(res.error ?? "git failed");
          return;
        }
        // Smart may switch successfully yet fail to re-apply the stash. That is
        // a partial success, not an error: one info toast carries both facts,
        // otherwise the user reads "报错了" and then sees the branch switched.
        if (mode === "smart" && res.error !== undefined && res.error !== "") {
          onNotify?.(t("git.smartDoneStashConflict", { name, detail: res.error }));
        } else {
          onNotify?.(t(mode === "smart" ? "git.smartDone" : "git.forceDone", { name }));
        }
        await reloadHead();
        notifyGitChanged();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [checkoutProblem, onError, onNotify, openConflictsOnUnmerged, reloadHead, t],
  );
  resolveProblemSelfRef.current = resolveCheckoutProblem;

  /** IDEA's problem-dialog list: clicking a blocked file shows its worktree diff. */
  const openWorktreeDiff = useCallback(
    async (path: string) => {
      try {
        const diff = await window.nerve.invoke("git:diff", { path, mode: "worktree" });
        if (diff.binary) {
          onError(t("commit.binary"));
          return;
        }
        openGlobalRunReview(
          runReviewFromDiff({ title: path, path, original: diff.original, modified: diff.modified }),
        );
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, t],
  );

  /** Confirmed rollback of one blocked file: drop it from the dialog, and close the
   *  dialog entirely once nothing blocks the checkout anymore. */
  const rollbackProblemFile = useCallback(
    (path: string) => {
      setProblemRollback(null);
      void mutate(
        window.nerve.invoke("git:rollbackFiles", { paths: [path] }),
        t("git.rolledBack", { path }),
        () => {
          setCheckoutProblem((prev) => {
            if (prev === null) return null;
            const files = prev.files.filter((f) => f !== path);
            return files.length === 0 ? null : { ...prev, files };
          });
        },
      );
    },
    [mutate, t],
  );

  const problemMenuItems = useCallback(
    (path: string): ContextMenuItem[] => [
      { id: "diff", label: t("commit.menu.showDiff"), icon: "diff", onClick: () => void openWorktreeDiff(path) },
      {
        id: "rollback",
        label: t("commit.menu.rollback"),
        icon: "refresh",
        danger: true,
        onClick: () => setProblemRollback(path),
      },
    ],
    [openWorktreeDiff, t],
  );

  /** Drains the conflicts list; once empty, IDEA-style, the ORIGINAL checkout
   *  re-runs — the tag flow must re-detach, hence the stored retry. */
  const afterConflictChange = useCallback(
    async (branch: string, rest: UnmergedFile[]) => {
      if (rest.length === 0) {
        setConflicts(null);
        onNotify?.(t("git.conflictsResolved"));
        await reloadHead();
        notifyGitChanged();
        const retry = conflictRetryRef.current;
        conflictRetryRef.current = null;
        if (retry !== null) retry();
        else void doCheckout(branch);
        return;
      }
      setConflicts({ branch, files: rest });
    },
    [doCheckout, onNotify, reloadHead, t],
  );

  /** Accept Yours/Theirs (one or many files): stage the chosen side. */
  const resolveConflicts = useCallback(
    async (paths: string[], side: "ours" | "theirs") => {
      if (conflicts === null) return;
      let failed = "";
      for (const p of paths) {
        const res = await window.nerve.invoke("git:resolveConflict", { path: p, side });
        if (!res.ok) failed = res.error ?? "git failed";
      }
      if (failed !== "") onError(failed);
      try {
        const u = await window.nerve.invoke("git:unmergedFiles", {});
        await afterConflictChange(conflicts.branch, (u.files ?? []) as UnmergedFile[]);
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [afterConflictChange, conflicts, onError],
  );

  /** Hand-resolved in an editor: just stage the file. */
  const markConflictResolved = useCallback(
    async (path: string) => {
      if (conflicts === null) return;
      const res = await window.nerve.invoke("git:markResolved", { path });
      if (!res.ok) {
        onError(res.error ?? "git failed");
        return;
      }
      try {
        const u = await window.nerve.invoke("git:unmergedFiles", {});
        await afterConflictChange(conflicts.branch, (u.files ?? []) as UnmergedFile[]);
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [afterConflictChange, conflicts, onError],
  );

  const openConflictFile = useCallback(
    (path: string) => {
      void window.nerve
        .invoke("editor:openFile", { workspace: workspaceKey, relPath: path })
        .catch((err: unknown) => onError(err instanceof Error ? err.message : String(err)));
    },
    [onError, workspaceKey],
  );

  /** Merge view Apply: write the merged content, stage the file, refresh the list. */
  const applyConflictResolution = useCallback(
    async (p: string, content: string) => {
      if (conflicts === null) return;
      const res = await window.nerve.invoke("git:writeConflictResolution", { path: p, content });
      if (!res.ok) {
        onError(res.error ?? "git failed");
        return;
      }
      try {
        const u = await window.nerve.invoke("git:unmergedFiles", {});
        await afterConflictChange(conflicts.branch, (u.files ?? []) as UnmergedFile[]);
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [afterConflictChange, conflicts, onError],
  );

  /** Right-click "Undo Squash": offer the recorded latest squash on the current branch. */
  const offerSquashUndo = useCallback(async () => {
    try {
      const info = await window.nerve.invoke("git:squashUndoInfo", {});
      if (!info.found || info.headBefore === undefined) {
        onError(
          info.reason === "other-branch"
            ? t("git.squashUndoOtherBranch", { branch: info.branch ?? "" })
            : t("git.squashUndoNone"),
        );
        return;
      }
      setPrompt({ kind: "undoSquash", branch: info.branch ?? "", head: info.headBefore, short: info.headShort ?? "" });
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    }
  }, [onError, t]);

  const commitMenuItems = useCallback(
    (commit: Commit): ContextMenuItem[] => {
      const rows = visibleRef.current;
      const index = rows.findIndex((c) => c.hash === commit.hash);
      // Squash works on the ctrl-clicked set — but only when it is ≥2 rows that sit
      // next to each other in the log (the backend re-checks real parent links).
      const adjacent =
        picked.length > 1 &&
        (() => {
          const idx = picked.map((h) => rows.findIndex((c) => c.hash === h));
          if (idx.some((i) => i < 0)) return false;
          const sorted = [...idx].sort((a, b) => a - b);
          return sorted.every((v, i) => i === 0 || v - (sorted[i - 1] ?? v) === 1);
        })();
      const squashHashes = adjacent ? picked : null;
      return [
        {
          id: "copy",
          label: t("git.copyRevision"),
          icon: "copy",
          onClick: () => copyRevision(commit),
        },
        {
          id: "patch",
          label: t("git.createPatch"),
          onClick: () =>
            void mutate(window.nerve.invoke("git:createPatch", { hash: commit.hash }), t("git.patchDone")),
        },
        {
          id: "cherryPick",
          label: t("git.cherryPick"),
          onClick: () =>
            void mutate(
              gitTask("git:cherryPick", t("task.cherryPick", { short: commit.short }), { hash: commit.hash }, t("task.cancelledText")),
              t("git.cherryPicked", { short: commit.short }),
            ),
        },
        {
          id: "revert",
          label: t("git.revert"),
          onClick: () =>
            void mutate(
              gitTask("git:revert", t("task.revert", { short: commit.short }), { hash: commit.hash }, t("task.cancelledText")),
              t("git.reverted", { short: commit.short }),
            ),
        },
        // Only an unpushed commit may be reworded: rewriting a pushed one would
        // force-push over someone else's history, so the action is absent there.
        ...(commit.unpushed === true
          ? [
              {
                id: "reword",
                label: t("git.reword"),
                onClick: () => {
                  // Prefill with the FULL message (%B) — editing a multi-line message
                  // from its subject would drop the body on submit.
                  void window.nerve
                    .invoke("git:commitMessages", { hashes: [commit.hash] })
                    .then((messages) => setPromptValue((messages ?? [])[0] ?? commit.subject))
                    .catch(() => setPromptValue(commit.subject));
                  setPrompt({ kind: "reword", hash: commit.hash, short: commit.short });
                },
              },
            ]
          : []),
        {
          id: "reset",
          label: t("git.resetHere"),
          danger: true,
          onClick: () => setPrompt({ kind: "reset", hash: commit.hash, short: commit.short }),
        },
        {
          id: "drop",
          label: t("git.drop"),
          danger: true,
          onClick: () => {
            // "Don't ask again" checked previously: drop right away, like IDEA.
            if (localStorage.getItem(DROP_DONT_ASK_KEY) === "1") {
              void mutate(
                window.nerve.invoke("git:dropCommit", { hash: commit.hash }),
                t("git.dropDone", { short: commit.short }),
              );
              return;
            }
            setPrompt({ kind: "drop", hash: commit.hash, short: commit.short });
          },
        },
        // Show "Squash" only when it can actually run (≥2 adjacent picked rows) —
        // the user asked for hidden-instead-of-disabled.
        ...(squashHashes !== null
          ? [
              {
                id: "squash",
                label: t("git.squash"),
                onClick: () => {
                  const hashes = squashHashes;
                  // IDEA pre-fills the combined message with EVERY selected commit's full
                  // message, stacked newest-first and separated by a blank line; the user
                  // edits the stack into the final squashed message.
                  void window.nerve
                    .invoke("git:commitMessages", { hashes })
                    .then((messages) => {
                      const combined = (messages ?? []).join("\n\n");
                      setPromptValue(combined !== "" ? combined : (rows.find((c) => c.hash === hashes[0])?.subject ?? ""));
                    })
                    .catch(() => setPromptValue(rows.find((c) => c.hash === hashes[0])?.subject ?? ""));
                  setPrompt({ kind: "squash", hashes, short: commit.short });
                },
              },
            ]
          : []),
        // "Undo Squash" only when a recorded squash exists on the current branch.
        ...(squashMark !== null
          ? [
              {
                id: "undoSquash",
                label: t("git.squashUndoMenu"),
                onClick: () => void offerSquashUndo(),
              },
            ]
          : []),
        {
          id: "newBranch",
          label: t("git.newBranch"),
          onClick: () => {
            setPromptValue("");
            setPrompt({ kind: "newBranch", startPoint: commit.hash, pointLabel: commit.short });
          },
        },
        {
          id: "newTag",
          label: t("git.newTag"),
          onClick: () => {
            setPromptValue("");
            setPrompt({ kind: "newTag", startPoint: commit.hash, pointLabel: commit.short });
          },
        },
      ];
    },
    [copyRevision, mutate, offerSquashUndo, picked, squashMark, t],
  );

  const branchMenuItems = useCallback(
    (name: string, isRemote: boolean): ContextMenuItem[] => {
      const isCurrent = name === branch;
      // IDEA's remote-branch menu: Rebase '<current>' onto '<ref>' and
      // "Pull into '<current>' Using Merge/Rebase" (fetch + integrate in one go).
      const slash = name.indexOf("/");
      const remoteName = isRemote && slash > 0 ? name.slice(0, slash) : "";
      const shortName = isRemote && slash > 0 ? name.slice(slash + 1) : "";
      const noCurrent = branch === null;
      return [
        {
          id: "checkout",
          label: t("git.checkout"),
          // Remote branches check out too: IDEA creates/switches the short-named
          // local branch (tracking-branch resolution lives in the main process).
          disabled: isCurrent,
          onClick: () => void doCheckout(name),
        },
        {
          id: "newBranch",
          label: t("git.newBranch"),
          onClick: () => {
            setPromptValue("");
            setPrompt({ kind: "newBranch", startPoint: name, pointLabel: name });
          },
        },
        {
          /* IDEA: "Compare with '<current>'" — commit sets side by side, no work-tree change. */
          id: "compare",
          label: t("git.compareWith", { branch: branch ?? "HEAD" }),
          disabled: isCurrent,
          onClick: () => setCompareRef(name),
        },
        ...(isRemote
          ? [
              {
                id: "rebase",
                label: t("git.rebaseOnto", { branch: branch ?? "HEAD", ref: name }),
                disabled: noCurrent,
                onClick: () =>
                  void mutate(
                    gitTask("git:rebaseOnto", t("task.rebase", { ref: name }), { ref: name }, t("task.cancelledText")),
                    t("git.rebased", { branch: branch ?? "HEAD", ref: name }),
                  ),
              },
            ]
          : []),
        {
          id: "merge",
          label: t("git.merge", { branch: branch ?? "HEAD", name }),
          disabled: isCurrent,
          onClick: () =>
            void mutate(
              gitTask("git:merge", t("task.merge", { name }), { branch: name }, t("task.cancelledText")),
              t("git.merged", { name }),
            ),
        },
        ...(isRemote && remoteName !== "" && shortName !== ""
          ? [
              {
                id: "pullRebase",
                label: t("git.pullIntoRebase", { branch: branch ?? "HEAD", name }),
                disabled: noCurrent,
                onClick: () =>
                  void mutate(
                    gitTask(
                      "git:pullBranch",
                      t("task.pullBranch", { branch: name }),
                      { remote: remoteName, short: shortName, mode: "rebase" },
                      t("task.cancelledText"),
                    ),
                    t("git.pulledInto", { branch: branch ?? "HEAD" }),
                  ),
              },
              {
                id: "pullMerge",
                label: t("git.pullIntoMerge", { branch: branch ?? "HEAD", name }),
                disabled: noCurrent,
                onClick: () =>
                  void mutate(
                    gitTask(
                      "git:pullBranch",
                      t("task.pullBranch", { branch: name }),
                      { remote: remoteName, short: shortName, mode: "merge" },
                      t("task.cancelledText"),
                    ),
                    t("git.pulledInto", { branch: branch ?? "HEAD" }),
                  ),
              },
            ]
          : []),
        {
          id: "delete",
          label: t("git.delete"),
          danger: true,
          disabled: isCurrent || isRemote,
          onClick: () => void mutate(window.nerve.invoke("git:branchDelete", { name }), t("git.deleted", { name })),
        },
      ];
    },
    [branch, doCheckout, mutate, t],
  );

  /** IDEA's tag context menu (Checkout / Show Diff / Merge / Push / Delete) —
   *  checkout first; the rest can follow. */
  const tagMenuItems = useCallback(
    (name: string): ContextMenuItem[] => [
      {
        id: "checkout",
        label: t("git.checkout"),
        onClick: () => void doCheckoutTag(name),
      },
    ],
    [doCheckoutTag, t],
  );

  const submitPrompt = useCallback(() => {
    if (prompt === null || busy) return;
    const name = promptValue.trim();
    if (prompt.kind === "reset") {
      setBusy(true);
      void mutate(
        gitTask("git:resetMixed", t("task.reset", { short: prompt.short }), { hash: prompt.hash }, t("task.cancelledText")),
        t("git.resetDone", { short: prompt.short }),
      )
        .finally(() => {
          setBusy(false);
          setPrompt(null);
        });
      return;
    }
    if (prompt.kind === "drop") {
      if (dropDontAsk) localStorage.setItem(DROP_DONT_ASK_KEY, "1");
      setBusy(true);
      void mutate(
        gitTask("git:dropCommit", t("task.drop", { short: prompt.short }), { hash: prompt.hash }, t("task.cancelledText")),
        t("git.dropDone", { short: prompt.short }),
      )
        .finally(() => {
          setBusy(false);
          setPrompt(null);
        });
      return;
    }
    if (prompt.kind === "reword") {
      if (name === "") return;
      setBusy(true);
      void mutate(
        gitTask(
          "git:rewordCommit",
          t("task.reword", { short: prompt.short }),
          { hash: prompt.hash, message: promptValue },
          t("task.cancelledText"),
        ),
        t("git.rewordDone", { short: prompt.short }),
      ).finally(() => {
        setBusy(false);
        setPrompt(null);
      });
      return;
    }
    if (prompt.kind === "undoSquash") {
      setBusy(true);
      void mutate(
        gitTask("git:undoSquash", t("task.undoSquash"), { head: prompt.head }, t("task.cancelledText")),
        t("git.squashUndone"),
      ).finally(() => {
        setBusy(false);
        setPrompt(null);
      });
      return;
    }
    if (prompt.kind === "squash") {
      if (name === "") return;
      setBusy(true);
      void mutate(
        gitTask("git:squashCommit", t("task.squash"), { hashes: prompt.hashes, message: name }, t("task.cancelledText")),
        t("git.squashDone", { short: prompt.short }),
        (res) => {
          if (res.undoHead !== undefined && res.undoHead !== "") setSquashUndo({ head: res.undoHead });
        },
      ).finally(() => {
        setBusy(false);
        setPrompt(null);
      });
      return;
    }
    if (name === "") return;
    setBusy(true);
    const op =
      prompt.kind === "newBranch"
        ? window.nerve.invoke("git:branchCreate", { name, startPoint: prompt.startPoint })
        : window.nerve.invoke("git:tagCreate", { name, startPoint: prompt.startPoint });
    const success =
      prompt.kind === "newBranch" ? t("git.branchCreated", { name }) : t("git.tagCreated", { name });
    void mutate(op, success).finally(() => {
      setBusy(false);
      setPrompt(null);
    });
  }, [busy, dropDontAsk, mutate, prompt, promptValue, t]);

  const visible = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    let rows = commits;
    if (needle !== "") {
      rows = rows.filter(
        (c) =>
          c.subject.toLowerCase().includes(needle) ||
          c.author.toLowerCase().includes(needle) ||
          c.hash.startsWith(needle),
      );
    }
    return rows;
  }, [commits, filter]);
  visibleRef.current = visible;

  const selectedCommit = useMemo(() => commits.find((c) => c.hash === selected) ?? null, [commits, selected]);

  // Details file list as an IDEA-style folder tree grouped by content root
  // (Maven/npm module); leftover files fall under the workspace-root group.
  const [detailRoots, setDetailRoots] = useState<string[]>([]);
  const [detailCollapsed, setDetailCollapsed] = useState<Set<string>>(new Set());
  const toggleDetailDir = useCallback((path: string) => {
    setDetailCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  useEffect(() => {
    let alive = true;
    const paths = selectedCommit?.files.map((f) => f.path) ?? [];
    if (paths.length === 0) {
      setDetailRoots([]);
      return;
    }
    void detectContentRoots(paths)
      .then((roots) => {
        if (alive) setDetailRoots(roots);
      })
      .catch(() => {
        if (alive) setDetailRoots([]);
      });
    return () => {
      alive = false;
    };
  }, [selectedCommit]);
  const detailStatus = useMemo(
    () => new Map(selectedCommit !== null ? selectedCommit.files.map((f) => [f.path, f.status] as const) : []),
    [selectedCommit],
  );

  const openCommitFile = useCallback(
    async (hash: string, path: string) => {
      try {
        const diff = await window.nerve.invoke("git:diff", { path, mode: "commit", hash });
        if (diff.binary) {
          onError(t("commit.binary"));
          return;
        }
        /* 与右侧变更面板同一个审查视图，只换到弹框里。 */
        openGlobalRunReview(
          runReviewFromDiff({ title: path, path, original: diff.original, modified: diff.modified }),
        );
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, t],
  );

  const toggleFolder = useCallback((id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  // The commit is threaded in rather than read from state: the details pane only
  // renders when one is selected, and the closure would otherwise widen back to null.
  const renderDetailNodes = (nodes: FileTreeNode[], depth: number, commit: Commit): React.ReactNode[] =>
    nodes.map((node) => {
      if (node.dir) {
        const open = !detailCollapsed.has(node.path);
        const n = filesUnder(node).length;
        return (
          <Fragment key={node.path}>
            <button
              type="button"
              className="nd-log-dirrow"
              style={{ paddingLeft: 4 + depth * 13 }}
              title={node.path}
              onClick={() => toggleDetailDir(node.path)}
            >
              <Icon name="chevron" size={9} className={`nd-log-dir-chev ${open ? "open" : ""}`} />
              <Icon name="folder" size={12} className="nd-commit-folder" />
              <span className="nd-log-dirname">{node.label}</span>
              <span className="nd-log-dir-count">
                {n} {n === 1 ? "file" : "files"}
              </span>
            </button>
            {open ? renderDetailNodes(node.children, depth + 1, commit) : null}
          </Fragment>
        );
      }
      const status = detailStatus.get(node.path) ?? "";
      const st = status.charAt(0).toUpperCase();
      return (
        <button
          type="button"
          className="nd-log-file"
          key={node.path}
          title={node.path}
          style={{
            /* +19: badge aligns with the parent folder's LABEL text (32px offset
               − one 13px level), matching the push dialog tree. */
            paddingLeft: 4 + depth * 13 + 19,
          }}
          onClick={() => void openCommitFile(commit.hash, node.path)}
        >
          <span className={`nd-log-file-status st-${st}`}>{st}</span>
          <span className={`nd-log-file-path st-${st}`}>{node.label}</span>
        </button>
      );
    });

  if (notRepo) return <div className="nd-panel-empty">{t("scm.notRepo")}</div>;

  const renderNodes = (nodes: BranchNode[], prefix: string, isRemote = false): React.ReactNode[] =>
    nodes.flatMap((node) => {
      const id = `${prefix}/${node.label}`;
      const isFolder = node.branch === undefined;
      const isTag = node.tag === true;
      const isCurrent = !isFolder && !isTag && node.branch === branch;
      const aheadN = !isFolder && !isTag ? (ahead[node.branch ?? ""] ?? 0) : 0;
      const active = isTag ? activeBranch === `tag: ${node.branch}` : activeBranch === node.branch;
      const isCollapsed = !expanded.has(id);
      const row = (
        <button
          type="button"
          key={id}
          className={`nd-log-branch ${isCurrent ? "current" : ""} ${active ? "active" : ""}`}
          style={{ paddingLeft: 6 + node.depth * 13 }}
          onClick={() => {
            if (isFolder) {
              toggleFolder(id);
              return;
            }
            const name = isTag ? `tag: ${node.branch ?? ""}` : (node.branch ?? "");
            setActiveBranch(activeBranch === name ? null : name);
          }}
          onContextMenu={
            isFolder
              ? undefined
              : (e) => {
                  e.preventDefault();
                  if (isTag) {
                    setMenu({ kind: "tag", x: e.clientX, y: e.clientY, name: node.branch ?? "" });
                  } else {
                    setMenu({ kind: "branch", x: e.clientX, y: e.clientY, name: node.branch ?? "", remote: isRemote });
                  }
                }
          }
        >
          {isFolder ? (
            <>
              <span className={`nd-log-folder-chev ${isCollapsed ? "" : "open"}`}>
                <Icon name="chevron" size={9} />
              </span>
              <Icon name="vcsFolder" size={13} className="nd-log-ic-folder" />
            </>
          ) : isTag ? (
            <Icon name="vcsTag" size={13} className="nd-log-ic-tag" />
          ) : (
            <Icon name="vcsBranch" size={12} className="nd-log-ic-branch" />
          )}
          <span className="nd-log-branch-name">{node.label}</span>
          {isCurrent ? <span className="nd-log-branch-badge">HEAD</span> : null}
          {aheadN > 0 ? (
            <span className="nd-log-ahead" title={`${aheadN} ahead`}>
              ↑{aheadN}
            </span>
          ) : null}
        </button>
      );
      if (isFolder && !isCollapsed) return [row, ...renderNodes(node.children, id, isRemote)];
      return [row];
    });

  // IDEA's unified trees: only PATH-LIKE tags (release/4.0) nest into Local —
  // plain version tags (4.3.0) stay under the Tags node, otherwise dozens of
  // them drown the Remote section below the fold in the tree pane.
  const tagsOnly = tags.filter((tg) => !local.includes(tg) && tg.includes("/"));
  const tagSet = new Set(tags);
  const localTree = buildTree([...local, ...tagsOnly], 1, tagSet);
  const remoteTree = buildTree(remote, 1);
  const tagTree = buildTree(tags, 1, tagSet);

  // Tree top row, in order: branch name > tag on HEAD (detached checkout) >
  // in-progress operation (rebase etc., detached) > bare detached label.
  const headOpLabel = ((): string | null => {
    if (branch !== null || headSource === null || headSource.branch === null) return null;
    switch (headSource.kind) {
      case "rebase":
        return t("git.opRebase", { name: headSource.branch });
      case "merge":
        return t("git.opMerge", { name: headSource.branch });
      case "cherry-pick":
        return t("git.opCherryPick", { name: headSource.branch });
      case "revert":
        return t("git.opRevert", { name: headSource.branch });
      default:
        return null;
    }
  })();

  // Dialog title for the active prompt. A switch (not a nested ternary) so each
  // variant's fields are narrowed to that single member.
  const promptTitle = ((): string => {
    if (prompt === null) return "";
    switch (prompt.kind) {
      case "newBranch":
        return t("git.newBranchTitle", { point: prompt.pointLabel });
      case "newTag":
        return t("git.newTagTitle", { point: prompt.pointLabel });
      case "reset":
        return t("git.resetTitle", { short: prompt.short });
      case "drop":
        return t("git.dropTitle", { short: prompt.short });
      case "squash":
        return prompt.hashes.length > 1
          ? t("git.squashTitleMulti", { count: prompt.hashes.length })
          : t("git.squashTitle", { short: prompt.short });
      case "reword":
        return t("git.rewordTitle", { short: prompt.short });
      case "undoSquash":
        return t("git.squashUndoAskTitle", { branch: prompt.branch });
    }
  })();

  /** Pane/column headers for the conflict dialogs — ours is git's current branch
   *  (falls back to the interrupted checkout's target), theirs carries the real
   *  origin (merged branch / picked commit / stashed local edits). */
  const conflictLabels = conflictPaneLabels(t, conflictSource?.branch ?? conflicts?.branch ?? branch, conflictSource);

  return (
    <div className="nd-log" ref={rootRef}>
      <aside className="nd-log-tree" style={widths.current.tree !== null ? { width: widths.current.tree } : undefined}>
        {/* IDEA parity: one flat list of tree nodes — HEAD (Current Branch), then
            Local / Remote / Tags, all collapsible and collapsed by default. */}
        {/* Detached HEAD (tag checkout): IDEA names the tag in the tree instead of
            a bare "no branch" — headTags[0] is the tag HEAD sits on. */}
        {!notRepo ? (
          <button
            type="button"
            className={`nd-log-branch ${activeBranch === null ? "active" : ""}`}
            style={{ paddingLeft: 6 }}
            onClick={() => setActiveBranch(null)}
          >
            {branch === null && headTags.length > 0 ? (
              <Icon name="vcsTag" size={13} className="nd-log-ic-tag" />
            ) : (
              <Icon name="vcsBranch" size={12} className="nd-log-ic-branch" />
            )}
            <span className="nd-log-branch-name">{branch ?? headTags[0] ?? headOpLabel ?? t("log.headDetached")}</span>
          </button>
        ) : null}
        {local.length > 0 ? (
          <>
            <button type="button" className="nd-log-branch" style={{ paddingLeft: 6 }} onClick={() => toggleTop("local")}>
              <span className={`nd-log-folder-chev ${topOpen.local ? "open" : ""}`}>
                <Icon name="chevron" size={9} />
              </span>
              <span className="nd-log-branch-name">{t("log.local")}</span>
            </button>
            {topOpen.local ? renderNodes(localTree, "L") : null}
          </>
        ) : null}
        {remote.length > 0 ? (
          <>
            <button type="button" className="nd-log-branch" style={{ paddingLeft: 6 }} onClick={() => toggleTop("remote")}>
              <span className={`nd-log-folder-chev ${topOpen.remote ? "open" : ""}`}>
                <Icon name="chevron" size={9} />
              </span>
              <span className="nd-log-branch-name">{t("log.remote")}</span>
            </button>
            {topOpen.remote ? renderNodes(remoteTree, "R", true) : null}
          </>
        ) : null}
        {tags.length > 0 ? (
          <>
            <button type="button" className="nd-log-branch" style={{ paddingLeft: 6 }} onClick={() => toggleTop("tags")}>
              <span className={`nd-log-folder-chev ${topOpen.tags ? "open" : ""}`}>
                <Icon name="chevron" size={9} />
              </span>
              <span className="nd-log-branch-name">{t("log.tags")}</span>
            </button>
            {topOpen.tags ? renderNodes(tagTree, "T") : null}
          </>
        ) : null}
      </aside>

      <div className="nd-log-divider" role="separator" aria-orientation="vertical" onPointerDown={startDrag("tree")} />

      <div className={`nd-log-center ${selectedCommit !== null ? "with-details" : ""}`}>
        <div className="nd-log-toolbar">
          <span className="nd-log-search">
            <Icon name="search" size={11} />
            <input
              className="nd-log-filter"
              value={filter}
              spellCheck={false}
              placeholder={t("log.searchHint")}
              onChange={(e) => setFilter(e.target.value)}
            />
          </span>
          {activeBranch !== null ? (
            <button type="button" className="nd-log-chip" onClick={() => setActiveBranch(null)}>
              {t("log.branchFilter")}: <b>{activeBranch}</b>
              <span className="nd-log-chip-x">×</span>
            </button>
          ) : null}
          {picked.length > 1 ? (
            <button
              type="button"
              className="nd-log-chip"
              title={t("git.squashNeedMulti")}
              onClick={() => setPicked([])}
            >
              {t("git.pickedCount", { count: picked.length })}
              <span className="nd-log-chip-x">×</span>
            </button>
          ) : null}
          <span className="spacer" />
          {/* 第二档：只属于这个工具窗的刷新，就地贴在头行，不进右下胶囊。
              延迟 250ms 才出现：几百毫秒内完成的刷新不该闪一下徽章。 */}
          {showSyncBadge ? (
            <span className="nd-log-sync" role="status">
              <span className="nd-log-sync-ring" aria-hidden />
              <span>{t("git.refreshing")}</span>
              <span className="nd-log-sync-track">
                <span className="nd-log-sync-fill" />
              </span>
            </span>
          ) : null}
          <button className="icon-btn" title={t("scm.refresh")} onClick={() => void load(activeBranch)}>
            <Icon name="refresh" size={12} />
          </button>
        </div>

        <div className="nd-log-body" onScroll={onLogScroll}>
          {/* No body placeholder and no progress line: the first page lands in well
              under a second, and anything drawn here would be replaced by the rows —
              the swap, not the wait, is what read as a reload. */}
          {!loading && visible.length === 0 ? <div className="nd-panel-empty">{t("log.empty")}</div> : null}
          {visible.map((commit) => (
            <button
              type="button"
              key={commit.hash}
              className={`nd-log-commit ${selected === commit.hash ? "selected" : ""} ${
                picked.length > 1 && picked.includes(commit.hash) ? "picked" : ""
              }`}
              onClick={(e) => {
                setSelected(commit.hash);
                if (e.ctrlKey || e.metaKey) {
                  setPicked((prev) =>
                    prev.includes(commit.hash)
                      ? prev.filter((h) => h !== commit.hash)
                      : [...prev, commit.hash],
                  );
                } else {
                  setPicked([commit.hash]);
                }
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                setSelected(commit.hash);
                if (!picked.includes(commit.hash)) setPicked([commit.hash]);
                setMenu({ kind: "commit", x: e.clientX, y: e.clientY, commit });
              }}
              onDoubleClick={() => {
                const first = commit.files[0];
                if (first !== undefined) void openCommitFile(commit.hash, first.path);
              }}
            >
              <span className={`nd-log-dot ${commit.unpushed ? "unpushed" : ""}`} />
              {/* Subject track: the only elastic cell — text truncates first, the
                  badges are `flex: none` and always stay visible. */}
              <span className="nd-log-subject">
                <span className="nd-log-subject-text" title={commit.subject}>
                  {commit.subject}
                </span>
                {commit.unpushed === true ? (
                  <span className="nd-log-new" title={t("log.unpushed")}>
                    new
                  </span>
                ) : null}
                {squashMark !== null && commit.hash === squashMark.result ? (
                  <span className="nd-log-squashwrap">
                    <span className="nd-log-squash">{t("git.squashMarkBadge")}</span>
                    <span className="nd-log-pop nd-log-pop--squash">
                      <span className="nd-log-pop-head">{t("git.squashPopHead")}</span>
                      {squashMark.folded.length > 0 ? (
                        squashMark.folded.slice(0, SQUASH_POP_MAX).map((fold, index) => (
                          <span className="nd-log-pop-item" key={`sf:${index}:${fold.subject}`}>
                            <i className="nd-log-pop-ic nd-log-pop-ic--commit" />
                            <span className="nd-log-pop-label">{fold.subject}</span>
                          </span>
                        ))
                      ) : (
                        <span className="nd-log-pop-item">
                          <span className="nd-log-pop-warn">{t("git.squashPopUnknown")}</span>
                        </span>
                      )}
                      {squashMark.folded.length > SQUASH_POP_MAX ? (
                        <span className="nd-log-pop-item">
                          <span className="nd-log-pop-more">
                            {t("git.squashPopMore", { count: squashMark.folded.length - SQUASH_POP_MAX })}
                          </span>
                        </span>
                      ) : null}
                      {squashMark.ts !== undefined ? (
                        <span className="nd-log-pop-ts">{dateLabel(squashMark.ts)}</span>
                      ) : null}
                    </span>
                  </span>
                ) : null}
              </span>
              {(() => {
                const chips = refChips(commit.refs);
                const { inline, hidden } = collapseRefChips(chips);
                return (
                  <span className="nd-log-refs">
                    {inline.map((chip, index) => (
                      <span
                        className={`nd-log-ref nd-log-ref--${chip.kind}`}
                        key={`${chip.kind}:${chip.label}:${index}`}
                        title={chip.label}
                      >
                        {chip.label}
                      </span>
                    ))}
                    {hidden > 0 ? (
                      <span className="nd-log-refmore">
                        <span className="nd-log-ref nd-log-ref--more">+{hidden}</span>
                        <span className="nd-log-pop nd-log-pop--refs">
                          {chips.map((chip, index) => (
                            <span className="nd-log-pop-item" key={`rf:${chip.kind}:${chip.label}:${index}`}>
                              <i className={`nd-log-pop-ic nd-log-pop-ic--${chip.kind}`} />
                              <span className="nd-log-pop-label">{chip.label}</span>
                            </span>
                          ))}
                        </span>
                      </span>
                    ) : null}
                  </span>
                );
              })()}
              <span className="nd-log-author" title={commit.author}>
                {commit.author}
              </span>
              <span className="nd-log-date">{dateLabel(commit.date)}</span>
            </button>
          ))}
          {loadingMore ? <div className="nd-log-loading">{t("log.loadingMore")}</div> : null}
        </div>
      </div>

      {selectedCommit !== null ? (
        <>
          <div
            className="nd-log-divider"
            role="separator"
            aria-orientation="vertical"
            onPointerDown={startDrag("details")}
          />
          <aside
            className="nd-log-details"
            style={widths.current.details !== null ? { width: widths.current.details } : undefined}
          >
          <div className="nd-log-details-head">
            {selectedCommit.files.length} {selectedCommit.files.length === 1 ? "file" : "files"}
          </div>
          <div className="nd-log-details-files">
            {selectedCommit === null
              ? null
              : groupFilesByRoots(
                  selectedCommit.files.map((f) => f.path),
                  detailRoots,
                  workspaceBaseName(workspaceKey),
                ).map((g) => {
                  const open = !detailCollapsed.has(g.key);
                  const relFiles = g.root === "" ? g.files : g.files.map((p) => p.slice(g.root.length + 1));
                  return (
                    <Fragment key={g.key}>
                      <button
                        type="button"
                        className="nd-log-dirrow nd-log-root"
                        title={g.hint === "" ? g.name : g.hint}
                        onClick={() => toggleDetailDir(g.key)}
                      >
                        <Icon name="chevron" size={9} className={`nd-log-dir-chev ${open ? "open" : ""}`} />
                        <Icon name="folder" size={12} className="nd-commit-folder" />
                        <span className="nd-log-dirname">{g.name}</span>
                        {g.hint !== "" ? <span className="nd-log-root-hint">{g.hint}</span> : null}
                        <span className="nd-log-dir-count">
                          {g.files.length} {g.files.length === 1 ? "file" : "files"}
                        </span>
                      </button>
                      {open
                        ? renderDetailNodes(
                            remapTreePaths(buildFileTree(relFiles, true), g.root),
                            1,
                            selectedCommit,
                          )
                        : null}
                    </Fragment>
                  );
                })}
          </div>
          <div className="nd-log-details-meta">
            <div className="nd-log-details-msg">{selectedCommit.subject}</div>
            <div className="nd-log-details-who">
              {selectedCommit.short} · {selectedCommit.author}
            </div>
            <div className="nd-log-details-when">{dateLabel(selectedCommit.date)}</div>
          </div>
        </aside>
        </>
      ) : null}

      {menu !== null ? (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          items={
            menu.kind === "commit"
              ? commitMenuItems(menu.commit)
              : menu.kind === "tag"
                ? tagMenuItems(menu.name)
                : branchMenuItems(menu.name, menu.remote)
          }
          onClose={() => setMenu(null)}
        />
      ) : null}

      {prompt !== null ? (
        <div className="nd-overlay nd-overlay-center" onMouseDown={() => setPrompt(null)}>
          <div
            className="nd-dialog nd-git-prompt-dialog"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-mcp-dialog-head">
              <h2>
                {prompt.kind === "drop" ? <Icon name="warning" size={15} className="nd-git-drop-warn" /> : null}
                {promptTitle}
              </h2>
            </header>
            {prompt.kind === "drop" ? (
              <>
                <p className="nd-git-drop-question">{t("git.dropQuestion")}</p>
                <label className="nd-git-drop-dontask">
                  <input
                    type="checkbox"
                    checked={dropDontAsk}
                    onChange={(e) => setDropDontAsk(e.target.checked)}
                  />
                  {t("git.dropDontAsk")}
                </label>
              </>
            ) : prompt.kind === "undoSquash" ? (
              <p className="nd-git-prompt-note">{t("git.squashUndoAsk", { short: prompt.short })}</p>
            ) : prompt.kind === "reset" ? (
              <p className="nd-git-prompt-note">{t("git.resetNote")}</p>
            ) : prompt.kind === "squash" || prompt.kind === "reword" ? (
              /* Multiline: the squash prefill stacks every selected commit's message and
                 reword edits a full %B body, so a single-line input would truncate.
                 Ctrl+Enter submits. */
              <textarea
                className="nd-git-prompt-textarea"
                autoFocus
                rows={6}
                value={promptValue}
                placeholder={t(prompt.kind === "reword" ? "git.rewordPlaceholder" : "git.squashMessagePlaceholder")}
                spellCheck={false}
                onChange={(e) => setPromptValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submitPrompt();
                  if (e.key === "Escape") setPrompt(null);
                }}
              />
            ) : (
              <>
                <input
                  className="nd-git-prompt-input"
                  autoFocus
                  value={promptValue}
                  placeholder={t("git.namePlaceholder")}
                  spellCheck={false}
                  onChange={(e) => setPromptValue(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") submitPrompt();
                    if (e.key === "Escape") setPrompt(null);
                  }}
                />
              </>
            )}
            <footer className="nd-git-prompt-actions">
              <button type="button" className="nd-commit-submit nd-commit-submit--secondary" onClick={() => setPrompt(null)}>
                {t("git.cancel")}
              </button>
              <button
                type="button"
                className="nd-commit-submit nd-commit-submit--primary"
                disabled={
                  busy ||
                  (prompt.kind !== "reset" && prompt.kind !== "drop" && prompt.kind !== "undoSquash" && promptValue.trim() === "")
                }
                onClick={() => void submitPrompt()}
              >
                {t("git.ok")}
              </button>
            </footer>
          </div>
        </div>
      ) : null}
      {checkoutProblem !== null ? (
        <div className="nd-overlay nd-overlay-center" onMouseDown={() => setCheckoutProblem(null)}>
          <div
            className="nd-dialog nd-git-prompt-dialog nd-git-problem-dialog"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-mcp-dialog-head">
              <h2>{t("git.checkoutProblem")}</h2>
            </header>
            <p className="nd-git-prompt-note">{t("git.checkoutProblemNote")}</p>
            <CheckoutProblemFiles
              files={checkoutProblem.files}
              status={checkoutProblem.status}
              onOpenDiff={(p) => void openWorktreeDiff(p)}
              onMenu={(p, x, y) => setProblemMenu({ x, y, path: p })}
            />
            <footer className="nd-git-prompt-actions">
              <button
                type="button"
                className="nd-commit-submit nd-commit-submit--secondary"
                onClick={() => setCheckoutProblem(null)}
              >
                {t("git.dontCheckout")}
              </button>
              <button
                type="button"
                className="nd-commit-submit danger"
                title={t("git.forceCheckoutWarn")}
                onClick={() => void resolveCheckoutProblem("force")}
              >
                {t("git.forceCheckout")}
              </button>
              <button
                type="button"
                className="nd-commit-submit"
                onClick={() => void resolveCheckoutProblem("smart")}
              >
                {t("git.smartCheckout")}
              </button>
            </footer>
          </div>
        </div>
      ) : null}
      {problemMenu !== null ? (
        <ContextMenu
          x={problemMenu.x}
          y={problemMenu.y}
          items={problemMenuItems(problemMenu.path)}
          onClose={() => setProblemMenu(null)}
        />
      ) : null}
      {problemRollback !== null ? (
        <div className="nd-overlay nd-overlay-center" onMouseDown={() => setProblemRollback(null)}>
          <div
            className="nd-dialog nd-git-prompt-dialog"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-mcp-dialog-head">
              <h2>{t("commit.menu.rollbackShort")}</h2>
            </header>
            <p className="nd-git-prompt-note">{t("commit.menu.rollbackConfirm", { path: problemRollback })}</p>
            <footer className="nd-git-prompt-actions">
              <button type="button" className="nd-commit-submit nd-commit-submit--secondary" onClick={() => setProblemRollback(null)}>
                {t("git.cancel")}
              </button>
              <button type="button" className="nd-commit-submit danger" onClick={() => rollbackProblemFile(problemRollback)}>
                {t("commit.menu.rollbackShort")}
              </button>
            </footer>
          </div>
        </div>
      ) : null}
      {conflicts !== null ? (
        <ConflictsDialog
          files={conflicts.files}
          yoursLabel={conflictLabels.yours}
          theirsLabel={conflictLabels.theirs}
          sourceNote={conflictLabels.note}
          onResolve={(paths, side) => void resolveConflicts(paths, side)}
          onMarkResolved={(p) => void markConflictResolved(p)}
          onOpenFile={openConflictFile}
          onCompare={(p) => setConflictCompare(p)}
          onClose={() => {
            conflictRetryRef.current = null;
            setConflicts(null);
          }}
        />
      ) : null}
      {compareRef !== null ? <CompareRefsDialog target={compareRef} onClose={() => setCompareRef(null)} /> : null}
      {conflictCompare !== null ? (
        <ConflictCompareDialog
          path={conflictCompare}
          yoursLabel={conflictLabels.yours}
          theirsLabel={conflictLabels.theirs}
          fetchVersions={(p) => window.nerve.invoke("git:conflictVersions", { path: p }) as Promise<ConflictVersions>}
          onAccept={(p, side) => {
            setConflictCompare(null);
            void resolveConflicts([p], side);
          }}
          onApply={(p, content) => {
            setConflictCompare(null);
            void applyConflictResolution(p, content);
          }}
          onClose={() => setConflictCompare(null)}
        />
      ) : null}
      {squashUndo !== null ? (
        <div className="nd-squash-toast" role="status">
          <span className="nd-squash-toast-title">{t("git.squashUndoTitle")}</span>
          <button type="button" className="nd-squash-toast-undo" onClick={undoSquash}>
            {t("git.squashUndoLink")}
          </button>
          <button
            type="button"
            className="nd-squash-toast-close"
            aria-label={t("git.cancel")}
            onClick={() => setSquashUndo(null)}
          >
            ×
          </button>
        </div>
      ) : null}
    </div>
  );
}
