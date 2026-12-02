// Topbar branch widget, IDEA-style: the current-branch chip opens a picker with
// a search box, the Update Project / Commit / Push action rows, a New Branch row
// and Local/Remote sections grouped by folder (release/, feature/…).
// Checkout goes through the same Smart/Force fallback as the Git log's branch menu,
// so a blocked switch offers stash-and-restore instead of a dead error.

import { Fragment, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@nerve-ext/webview/components/Icon";

import { useT } from "../i18n";
import { pushNotification } from "../notify";
import type { GitLogView } from "../../shared/desktop-messages";
import { gitTask, type GitTaskController } from "../git-tasks";
import { notifyGitChanged, onGitChanged } from "../git-events";
import { parseOverwriteFiles } from "./GitLogTab";
import { buildFileTree, type FileTreeNode } from "../git-file-tree";
import { detectContentRoots, groupFilesByRoots, remapTreePaths, workspaceBaseName } from "../git-content-roots";
import { conflictPaneLabels, type ConflictSourceInfo } from "../conflict-origin";
import { openGlobalRunReview, runReviewFromDiff } from "./runReviewDialogBus";
import { ContextMenu } from "./ContextMenu";
import type { ContextMenuItem } from "./ContextMenu";
import { CheckoutProblemFiles } from "./CheckoutProblemFiles";
import { ConflictsDialog, type UnmergedFile } from "./ConflictsDialog";
import { CompareRefsDialog } from "./CompareRefsDialog";
import { ConflictCompareDialog, type ConflictVersions } from "./ConflictCompareDialog";

interface Props {
  /** Repo the widget reports on — switching workspaces must re-read the branch. */
  workspaceKey: string;
  onNotify(message: string): void;
  onError(message: string): void;
  /** "Commit…" action row → open the bottom drawer's Commit tool window. */
  onOpenCommit?(): void;
}

/** A folder group of branch names: `release/a`, `release/b` → folder "release". */
interface BranchGroup {
  folder: string | null;
  items: Array<{ full: string; short: string }>;
}

/** Remote branches arrive as `origin/<branch>`; the popup shows the part after this. */
const ORIGIN_PREFIX = "origin/";

/** In-progress git operation label for the chip — fixed English (IDEA-style),
 *  never translated: the word is git jargon next to an English branch name. */
function operationLabelEn(kind: "rebase" | "merge" | "cherry-pick" | "revert", name: string): string {
  switch (kind) {
    case "rebase":
      return `Rebasing ${name}`;
    case "merge":
      return `Merging ${name}`;
    case "cherry-pick":
      return `Cherry-picking ${name}`;
    case "revert":
      return `Reverting ${name}`;
  }
}

/** Group branch names by the segment before the first `/`; loose names last. */
function groupBranches(names: string[]): BranchGroup[] {
  const folders = new Map<string, Array<{ full: string; short: string }>>();
  const loose: Array<{ full: string; short: string }> = [];
  for (const full of names) {
    const i = full.indexOf("/");
    if (i > 0 && i < full.length - 1) {
      const folder = full.slice(0, i);
      if (!folders.has(folder)) folders.set(folder, []);
      folders.get(folder)!.push({ full, short: full.slice(i + 1) });
    } else {
      loose.push({ full, short: full });
    }
  }
  const groups: BranchGroup[] = [...folders.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([folder, items]) => ({ folder, items }));
  if (loose.length > 0) groups.push({ folder: null, items: loose });
  return groups;
}

/** Wire shape of `git:pushPreview` — the dialog only needs these fields. */
interface PushCommit {
  hash: string;
  subject: string;
  /** Full message body — IDEA's Push dialog middle pane. */
  body: string;
  files: Array<{ status: string; path: string }>;
}

interface PushPreview {
  branch: string | null;
  hasUpstream: boolean;
  commits: PushCommit[];
}

export function BranchSwitcher({ workspaceKey, onNotify, onError, onOpenCommit }: Props) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [branch, setBranch] = useState<string | null>(null);
  /** False until the first chip read lands. `branch === null` before that means
   *  "not read yet", and printing "无分支" there would flip to a real name a moment
   *  later — the two-step swap is what made the chip feel broken on a cold start. */
  const [chipLoaded, setChipLoaded] = useState(false);
  /** In-progress rebase/merge/cherry-pick/revert — the chip names the operation
   *  (IDEA: "Rebasing bugfix/6.0-…") instead of falling back to "no branch". */
  const [operation, setOperation] = useState<NonNullable<GitLogView["operation"]> | null>(null);
  /** Tags pointing at HEAD — on a detached checkout the chip names the tag (IDEA). */
  const [headTags, setHeadTags] = useState<string[]>([]);
  const [local, setLocal] = useState<string[]>([]);
  const [remote, setRemote] = useState<string[]>([]);
  /** Tag names (short) — the picker's Tags section, IDEA's Git log has the same. */
  const [tags, setTags] = useState<string[]>([]);
  const [ahead, setAhead] = useState<Record<string, number>>({});
  const [query, setQuery] = useState("");
  const [newName, setNewName] = useState("");
  const [newOpen, setNewOpen] = useState(false);
  /** When creating from a specific branch (context menu), its name; null = from HEAD. */
  const [createStart, setCreateStart] = useState<string | null>(null);
  /** Per-branch context menu (IDEA: right-click a branch or click its ›). */
  const [branchMenu, setBranchMenu] = useState<{ full: string; remote: boolean; x: number; y: number } | null>(null);
  /** Per-tag context menu (same idea: click/right-click a tag opens 检出, no direct action). */
  const [tagMenu, setTagMenu] = useState<{ name: string; x: number; y: number } | null>(null);
  /** Ref opened in IDEA's "Compare with '<current>'" dialog; null = dialog closed. */
  const [compareRef, setCompareRef] = useState<string | null>(null);
  /** Diverged on pull → IDEA's "Update Project" Merge/Rebase choice dialog. */
  const [pullAsk, setPullAsk] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 用户点开/收起过的节点；未记录的走 fallback（默认只展开本地 › 当前分支所在文件夹）。 */
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const [problem, setProblem] = useState<{ branch: string; files: string[]; status: Record<string, string> } | null>(
    null,
  );
  /** Right-click on a blocked file in the problem dialog: Show Diff / Rollback. */
  const [problemMenu, setProblemMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  /** Rollback is destructive — confirm before discarding a blocked file's changes. */
  const [problemRollback, setProblemRollback] = useState<string | null>(null);
  /** Checkout refused over an unmerged index → IDEA's Conflicts dialog. */
  const [conflicts, setConflicts] = useState<{ branch: string; files: UnmergedFile[] } | null>(null);
  /** Which operation left the index unmerged — merge vs cherry-pick vs a stash pop
   *  (Smart Checkout) are NOT interchangeable: a stash pop conflict carries your own
   *  uncommitted edits from the branch you left, so the panes must say so. */
  const [conflictSource, setConflictSource] = useState<ConflictSourceInfo | null>(null);
  /** Read the in-progress operation once per conflicts round (it cannot change while
   *  the list is open) so the dialogs can name both sides of the conflict. */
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
  /** Re-runs the interrupted checkout (smart/force incl.) after conflicts drain. */
  const conflictRetryRef = useRef<(() => void) | null>(null);
  const checkoutSelfRef = useRef<(name: string) => Promise<void>>(async () => {});
  const checkoutTagSelfRef = useRef<(name: string) => Promise<void>>(async () => {});
  const resolveProblemSelfRef = useRef<(mode: "smart" | "force") => Promise<void>>(async () => {});
  /** The three-way Base/Yours/Theirs viewer opened from the Conflicts dialog. */
  const [conflictCompare, setConflictCompare] = useState<string | null>(null);
  /** IDEA "Push" dialog: commits-ahead preview + editable remote branch target. */
  const [pushOpen, setPushOpen] = useState(false);
  const [preview, setPreview] = useState<PushPreview | null>(null);
  const [pushTarget, setPushTarget] = useState("");
  /** Push dialog: the commit whose changed files are shown on the right (IDEA two-pane). */
  const [pushSel, setPushSel] = useState<string | null>(null);
  /** The push itself runs while the dialog stays open — show its progress IN the
   *  dialog footer (IDEA), with a cancel that aborts the git child process. */
  const [pushRunning, setPushRunning] = useState(false);
  const pushCtlRef = useRef<GitTaskController | null>(null);
  /** Collapsed folders in the push changed-file tree (IDEA: click a folder to fold it). */
  const [pushCollapsed, setPushCollapsed] = useState<Set<string>>(new Set());
  /** Push dialog: right-click a commit row → the same "Edit Commit Message…" the log menu has. */
  const [pushMenu, setPushMenu] = useState<{ hash: string; x: number; y: number } | null>(null);
  const [pushReword, setPushReword] = useState<{ hash: string; short: string; value: string } | null>(null);
  const [rewordBusy, setRewordBusy] = useState(false);
  const togglePushDir = useCallback((path: string) => {
    setPushCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  /** Detected content roots (dirs containing a build marker) — IDEA groups the push
      tree by Maven/npm module root; null = probe still running. */
  const [pushRoots, setPushRoots] = useState<string[] | null>(null);
  useEffect(() => {
    if (!pushOpen || preview === null) {
      setPushRoots(null);
      return;
    }
    let alive = true;
    const paths = preview.commits.flatMap((c) => c.files.map((f) => f.path));
    void detectContentRoots(paths)
      .then((roots) => {
        if (alive) setPushRoots(roots);
      })
      .catch(() => {
        if (alive) setPushRoots([]);
      });
    return () => {
      alive = false;
    };
  }, [pushOpen, preview]);
  const rootRef = useRef<HTMLDivElement>(null);
  /**
   * The popover is `position: fixed` and positioned from the chip's rect on open —
   * ancestors (tree pane / panel) have `overflow: hidden`, which would otherwise
   * clip an absolutely-positioned popup.
   */
  const [popPos, setPopPos] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    if (!open) {
      setPopPos(null);
      return;
    }
    const chip = rootRef.current?.querySelector(".nd-branch-chip");
    const r = chip?.getBoundingClientRect();
    if (!r) return;
    const width = Math.min(460, window.innerWidth * 0.92);
    setPopPos({
      left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)),
      top: r.bottom + 6,
    });
  }, [open]);

  /** Chip label only: branch + in-progress operation. One git spawn, where the full
   *  picker load below is six — the toolbar must not pay the picker's price on every
   *  window focus just to print a branch name. */
  const loadChip = useCallback(async () => {
    try {
      const info = await window.nerve.invoke("git:branch", {});
      setBranch(info.branch);
      setOperation(info.operation ?? null);
      setHeadTags(Array.isArray(info.headTags) ? info.headTags : []);
    } catch {
      setBranch(null);
      setOperation(null);
      setHeadTags([]);
    } finally {
      // Only now does "no branch" mean "not a repo" instead of "not read yet".
      setChipLoaded(true);
    }
  }, []);

  const load = useCallback(async () => {
    try {
      const view = await window.nerve.invoke("git:log", { limit: 1 });
      setBranch(view.branch);
      setOperation(view.operation ?? null);
      setHeadTags(Array.isArray(view.headTags) ? view.headTags : []);
      setTags(Array.isArray(view.tags) ? view.tags : []);
      setLocal(view.localBranches);
      setRemote(view.remoteBranches);
      setAhead(view.aheadCount ?? {});
    } catch {
      // No workspace / not a repo: the chip shows "no branch" and the picker stays empty.
      setBranch(null);
      setOperation(null);
      setHeadTags([]);
      setTags([]);
      setLocal([]);
      setRemote([]);
    }
  }, []);

  // The chip renders as soon as the cheap read lands; the picker's data (branches,
  // tags, ahead counts) follows in the background so the first click on the chip
  // opens a ready popover instead of a spinner.
  useEffect(() => {
    setChipLoaded(false);
    void loadChip();
    const timer = window.setTimeout(() => void load(), 1200);
    return () => window.clearTimeout(timer);
  }, [loadChip, load, workspaceKey]);

  // Reopening the picker re-reads refs, so a branch switched elsewhere is never stale.
  useEffect(() => {
    if (open) void load();
  }, [load, open]);

  // A checkout / branch create / delete made in the Git tool window moves refs too.
  // The chip refreshes from the cheap read; the picker only reloads when it is open.
  useEffect(
    () =>
      onGitChanged(() => {
        void loadChip();
        if (open) void load();
      }),
    [loadChip, load, open],
  );

  // Outside click closes the popover; the chip toggles it.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current?.contains(e.target as Node)) return;
      setOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [open]);

  const reloadAfterMutation = useCallback(
    async (res: { ok: boolean; error?: string }, success: string) => {
      if (res.ok) {
        onNotify(success);
        await load();
        // Keep the Git tool window's tree/log in step with the header chip.
        notifyGitChanged();
      } else {
        onError(res.error ?? "git failed");
      }
    },
    [load, onError, onNotify],
  );

  /** IDEA: any checkout flavour that hits an unmerged index does NOT auto-open
   *  the Conflicts dialog — the error balloon carries a "Resolve conflicts..."
   *  action link (IDEA's notification action) that opens it on demand. Returns
   *  true when handled; `retry` re-runs the original operation once the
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

  const checkout = useCallback(
    async (name: string) => {
      try {
        const res = await gitTask("git:checkout", t("task.checkout", { name }), { branch: name }, t("task.cancelledText"));
        if (res.ok) {
          await reloadAfterMutation(res, t("git.checkedOut", { name }));
          setOpen(false);
          return;
        }
        if (/would be overwritten by checkout/i.test(res.error ?? "")) {
          const files = parseOverwriteFiles(res.error ?? "");
          // The shared problem dialog shows M/D chips and per-file diff/rollback,
          // so map the blocked paths to their porcelain statuses (cosmetic on failure).
          let status: Record<string, string> = {};
          try {
            const st = await window.nerve.invoke("git:status", {});
            for (const c of st.changes ?? []) status[c.path] = c.status;
          } catch {
            /* chips fall back to "M" */
          }
          setProblem({ branch: name, files, status });
          return;
        }
        if (await openConflictsOnUnmerged(name, res.error ?? "", () => void checkoutSelfRef.current(name))) return;
        onError(res.error ?? "git failed");
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, openConflictsOnUnmerged, reloadAfterMutation, t],
  );
  checkoutSelfRef.current = checkout;

  /** Tag-menu Checkout in the picker: detached HEAD at the tag's commit (same as
   *  the Git log's tag menu). An unmerged index opens the shared conflicts dialog,
   *  and the retry must re-detach — never fall through to the branch checkout. */
  const checkoutTag = useCallback(
    async (name: string) => {
      try {
        const res = await gitTask("git:checkoutTag", t("task.checkout", { name }), { tag: name }, t("task.cancelledText"));
        if (res.ok) {
          await reloadAfterMutation(res, t("git.checkedOutDetached", { name }));
          setOpen(false);
          return;
        }
        if (await openConflictsOnUnmerged(name, res.error ?? "", () => void checkoutTagSelfRef.current(name))) return;
        onError(res.error ?? "git failed");
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [onError, openConflictsOnUnmerged, reloadAfterMutation, t],
  );
  checkoutTagSelfRef.current = checkoutTag;

  const resolveProblem = useCallback(
    async (mode: "smart" | "force") => {
      if (problem === null) return;
      const { branch: name } = problem;
      setProblem(null);
      try {
        const res =
          mode === "smart"
            ? await gitTask("git:checkoutSmart", t("task.checkout", { name }), { branch: name }, t("task.cancelledText"))
            : await gitTask("git:checkoutForce", t("task.checkout", { name }), { branch: name }, t("task.cancelledText"));
        if (!res.ok) {
          if (await openConflictsOnUnmerged(name, res.error ?? "", () => void resolveProblemSelfRef.current(mode))) return;
          onError(res.error ?? "git failed");
          return;
        }
        onNotify(t(mode === "smart" ? "git.smartDone" : "git.forceDone", { name }));
        if (res.error !== undefined && res.error !== "") onError(res.error);
        await load();
        notifyGitChanged();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [load, onError, onNotify, openConflictsOnUnmerged, problem, t],
  );
  resolveProblemSelfRef.current = resolveProblem;

  /** Problem-dialog list: clicking a blocked file shows its worktree diff. */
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
    async (path: string) => {
      setProblemRollback(null);
      try {
        const res = await window.nerve.invoke("git:rollbackFiles", { paths: [path] });
        if (!res.ok) {
          onError(res.error ?? "git failed");
          return;
        }
        onNotify(t("git.rolledBack", { path }));
        setProblem((prev) => {
          if (prev === null) return null;
          const files = prev.files.filter((f) => f !== path);
          return files.length === 0 ? null : { ...prev, files };
        });
        await load();
        notifyGitChanged();
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      }
    },
    [load, onError, onNotify, t],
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
   *  re-runs (smart/force retry included). */
  const afterConflictChange = useCallback(
    async (branch: string, rest: UnmergedFile[]) => {
      if (rest.length === 0) {
        setConflicts(null);
        onNotify(t("git.conflictsResolved"));
        await load();
        notifyGitChanged();
        const retry = conflictRetryRef.current;
        conflictRetryRef.current = null;
        if (retry !== null) retry();
        else void checkout(branch);
        return;
      }
      setConflicts({ branch, files: rest });
    },
    [checkout, load, onNotify, t],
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

  const createBranch = useCallback(async () => {
    const name = newName.trim();
    if (name === "" || busy) return;
    setBusy(true);
    try {
      const res = await window.nerve.invoke("git:branchCreate", { name, startPoint: createStart ?? undefined });
      await reloadAfterMutation(res, t("git.branchCreated", { name }));
      setNewName("");
      setNewOpen(false);
      setCreateStart(null);
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [busy, createStart, newName, onError, reloadAfterMutation, t]);

  /** Open the branch context menu at the pointer, clamped to stay on screen.
   *  `remote` marks a remote ref — the menu gets IDEA's rebase/merge/pull items. */
  const openBranchMenu = useCallback((full: string, x: number, y: number, remote = false) => {
    setBranchMenu({
      full,
      remote,
      x: Math.max(4, Math.min(x, window.innerWidth - 250)),
      y: Math.max(4, Math.min(y, window.innerHeight - 170)),
    });
  }, []);

  /** The open-pointer clamp guesses a menu height; the real one varies (2–6 items).
   *  After paint, measure the rendered menu and nudge it back inside the window. */
  useEffect(() => {
    if (branchMenu === null && tagMenu === null) return;
    const el = rootRef.current?.querySelector<HTMLElement>(".nd-branch-menu");
    if (el === null) return;
    const r = el.getBoundingClientRect();
    const margin = 8;
    const dx = r.right > window.innerWidth - margin ? window.innerWidth - margin - r.right : 0;
    const dy = r.bottom > window.innerHeight - margin ? window.innerHeight - margin - r.bottom : 0;
    if (dx === 0 && dy === 0) return;
    if (branchMenu !== null) setBranchMenu({ ...branchMenu, x: branchMenu.x + dx, y: branchMenu.y + dy });
    else if (tagMenu !== null) setTagMenu({ ...tagMenu, x: tagMenu.x + dx, y: tagMenu.y + dy });
  }, [branchMenu, tagMenu]);

  /** Open the IDEA-style Push dialog (preview loads async); the branch popup closes like IDEA. */
  const openPushDialog = useCallback(async () => {
    setOpen(false);
    setPushOpen(true);
    setPreview(null);
    try {
      const p = await window.nerve.invoke("git:pushPreview", {});
      setPreview(p);
      setPushSel(p.commits.length > 0 ? (p.commits[0]?.hash ?? null) : null);
      setPushTarget(p.branch ?? "");
    } catch (err) {
      setPushOpen(false);
      onError(err instanceof Error ? err.message : String(err));
    }
  }, [onError]);

  /** Push dialog: click a changed file → the commit diff view (same as the Git log details). */
  const openPushFile = useCallback(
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

  /** Push dialog: rewrite one not-yet-pushed commit's message. Every hash above the
   *  edited commit changes, so the preview (and the selection) reloads afterwards. */
  const submitReword = useCallback(async () => {
    if (pushReword === null || rewordBusy) return;
    const { hash, short, value } = pushReword;
    if (value.trim() === "") return;
    setRewordBusy(true);
    try {
      const res = await gitTask(
        "git:rewordCommit",
        t("task.reword", { short }),
        { hash, message: value },
        t("task.cancelledText"),
      );
      if (res.ok) {
        const p = await window.nerve.invoke("git:pushPreview", {});
        setPreview(p);
        setPushSel(p.commits[0]?.hash ?? null);
        setPushReword(null);
      }
      await reloadAfterMutation(res, t("git.rewordDone", { short }));
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setRewordBusy(false);
    }
  }, [onError, pushReword, reloadAfterMutation, rewordBusy, t]);

  const pushCommitMenuItems = useCallback((): ContextMenuItem[] => {
    if (pushMenu === null) return [];
    const commit = preview?.commits.find((c) => c.hash === pushMenu.hash);
    /* Prefill with the full message when the commit has one — editing a multi-line
       message from its subject line would drop the body on submit. */
    const value = commit !== undefined && commit.body.trim() !== "" ? commit.body : (commit?.subject ?? "");
    const hash = pushMenu.hash;
    return [
      {
        id: "reword",
        label: t("git.reword"),
        onClick: () => setPushReword({ hash, short: hash, value }),
      },
    ];
  }, [preview, pushMenu, t]);

  /** Push with the editable remote branch target (`git push -u origin <branch>:<target>`). */
  const pushTo = useCallback(async () => {
    const name = pushTarget.trim();
    if (name === "" || busy || preview?.branch == null) return;
    setBusy(true);
    setPushRunning(true);
    try {
      const res = await gitTask(
        "git:pushTo",
        t("task.pushTo", { target: name }),
        { remote: "origin", refspec: `${preview.branch}:${name}` },
        t("task.cancelledText"),
        (ctl) => {
          pushCtlRef.current = ctl;
        },
      );
      if (res.ok) {
        onNotify(t("git.pushDone"));
        await load();
        notifyGitChanged();
        setPushOpen(false);
      } else {
        onError(res.error ?? "git failed");
      }
    } catch (err) {
      onError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setPushRunning(false);
      pushCtlRef.current = null;
    }
  }, [busy, load, onError, onNotify, preview, pushTarget, t]);

  /** Pull in a given mode; a diverged ff-pull opens the Merge/Rebase choice dialog. */
  const pullWithMode = useCallback(
    async (mode: "ff" | "merge" | "rebase") => {
      if (busy) return;
      setOpen(false);
      setPullAsk(false);
      setBusy(true);
      try {
        const res = await gitTask("git:pull", t("task.pull"), { mode }, t("task.cancelledText"));
        if (res.ok) {
          onNotify(t("git.pullDone"));
          await load();
          notifyGitChanged();
        } else if (res.diverged) {
          setPullAsk(true);
        } else {
          onError(res.error ?? "git failed");
        }
      } catch (err) {
        onError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [busy, load, onError, onNotify, t],
  );

  /** "Update Project…" — `git pull` on the current branch; closes the popup like IDEA.
      Diverged → ask Merge or Rebase (IDEA's Update Project dialog). */
  const updateProject = useCallback(async () => {
    if (busy) return;
    setOpen(false);
    await pullWithMode("ff");
  }, [busy, pullWithMode]);

  /** 节点是否展开：用户显式点过就以用户为准，否则用该节点的默认值。 */
  const isOpen = (key: string, fallback: boolean) => toggled[key] ?? fallback;
  const toggleSection = (key: string, fallback: boolean) =>
    setToggled((prev) => ({ ...prev, [key]: !(prev[key] ?? fallback) }));

  const needle = query.trim().toLowerCase();
  const match = useCallback((full: string) => needle === "" || full.toLowerCase().includes(needle), [needle]);
  const searching = needle !== "";
  /** 当前分支所属的文件夹（`release/6.0` → `release`）；裸名分支无文件夹。 */
  const currentFolder = branch !== null && branch.includes("/") ? branch.slice(0, branch.indexOf("/")) : null;

  const localGroups = useMemo(() => groupBranches(local), [local]);
  /** Newest first: version tags (6.0.1.69 > 6.0.1.68) read top-down like IDEA's log. */
  const sortedTags = useMemo(() => [...tags].sort((a, b) => b.localeCompare(a, undefined, { numeric: true })), [tags]);
  /* Remote branches arrive as `origin/<branch>`; strip the prefix first so grouping
     yields the real folders (bug/, develop/, …) under the single `origin` head. */
  const remoteGroups = useMemo(
    () =>
      groupBranches(remote.map((r) => (r.startsWith(ORIGIN_PREFIX) ? r.slice(ORIGIN_PREFIX.length) : r))).map((g) => ({
        folder: g.folder,
        items: g.items.map((it) => ({ full: ORIGIN_PREFIX + it.full, short: it.short })),
      })),
    [remote],
  );

  const renderItems = (items: Array<{ full: string; short: string }>, kind: "local" | "remote") => {
    const shown = items.filter((it) => match(it.full));
    if (shown.length === 0) return null;
    return shown.map((it) => {
      if (kind === "remote") {
        return (
          <button
            key={it.full}
            type="button"
            role="menuitem"
            className="nd-branch-item remote"
            title={it.full}
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              openBranchMenu(it.full, r.left, r.bottom + 4, true);
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              openBranchMenu(it.full, e.clientX, e.clientY, true);
            }}
          >
            <span className="nd-branch-ico-slot">
              <Icon name="vcsBranch" size={12} className="nd-branch-leaf-ico" />
            </span>
            <span className="nd-branch-item-label">{it.short}</span>
            <span className="nd-branch-fill" />
            <Icon name="chevron" size={10} className="nd-branch-leaf-more" />
          </button>
        );
      }
      const aheadN = ahead[it.full] ?? 0;
      const isCurrent = it.full === branch;
      return (
        <button
          key={it.full}
          type="button"
          role="menuitem"
          className={`nd-branch-item${isCurrent ? " current" : ""}`}
          title={it.full}
          onClick={(e) => {
            /* IDEA: clicking a branch only opens its context menu — checkout is an
               explicit menu choice, never a side effect of selecting a row. */
            const r = e.currentTarget.getBoundingClientRect();
            openBranchMenu(it.full, r.left, r.bottom + 4);
          }}
          onContextMenu={(e) => {
            e.preventDefault();
            openBranchMenu(it.full, e.clientX, e.clientY);
          }}
        >
          {/* JetBrains vcs/branch glyph on every row; the current branch is marked
              by the row's blue highlight (IDEA), not by a star. */}
          <span className="nd-branch-star">
            <Icon name="vcsBranch" size={12} className="nd-branch-leaf-ico" />
          </span>
          <span className="nd-branch-item-label">{it.short}</span>
          {isCurrent && aheadN > 0 ? <span className="nd-branch-ahead">↗{aheadN}</span> : null}
          <span className="nd-branch-fill" />
          {isCurrent ? (
            <span className="nd-branch-remote-ref">
              origin/{it.full}
              <Icon name="chevron" size={10} />
            </span>
          ) : null}
        </button>
      );
    });
  };

  /** 一层文件夹分组（+ 松散分支）：Local 分区与 origin 内部共用同一结构。默认折叠，
      只有当前分支所在的那个本地文件夹默认展开（否则看不到当前分支）。 */
  const renderFolderGroups = (groups: BranchGroup[], kind: "local" | "remote", scope: string) =>
    groups.map((g) => {
      if (g.folder === null) {
        return (
          <div key="loose" className="nd-branch-group-items">
            {renderItems(g.items, kind)}
          </div>
        );
      }
      const key = `${scope}:${g.folder}`;
      const fallback = kind === "local" && g.folder === currentFolder;
      const open = searching || isOpen(key, fallback);
      return (
        <div key={g.folder} className="nd-branch-folder">
          <button type="button" className="nd-branch-folder-head" onClick={() => toggleSection(key, fallback)}>
            <Icon name="chevron" size={11} className={`chev ${open ? "open" : ""}`} />
            <Icon name="folder" size={12} className="nd-branch-folder-ico" />
            <span>{g.folder}</span>
          </button>
          {open ? <div className="nd-branch-group-items">{renderItems(g.items, kind)}</div> : null}
        </div>
      );
    });

  /** IDEA 分区外壳：可折叠标题 + 内容区。 */
  const sectionShell = (key: string, label: string, body: ReactNode, defaultOpen: boolean) => {
    const open = searching || isOpen(key, defaultOpen);
    return (
      <div className="nd-branch-section" data-section={key}>
        <button
          type="button"
          className="nd-branch-section-head"
          onClick={() => toggleSection(key, defaultOpen)}
        >
          <Icon name="chevron" size={11} className={`chev ${open ? "open" : ""}`} />
          <span>{label}</span>
        </button>
        {open ? <div className="nd-branch-section-body">{body}</div> : null}
      </div>
    );
  };

  const renderLocalSection = () => {
    const visible = localGroups.filter(
      (g) => needle === "" || "local".includes(needle) || g.items.some((it) => match(it.full)),
    );
    if (visible.length === 0) return null;
    return sectionShell("local", t("log.local"), renderFolderGroups(visible, "local", "local"), true);
  };

  const renderRemoteSection = () => {
    const visible = remoteGroups.filter(
      (g) => needle === "" || "remote".includes(needle) || g.items.some((it) => match(it.full)),
    );
    if (visible.length === 0) return null;
    const originOpen = searching || isOpen("remote:origin", false);
    return sectionShell(
      "remote",
      t("log.remote"),
      /* IDEA：Remote › origin › 子文件夹(bug/develop/…) › 相对名叶子；默认全部收起 */
      <div className="nd-branch-folder">
        <button type="button" className="nd-branch-folder-head" onClick={() => toggleSection("remote:origin", false)}>
          <Icon name="chevron" size={11} className={`chev ${originOpen ? "open" : ""}`} />
          <Icon name="folder" size={12} className="nd-branch-folder-ico" />
          <span>origin</span>
        </button>
        {originOpen ? (
          <div className="nd-branch-origin-body">{renderFolderGroups(visible, "remote", "remote:origin")}</div>
        ) : null}
      </div>,
      false,
    );
  };

  /** 标签分区：平铺列表（版本号没有文件夹语义），点一下 = 检出该 tag（游离 HEAD）。 */
  const renderTagsSection = () => {
    const shown = sortedTags.filter((tg) => match(tg));
    if (shown.length === 0) return null;
    return sectionShell(
      "tags",
      t("log.tags"),
      <div className="nd-branch-group-items">
        {shown.map((tg) => (
          <button
            key={tg}
            type="button"
            role="menuitem"
            className="nd-branch-item"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setTagMenu({ name: tg, x: Math.max(4, Math.min(r.left, window.innerWidth - 250)), y: Math.max(4, Math.min(r.bottom + 4, window.innerHeight - 80)) });
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setTagMenu({ name: tg, x: Math.max(4, Math.min(e.clientX, window.innerWidth - 250)), y: Math.max(4, Math.min(e.clientY, window.innerHeight - 80)) });
            }}
          >
            <span className="nd-branch-star">
              <Icon name="vcsTag" size={12} className="nd-branch-leaf-ico" />
            </span>
            <span className="nd-branch-item-label">{tg}</span>
          </button>
        ))}
      </div>,
      true,
    );
  };

  /** Pane/column headers for the conflict dialogs — ours is git's current branch
   *  (falls back to the branch the interrupted checkout targeted), theirs carries the
   *  real origin (merged branch / picked commit / stashed local edits). */
  const conflictLabels = conflictPaneLabels(t, conflictSource?.branch ?? conflicts?.branch ?? branch, conflictSource);
  /** One label for title and text: an ellipsis until the first read lands, because
   *  "无分支" printed for half a second and then replaced by the real name is a lie
   *  the eye catches. */
  const chipLabel = !chipLoaded
    ? "…"
    : operation !== null
      ? operationLabelEn(operation.kind, operation.label)
      : (branch ?? headTags[0] ?? t("git.noBranch"));

  return (
    <div className="nd-branch" ref={rootRef}>
      <button
        type="button"
        className="nd-branch-chip"
        aria-haspopup="menu"
        aria-expanded={open}
        title={chipLabel}
        onClick={() => setOpen((v) => !v)}
      >
        {branch === null && headTags.length > 0 ? <Icon name="vcsTag" size={13} /> : <Icon name="gitLogo" size={14} />}
        <span className={`nd-branch-name ${operation !== null ? "nd-branch-name--op" : ""}`}>{chipLabel}</span>
        {operation === null && branch !== null && (ahead[branch] ?? 0) > 0 ? (
          <span className="nd-branch-ahead">↗{ahead[branch]}</span>
        ) : null}
        <Icon name="chevron" size={11} />
      </button>

      {open ? (
        <div
          className="nd-branch-pop"
          role="menu"
          style={
            popPos === null
              ? { visibility: "hidden" }
              : { position: "fixed", left: popPos.left, top: popPos.top, right: "auto", visibility: "visible" }
          }
        >
          <input
            className="nd-branch-search"
            value={query}
            placeholder={t("git.searchBranches")}
            spellCheck={false}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="nd-branch-actions">
            <button type="button" className="nd-branch-action" disabled={busy} onClick={() => void updateProject()}>
              <Icon name="refresh" size={13} />
              <span>{t("git.updateProject")}</span>
              <span className="nd-branch-kbd">Ctrl+T</span>
            </button>
            <button
              type="button"
              className="nd-branch-action"
              onClick={() => {
                setOpen(false);
                onOpenCommit?.();
              }}
            >
              <Icon name="commitLogo" size={13} />
              <span>{t("git.commitAction")}</span>
              <span className="nd-branch-kbd">Ctrl+K</span>
            </button>
            <button type="button" className="nd-branch-action" disabled={busy} onClick={() => void openPushDialog()}>
              <Icon name="upload" size={13} />
              <span>{t("git.push")}</span>
              <span className="nd-branch-kbd">Ctrl+Shift+K</span>
            </button>
          </div>
          <div className="nd-branch-newblock">
            <button
              type="button"
              className="nd-branch-action"
              onClick={() => {
                setCreateStart(null);
                setNewOpen((v) => !v);
              }}
            >
              <Icon name="plus" size={13} />
              <span>{t("git.newBranch")}</span>
              <span className="nd-branch-kbd">Ctrl+Alt+N</span>
            </button>
            {newOpen ? (
              <div className="nd-branch-new-inline">
                <input
                  value={newName}
                  autoFocus
                  placeholder={t("git.newBranchName")}
                  spellCheck={false}
                  onChange={(e) => setNewName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void createBranch();
                  }}
                />
                {/* IDEA shows the base in its New Branch UI — ours is always the checked-out branch. */}
                <div className="nd-branch-new-base">{t("git.newBranchBase", { branch: createStart ?? branch ?? "HEAD" })}</div>
              </div>
            ) : null}
          </div>
          <div className="nd-branch-list">
            {renderLocalSection()}
            {renderRemoteSection()}
            {renderTagsSection()}
          </div>
        </div>
      ) : null}

      {/* IDEA per-branch context menu (right-click a branch / click the current one's ›). */}
      {branchMenu !== null ? (
        <>
          <div className="nd-branch-menu-backdrop" onMouseDown={() => setBranchMenu(null)} />
          <div
            className="nd-branch-menu"
            style={{ position: "fixed", left: branchMenu.x, top: branchMenu.y }}
            role="menu"
          >
            {branchMenu.remote ? (
              /* IDEA's remote-branch menu: checkout creates the tracking branch,
                 rebase/merge move the CURRENT branch, pull = fetch + integrate. */
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="nd-branch-menu-item"
                  disabled={busy}
                  onClick={() => {
                    const name = branchMenu.full;
                    setBranchMenu(null);
                    void checkout(name);
                  }}
                >
                  {t("git.checkout")}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="nd-branch-menu-item"
                  onClick={() => {
                    const base = branchMenu.full;
                    setBranchMenu(null);
                    setCreateStart(base);
                    setNewName("");
                    setNewOpen(true);
                  }}
                >
                  {t("git.newBranchFrom", { name: branchMenu.full })}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="nd-branch-menu-item"
                  onClick={() => {
                    const ref = branchMenu.full;
                    setBranchMenu(null);
                    setOpen(false);
                    setCompareRef(ref);
                  }}
                >
                  {t("git.compareWith", { branch: branch ?? "HEAD" })}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="nd-branch-menu-item"
                  disabled={busy || branch === null}
                  onClick={() => {
                    const ref = branchMenu.full;
                    setBranchMenu(null);
                    setOpen(false);
                    void gitTask(
                      "git:rebaseOnto",
                      t("task.rebase", { ref }),
                      { ref },
                      t("task.cancelledText"),
                    ).then((res) => reloadAfterMutation(res, t("git.rebased", { branch: branch ?? "HEAD", ref })));
                  }}
                >
                  {t("git.rebaseOnto", { branch: branch ?? "HEAD", ref: branchMenu.full })}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="nd-branch-menu-item"
                  disabled={busy}
                  onClick={() => {
                    const name = branchMenu.full;
                    setBranchMenu(null);
                    setOpen(false);
                    void gitTask(
                      "git:merge",
                      t("task.merge", { name }),
                      { branch: name },
                      t("task.cancelledText"),
                    ).then((res) => reloadAfterMutation(res, t("git.merged", { name })));
                  }}
                >
                  {t("git.merge", { branch: branch ?? "HEAD", name: branchMenu.full })}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="nd-branch-menu-item"
                  disabled={busy || branch === null}
                  onClick={() => {
                    const name = branchMenu.full;
                    setBranchMenu(null);
                    setOpen(false);
                    void gitTask(
                      "git:pullBranch",
                      t("task.pullBranch", { branch: name }),
                      { remote: ORIGIN_PREFIX.slice(0, -1), short: name.slice(ORIGIN_PREFIX.length), mode: "rebase" },
                      t("task.cancelledText"),
                    ).then((res) => reloadAfterMutation(res, t("git.pulledInto", { branch: branch ?? "HEAD" })));
                  }}
                >
                  {t("git.pullIntoRebase", { branch: branch ?? "HEAD", name: branchMenu.full })}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="nd-branch-menu-item"
                  disabled={busy || branch === null}
                  onClick={() => {
                    const name = branchMenu.full;
                    setBranchMenu(null);
                    setOpen(false);
                    void gitTask(
                      "git:pullBranch",
                      t("task.pullBranch", { branch: name }),
                      { remote: ORIGIN_PREFIX.slice(0, -1), short: name.slice(ORIGIN_PREFIX.length), mode: "merge" },
                      t("task.cancelledText"),
                    ).then((res) => reloadAfterMutation(res, t("git.pulledInto", { branch: branch ?? "HEAD" })));
                  }}
                >
                  {t("git.pullIntoMerge", { branch: branch ?? "HEAD", name: branchMenu.full })}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  role="menuitem"
                  className="nd-branch-menu-item"
                  onClick={() => {
                    const base = branchMenu.full;
                    setBranchMenu(null);
                    setCreateStart(base);
                    setNewName("");
                    setNewOpen(true);
                  }}
                >
                  {t("git.newBranchFrom", { name: branchMenu.full })}
                </button>
                {branchMenu.full === branch ? (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="nd-branch-menu-item"
                      disabled={busy}
                      onClick={() => {
                        setBranchMenu(null);
                        void updateProject();
                      }}
                    >
                      {t("git.branchMenuUpdate")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="nd-branch-menu-item"
                      disabled={busy}
                      onClick={() => {
                        setBranchMenu(null);
                        void openPushDialog();
                      }}
                    >
                      {t("git.branchMenuPush")}
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="nd-branch-menu-item"
                      disabled={busy}
                      onClick={() => {
                        const name = branchMenu.full;
                        setBranchMenu(null);
                        void checkout(name);
                      }}
                    >
                      {t("git.checkout")}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="nd-branch-menu-item"
                      onClick={() => {
                        const ref = branchMenu.full;
                        setBranchMenu(null);
                        setOpen(false);
                        setCompareRef(ref);
                      }}
                    >
                      {t("git.compareWith", { branch: branch ?? "HEAD" })}
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        </>
      ) : null}

      {/* Per-tag context menu: 检出 detaches HEAD at the tag (explicit choice only). */}
      {tagMenu !== null ? (
        <>
          <div className="nd-branch-menu-backdrop" onMouseDown={() => setTagMenu(null)} />
          <div className="nd-branch-menu" style={{ position: "fixed", left: tagMenu.x, top: tagMenu.y }} role="menu">
            <button
              type="button"
              role="menuitem"
              className="nd-branch-menu-item"
              disabled={busy}
              onClick={() => {
                const name = tagMenu.name;
                setTagMenu(null);
                void checkoutTag(name);
              }}
            >
              {t("git.checkout")}
            </button>
          </div>
        </>
      ) : null}

      {compareRef !== null ? <CompareRefsDialog target={compareRef} onClose={() => setCompareRef(null)} /> : null}

      {/* IDEA "Update Project" divergence dialog: merge or rebase. */}
      {pullAsk ? (
        <div className="nd-overlay nd-overlay-center" onMouseDown={() => setPullAsk(false)}>
          <div
            className="nd-dialog nd-pull-ask"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-push-head">
              <Icon name="gitLogo" size={16} />
              <h2>{t("git.updateProject")}</h2>
              <button type="button" className="icon-btn nd-push-close" onClick={() => setPullAsk(false)}>
                <Icon name="x" size={15} />
              </button>
            </header>
            <div className="nd-pull-ask-body">
              <p>{t("git.pullDiverged")}</p>
              <div className="nd-pull-ask-btns">
                <button
                  type="button"
                  className="nd-commit-submit"
                  disabled={busy}
                  onClick={() => void pullWithMode("merge")}
                >
                  {t("git.pullMerge")}
                </button>
                <button
                  type="button"
                  className="nd-commit-submit nd-commit-submit--secondary"
                  disabled={busy}
                  onClick={() => void pullWithMode("rebase")}
                >
                  {t("git.pullRebase")}
                </button>
                <button
                  type="button"
                  className="nd-commit-submit nd-commit-submit--secondary"
                  disabled={busy}
                  onClick={() => setPullAsk(false)}
                >
                  {t("git.cancel")}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}

      {pushOpen ? (
        <div className="nd-overlay nd-overlay-center" onMouseDown={() => setPushOpen(false)}>
          <div
            className="nd-dialog nd-push-dialog"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-push-head">
              <Icon name="gitLogo" size={16} />
              <h2>{t("git.pushDialogTitle", { name: workspaceBaseName(workspaceKey) })}</h2>
              <button type="button" className="icon-btn nd-push-close" onClick={() => setPushOpen(false)}>
                <Icon name="x" size={15} />
              </button>
            </header>
            <div className="nd-push-body">
              <div className="nd-push-target">
                <Icon name="gitLogo" size={12} className="nd-push-target-ico" />
                <span className="nd-push-src">{preview?.branch ?? "…"}</span>
                <Icon name="chevron" size={11} className="nd-push-arrow" />
                <span className="nd-push-remote">origin :</span>
                <input
                  value={pushTarget}
                  spellCheck={false}
                  onChange={(e) => setPushTarget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void pushTo();
                  }}
                />
                {pushTarget.trim() !== "" &&
                pushTarget.trim() !== (preview?.branch ?? "") &&
                !remote.includes(`origin/${pushTarget.trim()}`) ? (
                  <span className="nd-push-new">New</span>
                ) : null}
              </div>
              {preview === null || preview.commits.length === 0 ? (
                /* Empty/loading: one centered state — no empty split columns. */
                <div className="nd-push-empty">
                  <Icon name="gitLogo" size={22} className="nd-push-empty-ico" />
                  <span>{preview === null ? t("sidebar.tasks.loading") : t("git.pushNoCommits")}</span>
                  {preview !== null && preview.commits.length === 0 ? (
                    <span className="nd-push-empty-hint">{t("git.pushNoCommitsHint")}</span>
                  ) : null}
                </div>
              ) : (
                <div className="nd-push-split">
                  <div className="nd-push-commits">
                    {preview.commits.map((c) => (
                      <button
                        key={c.hash}
                        type="button"
                        className={`nd-push-commit${c.hash === pushSel ? " sel" : ""}`}
                        title={c.hash}
                        onClick={() => setPushSel(c.hash)}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          setPushSel(c.hash);
                          setPushMenu({ hash: c.hash, x: e.clientX, y: e.clientY });
                        }}
                      >
                        <span className="nd-push-hash">{c.hash}</span>
                        <span className="nd-push-subject">{c.subject}</span>
                        {c.files.length > 0 ? <span className="nd-push-count">{c.files.length}</span> : null}
                      </button>
                    ))}
                  </div>
                  {/* IDEA's Push dialog middle pane: the selected commit's full
                      message body (subject's paragraphs, wrapped). */}
                  {(() => {
                    const commit = preview?.commits.find((c) => c.hash === pushSel) ?? null;
                    if (commit === null || commit.body === "") return null;
                    return <div className="nd-push-msg">{commit.body}</div>;
                  })()}
                  <div className="nd-push-files">
                    {(() => {
                      const commit = preview?.commits.find((c) => c.hash === pushSel) ?? null;
                      if (commit === null || commit.files.length === 0) return null;
                      const statusMap = new Map(commit.files.map((f) => [f.path, f.status] as const));
                      /** IDEA shows a "N file(s)" badge on every folder row. */
                      const countFiles = (node: FileTreeNode): number =>
                        node.dir ? node.children.reduce((sum, c) => sum + countFiles(c), 0) : 1;
                      const renderNodes = (nodes: FileTreeNode[], depth: number): ReactNode[] =>
                        nodes.map((node) =>
                          node.dir ? (
                            /* Fragment: the folder row AND its children — dropping the
                               recursion hid every nested file (only top "src" showed). */
                          <Fragment key={node.path}>
                            <button
                              type="button"
                              className="nd-push-dir"
                              style={{ paddingLeft: 6 + depth * 14 }}
                              title={node.path}
                              onClick={() => togglePushDir(node.path)}
                            >
                              <Icon
                                name="chevron"
                                size={10}
                                className={`chev ${pushCollapsed.has(node.path) ? "" : "open"}`}
                              />
                              <Icon name="folder" size={12} />
                              <span>{node.label}</span>
                              <span className="nd-push-dir-count">
                                {countFiles(node)} {countFiles(node) === 1 ? "file" : "files"}
                              </span>
                            </button>
                            {!pushCollapsed.has(node.path) ? renderNodes(node.children, depth + 1) : null}
                          </Fragment>
                          ) : (
                            <button
                              key={node.path}
                              type="button"
                              className="nd-push-file"
                              title={node.path}
                              style={{
                                /* +18: file badge aligns with the parent folder's LABEL
                                   text, not its chevron/icon (32px offset − one level 14px). */
                                paddingLeft: 6 + depth * 14 + 18,
                              }}
                              onClick={() => void openPushFile(commit.hash, node.path)}
                            >
                              {(() => {
                                const st = (statusMap.get(node.path) ?? "M").charAt(0).toUpperCase();
                                return (
                                  <>
                                    <span className={`nd-push-file-status st-${st}`}>{st}</span>
                                    {/* IDEA file-name colors: added green, modified blue, deleted red + strike. */}
                                    <span className={`nd-push-file-path st-${st}`}>{node.label}</span>
                                  </>
                                );
                              })()}
                            </button>
                          ),
                        );
                      return (
                        <>
                          <div className="nd-push-files-head">{t("git.pushFiles", { n: commit.files.length })}</div>
                          <div className="nd-push-tree">
                            {(() => {
                              /* IDEA groups the tree by content root (Maven/npm module).
                                 Files outside any root fall under the workspace root group. */
                              const ordered = groupFilesByRoots(
                                commit.files.map((x) => x.path),
                                pushRoots ?? [],
                                workspaceBaseName(workspaceKey),
                              );
                              return ordered.map((g) => {
                                const relFiles = g.files.map((p) => (g.root === "" ? p : p.slice(g.root.length + 1)));
                                const open = !pushCollapsed.has(g.key);
                                return (
                                  <Fragment key={g.key}>
                                    <button
                                      type="button"
                                      className="nd-push-dir nd-push-root"
                                      title={g.hint === "" ? g.name : g.hint}
                                      onClick={() => togglePushDir(g.key)}
                                    >
                                      <Icon name="chevron" size={10} className={`chev ${open ? "open" : ""}`} />
                                      <Icon name="folder" size={12} />
                                      <span className="nd-push-dirname">{g.name}</span>
                                      {g.hint !== "" ? <span className="nd-push-root-hint">{g.hint}</span> : null}
                                      <span className="nd-push-dir-count">
                                        {g.files.length} {g.files.length === 1 ? "file" : "files"}
                                      </span>
                                    </button>
                                    {open ? (
                                      /* depth 1: children sit one level under the group root row,
                                         not flush with it (IDEA nests contents under the module). */
                                      renderNodes(
                                        remapTreePaths(
                                          buildFileTree(
                                            g.root === "" ? g.files : relFiles,
                                            /* subtree roots are content roots — collapse lone
                                               chains below them (src/main/java/...) like IDEA */
                                            true,
                                          ),
                                          g.root,
                                        ),
                                        1,
                                      )
                                    ) : null}
                                  </Fragment>
                                );
                              });
                            })()}
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </div>
              )}
            </div>
            <footer className={`nd-push-foot${pushRunning ? " nd-push-foot--busy" : ""}`}>
              {pushRunning ? (
                /* IDEA's push progress lives in the dialog footer, not in a corner
                   pill — the eye is already here after clicking 推送. */
                <div className="nd-push-progress" role="status">
                  <span className="nd-push-progress-label">{t("task.pushTo", { target: pushTarget.trim() })}</span>
                  <span className="nd-load-bar nd-load-bar--inline" />
                </div>
              ) : null}
              <button
                type="button"
                className="nd-commit-submit nd-push-submit"
                disabled={
                  busy ||
                  preview === null ||
                  preview.branch === null ||
                  pushTarget.trim() === "" ||
                  (preview.hasUpstream && preview.commits.length === 0)
                }
                onClick={() => void pushTo()}
              >
                {t("git.push")}
              </button>
              <button
                type="button"
                className="nd-commit-submit nd-commit-submit--secondary"
                onClick={() => (pushRunning ? pushCtlRef.current?.cancel() : setPushOpen(false))}
              >
                {t("git.cancel")}
              </button>
            </footer>
          </div>
        </div>
      ) : null}

      {pushMenu !== null ? (
        <ContextMenu x={pushMenu.x} y={pushMenu.y} items={pushCommitMenuItems()} onClose={() => setPushMenu(null)} />
      ) : null}
      {pushReword !== null ? (
        <div className="nd-overlay nd-overlay-center" onMouseDown={() => (rewordBusy ? undefined : setPushReword(null))}>
          <div
            className="nd-dialog nd-git-prompt-dialog"
            role="dialog"
            aria-modal="true"
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="nd-mcp-dialog-head">
              <h2>{t("git.rewordTitle", { short: pushReword.short })}</h2>
            </header>
            <textarea
              className="nd-git-prompt-textarea"
              autoFocus
              rows={8}
              value={pushReword.value}
              placeholder={t("git.rewordPlaceholder")}
              spellCheck={false}
              onChange={(e) => setPushReword({ ...pushReword, value: e.target.value })}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void submitReword();
                if (e.key === "Escape") setPushReword(null);
              }}
            />
            <footer className="nd-git-prompt-actions">
              <button
                type="button"
                className="nd-commit-submit nd-commit-submit--secondary"
                onClick={() => setPushReword(null)}
              >
                {t("git.cancel")}
              </button>
              <button
                type="button"
                className="nd-commit-submit nd-commit-submit--primary"
                disabled={rewordBusy || pushReword.value.trim() === ""}
                onClick={() => void submitReword()}
              >
                {t("git.ok")}
              </button>
            </footer>
          </div>
        </div>
      ) : null}

      {problem !== null ? (
        <div className="nd-overlay nd-overlay-center" onMouseDown={() => setProblem(null)}>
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
              files={problem.files}
              status={problem.status}
              onOpenDiff={(p) => void openWorktreeDiff(p)}
              onMenu={(p, x, y) => setProblemMenu({ x, y, path: p })}
            />
            <footer className="nd-git-prompt-actions">
              <button
                type="button"
                className="nd-commit-submit nd-commit-submit--secondary"
                onClick={() => setProblem(null)}
              >
                {t("git.dontCheckout")}
              </button>
              <button
                type="button"
                className="nd-commit-submit danger"
                title={t("git.forceCheckoutWarn")}
                onClick={() => void resolveProblem("force")}
              >
                {t("git.forceCheckout")}
              </button>
              <button type="button" className="nd-commit-submit" onClick={() => void resolveProblem("smart")}>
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
              <button
                type="button"
                className="nd-commit-submit nd-commit-submit--secondary"
                onClick={() => setProblemRollback(null)}
              >
                {t("git.cancel")}
              </button>
              <button type="button" className="nd-commit-submit danger" onClick={() => void rollbackProblemFile(problemRollback)}>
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
    </div>
  );
}
