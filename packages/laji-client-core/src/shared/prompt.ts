// `@path` mentions in the composer.
//
// A mention is an `@` at the start of the text or after whitespace, followed by
// a path-like token. Trailing punctuation that commonly ends a sentence is not
// part of the path. The `@` marker is removed from the text sent to the model so
// it sees a plain relative path; the path itself is attached via
// `ContextHints.explicit_paths` (daemon reads and injects the file).
//
// The editor selection is not part of the prompt text: it travels as
// `ContextHints.selections` (see `toSelectionHint`) and the daemon injects it
// under its own `[context].selection_tokens` budget.

import type { EditorSelection } from "./model";
import type { MediaAttachmentProto, SelectionProto } from "./protocol";

export interface CodeRangeMention {
  path: string;
  startLine: number;
  endLine: number;
}

export interface ParsedPrompt {
  text: string;
  explicitPaths: string[];
  symbolNames: string[];
  codeRanges: CodeRangeMention[];
}

/**
 * Cap on the selection text sent over the wire. The daemon truncates by its own
 * budget; this only guards against an accidental whole-file selection inflating
 * the CreateRun message. Beyond the cap the text is dropped and the daemon reads
 * the range from disk (unsaved edits for that range are then not visible).
 */
export const SELECTION_MAX_CHARS = 200_000;

/** Editor selection → `ContextHints.selections[]` entry. */
export function toSelectionHint(path: string, selection: EditorSelection): SelectionProto {
  const text = selection.text.length > SELECTION_MAX_CHARS ? "" : selection.text;
  return { path, start_line: selection.startLine, end_line: selection.endLine, text };
}

/**
 * Insert an `@path` mention at `cursor`, adding surrounding spaces as needed so
 * `parsePrompt` recognises it. Returns the new text and cursor position.
 */
export function insertMention(text: string, cursor: number, path: string): { text: string; cursor: number } {
  const at = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, at);
  const after = text.slice(at);
  // A trailing "@" typed by the user is the trigger; replace it rather than doubling it.
  const base = before.endsWith("@") ? before.slice(0, -1) : before;
  const lead = base === "" || /\s$/.test(base) ? "" : " ";
  const trail = after !== "" && /^\s/.test(after) ? "" : " ";
  const inserted = `${lead}@${path}${trail}`;
  const next = `${base}${inserted}${after}`;
  return { text: next, cursor: base.length + inserted.length };
}

const MENTION_RE = /(^|\s)@([^\s@]+)/g;
const SYMBOL_MENTION_RE = /(^|\s)@(symbol|sym):([A-Za-z_][\w.:]*)/g;
const RANGE_HASH_MENTION_RE = /(^|\s)@([^\s@]+?)#L(\d+)-L(\d+)/gi;
const RANGE_COLON_MENTION_RE = /(^|\s)@([^\s@]+?):(\d+)-(\d+)/g;
const TRAILING_PUNCT = /[.,;:!?)\]}'"`]+$/;
const IMAGE_PATH = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;

function mentionToken(rawToken: string): string | null {
  const trailing = TRAILING_PUNCT.exec(rawToken)?.[0] ?? "";
  const token = trailing ? rawToken.slice(0, -trailing.length) : rawToken;
  return isPathLike(token) ? token : null;
}

/** Workspace-relative paths referenced by `@path` tokens still present in composer text. */
export function extractMentionPaths(input: string): string[] {
  const paths: string[] = [];
  for (const m of input.matchAll(MENTION_RE)) {
    const token = mentionToken(m[2] ?? "");
    if (token && !paths.includes(token)) paths.push(token);
  }
  return paths;
}

