/**
 * Read-through cache for the read-only git channels — the piece IDEA gets for free
 * from its long-lived VFS + git4idea change tracker. Panels are opened many times
 * per session (commit tab, log tab, conflict tab, branch chip) and every open used
 * to spawn its own `git` children; a warm snapshot turns the repeats into memory
 * reads.
 *
 * Why this matters on the machines this app targets: one `git` spawn costs
 * ~0.7-1.4 s of Windows *process creation* (git's own CPU is ~0.1 s — see the
 * probeRepo comment in git-diff.ts), so a panel that fans out to
 * status + log + unmerged + conflictSource paid several seconds on every open,
 * and two viewers opened together paid for the same answer twice.
 *
 * Freshness is *not* a short TTL race — that would defeat the point. The cache is
 * dropped by:
 *   - every git write channel (commit / checkout / merge / add / rollback / …),
 *   - every workspace file write (the editor saving a buffer changes `git status`),
 *   - the window regaining focus (an external editor or terminal may have moved
 *     the tree while we were in the background) — exactly IDEA's refresh trigger.
 * The TTL below is only a last-resort backstop for the cases neither signal sees.
 */

interface CacheEntry {
  /** Wall clock of the call that produced `value` (ms since epoch). */
  at: number;
  value: unknown;
}

const entries = new Map<string, CacheEntry>();
/** Chats started before the latest invalidation must not be shared with new callers. */
const inflight = new Map<string, Promise<unknown>>();
/** Bumped by `invalidateGitCache`; a load that started under an older generation
 *  still answers its own caller but its result is never stored. */
let generation = 0;

/** Channels safe to serve from memory, with their backstop TTL (ms).
 *  Anything not listed here (diffs, per-file reads, previews built from a ref)
 *  runs uncached — their answers are either cheap enough or too ref-specific.
 *
 *  8 s is deliberately a little shorter than the 10 s badge / file-tree poll in the
 *  renderer: each poll therefore refreshes the snapshot, and every panel opened in
 *  between is served from it. A TTL longer than the poll would freeze the badge on
 *  a stale snapshot, because the poll itself would keep hitting the cache. */
export const GIT_READ_TTL: Readonly<Record<string, number>> = {
  "git:status": 8_000,
  "git:branch": 8_000,
  "git:log": 8_000,
  "git:unmergedFiles": 8_000,
  "git:conflictSource": 8_000,
  "git:squashUndoInfo": 8_000,
};

/** Cache key for a read channel, or null when the channel is not cacheable.
 *  Params participate so `git:log {limit:200}` and `git:log {limit:1}` never
 *  answer each other. */
export function gitReadKey(method: string, workspace: string, params: unknown): string | null {
  if (!(method in GIT_READ_TTL)) return null;
  return `${method}\u0000${workspace}\u0000${stableParams(params)}`;
}

/** JSON with sorted keys — two requests carrying the same options must share a key
 *  regardless of property order. */
function stableParams(params: unknown): string {
  if (params === null || params === undefined) return "";
  if (typeof params !== "object") return String(params);
  const entriesOf = Object.entries(params as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (entriesOf.length === 0) return "";
  return JSON.stringify(Object.fromEntries(entriesOf));
}

/**
 * Serve `load()` from memory when a fresh answer exists, share the answer between
 * callers that arrive while it is being computed (the log tab, the branch chip and
 * the commit tab all ask for status the moment a workspace opens), and otherwise
 * run it once.
 */
export async function cachedGitRead<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const hit = entries.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value as T;

  const shared = inflight.get(key);
  if (shared) return shared as Promise<T>;

  const startedAt = generation;
  const pending = load()
    .then((value) => {
      // A write landed while this was running: the answer predates it, so keep it
      // for the caller that asked first but do not serve it to anyone else.
      if (startedAt === generation) entries.set(key, { at: Date.now(), value });
      return value;
    })
    .finally(() => {
      if (inflight.get(key) === pending) inflight.delete(key);
    });
  inflight.set(key, pending);
  return pending;
}

/** Drop every cached snapshot. Called after a git write, a file write, on window
 *  focus, and on workspace switch. Pending loads are orphaned so a caller arriving
 *  after the write starts a fresh read instead of inheriting a pre-write answer. */
export function invalidateGitCache(): void {
  generation += 1;
  entries.clear();
  inflight.clear();
}

/** Test/diagnostic hook: how many snapshots are held right now. */
export function gitCacheSize(): number {
  return entries.size;
}
