/**
 * 剧本 → 镜头的确定性拆解，以及体检 / 优化 / 大纲。
 *
 * 这几件事先不依赖模型：规则能算准的部分（断句、按字数估时长、长段切分）
 * 当场算，估不准的（画面怎么拍）留给分镜检查器由人改。
 */

export type ShotSeed = {
  brief: string;
  line?: string;
  /** ① 谁：拆镜时从台词认出的说话人；判空镜、挂定妆图都靠它。 */
  who?: string;
  /** ② 动作：一个动词短语，带起点和落点。 */
  action?: string;
  /** ③ 表演细节：眼、下颅、手、呼吸、站姿。 */
  detail?: string;
  scene?: string;
  dur: number;
  /** 剧本里写了 `景别：特写` 这类行就带出来；没写就留空，由界面兑底。 */
  size?: string;
  angle?: string;
  move?: string;
  /** ⑥ 光与调色。 */
  light?: string;
  /** ⑦ 环境音。 */
  sound?: string;
};

export type CheckItem = {
  level: "warn" | "info";
  title: string;
  hint: string;
  /** 指向正文里出问题的那一行（0 基），点「查」跳过去。 */
  at?: number;
};

type Line = {
  index: number;
  text: string;
  kind: "ep" | "scene" | "dialog" | "body" | "meta" | "cue";
  who?: string;
  /** 括号里的表演提示：自语 / 录音 / 画外音，留着比丢掉有用。 */
  cue?: string;
  /** cue 行拆出的字段：`景别：特写` → field=景别 value=特写。 */
  field?: CueField;
  value?: string;
};

/** 剧本里能写的镜头字段。只认这几个词，其他冒号行还是正文。 */
export type CueField = "景别" | "机位" | "运镜" | "时长" | "画面" | "动作" | "细节" | "光影" | "声音";

type DialogHit = { who: string; cue?: string; text: string };

export type { Line as ScriptLine };

const EP_RE = /^第\s*[0-9一二三四五六七八九十]+\s*[集话]/;
/**
 * 镜头字段行：`景别：特写` `运镜: 跟拍` `时长：4`。
 * 写在一镜前面，只管紧跟着的那一镜；拆镜时读进去，别当正文拆成一镜。
 */
const FIELD_RE =
  /^(景别|镜头景别|机位|机位角度|运镜|镜头运动|时长|秒数|画面|画面提示|提示词|动作|人物动作|细节|表演|表演细节|微表情|光影|光线|打光|声音|音效|环境音)\s*[:：]\s*(.+)$/;
/** 场次：`场 3 …`、`第 3 场 …`、`内景/外景…`、`INT.`。stripMarkup 已剥掉 `###`。 */
const SCENE_RE = /^(?:场\s*\d+|第\s*\d+\s*场|内景|外景|内\/外景|INT\.|EXT\.)/i;
const DIALOG_RE = /^([^\s：:，。（）()]{1,6})\s*[：:]/;
/** `名字（动作）台词`：剧本里台词最常见的就是这种写法。 */
const CUE_RE = /^([^\s：:，。（）()]{1,6})\s*[（(]\s*([^)）]{0,10})\s*[)）]\s*[：:]?\s*(.+)$/;
const NARRATOR_RE = /^(旁白|画外音|内心|字幕)[\s　：:]*(.+)$/;
/**
 * 不是人名的词：表单字段，以及剧本里「人物：」「动作：」这种栏目名。
 * 后者原本会被当台词的前缀吃掉，于是资产页莫名多出「人物」「动作」两个角色。
 */
const NOT_A_NAME =
  /^(收件人|寄件人|备注|地址|时间|地点|镜号|标题|类型|时长|画幅|字幕|一句话|新订单|电话|微信|短信|系统|提示|人物|角色|卡司|动作|台词|对白|独白|旁白|场景|画面|镜头|景别|运镜|机位|光线|色调|情绪|语气|风格|道具|服装|造型|音效|音乐|摄影|简介|棗概|剧情|说明|提示词|字幕样式)$/;

