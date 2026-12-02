// Automated tasks hub (v1 UI; daemon RPC pending). Runs do not appear in the workspace sidebar.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { Conversation } from "@nerve-ext/webview/components/Conversation";
import { Icon } from "@nerve-ext/webview/components/Icon";

import {
  JOB_TEMPLATES,
  TEMPLATE_CATEGORIES,
  blankDraft,
  blankPick,
  blankSchedule,
  formatJobCreatedAt,
  jobCreatedAtMs,
  replayOf,
  scheduleOf,
  lastExecutionDisplay,
  lastExecutionSortMs,
  latestFireAt,
  nextTriggerLabel,
  normalizeJobPick,
  type AutomationView,
  type JobDraft,
  type JobTemplate,
  type ScheduleBuildError,
  type ScheduleEvery,
  type ScheduleFreq,
  type ScheduledFireRow,
  type ScheduledJobRow,
} from "../automation/automation-model";
import { inferScheduledJobCreatedAtMs } from "../../shared/scheduled-jobs";
import {
  buildSchedule,
  fireNoteDisplay,
  fireRowLabel,
  formatScheduleSummary,
  jobScheduleLabel,
} from "../automation/automation-i18n";
import { invoke } from "../bridge";
import { useT } from "../i18n";
import { AutomationComposerBar } from "./AutomationComposerBar";
import { ConfirmDialog } from "./ConfirmDialog";
import { SpaceFolderIcon } from "./SpaceFolderIcon";
import type {
  ComposerConnectorOption,
  ComposerExpertOption,
  ComposerSkillOption,
  UiMode,
} from "@laji/client-core/shared/model";
import type { UiMemoryPolicy } from "@laji/client-core/shared/run-policy";
import type { ComposerExpertMarketOption } from "@laji/ui/components/ComposerExpertsFlyout";
import type { PickedFile } from "@laji/ui/state";

/** 主 Composer 的「当前状态」：新建任务时继承，编辑旧任务时不覆盖。 */
export interface AutomationComposerChrome {
  mode: UiMode;
  memoryPolicy: UiMemoryPolicy;
  /** 当前会话勾选的技能 / 连接器 / 专家。 */
  tools: { skills: string[]; connectors: string[]; experts: string[] };
  skills: ComposerSkillOption[];
  connectors: ComposerConnectorOption[];
  experts: ComposerExpertOption[];
  marketExperts: ComposerExpertMarketOption[];
  pickedFile: PickedFile | null;
  onPickFile(): void;
  onPasteAttach?(files: File[]): Promise<string[]>;
  onPasteAttachError?(message: string): void;
  onOpenAttachment?(path: string): void;
  loadAttachmentPreview?(path: string): Promise<string | null>;
  onMemoryPolicyChange(policy: UiMemoryPolicy): void;
  onOpenMemorySettings?(): void;
  onInstallExpert?(id: string): void;
  onUploadSkill?(): void;
  onUploadExpert?(): void;
  onManageSkills?(): void;
  onManageConnectors?(): void;
  onManageExperts?(): void;
  onOpenSkillDetail?(name: string): void;
  onOpenConnectorDetail?(name: string): void;
  onOpenExpertDetail?(id: string): void;
  onOpenSettings?(): void;
  modelEfforts?: Record<string, number>;
  onModelEffortChange?(modelId: string, budget: number): void;
  modelContexts?: Record<string, number>;
  onModelContextChange?(modelId: string, tokens: number): void;
  globalEffort?: number;
  onGlobalEffortChange?(budget: number): void;
}

interface Props {
  onNotify(level: "info" | "error", message: string, opts?: { archive?: boolean }): void;
  /** 与首页「选择工作空间」同一套系统目录对话框。取消时返回 null。 */
  onPickWorkspace(): Promise<string | null>;
  /** 在当前工作区开一轮真实执行，不切换到主页，也不写入工作区任务列表。 */
  onRunNow(job: {
    jobId: string;
    /** 这次触发对应的执行记录 id；主进程用它把 run 绑到这一行。 */
    fireId?: string;
    prompt: string;
    workspacePath: string;
    pick: import("../automation/automation-model").JobComposerPick;
  }): void;
  /** 主进程正在推送的会话。任务日志用它显示这次执行，不跳主页。 */
  conversation: import("@laji/client-core/shared/model").ConversationState;
  onHideRun(runId: string): void;
  onReplay(runId: string): void;
  onApprove(runId: string, callId: string, choice: import("@laji/client-core/shared/messages").ApprovalChoice): void;
  onDecidePlan(runId: string, callId: string, choice: import("@laji/client-core/shared/messages").PlanChoice, editedPlan: string): void;
  /** Main-process cron fired; reload fires from disk. */
  jobsSyncNonce?: number;
  composerModels: import("@laji/client-core/shared/model").ModelOption[];
  composerModelId: string;
  composerSandboxScope: import("@laji/client-core/shared/run-policy").UiSandboxScope;
  composerChrome: AutomationComposerChrome;
}

type SortKey = "title" | "schedule" | "created" | "next" | "last" | "status";

/** `automation:jobs:save` payload, shared by the autosave effect and the manual trigger. */
function jobsSavePayload(
  jobs: ScheduledJobRow[],
  fireLogs: Record<string, ScheduledFireRow[]>,
) {
  return jobs.map((job) => ({
    ...job,
    fires: (fireLogs[job.id] ?? []).map((fire) => ({
      id: fire.id,
      at: fire.at,
      status: fire.status,
      label: fire.label,
      duration: fire.duration,
      note: fire.note,
      runId: fire.runId,
    })),
  }));
}

function pathBaseName(path: string): string {
  const norm = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const slash = norm.lastIndexOf("/");
  return (slash >= 0 ? norm.slice(slash + 1) : norm) || path;
}

