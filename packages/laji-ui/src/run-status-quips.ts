/**
 * Run status bar — playful copy pools.
 *
 * The chip is the truth (`run-status-scenario.ts`); these lines are the atmosphere layer
 * that sits next to it, rotating every `QUIP_ROTATE_MS`. They carry no information and can
 * be dropped wholesale without changing what the user learns from the bar.
 *
 * Kept out of the i18n catalogue on purpose: they are copywriting, not UI labels — the
 * pools are edited as a set, and a missing pool must degrade to "no quip" rather than to a
 * raw key or an English sentence inside a Chinese UI.
 */

import type { RunStatusScenario } from "./run-status-scenario";

type QuipPool = Record<RunStatusScenario, readonly string[]>;

const ZH_CN: QuipPool = {
  preparing: [
    "正在整理思路，马上开干",
    "先捋一捋，别急",
    "工具箱已打开，热身中",
    "磨刀不误砍柴工，正在磨",
    "深呼吸，准备上工",
  ],
  thinking: [
    "小脑瓜飞速运转中，CPU 已拼尽全力",
    "正在绞尽脑汁，脑细胞阵亡若干",
    "这个问题有点意思，容我想想",
    "正在脑内开会，各方意见快统一了",
    "让我想想，别打断，快想通了",
  ],
  nextStep: [
    "正在打包下一步的工具调用",
    "参数敲定了，工具马上出发",
    "正在给下一步排兵布阵",
    "下一手棋想好了，正在落子",
    "计划书在写了，别催",
  ],
  shell: [
    "系统正在拼命干活，砖有点沉，别催",
    "键盘都快冒烟了，马上好",
    "命令已发出，正在等终端回音",
    "终端在哗哗刷字，看着就踏实",
    "正在跑命令，建议先喝口水",
  ],
  explore: [
    "正在翻箱倒柜找线索",
    "顺藤摸瓜中，藤有点长",
    "在一堆文件里捞针，手有点酸",
    "正在挨个开抽屉，答案肯定在里面",
    "代码库有点大，正在慢慢逛",
  ],
  edit: [
    "正在动手术，手很稳",
    "改一个字，救一个 bug",
    "轻点改，改完就跑测试",
    "正在细心缝补，不留线头",
    "改代码如绣花，慢工出细活",
  ],
  websearch: [
    "正在上网冲浪找答案",
    "全网地毯式搜索，一个都不放过",
    "正在挨个翻网页，眼睛有点花",
    "正在向互联网请教，请稍候",
    "信息在路上，快递正在派送",
  ],
  tool: [
    "正在摇人，工具已经在路上了",
    "搬救兵中，稍等片刻",
    "正在和服务端对暗号",
    "工具人已上线，各就各位",
    "正在把活儿外包出去，稳",
  ],
  subagent: [
    "正在分头行动，各干各的",
    "人手已到齐，马上开工",
    "一个团队正在为你打工",
    "正在开会分工，效率拉满",
    "撸起袖子，大家一起上",
  ],
  answer: [
    "正在组织语言，马上就好",
    "打字机全速输出中",
    "快了快了，正在收尾",
    "正在斟酌用词，力求说人话",
    "稿子正在最后一遍润色",
  ],
  compact: [
    "正在给记忆瘦身，重要的都留下",
    "塞得有点满，先理一理再继续",
    "包袱太重，卸一卸好赶路",
    "正在归档旧账，轻装再出发",
    "脑子里东西太多，先归归类",
  ],
};

const EN: QuipPool = {
  preparing: [
    "Sorting out the plan, starting any second",
    "Hold on, lining things up",
    "Toolbox open, warming up",
    "Sharpening the axe first",
    "Deep breath, going in",
  ],
  thinking: [
    "Thinking hard, all cores busy",
    "Squeezing the brain cells dry",
    "Interesting problem, let me think",
    "Running an internal meeting",
    "Almost got it, give me a moment",
  ],
  nextStep: [
    "Packaging the next tool call",
    "Args set, tool on its way",
    "Lining up the next move",
    "Next move decided, placing it now",
    "Writing the game plan, hold on",
  ],
  shell: [
    "Working hard, the bricks are heavy",
    "Keyboard is smoking, almost there",
    "Command sent, waiting for the terminal",
    "Terminal is scrolling, looking good",
    "Command running, time for a sip of water",
  ],
  explore: [
    "Rummaging around for clues",
    "Following the trail, it is a long one",
    "Hunting a needle in a pile of files",
    "Opening drawers one by one",
    "Big codebase, taking the scenic route",
  ],
  edit: [
    "Operating now, steady hands",
    "One character changed, one bug saved",
    "Careful edit, then straight to tests",
    "Mending carefully, no loose threads",
    "Editing is embroidery work",
  ],
  websearch: [
    "Surfing the web for answers",
    "Searching everywhere, skipping nothing",
    "Flipping through pages, eyes getting tired",
    "Asking the internet, one moment",
    "Information in transit, out for delivery",
  ],
  tool: [
    "Calling for backup, tool on the way",
    "Summoning reinforcements, hang tight",
    "Exchanging passwords with the server",
    "Tool is online and standing by",
    "Outsourcing this bit, safely",
  ],
  subagent: [
    "Splitting up, each doing their part",
    "Everyone is here, starting now",
    "A whole team is working for you",
    "Dividing the work, full speed",
    "Rolling up sleeves, all hands on deck",
  ],
  answer: [
    "Putting it into words, nearly done",
    "Typewriter at full speed",
    "Almost there, wrapping up",
    "Weighing every word, plain language only",
    "Final polish on the draft",
  ],
  compact: [
    "Trimming memory, keeping what matters",
    "Getting crowded in here, tidying up",
    "Bag too heavy, dropping some load",
    "Filing old receipts, travelling light",
    "Too many thoughts, sorting them out",
  ],
};

const POOLS: Record<string, QuipPool> = { "zh-CN": ZH_CN, en: EN };

/** Rotation cadence for the atmosphere line. */
export const QUIP_ROTATE_MS = 4_000;

/**
 * Pick a quip for `scenario`, never returning `avoid` twice in a row (a repeat reads as a
 * frozen UI). Returns `null` when the locale has no pool — callers then render no quip.
 */
export function pickRunStatusQuip(
  locale: string,
  scenario: RunStatusScenario,
  avoid?: string | null,
): string | null {
  const pool = POOLS[locale]?.[scenario];
  if (!pool || pool.length === 0) return null;
  if (pool.length === 1) return pool[0]!;
  const candidates = avoid ? pool.filter((q) => q !== avoid) : pool;
  const list = candidates.length > 0 ? candidates : pool;
  return list[Math.floor(Math.random() * list.length)]!;
}

/** Whether the quip layer exists for this locale at all (used to skip the separator). */
export function hasRunStatusQuips(locale: string): boolean {
  return POOLS[locale] != null;
}
