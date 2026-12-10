/**
 * 单镜配音：一镜出片就把台词合成好，预览和出片吃同一条。
 *
 * 镜片自带的音轨是模型音画同出的副产物，糊到听不出在说什么，也治不好；
 * 所以预览时把它静音、换成这条合成轨。同一镜只要成片、台词、声线都没变，
 * 就不再重复合成——出片拼接时也直接复用这里的结果。
 */

import { useEffect, useRef, useState } from "react";
import { studioQueueSnapshot, studioTts } from "../../studio-bridge";
import type { DramaShot } from "../StudioSubViews";

/** 只要能查名字和声线，资产卡的其他字段这里不关心。 */
type Card = { name: string; voice?: { rel?: string } };

type Cached = { sig: string; rel: string };

const cacheKey = (projectId: string) => `laji:v8:dubs:${projectId}`;

/** 集名要先抹掉标点，配音文件名才能和出片时用的那个对上。 */
export function episodeTag(name: string, pageId: string): string {
  return (name || pageId).replace(/[^\w\u4e00-\u9fa5-]+/gu, "-");
}

/** 这一镜合成配音时用的签名：任一变了都得重合成。 */
function sigOf(shot: DramaShot, voiceRel: string): string {
  return `${(shot.relPath ?? "").trim()}|${(shot.line ?? "").trim()}|${voiceRel}`;
}

export function readDubCache(projectId: string): Record<string, Cached> {
  try {
    const raw = localStorage.getItem(cacheKey(projectId));
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object") return {};
    const out: Record<string, Cached> = {};
    for (const [id, v] of Object.entries(parsed as Record<string, unknown>)) {
      const c = v as Partial<Cached> | null;
      if (c === null || typeof c !== "object") continue;
      if (typeof c.sig !== "string" || typeof c.rel !== "string" || c.rel === "") continue;
      out[id] = { sig: c.sig, rel: c.rel };
    }
    return out;
  } catch {
    return {};
  }
}

function writeDubCache(projectId: string, id: string, entry: Cached): void {
  try {
    const all = readDubCache(projectId);
    all[id] = entry;
    localStorage.setItem(cacheKey(projectId), JSON.stringify(all));
  } catch {
    /* 存不下就算了，顶多下次再合成一遍 */
  }
}

/**
 * 这一镜谁在说。以前只看 `who`，可 `who` 是「出场角色」、而且是空字符串就直接返回，
 * 台词里没点名、或场里有两个人时全部配不上音——14 条台词只有 3 条有声就是卡在这。
 * 现在按可靠程度逐层退：台词点名 > 前缀「张三：」> 在场只一人 > 画面描述主体。
 */
export function speakerOf(shot: DramaShot, cardNames: readonly string[]): string {
  const line = shot.line ?? "";
  const head = line.match(/^\s*([^：:\n]{1,6})[：:]/u);
  const inLine = cardNames.filter((n) => line.includes(n));
  if (inLine.length === 1) return inLine[0]!;
  if (head !== null) {
    const named = head[1]!.trim();
    if (cardNames.includes(named)) return named;
  }
  if (inLine.length > 1) return inLine[0]!;
  const cast = (shot.who ?? "")
    .split(/[、,，/／和与\s]+/u)
    .map((x) => x.trim())
    .filter((x) => cardNames.includes(x));
  if (cast.length === 1) return cast[0]!;
  const inBrief = cardNames.filter((n) => (shot.brief ?? "").includes(n));
  if (inBrief.length > 0) return inBrief[0]!;
  return cast[0] ?? "";
}

/** 这一镜该用谁的声线；空串表示台词里点不出人来，或者那位还没选声线。 */
export function voiceOf(shot: DramaShot, cards: readonly Card[]): string {
  const named = cards.filter((c) => c.name.trim() !== "");
  const speaker = speakerOf(shot, named.map((c) => c.name.trim()));
  if (speaker === "") return "";
  const card = named.find((c) => c.name.trim() === speaker);
  return (card?.voice?.rel ?? "").trim();
}

