import { createContext } from "react";
import type { ResolveMarkdownFileLinks } from "@laji/markdown-contract";

/** The host returns the references it can resolve in the current workspace. */
export const MarkdownFileLinksContext = createContext<ResolveMarkdownFileLinks | null>(null);

interface MarkdownFileLinkChecks {
  verified: ReadonlyMap<string, string>;
  missing: ReadonlySet<string>;
  preflight(paths: readonly string[]): Promise<ReadonlySet<string>>;
  /** `onExact` publishes the exact probes' hits before the slower search finishes. */
  refresh(paths: readonly string[], onExact?: (exact: ReadonlySet<string>) => void): Promise<void>;
}

/** Verified targets outlive the renderer, so a reopened session paints clickable chips on
 *  the first frame instead of holding every reference in the unconfirmed state until the
 *  host answers. The filesystem probes themselves are cheap — a screenful of paths is a
 *  single-digit millisecond of parallel `stat` — what this removes is the round trip that
 *  queues behind a cold start. Entries expire so a moved file cannot stay clickable. */
const CACHE_PREFIX = "laji.markdownFileLinks.v1:";
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 800;
const CACHE_WRITE_DELAY_MS = 250;

interface StoredLink {
  abs: string;
  at: number;
}

interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function cacheStorage(): KeyValueStore | null {
  try {
    return (globalThis as { localStorage?: KeyValueStore }).localStorage ?? null;
  } catch {
    // Private mode can throw on access.
    return null;
  }
}

function readCachedLinks(scope: string): Map<string, StoredLink> {
  const out = new Map<string, StoredLink>();
  const storage = cacheStorage();
  if (!storage) return out;
  try {
    const raw = storage.getItem(CACHE_PREFIX + scope);
    if (!raw) return out;
    const cutoff = Date.now() - CACHE_TTL_MS;
    for (const [path, entry] of Object.entries(JSON.parse(raw) as Record<string, StoredLink>)) {
      if (entry && typeof entry.abs === "string" && typeof entry.at === "number" && entry.at > cutoff) {
        out.set(path, entry);
      }
    }
  } catch {
    // A corrupt entry is just a cold start.
  }
  return out;
}

const cacheWrites = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleCacheWrite(scope: string, verified: ReadonlyMap<string, string>): void {
  const storage = cacheStorage();
  if (!storage) return;
  const running = cacheWrites.get(scope);
  if (running !== undefined) clearTimeout(running);
  cacheWrites.set(scope, setTimeout(() => {
    cacheWrites.delete(scope);
    const previous = readCachedLinks(scope);
    const next: Record<string, StoredLink> = {};
    let count = 0;
    for (const [path, abs] of verified) {
      if (count >= CACHE_MAX_ENTRIES) break;
      const known = previous.get(path);
      // Keep the first-seen timestamp: refreshing the answer must not extend a stale entry.
      next[path] = { abs, at: known?.abs === abs ? known.at : Date.now() };
      count += 1;
    }
    try {
      storage.setItem(CACHE_PREFIX + scope, JSON.stringify(next));
    } catch {
      // Quota or privacy mode: the in-memory map still carries this session.
    }
  }, CACHE_WRITE_DELAY_MS));
}

// Host resolver identity scopes links to the current workspace and conversation.
// Keep the last verified targets across Markdown mounts, and share pending checks.
const checksByResolver = new WeakMap<ResolveMarkdownFileLinks, MarkdownFileLinkChecks>();

export function markdownFileLinkChecks(resolve: ResolveMarkdownFileLinks): MarkdownFileLinkChecks {
  const existing = checksByResolver.get(resolve);
  if (existing) return existing;

  const scope = resolve.scope;
  const verified = new Map<string, string>();
  const missing = new Set<string>();
  /** Restored from the cache: worth one exact probe before the answer is trusted again. */
  const seeded = new Set<string>();
  const pending = new Map<string, Promise<ReadonlySet<string>>>();
  const pendingExact = new Map<string, Promise<ReadonlySet<string>>>();

  if (scope) {
    for (const [path, entry] of readCachedLinks(scope)) {
      verified.set(path, entry.abs);
      seeded.add(path);
    }
  }

  /** Returns the references this batch confirmed, so a caller can publish before the rest. */
  async function check(paths: readonly string[], exact: boolean): Promise<ReadonlySet<string>> {
    const inFlight = exact ? pendingExact : pending;
    const needed = [...new Set(paths)].filter((path) => !inFlight.has(path));
    if (needed.length > 0) {
      const request = exact ? resolve(needed, { exact: true }) : resolve(needed);
      const batch = request.then((results) => {
        const found = new Map(results.map((file) => [file.reference, file.absolutePath]));
        for (const path of needed) {
          const absolutePath = found.get(path);
          if (absolutePath) {
            verified.set(path, absolutePath);
            missing.delete(path);
            seeded.delete(path);
          } else if (!exact) {
            verified.delete(path);
            missing.add(path);
            seeded.delete(path);
          }
        }
        return new Set(needed.filter((path) => found.has(path)));
      }).catch(() => new Set<string>()).finally(() => {
        for (const path of needed) inFlight.delete(path);
        if (scope) scheduleCacheWrite(scope, verified);
      });
      for (const path of needed) inFlight.set(path, batch);
    }
    const waiting = [...new Set(paths.map((path) => inFlight.get(path)))]
      .filter((promise) => promise !== undefined);
    const settled = await Promise.allSettled(waiting);
    const hits = new Set<string>();
    for (const result of settled) {
      if (result.status === "fulfilled") for (const path of result.value) hits.add(path);
    }
    return hits;
  }

  const checks: MarkdownFileLinkChecks = {
    verified,
    missing,
    async preflight(paths) {
      const cold = paths.filter((path) => !verified.has(path) && !missing.has(path) && !pending.has(path));
      return check(cold, true);
    },
    /** Without `onExact` this is the plain recheck: one call, one answer, nothing to publish early. */
    async refresh(paths, onExact) {
      const unique = [...new Set(paths)];
      if (!onExact) {
        await check(unique, false);
        return;
      }
      // Exact probes are per-path filesystem stats; the workspace search is the expensive
      // half. Publish the hits the moment they land so a cold open shows chips right away.
      const exact = await check(unique, true);
      onExact(exact);
      // A cached hit the probe did not confirm still needs the workspace search: shorthand
      // references resolve there, and a deleted file must stop being clickable.
      await check(unique.filter((path) => !exact.has(path) || seeded.has(path)), false);
    },
  };
  checksByResolver.set(resolve, checks);
  return checks;
}