/** Remove recognised `@path` tokens from composer text (paths travel as attachment chips). */
export function stripMentions(input: string): string {
  return input
    .replace(MENTION_RE, (m, lead: string, rawToken: string) => {
      if (!mentionToken(rawToken)) return m;
      return lead;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimStart();
}

/**
 * 展示用：抹掉已经作为附件 chip 呈现的路径。
 * 气泡正文里再出现一遍 `.laji/paste/x` 与上方的 chip 是同一份信息，重复且难看。
 * `run.prompt` 经过 `parsePrompt` 后 `@` 已经不在，所以裸路径与 `@path` 两种形态都要剥；
 * 只剥 `paths` 中已知的附件，其他 mention 与正文路径原样保留。
 */
export function stripAttachmentMentions(input: string, paths: readonly string[]): string {
  if (input === "" || paths.length === 0) return input;
  const known = new Set(paths);
  const kept: string[] = [];
  for (const line of input.split(/\r?\n/)) {
    if (known.has(line.trim().replace(/^@/, ""))) continue;
    // `composePrompt` 把附件 mention 单独放在最后一段，一行可能挂多个路径。
    const tokens = line.trim().split(/\s+/).filter((token) => token !== "");
    if (tokens.length > 0 && tokens.every((token) => known.has(token.replace(/^@/, "")))) continue;
    kept.push(
      line.replace(MENTION_RE, (m, lead: string, rawToken: string) => {
        const token = mentionToken(rawToken);
        return token !== null && known.has(token) ? lead : m;
      }),
    );
  }
  return kept
    .join("\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function isImagePath(path: string): boolean {
  return IMAGE_PATH.test(path);
}

/** Split composer attachment chips: images → Media Plane; other files → explicit_paths. */
export function partitionAttachmentPaths(paths: readonly string[]): {
  mediaPaths: string[];
  explicitPaths: string[];
} {
  const mediaPaths: string[] = [];
  const explicitPaths: string[] = [];
  for (const p of paths) {
    if (isImagePath(p)) {
      if (!mediaPaths.includes(p)) mediaPaths.push(p);
    } else if (!explicitPaths.includes(p)) {
      explicitPaths.push(p);
    }
  }
  return { mediaPaths, explicitPaths };
}

export function toMediaAttachment(
  path: string,
  opts?: { mimeType?: string; source?: string; placement?: string },
): MediaAttachmentProto {
  return {
    path,
    placement: opts?.placement ?? "inline",
    mime_type: opts?.mimeType ?? "",
    source: opts?.source ?? "user",
  };
}

/** Merge wire explicit_paths + media for CreateRun hints (images never in explicit_paths). */
export function buildContextHintsPathsForWire(
  wireExplicitPaths: readonly string[],
  mediaPaths: readonly string[],
  mimeByPath?: Readonly<Record<string, string>>,
): { explicit_paths: string[]; media: MediaAttachmentProto[] } {
  const explicit_paths: string[] = [];
  const media: MediaAttachmentProto[] = [];
  for (const p of wireExplicitPaths) {
    if (parseSkillWirePath(p) || p.startsWith("sym:") || p.startsWith("range:")) {
      if (!explicit_paths.includes(p)) explicit_paths.push(p);
      continue;
    }
    if (isImagePath(p)) {
      if (!media.some((m) => m.path === p)) {
        media.push(toMediaAttachment(p, { mimeType: mimeByPath?.[p], source: "user" }));
      }
    } else if (!explicit_paths.includes(p)) {
      explicit_paths.push(p);
    }
  }
  for (const p of mediaPaths) {
    if (!media.some((m) => m.path === p)) {
      media.push(toMediaAttachment(p, { mimeType: mimeByPath?.[p], source: "user" }));
    }
  }
  return { explicit_paths, media };
}

/** Run 展示用附件路径：wire explicit + media 合并（图片用于 InlineImageCard，不重复进 @path）。 */
export function mergeRunDisplayAttachmentPaths(
  wireExplicitPaths: readonly string[],
  mediaPaths: readonly string[],
): string[] {
  const out: string[] = [];
  for (const p of wireExplicitPaths) {
    if (!out.includes(p)) out.push(p);
  }
  for (const p of mediaPaths) {
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

/** 引用目录块的开合标记（不是展示文案，只用来在渲染层把它剥掉）。 */
const REFERENCE_FOLDERS_TAG = "laji-reference-folders";

/**
 * 把「引用目录」当成一段带标记的说明拼在正文后面。
 *
 * 不用 `@path`：`@` 在协议里是文件语义，目录只会解析成不存在的文件。
 * 用标记包起来是为了让气泡 / 重试回填能整块剥掉（`stripReferenceFolders`），
 * 用户看到的还是下面那排文件夹 chip。
 *
 * `scopes` 用来把只读 / 读写标到每一行上：权限本身由引擎的写根决定，
 * 但模型看不到登记表，不标就只能先撞一次 `PathEscape` 才知道哪个目录不能写。
 * 匹配不到的目录不标，保持和旧 prompt 一致。
 */
export function composeReferenceFolders(
  body: string,
  header: string,
  dirs: readonly string[],
  scopes?: ReadonlyArray<{ path: string; mode: "read" | "write" }>,
): string {
  if (dirs.length === 0) return body;
  const modeOf = new Map((scopes ?? []).map((s) => [s.path, s.mode]));
  const lines = dirs
    .map((dir) => {
      const mode = modeOf.get(dir);
      if (mode === undefined) return `- ${dir}`;
      return `- ${dir}（${mode === "write" ? "读写" : "只读"}）`;
    })
    .join("\n");
  return `${body}\n\n<${REFERENCE_FOLDERS_TAG}>\n${header}\n${lines}\n</${REFERENCE_FOLDERS_TAG}>`;
}

/** 行尾的读写标注，只给模型看；解析时剥掉，气泡里的路径不带它。 */
const REFERENCE_MODE_CAPTURE = /\s*[（(](只读|读写)[）)]\s*$/;

/** 一条引用目录：路径 + 发送时标在行尾的读写模式（旧 prompt 没有标注时省略）。 */
export interface ReferenceFolderEntry {
  path: string;
  mode?: "read" | "write";
}

/**
 * 从 wire prompt 里分出正文与引用目录（含读写模式）。
 * 气泡弹层要把「只读 / 读写」标回每一行：历史 run 只有 prompt 文本可读，
 * 会话级登记表（`sandboxScopes`）早已被后续切换改写过，不能拿它回填。
 */
export function parseReferenceFolderEntries(text: string): { body: string; entries: ReferenceFolderEntry[] } {
  const open = `<${REFERENCE_FOLDERS_TAG}>`;
  const close = `</${REFERENCE_FOLDERS_TAG}>`;
  const start = text.indexOf(open);
  if (start < 0) return { body: text, entries: [] };
  const end = text.indexOf(close, start);
  if (end < 0) return { body: text, entries: [] };
  const block = text.slice(start + open.length, end);
  const entries: ReferenceFolderEntry[] = [];
  for (const raw of block.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("- ")) continue;
    const body = line.slice(2).trim();
    const marked = REFERENCE_MODE_CAPTURE.exec(body);
    const path = (marked ? body.slice(0, marked.index) : body).trim();
    if (path === "") continue;
    if (marked) entries.push({ path, mode: marked[1] === "读写" ? "write" : "read" });
    else entries.push({ path });
  }
  const before = text.slice(0, start).trimEnd();
  const after = text.slice(end + close.length).trimStart();
  return { body: after === "" ? before : `${before}\n\n${after}`, entries };
}

/** 同上的简化形态：只要路径（老调用点用）。 */
export function parseReferenceFolders(text: string): { body: string; dirs: string[] } {
  const { body, entries } = parseReferenceFolderEntries(text);
  return { body, dirs: entries.map((e) => e.path) };
}

/** 去掉 `composeReferenceFolders` 拼进去的那一段（模型看得到，气泡里不显示）。 */
export function stripReferenceFolders(text: string): string {
  return parseReferenceFolders(text).body;
}

/**
 * 正文与原始引用目录块分开：块原样留着（header / 读写标注都在里面），
 * 编辑回填时整块还回去，不用重建。
 */
export function splitReferenceFolderBlock(text: string): { body: string; block: string } {
  const open = `<${REFERENCE_FOLDERS_TAG}>`;
  const close = `</${REFERENCE_FOLDERS_TAG}>`;
  const start = text.indexOf(open);
  const end = start < 0 ? -1 : text.indexOf(close, start);
  if (start < 0 || end < 0) return { body: text, block: "" };
  const block = text.slice(start, end + close.length);
  const before = text.slice(0, start).trimEnd();
  const after = text.slice(end + close.length).trimStart();
  return { body: after === "" ? before : `${before}\n\n${after}`, block };
}

/** Compose the wire prompt: body text plus `@path` mentions for non-image attachments. */
export function composePrompt(body: string, attachmentPaths: readonly string[]): string {
  const text = body.trim();
  const { explicitPaths } = partitionAttachmentPaths(attachmentPaths);
  if (explicitPaths.length === 0) return text;
  const mentions = explicitPaths.map((p) => `@${p}`).join(" ");
  return text === "" ? mentions : `${text}\n\n${mentions}`;
}

/** Prepend `/skill` tokens selected in the composer (Cursor-style skill invocation). */
export function composePromptWithSkills(body: string, attachmentPaths: readonly string[], skillNames: readonly string[]): string {
  const base = composePrompt(body, attachmentPaths);
  if (skillNames.length === 0) return base;
  const prefix = skillNames.map((n) => `/${n}`).join(" ");
  return base === "" ? prefix : `${prefix}\n\n${base}`;
}

/** Composer-selected skills → `ContextHints.explicit_paths` wire tokens (not user_prompt text). */
export function skillWirePaths(skillNames: readonly string[]): string[] {
  return skillNames.map((n) => `skill:${n}`);
}

const SKILL_WIRE_PREFIX = "skill:";

/** Parse `skill:<name>` wire token; null when not a skill hint. */
export function parseSkillWirePath(wire: string): string | null {
  if (!wire.startsWith(SKILL_WIRE_PREFIX)) return null;
  const name = wire.slice(SKILL_WIRE_PREFIX.length).trim();
  return name.length > 0 ? name : null;
}

/** Split run/display explicit paths into file attachments vs composer skills (wire tokens). */
export function partitionExplicitPathsForDisplay(paths: readonly string[]): {
  filePaths: string[];
  skillNames: string[];
} {
  const filePaths: string[] = [];
  const skillNames: string[] = [];
  for (const p of paths) {
    const skill = parseSkillWirePath(p);
    if (skill) {
      if (!skillNames.includes(skill)) skillNames.push(skill);
      continue;
    }
    // Other wire encodings (sym:/range:) are context hints, not file chips.
    if (p.startsWith("sym:") || p.startsWith("range:")) continue;
    if (!filePaths.includes(p)) filePaths.push(p);
  }
  return { filePaths, skillNames };
}

/** Merge file paths + wire-encoded @symbol / @Code refs for `ContextHints.explicit_paths`. */
export function explicitPathsForWire(parsed: ParsedPrompt): string[] {
  const out = parsed.explicitPaths.slice();
  for (const name of parsed.symbolNames) {
    const w = `sym:${name}`;
    if (!out.includes(w)) out.push(w);
  }
  for (const r of parsed.codeRanges) {
    const w = `range:${r.path}#${r.startLine}-${r.endLine}`;
    if (!out.includes(w)) out.push(w);
  }
  return out;
}

export function parsePrompt(input: string): ParsedPrompt {
  const symbolNames: string[] = [];
  const codeRanges: CodeRangeMention[] = [];
  let text = input;

  text = text.replace(SYMBOL_MENTION_RE, (m, lead: string, _kind: string, name: string) => {
    const trimmed = name.replace(TRAILING_PUNCT, "");
    if (trimmed && !symbolNames.includes(trimmed)) symbolNames.push(trimmed);
    const trailing = TRAILING_PUNCT.exec(name)?.[0] ?? "";
    TRAILING_PUNCT.lastIndex = 0;
    return `${lead}${trimmed}${trailing}`;
  });

  text = text.replace(RANGE_HASH_MENTION_RE, (m, lead: string, path: string, s: string, e: string) => {
    if (!isPathLike(path)) return m;
    const startLine = Number(s);
    const endLine = Number(e);
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || endLine < startLine) return m;
    const entry = { path, startLine, endLine };
    if (!codeRanges.some((r) => r.path === path && r.startLine === startLine && r.endLine === endLine)) {
      codeRanges.push(entry);
    }
    return `${lead}${path}:${startLine}-${endLine}`;
  });

  text = text.replace(RANGE_COLON_MENTION_RE, (m, lead: string, path: string, s: string, e: string) => {
    if (!isPathLike(path)) return m;
    const startLine = Number(s);
    const endLine = Number(e);
    if (!Number.isFinite(startLine) || !Number.isFinite(endLine) || endLine < startLine) return m;
    const entry = { path, startLine, endLine };
    if (!codeRanges.some((r) => r.path === path && r.startLine === startLine && r.endLine === endLine)) {
      codeRanges.push(entry);
    }
    return `${lead}${path}:${startLine}-${endLine}`;
  });

  const paths: string[] = [];
  text = text.replace(MENTION_RE, (_m, lead: string, rawToken: string) => {
    const token = mentionToken(rawToken);
    if (!token) {
      return `${lead}@${rawToken}`;
    }
    if (!paths.includes(token)) {
      paths.push(token);
    }
    const trailing = TRAILING_PUNCT.exec(rawToken)?.[0] ?? "";
    TRAILING_PUNCT.lastIndex = 0;
    return `${lead}${token}${trailing}`;
  });
  return { text, explicitPaths: paths, symbolNames, codeRanges };
}

/**
 * Characters a pasted-in annotation carries but a mention never should: `@FunctionInfo(name`
 * reads as a mention right up to the first space, and the trailing-punctuation strip then eats
 * the `)`. Such a token becomes a dead file chip pointing at `FunctionInfo(name`, so anything
 * with call-site punctuation stays prose.
 */
const NON_PATH_CHARS = /[()[\]{}<>"'`,;|=]/;

/** Reject obviously non-path tokens (`@here`, `@everyone`) while keeping `@README` style mentions. */
function isPathLike(token: string): boolean {
  if (token.length === 0) return false;
  if (/^(here|everyone|channel|all)$/i.test(token)) return false;
  if (NON_PATH_CHARS.test(token)) return false;
  // Absolute paths are rejected: explicit_paths are resolved inside the workspace by the daemon.
  if (token.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(token)) return false;
  return true;
}

/** Active `@query` fragment at `cursor` for the inline mention picker; null when not in a mention. */
export interface MentionTrigger {
  /** Index of the `@` character. */
  start: number;
  /** Text between `@` and `cursor` (may be empty). */
  query: string;
  end: number;
}

const MENTION_AT_CURSOR_RE = /(?:^|\s)@([^\s@]*)$/;

export function mentionAtCursor(text: string, cursor: number): MentionTrigger | null {
  const at = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, at);
  const m = MENTION_AT_CURSOR_RE.exec(before);
  if (!m) return null;
  const start = before.lastIndexOf("@");
  if (start < 0) return null;
  return { start, query: m[1] ?? "", end: at };
}
