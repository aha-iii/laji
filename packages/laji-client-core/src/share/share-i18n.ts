/** Minimal i18n for static share HTML (stream labels mirror webview catalogue). */

export type ShareLocale = "en" | "zh-CN";

type Catalogue = Record<string, string>;

const en: Catalogue = {
  "stream.readFile": "Read file",
  "stream.readFailed": "Read file failed",
  "stream.editFile": "Edit file",
  "stream.editing": "Edit file",
  "stream.searched": "Searched",
  "stream.searching": "Searching…",
  "stream.searchFailed": "Search failed",
  "stream.failed": "failed",
  "stream.ranCommand": "Ran command",
  "stream.commandFailed": "Command failed",
  "stream.thoughtFor.one": "Thought for {n} second",
  "stream.thoughtFor.other": "Thought for {n} seconds",
  "stream.thinkingLive": "Thinking…",
  "stream.thoughtBriefly.one": "Brief thought",
  "stream.thoughtBriefly.other": "Brief thought ({n} words)",
  "stream.thoughtWords.one": "Thought ({n} words)",
  "stream.thoughtWords.other": "Thought ({n} words)",
  "stream.exploredPrefix": "Explored",
  "stream.exploreFilesOnly.one": "{n} file",
  "stream.exploreFilesOnly.other": "{n} files",
  "stream.exploreSearchesOnly.one": "{n} search",
  "stream.exploreSearchesOnly.other": "{n} searches",
  "stream.exploredTools.one": "Explored {n} step",
  "stream.exploredTools.other": "Explored {n} steps",
  "stream.editedFiles.one": "Edited {n} file",
  "stream.editedFiles.other": "Edited {n} files",
  "stream.exploreRead": "Read {name}",
  "stream.exploreReadRange": "Read {name} {range}",
  "stream.exploreReading": "Reading {name}",
  "stream.exploreReadingRange": "Reading {name} {range}",
  "stream.exploreGrepped": "Grepped {pattern}",
  "stream.exploreGreppedIn": "Grepped {pattern} in {scope}",
  "stream.exploreGrepping": "Grepping {pattern}",
  "stream.exploreGreppingIn": "Grepping {pattern} in {scope}",
  "stream.exploreSearchedGlob": "Searched files {pattern}",
  "stream.exploreSearchedGlobIn": "Searched files {pattern} · {scope}",
  "stream.exploreSearchingGlob": "Searching files {pattern}",
  "stream.exploreSearchingGlobIn": "Searching files {pattern} · {scope}",
  "stream.exploreWebSearchingTitle": "Searching the web",
  "stream.exploreWebSearchedTitle": "Searched the web",
  "stream.exploreWebFetchingTitle": "Fetching page",
  "stream.exploreWebFetchedTitle": "Fetched page",
  "stream.exploreWebQueryLabel": "Query",
  "stream.exploreWebUrlLabel": "URL",
  "stream.exploreWebSourcesLabel": "Sources",
  "stream.exploreMcp": "Called {tool} {detail}",
  "stream.exploring": "Reading files…",
  "stream.shellRunning": "Running…",
  "share.readOnly": "Read-only share",
  "share.footer": "Shared from Laji",
};

const zhCN: Catalogue = {
  "stream.readFile": "读取文件",
  "stream.readFailed": "读取文件失败",
  "stream.editFile": "编辑文件",
  "stream.editing": "编辑文件",
  "stream.searched": "搜索",
  "stream.searching": "正在搜索",
  "stream.searchFailed": "搜索失败",
  "stream.failed": "失败",
  "stream.ranCommand": "运行 Shell",
  "stream.commandFailed": "命令失败",
  "stream.thoughtFor.one": "思考 {n} 秒",
  "stream.thoughtFor.other": "思考 {n} 秒",
  "stream.thinkingLive": "思考中…",
  "stream.thoughtBriefly.one": "简要思考",
  "stream.thoughtBriefly.other": "简要思考（{n} 词）",
  "stream.thoughtWords.one": "思考（{n} 词）",
  "stream.thoughtWords.other": "思考（{n} 词）",
  "stream.exploredPrefix": "已探索",
  "stream.exploreFilesOnly.one": "{n} 个文件",
  "stream.exploreFilesOnly.other": "{n} 个文件",
  "stream.exploreSearchesOnly.one": "{n} 次搜索",
  "stream.exploreSearchesOnly.other": "{n} 次搜索",
  "stream.exploredTools.one": "已探索 {n} 个步骤",
  "stream.exploredTools.other": "已探索 {n} 个步骤",
  "stream.editedFiles.one": "已编辑 {n} 个文件",
  "stream.editedFiles.other": "已编辑 {n} 个文件",
  "stream.exploreRead": "读取 {name}",
  "stream.exploreReadRange": "读取 {name} {range}",
  "stream.exploreReading": "正在读取 {name}",
  "stream.exploreReadingRange": "正在读取 {name} {range}",
  "stream.exploreGrepped": "搜索 {pattern}",
  "stream.exploreGreppedIn": "在 {scope} 中搜索 {pattern}",
  "stream.exploreGrepping": "正在搜索 {pattern}",
  "stream.exploreGreppingIn": "正在 {scope} 中搜索 {pattern}",
  "stream.exploreSearchedGlob": "搜索文件 {pattern}",
  "stream.exploreSearchedGlobIn": "搜索文件 {pattern} · {scope}",
  "stream.exploreSearchingGlob": "正在搜索文件 {pattern}",
  "stream.exploreSearchingGlobIn": "正在搜索文件 {pattern} · {scope}",
  "stream.exploreWebSearchingTitle": "正在搜索网页",
  "stream.exploreWebSearchedTitle": "已搜索网页",
  "stream.exploreWebFetchingTitle": "正在读取网页",
  "stream.exploreWebFetchedTitle": "已读取网页",
  "stream.exploreWebQueryLabel": "查询",
  "stream.exploreWebUrlLabel": "URL",
  "stream.exploreWebSourcesLabel": "来源",
  "stream.exploreMcp": "调用 {tool} {detail}",
  "stream.exploring": "正在读取文件…",
  "stream.shellRunning": "运行中…",
  "share.readOnly": "只读分享",
  "share.footer": "来自 Laji 的分享",
};

const CATALOGUES: Record<ShareLocale, Catalogue> = { en, "zh-CN": zhCN };

export interface ShareI18n {
  locale: ShareLocale;
  t(key: string, params?: Record<string, string | number>): string;
  tn(key: string, n: number, params?: Record<string, string | number>): string;
}

function translate(locale: ShareLocale, key: string, params?: Record<string, string | number>): string {
  const template = CATALOGUES[locale][key] ?? CATALOGUES.en[key] ?? key;
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
}

export function makeShareI18n(locale: ShareLocale = "zh-CN"): ShareI18n {
  const t = (key: string, params?: Record<string, string | number>) => translate(locale, key, params);
  return {
    locale,
    t,
    tn: (key, n, params) => t(`${key}.${n === 1 ? "one" : "other"}`, { n, ...params }),
  };
}

export function resolveShareLocale(tag: string | null | undefined): ShareLocale {
  return /^zh\b/i.test(tag ?? "") ? "zh-CN" : "en";
}
