/**
 * 工作台工作区绑定：一个皮肤（spec）绑一个工作区，那里的会话只属于这个皮肤。
 *
 * 为什么不进主进程 state：绑定是「这个皮肤怎么用」的本地偏好，不参与会话与文件事实；
 * 写 localStorage 让主 Agent 侧栏（App.tsx）与皮肤侧栏读同一份，不必新增 IPC。
 * 过滤在两侧都要做——皮肤侧只列绑定的那份，Agent 侧要把绑定的整个排除掉。
 */

const KEY = "laji.studio.workspaces";

/** specId → 工作区绝对路径。 */
type Bindings = Record<string, string>;

const subscribers = new Set<() => void>();

let cache: Bindings | null = null;
/** `studioBoundPaths()` 的快照引用：store 要求同一份数据给同一个数组，否则会无限重渲染。 */
let pathsCache: readonly string[] | null = null;

function read(): Bindings {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return {};
    const out: Bindings = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && v.trim() !== "") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function load(): Bindings {
  if (cache === null) cache = read();
  return cache;
}

function changed(): void {
  pathsCache = null;
  for (const cb of subscribers) cb();
}

export function subscribeBinding(cb: () => void): () => void {
  subscribers.add(cb);
  return () => subscribers.delete(cb);
}

/** 该皮肤绑定的工作区；没绑就是 null（侧栏此时不列任何会话）。 */
export function boundWorkspaceOf(specId: string): string | null {
  return load()[specId] ?? null;
}

export function bindWorkspace(specId: string, workspacePath: string | null): void {
  const next = { ...load() };
  if (workspacePath && workspacePath.trim() !== "") next[specId] = workspacePath;
  else delete next[specId];
  if (JSON.stringify(next) === JSON.stringify(load())) return;
  cache = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* 存不进去也要让本次会话生效，下次启动再丢 */
  }
  changed();
}

/**
 * 被某个皮肤占用的工作区路径（去重）。
 *
 * 主 Agent 侧栏据此隐藏：工作台的会话是「这个皮肤里的东西」，
 * 混进 Agent 侧栏只会让列表里突然多出一堆陌生标题。
 */
export function studioBoundPaths(): readonly string[] {
  if (pathsCache !== null) return pathsCache;
  const uniq: string[] = [];
  for (const p of Object.values(load())) {
    if (!uniq.includes(p)) uniq.push(p);
  }
  pathsCache = uniq;
  return uniq;
}

/** 路径比较要忽略大小写与结尾分隔符 —— Windows 上 `C:\a` 与 `C:\a\` 是同一个。 */
export function sameWorkspace(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const norm = (p: string) => p.replace(/[\\/]+$/, "").replace(/\//g, "\\").toLowerCase();
  return norm(a) === norm(b);
}

/** 这个工作区是不是被别的皮肤占着（Agent 侧栏用）。 */
export function isStudioBoundPath(path: string | null | undefined): boolean {
  if (!path) return false;
  return studioBoundPaths().some((p) => sameWorkspace(p, path));
}