function SortMark({ dir }: { dir: "asc" | "desc" | "none" }) {
  return (
    <svg className={`nd-auto-sort ${dir}`} viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <path className="up" d="M4.2 6.4 8 2.6l3.8 3.8" />
      <path className="down" d="M4.2 9.6 8 13.4l3.8-3.8" />
    </svg>
  );
}

function activeRange(from: string | undefined, until: string | undefined, toLabel: string): string {
  if (from && until) return `${from} ${toLabel} ${until}`;
  if (from) return from;
  if (until) return `${toLabel} ${until}`;
  return "—";
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^\d{2}:\d{2}$/;
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}$/;

function PickerField({
  kind,
  value,
  ariaLabel,
  wide,
  narrow,
  onChange,
}: {
  kind: "date" | "time" | "datetime-local";
  value: string;
  ariaLabel: string;
  wide?: boolean;
  narrow?: boolean;
  onChange(value: string): void;
}) {
  const nativeRef = useRef<HTMLInputElement>(null);
  const placeholder = kind === "time" ? "HH:mm" : kind === "date" ? "YYYY-MM-DD" : "YYYY-MM-DD HH:mm";
  const shown = kind === "datetime-local" ? value.replace("T", " ") : value;
  const nativeValue =
    kind === "datetime-local"
      ? DATETIME_RE.test(value)
        ? value.replace(" ", "T").slice(0, 16)
        : ""
      : kind === "date"
        ? DATE_RE.test(value)
          ? value
          : ""
        : TIME_RE.test(value)
          ? value
          : "";
  return (
    <span className={`nd-auto-control nd-auto-dt${wide ? " wide" : ""}${narrow ? " narrow" : ""}`}>
      <input
        type="text"
        value={shown}
        placeholder={placeholder}
        aria-label={ariaLabel}
        spellCheck={false}
        onChange={(e) => onChange(kind === "datetime-local" ? e.target.value.replace(" ", "T") : e.target.value)}
      />
      <button
        type="button"
        className="nd-auto-dt-btn"
        aria-label={ariaLabel}
        onClick={() => {
          const el = nativeRef.current;
          if (!el) return;
          if (typeof el.showPicker === "function") void el.showPicker();
          else el.click();
        }}
      >
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <rect x="2.2" y="3.2" width="11.6" height="10.4" rx="1.4" fill="none" stroke="currentColor" strokeWidth="1.2" />
          <path d="M2.2 6.4h11.6M5.2 2v2.4M10.8 2v2.4" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
        </svg>
      </button>
      <input
        ref={nativeRef}
        className="nd-auto-dt-native"
        type={kind}
        value={nativeValue}
        tabIndex={-1}
        aria-hidden="true"
        onChange={(e) => onChange(e.target.value)}
      />
    </span>
  );
}

function OpsMenu({ anchor, onClose, children }: { anchor: DOMRect; onClose(): void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState({ top: anchor.bottom + 4, left: anchor.left });

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const pad = 8;
    const height = el.offsetHeight;
    const width = el.offsetWidth;
    let top = anchor.bottom + 4;
    if (top + height > window.innerHeight - pad) top = Math.max(pad, anchor.top - height - 4);
    let left = anchor.right - width;
    if (left < pad) left = pad;
    if (left + width > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - width - pad);
    setBox({ top, left });
  }, [anchor]);

  useEffect(() => {
    const onPointer = (e: MouseEvent) => {
      const target = e.target;
      if (ref.current?.contains(target as Node)) return;
      if (target instanceof Element && target.closest(".nd-auto-more")) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    const id = window.setTimeout(() => document.addEventListener("mousedown", onPointer), 0);
    window.addEventListener("keydown", onKey);
    window.addEventListener("scroll", onClose, true);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener("mousedown", onPointer);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("scroll", onClose, true);
    };
  }, [onClose]);

  return createPortal(
    <div ref={ref} className="nd-auto-menu" role="menu" style={{ top: box.top, left: box.left }}>
      {children}
    </div>,
    document.body,
  );
}

