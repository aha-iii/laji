#!/usr/bin/env python3
"""Check an interview guide for leading, hypothetical and non-evidential questions.

usage:
    python interview-guide-check.py <guide.md> [-] [--json]

Rules:
  * the guide must declare its research questions (研究问题 / 研究目标)
  * no leading questions (是不是觉得 / 难道不 / 对吧 ...)
  * no future-willingness or hypothetical questions (会不会 / 愿不愿意 / 如果有个 ...)
  * no opinion/rating questions standing in for evidence (怎么样 / 满意吗 / 打几分 ...)
  * closed yes/no questions with no open interrogative are flagged (hard to turn into evidence)
  * the guide must contain follow-up cues (举个例子 / 然后呢)

Reads a markdown file, or stdin when the path is `-`.

Exit codes: 0 = pass, 1 = problems found (printed to stdout), 2 = bad input.
"""

import argparse
import re
import sys

LEADING = ("是不是觉得", "是不是经常", "是不是总", "是不是很", "难道不",
           "你不觉得", "你不认为", "你也觉得", "对吧", "是吧", "对不对")
HYPOTHETICAL = ("会不会", "愿不愿意", "想不想", "要不要", "你会用吗",
                "如果有一个", "如果有个", "如果推出", "如果有款", "你会选")
OPINION = ("打几分", "打个分", "评分", "满意吗", "是否满意", "喜欢吗",
           "是否喜欢", "好不好", "怎么样")
OPEN_WORDS = ("什么", "怎么", "如何", "为什么", "哪", "多久", "多少", "谁", "几")
FOLLOWUPS = ("举个例子", "然后呢", "追问", "能举例")

LIST_PREFIX = re.compile(r"^\s*(?:[-*+]|\d+[.)]|>)\s*")


def collect_questions(text):
    questions = []
    for index, raw in enumerate(text.splitlines(), start=1):
        line = LIST_PREFIX.sub("", raw).strip()
        if line.endswith("？") or line.endswith("?"):
            questions.append((index, line))
    return questions


def classify(question):
    reasons = []
    if any(token in question for token in LEADING):
        reasons.append("引导性问法（把结论写进题干）")
    if any(token in question for token in HYPOTHETICAL):
        reasons.append("问的是未来意愿/假设情境，不是已发生的行为")
    if any(token in question for token in OPINION) and not any(w in question for w in ("为什么", "什么")):
        reasons.append("问的是主观评价，无法回收成行为证据")
    if not reasons and not any(word in question for word in OPEN_WORDS):
        core = question.rstrip("？?").replace("你", "", 1)
        if core.startswith(("有", "是", "能", "会", "要", "喜欢", "愿意", "觉得")):
            reasons.append("封闭式是非题，难以回收成证据（改为开放式或补追问）")
    return reasons


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Check an interview guide for leading / hypothetical / non-evidential questions.")
    parser.add_argument("guide", help="path to the interview guide, or - for stdin")
    parser.add_argument("--json", action="store_true", help="emit problems as JSON")
    args = parser.parse_args(argv)

    if args.guide == "-":
        text = sys.stdin.read()
    else:
        try:
            with open(args.guide, "r", encoding="utf-8") as handle:
                text = handle.read()
        except OSError as exc:
            print("cannot read guide: %s" % exc)
            return 2

    problems = []

    if not any(k in text for k in ("研究问题", "研究目标", "研究目的")):
        problems.append("缺少研究问题：提纲应写明本次要回答的 3–5 个研究问题")

    if not any(cue in text for cue in FOLLOWUPS):
        problems.append("缺少追问话术：至少给出「举个例子吗」「然后呢」这类追问")

    questions = collect_questions(text)
    if not questions:
        problems.append("未识别到任何问题：提纲里没有以「？」结尾的访谈问题")

    for index, question in questions:
        for reason in classify(question):
            problems.append("第 %d 行：%s —— %s" % (index, reason, question[:50]))

    if args.json:
        import json
        print(json.dumps({"problems": problems, "questions": len(questions),
                          "ok": not problems}, ensure_ascii=False))
    elif problems:
        for problem in problems:
            print("- %s" % problem)
        print("")
        print("%d problem(s) in interview guide（共 %d 个问题）" % (len(problems), len(questions)))
    else:
        print("访谈提纲通过：无引导性/假设性问法，%d 个问题可回收成证据" % len(questions))

    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
