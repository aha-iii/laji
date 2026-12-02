/** Post-process Markdown HTML: conclusion callouts and section headings. */

const CONCLUSION_LABEL = /^(结论|所以：?)$/;

const SECTION_TITLES = [
  "操作步骤",
  "验证",
  "对比",
  "架构",
  "流程",
  "步骤",
  "一图流",
  "关键代码位置",
  "两个易混概念",
  "本地起一把",
];

/** Wrap **结论** + bullet lists in a callout card; style section pseudo-headers. */
export function enhanceMarkdownSections(html: string): string {
  let out = wrapConclusionCallouts(html);
  out = styleSectionHeads(out);
  out = styleNumberedSectionHeads(out);
  return out;
}

function wrapConclusionCallouts(html: string): string {
  const listBlock = "(?:<ul>[\\s\\S]*?</ul>\\s*)+";
  const re = new RegExp(`<p><strong>(结论|所以：?)<\\/strong><\\/p>\\s*(${listBlock})`, "gi");
  let out = html.replace(re, (_full, label: string, body: string) => {
    const safeLabel = label.trim();
    return (
      `<div class="md-conclusion">` +
      `<div class="md-conclusion-label">${safeLabel}</div>` +
      `${body.trim()}` +
      `</div>`
    );
  });

  const paraRe = new RegExp(
    `<p><strong>(结论|所以：?)<\\/strong><\\/p>\\s*(<p>(?!</p>)[\\s\\S]*?<\\/p>\\s*)`,
    "gi",
  );
  out = out.replace(paraRe, (_full, label: string, body: string) => {
    if (body.includes("<ul>")) return _full;
    return (
      `<div class="md-conclusion md-conclusion--prose">` +
      `<div class="md-conclusion-label">${label.trim()}</div>` +
      `${body.trim()}` +
      `</div>`
    );
  });
  return out;
}

function styleSectionHeads(html: string): string {
  const escaped = SECTION_TITLES.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(`<p><strong>(${escaped})<\\/strong><\\/p>`, "gi");
  return html.replace(
    re,
    (_full, title: string) =>
      `<div class="md-section-head"><span class="md-section-title">${title.trim()}</span></div>`,
  );
}

const NUMBERED_TITLE = /(\d+\.\s[^<]+)/;

/** Numbered demo / checklist sections (`12. 代码引用格式`) — compact title row above rich blocks. */
function styleNumberedSectionHeads(html: string): string {
  let out = html.replace(/<h[1-4]>(\d+\.\s[^<]+)<\/h[1-4]>/gi, (_full, title: string) =>
    numberedSectionHead(title),
  );
  out = out.replace(/<p><strong>(\d+\.\s[^<]+)<\/strong><\/p>/gi, (_full, title: string) =>
    numberedSectionHead(title),
  );
  return out;
}

/** @internal */
export function isNumberedSectionTitle(title: string): boolean {
  return NUMBERED_TITLE.test(title.trim());
}

function numberedSectionHead(title: string): string {
  const clean = title
    .trim()
    .replace(/`{3,}/g, " ")
    .replace(/`/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return (
    `<div class="md-section-head md-section-head--numbered">` +
    `<span class="md-section-title">${clean}</span></div>`
  );
}

/** @internal test helper */
export function isConclusionLabel(label: string): boolean {
  return CONCLUSION_LABEL.test(label.trim());
}