/** 配音一路串起来做：ComfyUI 那边一次只该接一句，抢着发只会互相排队超时。 */
let chain: Promise<unknown> = Promise.resolve();

/**
 * 等画面队列空下来。和生成抢同一张卡只会把两边都拖慢，
 * 所以后台配音宁可晚几分钟，也不去插队；最多等两分钟就不再等了。
 */
async function waitForIdle(maxMs = 120000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < maxMs) {
    const q = await studioQueueSnapshot();
    if ((q.running ?? "") === "" && q.queued.length === 0) return;
    await new Promise((r) => setTimeout(r, 3000));
  }
}

/**
 * 保证这一镜有配音，返回工作区相对路径；空串表示这一镜本来就不该有人声。
 * 缓存命中就不再去 ComfyUI 跑一遍。
 */
export function ensureShotDub(input: {
  projectId: string;
  epTag: string;
  shot: DramaShot;
  cards: readonly Card[];
}): Promise<string> {
  const { shot } = input;
  const text = (shot.line ?? "").trim();
  if (text === "" || (shot.relPath ?? "").trim() === "") return Promise.resolve("");
  const voiceRel = voiceOf(shot, input.cards);
  if (voiceRel === "") return Promise.resolve("");

  const sig = sigOf(shot, voiceRel);
  const hit = readDubCache(input.projectId)[shot.id];
  if (hit !== undefined && hit.sig === sig) return Promise.resolve(hit.rel);

  const name = `${input.epTag}-${String(shot.no).padStart(2, "0")}`;
  const job = chain.then(async () => {
    await waitForIdle();
    const made = await studioTts({ text, voiceRel, name, unloadModel: false });
    const rel = (made.relPath ?? "").trim();
    if (!made.ok || rel === "") return "";
    writeDubCache(input.projectId, shot.id, { sig, rel });
    return rel;
  });
  chain = job.catch(() => undefined);
  return job;
}

/**
 * 分镜页用：已成片、有台词、能对上声线的镜，后台逐条合成配音。
 * 返回 `镜 id → 配音路径`，给放大预览叠音用。
 */
export function useShotDubs(input: {
  projectId: string;
  epTag: string;
  shots: readonly DramaShot[];
  cards: readonly Card[];
}): Record<string, string> {
  const { projectId, epTag } = input;
  const [dubs, setDubs] = useState<Record<string, string>>({});
  /** 卡片一改（换声线、改名）就得重跑，但数组本身每帧都是新引用，只留最新一份。 */
  const cardsRef = useRef<readonly Card[]>(input.cards);
  cardsRef.current = input.cards;

  const sig = input.shots
    .map((s) => `${s.id}\u0000${sigOf(s, voiceOf(s, input.cards))}`)
    .join("\u0001");

  useEffect(() => {
    let alive = true;
    const cards = cardsRef.current;
    const cache = readDubCache(projectId);
    const known: Record<string, string> = {};
    const todo: DramaShot[] = [];
    for (const s of input.shots) {
      const hit = cache[s.id];
      if (hit !== undefined && hit.sig === sigOf(s, voiceOf(s, cards))) known[s.id] = hit.rel;
      else if ((s.line ?? "").trim() !== "" && (s.relPath ?? "").trim() !== "" && voiceOf(s, cards) !== "") {
        todo.push(s);
      }
    }
    setDubs(known);
    if (todo.length === 0) return () => { alive = false; };
    void (async () => {
      for (const s of todo) {
        const rel = await ensureShotDub({ projectId, epTag, shot: s, cards });
        if (!alive) return;
        if (rel !== "") setDubs((cur) => ({ ...cur, [s.id]: rel }));
      }
    })();
    return () => {
      alive = false;
    };
    // sig 已经含了「成片 + 台词 + 声线」，shots/cards 换内容时它会变
  }, [projectId, epTag, sig]);

  return dubs;
}
