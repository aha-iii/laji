// Official announcements for the notification centre's 「官方消息」 tab.
//
// The server side is a single static file next to the update feed, so the client
// needs no credentials: `https://www.ahatec.com.cn/laji/announcements.json`.
// A deployment that predates the file answers 403/404 — that is an expected,
// silent outcome (`ok:false`), not an error worth a notification of its own.

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import type { AnnouncementItem, AnnouncementsResult } from "../shared/desktop-messages";

/** 与默认更新源同域名；部署脚本把 announcements.json 放在同一目录里。 */
export const DEFAULT_ANNOUNCEMENT_URL = "https://www.ahatec.com.cn/laji/announcements.json";

/** 一次拉取最多保留的条数：再多也不是「公告」了，而且全部会变成卡片。 */
const MAX_ITEMS = 50;
const MAX_TITLE = 200;
const MAX_BODY = 4000;
const TIMEOUT_MS = 8_000;
/** 主进程缓存：渲染层启动 + 定时轮询都走这里，半小时内只发一次请求。 */
const CACHE_MS = 30 * 60_000;

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

/** Accepts `{"items": [...]}` or a bare array; drops rows without an id/title. */
export function parseAnnouncements(raw: unknown): AnnouncementItem[] {
  const rows = Array.isArray(raw)
    ? raw
    : raw !== null && typeof raw === "object" && Array.isArray((raw as { items?: unknown }).items)
      ? ((raw as { items: unknown[] }).items)
      : [];
  const seen = new Set<string>();
  const out: AnnouncementItem[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const src = row as Record<string, unknown>;
    const id = text(src.id, 120);
    const title = text(src.title, MAX_TITLE);
    if (id === undefined || title === undefined || seen.has(id)) continue;
    seen.add(id);
    const level = src.level === "warning" || src.level === "success" ? src.level : "info";
    const url = text(src.url, 2000);
    out.push({
      id,
      title,
      level,
      body: text(src.body, MAX_BODY),
      // 只放 http(s) 出去：这条字符串最终会交给 shell.openExternal。
      url: url !== undefined && /^https?:\/\//i.test(url) ? url : undefined,
      publishedAt: text(src.publishedAt, 40),
    });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

export class AnnouncementService {
  private cached: { at: number; result: AnnouncementsResult } | null = null;
  private inflight: Promise<AnnouncementsResult> | null = null;

  constructor(
    private readonly log: Logger,
    private readonly url: string = DEFAULT_ANNOUNCEMENT_URL,
  ) {}

  /** Fetch once, reuse for `CACHE_MS`. Never throws: transport problems are `ok:false`. */
  async list(): Promise<AnnouncementsResult> {
    const now = Date.now();
    if (this.cached !== null && now - this.cached.at < CACHE_MS) return this.cached.result;
    if (this.inflight !== null) return this.inflight;
    this.inflight = this.fetchOnce().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async fetchOnce(): Promise<AnnouncementsResult> {
    const empty: AnnouncementsResult = { ok: false, items: [], reason: "network" };
    try {
      const res = await fetch(this.url, {
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { accept: "application/json" },
      });
      if (!res.ok) {
        // 403/404 是最常见的：文件还没上传。记一行 debug 级别足够，不打扰使用。
        this.log.info(`announcements: HTTP ${res.status}`);
        return this.remember({ ok: false, items: [], reason: "http" });
      }
      const body: unknown = await res.json();
      const items = parseAnnouncements(body);
      return this.remember({ ok: true, items });
    } catch (e) {
      const detail = e instanceof Error ? e.message : String(e);
      this.log.info(`announcements: ${detail}`);
      return this.remember({ ...empty, reason: detail.includes("JSON") ? "parse" : "network" });
    }
  }

  private remember(result: AnnouncementsResult): AnnouncementsResult {
    this.cached = { at: Date.now(), result };
    return result;
  }
}