/** 去掉 markdown 的装饰标记：标题井号、加粗、引用、列表点、表格竖线。 */
export function stripMarkup(raw: string): string {
  let t = raw.trim();
  t = t.replace(/^#{1,6}\s*/, "");
  t = t.replace(/^>\s*/, "");
  t = t.replace(/^[-*+]\s+/, "");
  t = t.replace(/^\d+[.)]\s+/, "");
  t = t.replace(/\*\*|__|`/g, "");
  t = t.replace(/(^|\s)\*(?=[^\s*])/g, "$1");
  if (/^\|.*\|$/.test(t)) t = t.slice(1, -1).replace(/\|/g, " · ");
  t = t.replace(STAGE_TAG, "");
  return t.replace(/\s{2,}/g, " ").trim();
}

/**
 * 舞台提示标签：`【镜头】`「【音效】」这类是给主创看的制作标记，不是画面内容。
 * 留在提示词里会被当成「拍一个写着【镜头】的画面」，拆镜时先摘掉。
 */
const STAGE_TAG = /【\s*(镜头|画面|音效|音乐|字幕|黑屏|空镜|特写|特写镜头|转场|闪回|集尾钩子|钩子|待定|注)\s*(?:[，,、][^】]*)?】/g;

function isDivider(t: string): boolean {
  return /^[-=*_\s]{3,}$/.test(t);
}

/** 一个 `#` 小标题下的内容。找不到就返回空串，让调用方自己决定退到哪。 */
function sectionOf(text: string, head: RegExp): string {
  const lines = text.split(/\n/);
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l.trim()) && head.test(l));
  if (start < 0) return "";
  const out: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(l.trim())) break;
    out.push(l);
  }
  return out.join("\n");
}

/**
 * 剧本正文：优先取「## …正文」那一节。
 *
 * 上传的 .md 里除了正文还有一句话简介、人物表、定妆图提示词、出片顺序——
 * 那些全当正文拆，就会拆出一堆「### 场 2」「A 26-year-old Chinese woman…」的镜头。
 */
