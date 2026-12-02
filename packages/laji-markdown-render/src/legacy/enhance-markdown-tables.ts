/** Wrap Markdown tables in card chrome and add layout modifier classes. */

const COMPARE_HEADER =
  /^(在哪|谁生成|怎么用|用途|维度|category|where|who|how|role|对比|区别)/i;

function columnCountFromTableInner(inner: string): number {
  const thead = inner.match(/<thead[\s\S]*?<\/thead>/i)?.[0];
  if (thead) {
    const firstRow = thead.match(/<tr[\s\S]*?<\/tr>/i)?.[0] ?? "";
    return (firstRow.match(/<th\b/gi) ?? []).length;
  }
  const firstBodyRow = inner.match(/<tbody[\s\S]*?<tr[\s\S]*?<\/tr>/i)?.[0] ?? inner.match(/<tr[\s\S]*?<\/tr>/i)?.[0] ?? "";
  return (firstBodyRow.match(/<t[dh]\b/gi) ?? []).length;
}

function firstHeaderText(inner: string): string {
  const th = inner.match(/<thead[\s\S]*?<th[^>]*>([\s\S]*?)<\/th>/i)?.[1] ?? "";
  return th.replace(/<[^>]+>/g, "").trim();
}

function firstBodyLabelText(inner: string): string {
  const td = inner.match(/<tbody[\s\S]*?<tr[\s\S]*?<td[^>]*>([\s\S]*?)<\/td>/i)?.[1] ?? "";
  return td.replace(/<[^>]+>/g, "").trim();
}

/**
 * kv 布局默认给首列 `white-space: nowrap; max-width: 160px`。首列若装的是文件芯片
 * 或长句，nowrap 的一行会横向溢出单元格、直接画在值列上（重影）。首列内容偏长时
 * 退到可换行的 fluid 变体。
 */
function keyColumnOverloads(inner: string): boolean {
  const body = inner.match(/<tbody[\s\S]*<\/tbody>/i)?.[0] ?? inner;
  const rows = body.match(/<tr[\s\S]*?<\/tr>/gi) ?? [];
  return rows.some((row) => {
    const td = row.match(/<td\b[^>]*>([\s\S]*?)<\/td>/i)?.[1];
    if (!td) return false;
    if (td.includes("md-file-link")) return true;
    const text = td.replace(/<[^>]+>/g, "").trim();
    return text.length > 24;
  });
}

export function enhanceMarkdownTables(html: string): string {
  return html.replace(/<table(\s[^>]*)?>([\s\S]*?)<\/table>/gi, (_full, attrs: string | undefined, inner: string) => {
    const cols = columnCountFromTableInner(inner);
    let cls = "md-table";
    const header = firstHeaderText(inner);
    const bodyLabel = firstBodyLabelText(inner);
    const compareHint = COMPARE_HEADER.test(header) || COMPARE_HEADER.test(bodyLabel);
    if (cols === 2 && !compareHint) cls += " md-table--kv" + (keyColumnOverloads(inner) ? "-fluid" : "");
    else if (cols >= 3 || compareHint) cls += " md-table--compare";
    const attrStr = attrs ?? "";
    return `<div class="md-table-wrap"><table class="${cls}"${attrStr}>${inner}</table></div>`;
  });
}
