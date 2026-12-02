// 「打开某个东西」的本地识别，和桌宠侧 `pet/open_intent.py` 同一套口径。
//
// 为什么放在宿主而不是交给模型：桌宠要**话说完就起步**，不能等一轮模型；而且模型
// 偶尔把「打开豆包了吗」当命令。规则刻意保守——只认动词 + 宾语都明确的句子，
// 宁可漏（漏了顶多是一次普通对话），不可错（错了就是擅自弹开始菜单）。
//
// 命中的文本会以**指令行**写进 `pet-link/laji.jsonl`（只有应用名，没有正文），
// 由桌宠走过去、在桌面/开始菜单里点亮它。

const QUESTION = [
  "怎么", "如何", "怎样", "为什么", "为啥", "哪里", "哪儿",
  "能不能", "可不可以", "会不会", "要不要", "是不是",
];
const NEGATIVE = ["别", "不要", "不用", "甭", "没必要", "先不", "不"];

/** 动词后置：「打开 X」「帮我开一下 X」。长的放前面，交替按顺序匹配。 */
const POST = /(?:打开|启动|运行|开一下|帮我开|给我开|开开)(?:一下|下|个)?\s*(.+)/;
/** 动词前置：「把 X 打开」。 */
const PRE = /(?:把|将)\s*(.+?)\s*(?:打开|启动|运行|开一下|开开)/;
const VERBS = ["打开", "启动", "运行", "开一下", "帮我开", "给我开", "开开"];

const HEAD = /^(?:请|帮我|给我|麻烦|你|能不能|可以)+/;
const TAIL = /[。！？!?，,、\s]+$|(?:吧|呢|啊|呗|嘛|好吗|可以吗|谢谢|一下)+$/;
/** 一句话里带连接词 = 有第二个诉求，不猜她到底要开哪个。 */
const MULTI = /[，,、；;]|并|然后|顺便|再帮|还有/;

/** 应用名的长度上限：超了就是一句话而不是一个名字，宁可不认。 */
const MAX_TARGET = 24;
const MAX_INPUT = 120;

function normalize(text: string): string {
  return String(text ?? "").normalize("NFKC").replace(/\u3000/g, " ").trim();
}

/**
 * 动词**之前**整段都算前缀：疑问词几乎总落在这一侧（「能不能帮我打开豆包」里
 * 「能不能」离动词隔了三个字，只截 4 个字会漏）。句子本身有长度上限，不会
 * 因为看整段而误伤到前一句。
 */
function isQuestion(text: string, verbAt: number): boolean {
  const head = text.slice(0, verbAt);
  return QUESTION.some((q) => head.includes(q));
}

function isNegative(text: string, verbAt: number): boolean {
  const head = text.slice(Math.max(0, verbAt - 3), verbAt);
  return NEGATIVE.some((n) => head.includes(n));
}

function clean(target: string): string {
  let t = target.trim().replace(HEAD, "").trim();
  let prev = "";
  while (t !== prev) {
    prev = t;
    t = t.replace(TAIL, "").trim();
  }
  return t;
}

/**
 * 返回要打开的目标名；不是在叫她动手就返回 `null`。
 *
 * 认三种句式：「打开 X」「帮我开一下 X」「把 X 打开」。
 */
export function parseOpenIntent(text: string): string | null {
  const raw = normalize(text);
  if (!raw || raw.length > MAX_INPUT) return null;
  // 句尾一个「吗」就翻案：「打开豆包了吗」是在问。「嘛」多是撒娇，那是真命令。
  if (raw.replace(/[。！？!?，,\s]+$/, "").endsWith("吗")) return null;

  for (const pattern of [POST, PRE]) {
    const re = new RegExp(pattern.source, "g");
    for (let m = re.exec(raw); m; m = re.exec(raw)) {
      if (isQuestion(raw, m.index) || isNegative(raw, m.index)) continue;
      const target = clean(m[1] ?? "");
      if (!target || VERBS.includes(target)) continue;
      // 超长 / 带连接词 = 这更像一句话（「打开豆包并帮我搜一下天气」），不猜。
      if (target.length > MAX_TARGET || MULTI.test(target)) return null;
      return target;
    }
  }
  return null;
}