export function scriptBody(text: string): string {
  const lines = text.split(/\n/);
  const levelOf = (i: number): number => /^(#{1,6})\s/.exec((lines[i] ?? "").trim())?.[1]?.length ?? 0;
  const heads = lines.map((_, i) => i).filter((i) => levelOf(i) > 0);
  if (heads.length === 0) return tidy(lines.join("\n"));
  // 同名段要连同子标题一起取：「## 二、剧本正文」下一行就是「### 场 1」，
  // 只切到下一个标题的话正文是空的，于是整份文件都成了剧本。
  const slice = (i: number): string => {
    const level = levelOf(i);
    const out: string[] = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      const lv = levelOf(j);
      if (lv > 0 && lv <= level) break;
      out.push(lines[j] ?? "");
    }
    return out.join("\n");
  };
  const named = heads.find((i) => /正文/.test(lines[i] ?? "") && levelOf(i) > 1);
  if (named !== undefined && tidy(slice(named)) !== "") return cleanBody(tidy(slice(named)));
  /* 多集剧本：`## 第 1 集` / `## 第 2 集` 各带几场，只挑最密的一节就只拿到第一集，
     第二集整集丢——「上传第 1–2 集」变成只有一集。有集标题就把每集都接上。 */
  const epHeads = heads.filter((i) => EP_RE.test(stripMarkup(lines[i] ?? "")));
  if (epHeads.length > 0) {
    const joined = epHeads.map((i) => slice(i)).join("\n\n");
    if (tidy(joined) !== "") return cleanBody(tidy(joined));
  }
  // 没「正文」小标题就按场次密度找：场次最密的那一节才是剧本，其余是简介、人物表、提示词。
  const best = heads
    .map((i) => {
      const body = slice(i);
      return { body, hits: (body.match(/^\s*#{0,3}\s*场\s*\d+/gm) ?? []).length };
    })
    .filter((s) => s.hits > 0)
    .sort(
      (a, b) =>
        b.hits / Math.max(1, b.body.split("\n").length) - a.hits / Math.max(1, a.body.split("\n").length),
    )[0];
  if (best !== undefined) return cleanBody(tidy(best.body));
  return cleanBody(tidy(lines.filter((l) => !/^#{1,6}\s/.test(l.trim())).join("\n")));
}

/**
 * 一部多集剧本：按 `## 第 N 集` 切开，每集只留自己那几场。
 *
 * 导入剧本时按这个逐集落盘：第 2 集不该被当成第 1 集的后续镜头，也不该干脆丢掉。
 */
export function scriptEpisodes(text: string): { name: string; body: string }[] {
  const lines = text.split(/\n/);
  const eps: { name: string; body: string[] }[] = [];
  let cur: { name: string; body: string[] } | null = null;
  for (const line of lines) {
    const isH2 = /^##\s/.test(line.trim());
    const text2 = stripMarkup(line);
    if (isH2 && EP_RE.test(text2)) {
      cur = { name: text2.slice(0, 24), body: [] };
      eps.push(cur);
      continue;
    }
    /* 别的二级标题（人物、说明）不属于任何一集：收尾，免得跟到最后一集去。 */
    if (isH2) {
      cur = null;
      continue;
    }
    if (cur !== null) cur.body.push(line);
  }
  return eps
    .map((e) => ({ name: e.name, body: cleanBody(tidy(e.body.join("\n"))) }))
    .filter((e) => e.body !== "");
}

function tidy(body: string): string {
  return body
    .split(/\n/)
    .filter((l) => !isDivider(stripMarkup(l)))
    .join("\n")
    .trim();
}

/**
 * 正文抹一遍：摘掉加粗/反引号与 `【镜头】` 这类制作标签，`###` 场次标题保留。
 * 正文会直接显示在稿纸上，星号和标签原样留着很脏。
 */
function cleanBody(body: string): string {
  return body
    .split(/\n/)
    .map((l) => stripMarkupPreservingHeading(l).replace(STAGE_TAG, "").replace(/[ \t]+$/g, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 与 stripMarkup 同一套规则，但保留行首的 `#`：场次靠它认。 */
function stripMarkupPreservingHeading(line: string): string {
  const m = /^(#{1,6}\s*)([\s\S]*)$/.exec(line.trim());
  if (m === null) return stripMarkup(line);
  return `${m[1]}${stripMarkup(m[2] ?? "")}`;
}

/** 人物表里的名字：人物/角色那一节里以 `**名字**` 开头的行，最长 4 字。 */
export function castOf(text: string): string[] {
  const section = sectionOf(text, /人物|角色/);
  const names: string[] = [];
  for (const raw of section.split(/\n/)) {
    const m = /^\s*\*\*\s*([^*]{2,6})\s*\*\*/.exec(raw);
    const name = m?.[1]?.trim() ?? "";
    if (name === "" || name.length > 4) continue;
    if (NOT_A_NAME.test(name)) continue;
    if (!names.includes(name)) names.push(name);
  }
  return names;
}

export type CastSheetEntry = { name: string; desc: string };

/**
 * 人物表里的人设。
 *
 * 剧本里写了 `## 人物`，一条一行：`**大雄** 26 岁，西装有点大，袖口还留着没拆的线头。`
 * 星号（或冒号）后面那一段就是这张角色卡的人设，紧跟的续行算同一人。
 * 导入时把它抄下来，建卡直接填进人设，不用再对着空卡手打。
 */
export function castSheetOf(text: string): CastSheetEntry[] {
  const section = sectionOf(text, /人物|角色/);
  if (section.trim() === "") return [];
  const out: CastSheetEntry[] = [];
  let cur: CastSheetEntry | null = null;
  for (const raw of section.split(/\n/)) {
    const line = raw.trim();
    if (isDivider(stripMarkup(line))) {
      cur = null;
      continue;
    }
    const hit =
      /^\s*(?:[-*+]\s+)?\*\*\s*([^*]{1,8})\s*\*\*\s*(.*)$/.exec(raw) ??
      /^\s*(?:[-*+]\s+)?([\u4e00-\u9fff·A-Za-z]{2,4})\s*[：:]\s*(.+)$/.exec(raw);
    if (hit !== null) {
      const name = (hit[1] ?? "").trim();
      /* 「场景：」「时长：」这类栏头不是人；纯标点也不是。 */
      if (name === "" || NOT_A_NAME.test(name) || COLUMN_WORD.test(name)) {
        cur = null;
        continue;
      }
      cur = { name, desc: stripMarkup(hit[2] ?? "").trim() };
      out.push(cur);
      continue;
    }
    if (line === "" || line.startsWith("#")) {
      cur = null;
      continue;
    }
    if (cur !== null) {
      const more = stripMarkup(line).trim();
      if (more !== "") cur.desc = cur.desc === "" ? more : `${cur.desc} ${more}`;
    }
  }
  return out.filter((e) => e.desc !== "");
}

/**
 * 本集角色：先认人物表，再补正文里真正开口的人。
 * 不能把台词正文拆开当名字——「伴娘快点，站我左边」按标点切出来的是句子碎片。
 */
export function castInEpisode(text: string): string[] {
  const names = castOf(text);
  for (const line of parseLines(scriptBody(text), new Set(names))) {
    if (line.kind !== "dialog") continue;
    const who = (line.who ?? "").trim();
    if (who === "" || names.includes(who)) continue;
    names.push(who);
  }
  return names;
}
/** 栏目词根：「场景时段：」这种四字栏头不该被当成说话人。 */
const COLUMN_WORD =
  /(场景|时段|时间|地点|画面|动作|台词|对白|旁白|独白|镜头|景别|运镜|机位|光线|色调|情绪|语气|风格|道具|服装|造型|音效|音乐|摄影|角色|人物|字幕|简介|棗概|剧情|说明|备注|标题)/;

/** 认人名：有表就以表为准（「收件人：」才不会跟成台词）；没表时退到 2–4 字的短词。 */
function isCast(name: string, cast: ReadonlySet<string>): boolean {
  if (cast.has(name)) return true;
  if (cast.size > 0) return false;
  // 屏幕文字、表单字段：正文里长得像「名字：内容」，但没人会念。
  if (NOT_A_NAME.test(name)) return false;
  if (COLUMN_WORD.test(name)) return false;
  if (!/^[\u4e00-\u9fff·A-Za-z]{2,4}$/.test(name)) return false;
  return !/(的|了|着|过|是|在|不|没|我|你|他|她|它|们|这|那)/.test(name);
}

/** 英文提示词 / 代码 / 链接：不是给人念的台词，也不该占一镜。 */
function isOffScript(t: string): boolean {
  const cjk = (t.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const latin = (t.match(/[A-Za-z]/g) ?? []).length;
  return latin > 12 && latin > cjk * 2;
}

function asDialog(t: string, cast: ReadonlySet<string>): DialogHit | null {
  const cue = CUE_RE.exec(t);
  if (cue?.[1] !== undefined && isCast(cue[1], cast)) {
    const said = (cue[3] ?? "").trim();
    if (said !== "") {
      const mark = (cue[2] ?? "").trim();
      return { who: cue[1], text: said, ...(mark === "" ? {} : { cue: mark }) };
    }
  }
  const narrator = NARRATOR_RE.exec(t);
  if (narrator?.[1] !== undefined && (narrator[2] ?? "").trim() !== "") {
    return { who: narrator[1], text: (narrator[2] ?? "").trim() };
  }
  const colon = DIALOG_RE.exec(t);
  if (colon?.[1] !== undefined && isCast(colon[1], cast)) {
    const said = t.slice(colon[0].length).trim();
    if (said !== "") return { who: colon[1], text: said };
  }
  return null;
}

export function parseLines(text: string, only?: ReadonlySet<string>): Line[] {
  const cast = only ?? new Set(castOf(text));
  const out: Line[] = [];
  text.split(/\n/).forEach((raw, index) => {
    const t = stripMarkup(raw);
    if (t === "" || isDivider(t)) return;
    if (EP_RE.test(t)) {
      out.push({ index, text: t, kind: "ep" });
      return;
    }
    if (SCENE_RE.test(t)) {
      out.push({ index, text: t, kind: "scene" });
      return;
    }
    const field = FIELD_RE.exec(t);
    if (field?.[1] !== undefined && field[2] !== undefined && field[2].trim() !== "") {
      out.push({ index, text: t, kind: "cue", field: cueFieldOf(field[1]), value: field[2].trim() });
      return;
    }
    const dlg = asDialog(t, cast);
    if (dlg !== null) {
      out.push({ index, text: dlg.text, kind: "dialog", who: dlg.who, ...(dlg.cue === undefined ? {} : { cue: dlg.cue }) });
      return;
    }
    if (isOffScript(t)) {
      out.push({ index, text: t, kind: "meta" });
      return;
    }
    out.push({ index, text: t, kind: "body" });
  });
  return out;
}

/** `景别` `镜头景别` 都归景别；剩下的按关键词归到最接近的那一类。 */
function cueFieldOf(raw: string): CueField {
  if (raw.includes("景别")) return "景别";
  if (raw.includes("机位")) return "机位";
  if (raw.includes("运镜") || raw.includes("镜头运动")) return "运镜";
  if (raw.includes("时长") || raw.includes("秒数")) return "时长";
  if (raw.includes("动作")) return "动作";
  if (raw.includes("细节") || raw.includes("表演") || raw.includes("微表情")) return "细节";
  if (raw.includes("光影") || raw.includes("光线") || raw.includes("打光")) return "光影";
  if (raw.includes("声音") || raw.includes("音效") || raw.includes("环境音")) return "声音";
  return "画面";
}

/** 一镜最多能念的字数：H3 硬顶 124 帧（见主进程 `comfyFrames`）≈5.17 秒，
 * 中文日常口播 4 字/秒，所以一镜的台词别越过这条线，越过去模型只能把话压快。 */
export const SPEECH_CHARS = 20;

/** 一镜的上限：H3 只出 124 帧（24fps 下≈5.17 秒），再长就内存换页、latent 损坏。 */
export const SHOT_SECS = 5;

/** 一镜的下限：再短就不在训练分布内，画质和动作都发飘。 */
export const SHOT_MIN_SECS = 2;

/** 中文口播的参考语速：日常对话约 4.5 字/秒，再快观众就跟不上了。 */
const SPEECH_RATE = 4.5;

/** 说完后的呼吸余量，让镜头有个收势，不至于话一完就切。 */
const SPEECH_AIR = 0.7;

/**
 * 这一镜该多长：按台词实际要念的时长给，而不是一律 5 秒。
 * 短台词给短镜（两三秒的静场反而像电视剧），念不完由 `speechChunks` 拆镜兜底。
 * 秒数不必自己对齐帧网格：主进程 `comfyFrames` 会吸附到 H3 的 `17k+5` 并钳在 124 帧。
 */
export function durOf(text: unknown = ""): number {
  if (typeof text === "number" && Number.isFinite(text)) {
    return Math.min(SHOT_SECS, Math.max(SHOT_MIN_SECS, Math.round(text * 10) / 10));
  }
  const raw = typeof text === "string" ? text : "";
  const chars = raw.replace(/[\s，。！？；、…,.!?;:"'「」『』（）()《》—－-]/gu, "").length;
  if (chars === 0) return SHOT_SECS;
  const need = chars / SPEECH_RATE + SPEECH_AIR;
  return Math.min(SHOT_SECS, Math.max(SHOT_MIN_SECS, Math.round(need * 10) / 10));
}

function cut(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= 60 ? t : `${t.slice(0, 58)}…`;
}

function sentences(text: string): string[] {
  return text
    .split(/(?<=[。！？!?；;])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * 拆成分镜：场次行只换场景，不给镜头；一句台词或一到两句叙述给一镜。
 * 长叙述按句切，两小句并一镜，免得一镜只够眨眼。
 */
/**
 * 把长台词切成一镜念得完的几段：先按标点断，短的并回去，单段还超长就硬切。
 * 拆出来的是同一句话的连续片段——旁白尤其该这么拆，它不需要口型，拆开反而更稳。
 */
function speechChunks(text: string, max = SPEECH_CHARS): string[] {
  const raw = text.replace(/\s+/g, " ").trim();
  if (raw === "") return [];
  const parts = raw.split(/(?<=[。！？；，、…!?;,])/u).filter((s) => s.trim() !== "");
  const out: string[] = [];
  for (const part of parts.length === 0 ? [raw] : parts) {
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.length + part.length <= max) out[out.length - 1] = prev + part;
    else if (part.length <= max) out.push(part);
    else for (let i = 0; i < part.length; i += max) out.push(part.slice(i, i + max));
  }
  return out;
}

/** 一句一镜；相邻两句都很短就并进同一镜，不让 1 秒一个切。 */
function groupSentences(text: string, limit = 12): string[] {
  const out: string[] = [];
  let buf = "";
  for (const part of sentences(text)) {
    if (buf === "") {
      buf = part;
      continue;
    }
    if (buf.length + part.length <= limit) {
      buf += part;
    } else {
      out.push(buf);
      buf = part;
    }
  }
  if (buf !== "") out.push(buf);
  return out;
}

export function splitScript(text: string): ShotSeed[] {
  const seeds: ShotSeed[] = [];
  let scene = "";
  /** 写在某一镜前的字段行，只作用于紧跟着的那一镜；用完就清。 */
  let cues: {
    size?: string;
    angle?: string;
    move?: string;
    dur?: number;
    brief?: string;
    action?: string;
    detail?: string;
    scene?: string;
    light?: string;
    sound?: string;
  } = {};
  const take = (seed: ShotSeed): ShotSeed => {
    /* 七段各自落在自己的字段上，方便跨镜逐字复用（同场景的④⑥⑦不该每镜重新形容一遍）。
       brief 降为给人看的一行摘要：生成时 withGlobal 按①→⑦重拼，这里照同一顺序连起来，
       分镜表看到的就是最终会发出去的那段。 */
    const { action, detail, scene, light, sound, ...rest } = cues;
    const body = (cues.brief ?? seed.brief).replace(/[。\s]+$/, "");
    const sceneText = scene ?? seed.scene;
    const brief = [body, action, detail, scene, light, sound]
      .map((t) => (t ?? "").replace(/[。\s]+$/, ""))
      .filter((t) => t !== "")
      .join("。");
    const out: ShotSeed = {
      ...seed,
      ...rest,
      brief,
      ...(sceneText === undefined ? {} : { scene: sceneText }),
      ...(action === undefined ? {} : { action }),
      ...(detail === undefined ? {} : { detail }),
      ...(light === undefined ? {} : { light }),
      ...(sound === undefined ? {} : { sound }),
    };
    cues = {};
    return out;
  };
  for (const line of parseLines(scriptBody(text), new Set(castOf(text)))) {
    if (line.kind === "ep" || line.kind === "meta") continue;
    if (line.kind === "scene") {
      /* 「场 1 」是给剧本数场用的标签，不进画面描述：模型拿着它会去拍一块字幕牌。 */
      scene = line.text.replace(SCENE_RE, "").replace(/^[\s·、，,]+/u, "").trim();
      /* 换场时上一场没花掉的字段行不能跟着带到新场景。 */
      cues = {};
      continue;
    }
    if (line.kind === "cue") {
      const v = line.value ?? "";
      /* 「画面：」「动作：」是这一镜的内容，不是参数：再遇到一条就说明上一镜已经写完了。
         不在这里交出去，连着写的几段会被最后一镜全吃掉，前面就变成空镜。 */
      if ((line.field === "画面" || line.field === "动作") && (cues.scene !== undefined || cues.action !== undefined)) {
        seeds.push(take({ brief: "", dur: 5 }));
      }
      if (line.field === "景别") cues.size = v;
      else if (line.field === "机位") cues.angle = v;
      else if (line.field === "运镜") cues.move = v;
      else if (line.field === "动作") cues.action = v;
      else if (line.field === "细节") cues.detail = v;
      else if (line.field === "光影") cues.light = v;
      else if (line.field === "声音") cues.sound = v;
      else if (line.field === "画面") cues.scene = v;
      else {
        const n = Number.parseInt(v.replace(/[^\d]/g, ""), 10);
        if (Number.isFinite(n) && n > 0) cues.dur = SHOT_SECS;
      }
      continue;
    }
    if (line.kind === "dialog") {
      const mark = line.cue === undefined ? "" : `（${line.cue}）`;
      const who = line.who ?? "角色";
      /* 一句超过一镜念得完的字数就拆成几镜：整句塞进 5 秒，成片就是又快又糊。
         拆开以后每镜都是同一句的连续片段，接成片时自然接得上。 */
      for (const chunk of speechChunks(line.text)) {
        seeds.push(
          take({
            brief: cut(`${who}${mark}说话`),
            line: chunk,
            who,
            ...(scene === "" ? {} : { scene }),
            dur: durOf(chunk),
          }),
        );
      }
      continue;
    }
    for (const part of groupSentences(line.text)) seeds.push(take(push(part)));
  }
  /* 剧本最后一段就是字段行（空镜常这么写）：后面没有正文来收，得自己交出去。 */
  if (cues.scene !== undefined || cues.action !== undefined) seeds.push(take({ brief: "", dur: 5 }));
  return seeds;

  function push(body: string): ShotSeed {
    return {
      brief: cut(`${scene === "" ? "" : `${scene} · `}${body}`),
      ...(scene === "" ? {} : { scene }),
      dur: durOf(body),
    };
  }
}

/** 体检：只看能确定的问题，不编分数。 */
export function checkScript(text: string): CheckItem[] {
  const body = scriptBody(text);
  const lines = parseLines(body, new Set(castOf(text)));
  const items: CheckItem[] = [];
  const compact = body.replace(/\s+/g, "");
  if (compact === "") {
    return [{ level: "warn", title: "剧本是空的", hint: "先写第一场，再谈拆镜" }];
  }
  const dialogs = lines.filter((l) => l.kind === "dialog");
  if (dialogs.length === 0) {
    items.push({ level: "warn", title: "一句台词都没有", hint: "对白是正反打的依据，至少给一句" });
  }
  const sceneCount = lines.filter((l) => l.kind === "scene").length;
  if (sceneCount < 2) {
    items.push({ level: "info", title: `只有 ${sceneCount} 个场`, hint: "加一场换景，节奏更稳" });
  }
  const longOnes = lines.filter((l) => l.kind !== "cue" && l.text.length > 40);
  if (longOnes.length > 0) {
    items.push({
      level: "warn",
      title: `${longOnes.length} 段超过 40 字`,
      hint: "长段朗读会拖，按句拆成两镜",
      at: longOnes[0]?.index,
    });
  }
  const longDialog = dialogs.filter((l) => l.text.replace(/\s+/g, "").length > SPEECH_CHARS);
  if (longDialog.length > 0) {
    items.push({
      level: "warn",
      title: `${longDialog.length} 句台词超过 ${SPEECH_CHARS} 字`,
      hint: `一镜只有 5.2 秒，超了模型会把话压快、听起来糊；拆镜时会自动按标点切开`,
      at: longDialog[0]?.index,
    });
  }
  const tiny = dialogs.filter((l) => l.text.replace(/\s+/g, "").length < 3);
  if (tiny.length > 0) {
    items.push({ level: "info", title: `${tiny.length} 句台词过短`, hint: "「嗯」这类可以并进上一镜" });
  }
  if (items.length === 0) {
    items.push({ level: "info", title: "可以拆了", hint: `${dialogs.length} 句台词、${sceneCount} 个场，结构够分镜` });
  }
  return items;
}

export type OptimizeResult = { text: string; changed: number };

/**
 * 一键优化（确定性）：统一冒号、长段按句换行、过长台词在逗号处断开。
 * 不改剧情、不添词，改了什么就在返回里数出来。
 */
export function optimizeScript(text: string): OptimizeResult {
  let changed = 0;
  const out: string[] = [];
  for (const raw of text.split(/\n/)) {
    const t = raw.trim();
    if (t === "") {
      out.push("");
      continue;
    }
    const line = t.replace(/^([^\s：:，。]{1,6})\s*:/, "$1：");
    if (line !== t) changed += 1;
    if (line.length > 40) {
      const parts = sentences(line);
      if (parts.length > 1) {
        out.push(...parts);
        changed += 1;
        continue;
      }
    }
    const dlg = DIALOG_RE.exec(line);
    if (dlg?.[1] !== undefined && line.length > 30) {
      const who = dlg[1];
      const body = line.slice(dlg[0].length);
      const idx = body.lastIndexOf("，", 20);
      if (idx > 0) {
        out.push(`${who}：${body.slice(0, idx + 1)}`);
        out.push(`${who}：${body.slice(idx + 1)}`);
        changed += 1;
        continue;
      }
    }
    out.push(line);
  }
  return { text: out.join("\n").replace(/\n{3,}/g, "\n\n").trim(), changed };
}

export type OutlineRow = { scene: string; summary: string; shots: number; chars: number };

/** 分集大纲：按场汇总正文，shooting 前先看结构。 */
export function buildOutline(text: string): OutlineRow[] {
  const rows: OutlineRow[] = [];
  let scene = "";
  for (const line of parseLines(scriptBody(text), new Set(castOf(text)))) {
    if (line.kind === "ep" || line.kind === "meta" || line.kind === "cue") continue;
    if (line.kind === "scene") {
      scene = line.text;
      rows.push({ scene, summary: "", shots: 0, chars: 0 });
      continue;
    }
    if (rows.length === 0) rows.push({ scene: "开场", summary: "", shots: 0, chars: 0 });
    const row = rows[rows.length - 1];
    if (row === undefined) continue;
    const body = line.kind === "dialog" ? `${line.who ?? ""}：${line.text}` : line.text;
    row.summary = row.summary === "" ? body.slice(0, 40) : row.summary;
    row.chars += body.length;
    row.shots += line.kind === "dialog" ? 1 : groupSentences(line.text).length;
  }
  return rows;
}
