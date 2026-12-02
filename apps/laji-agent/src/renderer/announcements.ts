// Pull official announcements and turn each **unseen** one into an 「官方消息」 card.
//
// Dedupe lives here rather than in the store on purpose: the store only merges
// adjacent identical text within one session, while an announcement is identified
// by a stable server id and must never be re-announced after a restart. The id list
// is small and boring, so it sits in localStorage next to the history itself.

import { invoke } from "./bridge";
import { getLocale, translate } from "./i18n";
import { pushNotice } from "./notify";
import type { AnnouncementsResult } from "../shared/desktop-messages";

const SEEN_KEY = "laji.announcements.seen.v1";
/** 足够记住一两年的公告；超出这部分的 id 丢掉也不会有实际影响。 */
const MAX_SEEN = 300;

/** 官方公告查询间隔：公告不是实时数据，一小时一次都算勤快。 */
export const ANNOUNCEMENT_POLL_MS = 6 * 60 * 60_000;

function loadSeen(): string[] {
  try {
    const raw = window.localStorage.getItem(SEEN_KEY);
    if (raw === null) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function saveSeen(ids: string[]): void {
  try {
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(ids.slice(-MAX_SEEN)));
  } catch {
    /* 隐私模式 / 配额满：退化成「每次启动都播报一次」，不至于崩。 */
  }
}

/**
 * Fetch + announce. Returns how many new cards were pushed (0 on any failure —
 * an endpoint that is not deployed yet is a normal state, not an error).
 */
export async function pullAnnouncements(): Promise<number> {
  let res: AnnouncementsResult;
  try {
    res = await invoke("announcements:list", {});
  } catch {
    return 0;
  }
  if (!res.ok || res.items.length === 0) return 0;

  const seen = new Set(loadSeen());
  const fresh = res.items.filter((item) => !seen.has(item.id));
  if (fresh.length === 0) return 0;

  const locale = getLocale();
  // 服务端按「最新在前」发布；store 是追加式的，所以先推最旧的，最新的一条才落在最上面。
  for (const item of [...fresh].reverse()) {
    pushNotice(
      item.level ?? "info",
      item.body === undefined ? item.title : `${item.title}\n${item.body}`,
      item.url === undefined
        ? undefined
        : {
            label: translate(locale, "notif.announcementOpen"),
            run: () => void invoke("shell:openExternal", { url: item.url ?? "" }),
          },
      "official",
    );
    seen.add(item.id);
  }
  saveSeen([...seen]);
  return fresh.length;
}