export function AutomatedTasksView({
  onNotify,
  onPickWorkspace,
  onRunNow,
  conversation,
  onHideRun,
  onReplay,
  onApprove,
  onDecidePlan,
  jobsSyncNonce = 0,
  composerModels,
  composerModelId,
  composerSandboxScope,
  composerChrome,
}: Props) {
  const t = useT();
  const [view, setView] = useState<AutomationView>("list");
  const [jobs, setJobs] = useState<ScheduledJobRow[]>([]);
  const [jobsHydrated, setJobsHydrated] = useState(false);
  const jobsReady = useRef(false);
  const [fireLogs, setFireLogs] = useState<Record<string, ScheduledFireRow[]>>({});
  const [activeId, setActiveId] = useState("");
  const [activeFireId, setActiveFireId] = useState<string | null>(null);
  const [runFrom, setRunFrom] = useState<"list" | "logs">("list");
  const [templateTab, setTemplateTab] = useState("all");
  const [editingId, setEditingId] = useState<string | null>(null);
  const makeBlankDraft = useCallback((): JobDraft => {
    return {
      ...blankDraft(),
      mode: composerChrome.mode,
      modelId: composerModelId,
      sandboxScope: composerSandboxScope,
      skills: [...composerChrome.tools.skills],
      connectors: [...composerChrome.tools.connectors],
      expertIds: [...composerChrome.tools.experts],
      memoryPolicy: composerChrome.memoryPolicy,
    };
  }, [composerChrome, composerModelId, composerSandboxScope]);

  const [draft, setDraft] = useState<JobDraft>(() => makeBlankDraft());
  const [formError, setFormError] = useState<string>("");
  const [deleteTarget, setDeleteTarget] = useState<ScheduledJobRow | null>(null);
  const [openMenuId, setOpenMenuId] = useState<string | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<DOMRect | null>(null);

  const reloadJobsFromDisk = useCallback(() => {
    return invoke("automation:jobs:list", {}).then((res) => {
      if (!res.stored) {
        setJobs([]);
        setFireLogs({});
        return;
      }
      const logs: Record<string, ScheduledFireRow[]> = {};
      setJobs(
        res.jobs.map((row) => {
          const { fires, ...rest } = row;
          logs[row.id] = (fires ?? []).map((fire) => ({
            id: fire.id,
            at: fire.at,
            status: fire.status,
            label: "",
            duration: fire.duration,
            note: fire.note,
            runId: fire.runId,
          }));
          const pick = normalizeJobPick(rest.pick);
          const lastFromFires = latestFireAt(logs[row.id]);
          const legacyLast = typeof rest.last === "string" ? rest.last.trim() : "";
          const last = lastFromFires || (/^\d{4}-\d{2}-\d{2}\s/.test(legacyLast) ? legacyLast : "");
          return {
            ...rest,
            last,
            createdAtMs: inferScheduledJobCreatedAtMs(row.id, row.createdAtMs),
            sched: { ...blankSchedule(), ...(rest.sched as Partial<ReturnType<typeof blankSchedule>>) },
            pick,
          };
        }),
      );
      setFireLogs(logs);
      for (const rows of Object.values(logs)) {
        for (const fire of rows) {
          if (fire.runId) onHideRun(fire.runId);
        }
      }
    });
  }, [onHideRun]);

  useEffect(() => {
    let cancel = false;
    void invoke("automation:fires:reconcile", {})
      .then(() => {
        if (cancel) return;
        return reloadJobsFromDisk();
      })
      .catch(() => reloadJobsFromDisk())
      .catch((e) => {
        if (!cancel) onNotify("error", e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancel) {
          jobsReady.current = true;
          setJobsHydrated(true);
        }
      });
    return () => {
      cancel = true;
    };
  }, [onNotify, reloadJobsFromDisk]);

  // 有执行中的行时把对账轮询加快：状态/耗时与 runId 才能跟着跑动，而不是 20s 一跳。
  const hasRunningFire = useMemo(
    () => Object.values(fireLogs).some((rows) => rows.some((fire) => fire.status === "running")),
    [fireLogs],
  );
  useEffect(() => {
    if (!jobsReady.current) return;
    const timer = setInterval(() => {
      void invoke("automation:fires:reconcile", {})
        .then(() => reloadJobsFromDisk())
        .catch(() => {});
    }, hasRunningFire ? 5_000 : 20_000);
    return () => clearInterval(timer);
  }, [hasRunningFire, reloadJobsFromDisk]);

  useEffect(() => {
    if (!jobsSyncNonce) return;
    void reloadJobsFromDisk().catch(() => {});
  }, [jobsSyncNonce, reloadJobsFromDisk]);

  useEffect(() => {
    if (!jobsReady.current) return;
    void invoke("automation:jobs:save", {
      jobs: jobsSavePayload(jobs, fireLogs),
    }).catch((e) => {
      onNotify("error", e instanceof Error ? e.message : String(e));
    });
  }, [fireLogs, jobs, onNotify]);

  const [listQ, setListQ] = useState("");
  const [listStatus, setListStatus] = useState<"all" | "on" | "off">("all");
  const [listWs, setListWs] = useState("all");
  const [sortKey, setSortKey] = useState<SortKey>("created");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(10);

  useEffect(() => {
    if (!jobsHydrated) return;
    if (activeId && jobs.some((j) => j.id === activeId)) return;
    setActiveId(jobs[0]?.id ?? "");
  }, [activeId, jobs, jobsHydrated]);

  const activeJob = jobs.find((j) => j.id === activeId) ?? jobs[0];

  /**
   * 自动化 run 跑在它自己的会话里，不在当前 conversation 中。进详情页时主动把该 run
   * 拉进会话，否则运行期间只会一直显示「尚无执行记录」。
   */
  const replayedRunIds = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (view !== "run") return;
    const job = jobs.find((j) => j.id === activeId) ?? jobs[0];
    if (!job) return;
    const fires = fireLogs[job.id] ?? [];
    const fire = activeFireId
      ? fires.find((f) => f.id === activeFireId)
      : fires.find((f) => f.status === "success" || f.status === "running");
    const runId = fire?.runId.trim();
    if (!runId) return;
    if (conversation.runs.some((run) => run.runId === runId)) return;
    if (replayedRunIds.current.has(runId)) return;
    replayedRunIds.current.add(runId);
    onReplay(runId);
  }, [view, jobs, activeId, activeFireId, fireLogs, conversation, onReplay]);

  const defaultWorkspaceLabel = t("automation.form.workspace.default");
  const workspaceLabel = useCallback(
    (job: ScheduledJobRow) => {
      const path = job.workspacePath.trim();
      if (path) return job.workspace.trim() || pathBaseName(path);
      return defaultWorkspaceLabel;
    },
    [defaultWorkspaceLabel],
  );

  const workspaces = useMemo(() => [...new Set(jobs.map((j) => workspaceLabel(j)))], [jobs, workspaceLabel]);

  const filteredJobs = useMemo(() => {
    let rows = jobs.slice();
    const q = listQ.trim().toLowerCase();
    if (q) {
      rows = rows.filter(
        (j) =>
          j.title.toLowerCase().includes(q) ||
          workspaceLabel(j).toLowerCase().includes(q) ||
          j.cron.includes(q),
      );
    }
    if (listStatus === "on") rows = rows.filter((j) => j.enabled);
    if (listStatus === "off") rows = rows.filter((j) => !j.enabled);
    if (listWs !== "all") rows = rows.filter((j) => workspaceLabel(j) === listWs);
    const dir = sortDir === "asc" ? 1 : -1;
    rows.sort((a, b) => {
      if (sortKey === "title") return dir * a.title.localeCompare(b.title, "zh");
      if (sortKey === "schedule") {
        return (
          dir *
          formatScheduleSummary(a.sched, a.cron, t).localeCompare(formatScheduleSummary(b.sched, b.cron, t), "zh")
        );
      }
      if (sortKey === "status") return dir * (Number(b.enabled) - Number(a.enabled));
      if (sortKey === "last") {
        return (
          dir *
          (lastExecutionSortMs(fireLogs[a.id], a.last) - lastExecutionSortMs(fireLogs[b.id], b.last))
        );
      }
      if (sortKey === "created") return dir * (jobCreatedAtMs(a) - jobCreatedAtMs(b));
      if (sortKey === "next") {
        const an = a.enabled ? nextTriggerLabel({ ...a, fires: fireLogs[a.id] ?? [] }) : "zz";
        const bn = b.enabled ? nextTriggerLabel({ ...b, fires: fireLogs[b.id] ?? [] }) : "zz";
        return dir * an.localeCompare(bn, "zh");
      }
      return 0;
    });
    return rows;
  }, [fireLogs, jobs, listQ, listStatus, listWs, sortKey, sortDir, t, workspaceLabel]);

  const total = filteredJobs.length;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const pageSafe = Math.min(page, pages);
  const slice = filteredJobs.slice((pageSafe - 1) * pageSize, pageSafe * pageSize);

  const templates = useMemo(() => {
    if (templateTab === "all") return JOB_TEMPLATES;
    return JOB_TEMPLATES.filter((x) => x.category === templateTab);
  }, [templateTab]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir(key === "created" ? "desc" : "asc");
    }
  };

  const runAction = useCallback(
    (id: string, act: string) => {
      const job = jobs.find((j) => j.id === id);
      if (!job) return;
      setOpenMenuId(null);
      setMenuAnchor(null);
      if (act === "edit") {
        setEditingId(id);
        setDraft({
          title: job.title,
          prompt: job.prompt,
          workspacePath: job.workspacePath.trim(),
          ...job.sched,
          ...(job.pick ?? blankPick()),
        });
        setFormError("");
        setView("form");
        return;
      }
      if (act === "once") {
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, "0");
        const fire: ScheduledFireRow = {
          id: `f-${now.getTime()}`,
          at: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`,
          status: "running",
          label: "",
          duration: "—",
          note: "",
          runId: "",
        };
        const nextLogs = { ...fireLogs, [id]: [fire, ...(fireLogs[id] ?? [])] };
        setFireLogs(nextLogs);
        setActiveId(id);
        setView("logs");
        // 先把这一行落盘，主进程才能按 fireId 把这次 run 绑到它上面；否则要等轮询才有 runId，
        // 日志行的「回放」与详情页在这一段时间里都是空的。
        void invoke("automation:jobs:save", { jobs: jobsSavePayload(jobs, nextLogs) })
          .catch(() => {})
          .then(() =>
            onRunNow({
              jobId: id,
              fireId: fire.id,
              prompt: job.prompt,
              workspacePath: job.workspacePath,
              pick: normalizeJobPick(job.pick),
            }),
          );
        return;
      }
      if (act === "start") {
        setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, enabled: true } : j)));
        onNotify("info", t("automation.toast.started", { title: job.title }));
        return;
      }
      if (act === "stop") {
        setJobs((prev) => prev.map((j) => (j.id === id ? { ...j, enabled: false } : j)));
        onNotify("info", t("automation.toast.stopped", { title: job.title }));
        return;
      }
      if (act === "logs") {
        setActiveId(id);
        setView("logs");
        return;
      }
      if (act === "delete") setDeleteTarget(job);
    },
    [fireLogs, jobs, onNotify, onRunNow, t],
  );

  const openTemplate = (tpl: JobTemplate) => {
    setEditingId(null);
    setDraft({
      ...blankSchedule(),
      title: t(tpl.titleKey),
      prompt: t(tpl.promptKey),
      freq: tpl.freq,
      every: (tpl.every as ScheduleEvery | undefined) ?? "day",
      weekday: tpl.weekday ?? "1",
      time: tpl.time ?? "07:09",
      intervalN: tpl.intervalN ?? "6",
      intervalUnit: tpl.intervalUnit ?? "hour",
      once: tpl.once ?? "",
      ...blankPick(),
      mode: tpl.mode,
      workspacePath: "",
    });
    setFormError("");
    setView("form");
  };

  const scheduleErrorText = (code: ScheduleBuildError) => {
    if (code === "dateOrder") return t("automation.form.err.dateOrder");
    if (code === "onceRequired") return t("automation.form.err.once");
    if (code === "intervalMin") return t("automation.form.err.intervalMin");
    return t("automation.form.err.interval");
  };

  const saveForm = () => {
    const title = draft.title.trim();
    const prompt = draft.prompt.trim();
    if (!title) {
      setFormError(t("automation.form.err.name"));
      return;
    }
    if (!prompt) {
      setFormError(t("automation.form.err.prompt"));
      return;
    }
    if (draft.freq === "once" && !DATETIME_RE.test(draft.once)) {
      setFormError(t("automation.form.err.datetime"));
      return;
    }
    if (draft.freq === "cron" && !TIME_RE.test(draft.time)) {
      setFormError(t("automation.form.err.time"));
      return;
    }
    if ((draft.from && !DATE_RE.test(draft.from)) || (draft.until && !DATE_RE.test(draft.until))) {
      setFormError(t("automation.form.err.date"));
      return;
    }
    const built = buildSchedule(draft, t);
    if (!built.ok) {
      setFormError(scheduleErrorText(built.error));
      return;
    }
    const workspacePath = draft.workspacePath.trim();
    const workspace = workspacePath ? pathBaseName(workspacePath) : defaultWorkspaceLabel;
    if (editingId) {
      setJobs((prev) =>
        prev.map((j) =>
          j.id === editingId
            ? {
                ...j,
                title,
                prompt,
                workspace,
                workspacePath,
                schedule: built.schedule,
                cron: built.cron,
                next: built.next,
                sched: scheduleOf(draft),
                pick: normalizeJobPick({
                  mode: draft.mode,
                  skills: draft.skills,
                  connectors: draft.connectors,
                  expertIds: draft.expertIds,
                  modelId: draft.modelId,
                  sandboxScope: draft.sandboxScope,
                  attachmentPaths: draft.attachmentPaths,
                  memoryPolicy: draft.memoryPolicy,
                }),
              }
            : j,
        ),
      );
      onNotify("info", t("automation.toast.saved"), { archive: false });
    } else {
      const createdAtMs = Date.now();
      const row: ScheduledJobRow = {
        id: `job-${createdAtMs}`,
        title,
        prompt,
        workspace,
        workspacePath,
        schedule: built.schedule,
        cron: built.cron,
        tz: "Asia/Shanghai",
        mode: "",
        next: built.next,
        last: "",
        enabled: true,
        createdAtMs,
        sched: scheduleOf(draft),
        pick: normalizeJobPick({
          mode: draft.mode,
          skills: draft.skills,
          connectors: draft.connectors,
          expertIds: draft.expertIds,
          modelId: draft.modelId,
          sandboxScope: draft.sandboxScope,
          attachmentPaths: draft.attachmentPaths,
          memoryPolicy: draft.memoryPolicy,
        }),
      };
      setJobs((prev) => [row, ...prev]);
      onNotify("info", t("automation.toast.created"));
    }
    setEditingId(null);
    setDraft(makeBlankDraft());
    setFormError("");
    setView("list");
  };

  const patchDraft = (patch: Partial<JobDraft>) => {
    setDraft((cur) => ({ ...cur, ...patch }));
    setFormError("");
  };

  const chooseWorkspace = () => {
    void onPickWorkspace().then((picked) => {
      if (!picked) return;
      patchDraft({ workspacePath: picked });
    });
  };

  const sortState = (k: SortKey): "asc" | "desc" | "none" => (sortKey === k ? sortDir : "none");

  if (view === "run" && activeJob) {
    const fires = fireLogs[activeJob.id] ?? [];
    const fire = activeFireId ? fires.find((f) => f.id === activeFireId) : fires.find((f) => f.status === "success" || f.status === "running");
    const started = fire ? Number(fire.id.slice(2)) : NaN;
    const live = fire?.runId
      ? conversation.runs.find((run) => run.runId === fire.runId)
      : fire?.status === "running"
        ? [...conversation.runs].reverse().find((run) =>
            run.prompt.trim() === activeJob.prompt.trim() &&
            Number.isFinite(started) &&
            run.createdAtMs >= started - 60_000,
          )
        : undefined;
    const canned = !live && fire ? replayOf(activeJob.prompt, fire) : null;
    const shown = live ? { runs: [live] } : canned;
    return (
      <div className="nd-auto-page">
        <button
          type="button"
          className="nd-auto-back"
          onClick={() => {
            setView(runFrom === "logs" ? "logs" : "list");
            if (runFrom !== "logs") setActiveFireId(null);
          }}
        >
          {runFrom === "logs" ? t("automation.backLogs") : t("automation.backList")}
        </button>
        <div className="nd-auto-head">
          <div>
            <h1>{activeJob.title}</h1>
            <p>{fire ? `${fire.at} · ${fire.duration}` : `${jobScheduleLabel(activeJob, t)} · ${activeJob.tz}`}</p>
          </div>
        </div>
        {shown ? (
          <div className="nd-auto-replay">
            <Conversation
              conversation={shown}
              workspaceName={workspaceLabel(activeJob)}
              daemonBlocked={false}
              connectionDetail={null}
              onApprove={onApprove}
              onDecidePlan={onDecidePlan}
              onOpenDiff={() => undefined}
              onOpenFile={() => undefined}
              onOpenRun={() => undefined}
              onRestoreCheckpoint={() => undefined}
            />
          </div>
        ) : (
          <p className="nd-auto-empty">{t("automation.logs.empty")}</p>
        )}
      </div>
    );
  }

  if (view === "logs" && activeJob) {
    const rows: ScheduledFireRow[] = fireLogs[activeJob.id] ?? [];
    return (
      <div className="nd-auto-page">
        <button type="button" className="nd-auto-back" onClick={() => setView("list")}>
          {t("automation.backList")}
        </button>
        <div className="nd-auto-head">
          <div>
            <h1>{t("automation.logs.title")}</h1>
            <p>
              {activeJob.title} · {jobScheduleLabel(activeJob, t)}
            </p>
          </div>
        </div>
        <div className="nd-auto-sheet">
          <table className="nd-auto-table">
            <thead>
              <tr>
                <th>{t("automation.logs.col.at")}</th>
                <th>{t("automation.logs.col.result")}</th>
                <th>{t("automation.logs.col.duration")}</th>
                <th>{t("automation.logs.col.note")}</th>
                <th className="col-ops">{t("automation.col.ops")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={5} className="nd-auto-empty">
                    {t("automation.logs.empty")}
                  </td>
                </tr>
              ) : (
                rows.map((f) => (
                  <tr key={f.id}>
                    <td>{f.at}</td>
                    <td>
                      <span className={`nd-auto-log-${f.status}`}>{fireRowLabel(f, t)}</span>
                    </td>
                    <td>{f.duration}</td>
                    <td>{fireNoteDisplay(f.note, t)}</td>
                    <td className="col-ops">
                      {f.status === "success" || f.status === "running" || f.runId ? (
                        <button
                          type="button"
                          className="nd-auto-link"
                          onClick={() => {
                            setActiveFireId(f.id);
                            setRunFrom("logs");
                            setView("run");
                            if (f.runId) onReplay(f.runId);
                          }}
                        >
                          {t("automation.detail")}
                        </button>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  }

  if (view === "form") {
    const isEdit = Boolean(editingId);
    return (
      <div className="nd-auto-page">
        <div className="nd-auto-form-col">
        <div className="nd-auto-crumb">
          <button type="button" onClick={() => { setEditingId(null); setView("list"); }}>
            {t("automation.title")}
          </button>
          <span>/</span>
          <span>{isEdit ? t("automation.form.edit") : t("automation.form.new")}</span>
        </div>
        <div className="nd-auto-head">
          <h1>{isEdit ? t("automation.form.edit") : t("automation.form.new")}</h1>
          <div className="nd-auto-head-actions">
            <button type="button" className="nd-auto-btn" onClick={() => { setEditingId(null); setDraft(makeBlankDraft()); setFormError(""); setView("list"); }}>
              {t("common.cancel")}
            </button>
            <button type="button" className="nd-auto-btn primary" onClick={saveForm}>
              {isEdit ? t("automation.form.save") : t("automation.form.create")}
            </button>
          </div>
        </div>
        <form
          className="nd-auto-form"
          onSubmit={(e) => {
            e.preventDefault();
            saveForm();
          }}
        >
          <label className="nd-auto-name">
            <span>{t("automation.form.name")}</span>
            <input
              type="text"
              value={draft.title}
              placeholder={t("automation.form.namePlaceholder")}
              onChange={(e) => patchDraft({ title: e.target.value })}
            />
          </label>
          <div className="nd-auto-name">
            <span>{t("automation.form.workspace")}</span>
            <div className="nd-auto-ws">
              <button
                type="button"
                className="nd-workspace-foot"
                title={draft.workspacePath.trim() || defaultWorkspaceLabel}
                aria-label={
                  draft.workspacePath.trim()
                    ? t("automation.form.workspace.change")
                    : t("automation.form.workspace.pick")
                }
                onClick={chooseWorkspace}
              >
                <SpaceFolderIcon open size={13} />
                {draft.workspacePath.trim() ? pathBaseName(draft.workspacePath) : defaultWorkspaceLabel}
              </button>
              {draft.workspacePath.trim() ? (
                <div className="nd-auto-ws-meta">
                  <span className="nd-auto-ws-path" title={draft.workspacePath}>
                    {draft.workspacePath}
                  </span>
                  <button type="button" className="nd-auto-link" onClick={() => patchDraft({ workspacePath: "" })}>
                    {t("automation.form.workspace.useDefault")}
                  </button>
                </div>
              ) : null}
            </div>
          </div>
          <AutomationComposerBar
            value={draft.prompt}
            placeholder={t("automation.form.promptPlaceholder")}
            models={composerModels}
            fallbackModelId={composerModelId}
            skills={composerChrome.skills}
            connectors={composerChrome.connectors}
            experts={composerChrome.experts}
            marketExperts={composerChrome.marketExperts}
            pickedFile={composerChrome.pickedFile}
            onPickFile={composerChrome.onPickFile}
            onPasteAttach={composerChrome.onPasteAttach}
            onPasteAttachError={composerChrome.onPasteAttachError}
            onOpenAttachment={composerChrome.onOpenAttachment}
            loadAttachmentPreview={composerChrome.loadAttachmentPreview}
            onMemoryPolicyChange={composerChrome.onMemoryPolicyChange}
            onOpenMemorySettings={composerChrome.onOpenMemorySettings}
            onInstallExpert={composerChrome.onInstallExpert}
            onUploadSkill={composerChrome.onUploadSkill}
            onUploadExpert={composerChrome.onUploadExpert}
            onManageSkills={composerChrome.onManageSkills}
            onManageConnectors={composerChrome.onManageConnectors}
            onManageExperts={composerChrome.onManageExperts}
            onOpenSkillDetail={composerChrome.onOpenSkillDetail}
            onOpenConnectorDetail={composerChrome.onOpenConnectorDetail}
            onOpenExpertDetail={composerChrome.onOpenExpertDetail}
            onOpenSettings={composerChrome.onOpenSettings}
            efforts={composerChrome.modelEfforts}
            onEffortChange={composerChrome.onModelEffortChange}
            contexts={composerChrome.modelContexts}
            onContextChange={composerChrome.onModelContextChange}
            globalEffort={composerChrome.globalEffort}
            onGlobalEffortChange={composerChrome.onGlobalEffortChange}
            pick={{
              mode: draft.mode,
              skills: draft.skills,
              connectors: draft.connectors,
              expertIds: draft.expertIds,
              modelId: draft.modelId,
              sandboxScope: draft.sandboxScope,
              attachmentPaths: draft.attachmentPaths,
              memoryPolicy: draft.memoryPolicy,
            }}
            onPrompt={(prompt) => patchDraft({ prompt })}
            onPick={(pick) => patchDraft(pick)}
          />
          <div className="nd-auto-sched">
            <div className="nd-auto-sched-head">
              <div className="nd-auto-seg" role="tablist">
                {(["cron", "interval", "once"] as ScheduleFreq[]).map((freq) => (
                  <button
                    key={freq}
                    type="button"
                    className={draft.freq === freq ? "on" : ""}
                    onClick={() => patchDraft({ freq })}
                  >
                    {t(`automation.form.freq.${freq}`)}
                  </button>
                ))}
              </div>
            </div>
            {draft.freq === "interval" ? (
              <div className="nd-auto-sched-row">
                <span className="nd-auto-sched-k">{t("automation.form.interval")}</span>
                <div className="nd-auto-sched-line">
                  <span className="nd-auto-control">
                    <input
                      type="number"
                      min={1}
                      value={draft.intervalN}
                      onChange={(e) => patchDraft({ intervalN: e.target.value })}
                    />
                  </span>
                  <span className="nd-auto-control">
                    <select
                      value={draft.intervalUnit}
                      onChange={(e) => patchDraft({ intervalUnit: e.target.value as "hour" | "minute" })}
                    >
                      <option value="hour">{t("automation.form.unit.hour")}</option>
                      <option value="minute">{t("automation.form.unit.minute")}</option>
                    </select>
                  </span>
                </div>
              </div>
            ) : draft.freq === "once" ? (
              <div className="nd-auto-sched-row">
                <span className="nd-auto-sched-k">{t("automation.form.when")}</span>
                <div className="nd-auto-sched-line">
                  <PickerField
                    kind="datetime-local"
                    wide
                    value={draft.once}
                    ariaLabel={t("automation.form.when")}
                    onChange={(once) => patchDraft({ once })}
                  />
                </div>
              </div>
            ) : (
              <div className="nd-auto-sched-row">
                <span className="nd-auto-sched-k">{t("automation.form.repeat")}</span>
                <div className="nd-auto-sched-line">
                  <span className="nd-auto-control">
                    <select
                      value={draft.every}
                      onChange={(e) => patchDraft({ every: e.target.value as ScheduleEvery })}
                    >
                      <option value="day">{t("automation.form.every.day")}</option>
                      <option value="weekday">{t("automation.form.every.weekday")}</option>
                      <option value="week">{t("automation.form.every.week")}</option>
                    </select>
                  </span>
                  {draft.every === "week" ? (
                    <span className="nd-auto-control">
                      <select value={draft.weekday} onChange={(e) => patchDraft({ weekday: e.target.value })}>
                        {["1", "2", "3", "4", "5", "6", "0"].map((d) => (
                          <option key={d} value={d}>
                            {t(`automation.form.weekday.${d}` as "automation.form.weekday.1")}
                          </option>
                        ))}
                      </select>
                    </span>
                  ) : null}
                  <PickerField
                    kind="time"
                    narrow
                    value={draft.time}
                    ariaLabel={t("automation.form.repeat")}
                    onChange={(time) => patchDraft({ time })}
                  />
                </div>
              </div>
            )}
            <div className="nd-auto-sched-row">
              <span className="nd-auto-sched-k">{t("automation.form.active")}</span>
              <div className="nd-auto-sched-line">
                <PickerField
                  kind="date"
                  value={draft.from}
                  ariaLabel={t("automation.form.from")}
                  onChange={(from) => patchDraft({ from })}
                />
                <span className="nd-auto-sched-hint">{t("automation.form.to")}</span>
                <PickerField
                  kind="date"
                  value={draft.until}
                  ariaLabel={t("automation.form.until")}
                  onChange={(until) => patchDraft({ until })}
                />
              </div>
            </div>
          </div>
          {formError ? <p className="nd-auto-err">{formError}</p> : null}
        </form>
        </div>
      </div>
    );
  }

  return (
    <div className="nd-auto-page">
      <div className="nd-auto-head">
        <h1>{t("automation.title")}</h1>
        <div className="nd-auto-head-actions">
          <button
            type="button"
            className="nd-auto-btn primary"
            onClick={() => {
              setEditingId(null);
              setDraft(makeBlankDraft());
              setFormError("");
              setView("form");
            }}
          >
            {t("automation.new")}
          </button>
        </div>
      </div>

      {!jobsHydrated ? (
        <div className="session-loading nd-auto-loading" role="status">
          <span className="spinner" aria-hidden />
          <span>{t("automation.loading")}</span>
        </div>
      ) : (
        <>
      <div className="nd-auto-toolbar">
        <input
          type="search"
          className="nd-auto-search"
          placeholder={t("automation.searchPlaceholder")}
          value={listQ}
          onChange={(e) => {
            setListQ(e.target.value);
            setPage(1);
          }}
        />
        <select
          value={listStatus}
          onChange={(e) => {
            setListStatus(e.target.value as "all" | "on" | "off");
            setPage(1);
          }}
        >
          <option value="all">{t("automation.filter.status.all")}</option>
          <option value="on">{t("automation.filter.status.on")}</option>
          <option value="off">{t("automation.filter.status.off")}</option>
        </select>
        <select
          value={listWs}
          onChange={(e) => {
            setListWs(e.target.value);
            setPage(1);
          }}
        >
          <option value="all">{t("automation.filter.workspace.all")}</option>
          {workspaces.map((w) => (
            <option key={w} value={w}>
              {w}
            </option>
          ))}
        </select>
        <button
          type="button"
          className="nd-auto-btn"
          onClick={() => {
            void invoke("automation:fires:reconcile", {})
              .then(() => reloadJobsFromDisk())
              .then(() => onNotify("info", t("automation.toast.refreshed")))
              .catch((e) => onNotify("error", e instanceof Error ? e.message : String(e)));
          }}
        >
          {t("automation.refresh")}
        </button>
      </div>

      <div className="nd-auto-sheet">
        <table className="nd-auto-table">
          <thead>
            <tr>
              <th>
                <button type="button" className="nd-auto-th-sort" onClick={() => toggleSort("title")}>
                  {t("automation.col.task")}
                  <SortMark dir={sortState("title")} />
                </button>
              </th>
              <th>
                <button type="button" className="nd-auto-th-sort" onClick={() => toggleSort("schedule")}>
                  {t("automation.col.schedule")}
                  <SortMark dir={sortState("schedule")} />
                </button>
              </th>
              <th>{t("automation.col.active")}</th>
              <th>
                <button type="button" className="nd-auto-th-sort" onClick={() => toggleSort("created")}>
                  {t("automation.col.created")}
                  <SortMark dir={sortState("created")} />
                </button>
              </th>
              <th>
                <button type="button" className="nd-auto-th-sort" onClick={() => toggleSort("next")}>
                  {t("automation.col.next")}
                  <SortMark dir={sortState("next")} />
                </button>
              </th>
              <th>
                <button type="button" className="nd-auto-th-sort" onClick={() => toggleSort("last")}>
                  {t("automation.col.last")}
                  <SortMark dir={sortState("last")} />
                </button>
              </th>
              <th>
                <button type="button" className="nd-auto-th-sort" onClick={() => toggleSort("status")}>
                  {t("automation.col.status")}
                  <SortMark dir={sortState("status")} />
                </button>
              </th>
              <th className="col-ops">{t("automation.col.ops")}</th>
            </tr>
          </thead>
          <tbody>
            {slice.map((j) => (
              <tr key={j.id} className={j.enabled ? "" : "paused"}>
                <td>
                  <button type="button" className="nd-auto-task-link" onClick={() => runAction(j.id, "edit")}>
                    {j.title}
                  </button>
                  <div className="nd-auto-task-sub" title={j.workspacePath.trim() || undefined}>
                    {workspaceLabel(j)}
                  </div>
                </td>
                <td>
                  {formatScheduleSummary(j.sched, j.cron, t)}
                  <div className="nd-auto-cron">{j.cron}</div>
                </td>
                <td className="nd-auto-active">{activeRange(j.sched?.from, j.sched?.until, t("automation.form.to"))}</td>
                <td>{formatJobCreatedAt(jobCreatedAtMs(j))}</td>
                <td>{j.enabled ? nextTriggerLabel({ ...j, fires: fireLogs[j.id] ?? [] }) : "—"}</td>
                <td>
                  {lastExecutionDisplay(fireLogs[j.id], j.last, t("automation.last.never"))}
                </td>
                <td>
                  <span className="nd-auto-status">
                    <i className={`nd-dot ${j.enabled ? "ok" : "off"}`} />
                    {j.enabled ? t("automation.status.on") : t("automation.status.off")}
                  </span>
                </td>
                <td className="col-ops">
                  <div className="nd-auto-ops">
                    <button
                      type="button"
                      className={`nd-auto-link ${j.enabled ? "danger" : "ok"}`}
                      onClick={() => runAction(j.id, j.enabled ? "stop" : "start")}
                    >
                      {j.enabled ? t("automation.stop") : t("automation.start")}
                    </button>
                    <div className="nd-auto-more-wrap">
                      <button
                        type="button"
                        className="nd-auto-more"
                        aria-label={t("automation.more")}
                        aria-expanded={openMenuId === j.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (openMenuId === j.id) {
                            setOpenMenuId(null);
                            setMenuAnchor(null);
                            return;
                          }
                          setOpenMenuId(j.id);
                          setMenuAnchor(e.currentTarget.getBoundingClientRect());
                        }}
                      >
                        ···
                      </button>
                      {openMenuId === j.id && menuAnchor ? (
                        <OpsMenu anchor={menuAnchor} onClose={() => { setOpenMenuId(null); setMenuAnchor(null); }}>
                          <button
                            type="button"
                            role="menuitem"
                            onMouseDown={(e) => {
                              e.preventDefault();
                              e.stopPropagation();
                              runAction(j.id, "once");
                            }}
                          >
                            {t("automation.runOnce")}
                          </button>
                          <button type="button" role="menuitem" onClick={() => runAction(j.id, "edit")}>
                            {t("automation.edit")}
                          </button>
                          <button type="button" role="menuitem" onClick={() => runAction(j.id, "logs")}>
                            {t("automation.logs.title")}
                          </button>
                          <div className="nd-auto-menu-sep" />
                          <button type="button" role="menuitem" className="danger" onClick={() => runAction(j.id, "delete")}>
                            {t("automation.delete")}
                          </button>
                        </OpsMenu>
                      ) : null}
                    </div>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="nd-auto-pager">
          <span>{t("automation.pager.total", { n: total })}</span>
          <div className="nd-auto-pager-right">
            <span>{t("automation.pager.pageSize")}</span>
            <select
              value={pageSize}
              onChange={(e) => {
                setPageSize(Number(e.target.value));
                setPage(1);
              }}
            >
              {[5, 10, 20, 50].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
            <div className="nd-auto-page-btns">
              <button type="button" disabled={pageSafe <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                ‹
              </button>
              <span className="nd-auto-page-indicator">
                {pageSafe} / {pages}
              </span>
              <button type="button" disabled={pageSafe >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))}>
                ›
              </button>
            </div>
          </div>
        </div>
      </div>

      <section className="nd-auto-templates">
        <div className="nd-auto-templates-head">
          <h2>{t("automation.templates.title")}</h2>
          <div className="nd-auto-template-tabs" role="tablist">
            {TEMPLATE_CATEGORIES.map((c) => (
              <button
                key={c.id}
                type="button"
                role="tab"
                aria-selected={templateTab === c.id}
                className={templateTab === c.id ? "on" : ""}
                onClick={() => setTemplateTab(c.id)}
              >
                {t(c.labelKey)}
              </button>
            ))}
          </div>
        </div>
        <div className="nd-auto-template-grid">
          {templates.length === 0 ? (
            <p className="nd-auto-empty">{t("automation.templates.empty")}</p>
          ) : (
            templates.map((tpl) => (
              <button key={tpl.id} type="button" className="nd-auto-tcard" onClick={() => openTemplate(tpl)}>
                <Icon name="layers" size={18} />
                <span>
                  <strong>{t(tpl.titleKey)}</strong>
                  <span>{t(tpl.blurbKey)}</span>
                </span>
              </button>
            ))
          )}
        </div>
      </section>
        </>
      )}

      {deleteTarget ? (
        <ConfirmDialog
          title={t("automation.deleteConfirmTitle", { title: deleteTarget.title })}
          message={t("automation.deleteConfirmBody")}
          danger
          onConfirm={() => {
            setJobs((prev) => prev.filter((j) => j.id !== deleteTarget.id));
            setDeleteTarget(null);
            onNotify("info", t("automation.toast.deleted"));
          }}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}
    </div>
  );
}
