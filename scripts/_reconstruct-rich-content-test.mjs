import fs from "fs";

const transcriptPaths = [
  "C:/Users/EDY/.cursor/projects/d-workspace-waf/agent-transcripts/9c7a7901-b271-4da6-9ae7-5e87bff1c87b/9c7a7901-b271-4da6-9ae7-5e87bff1c87b.jsonl",
  "C:/Users/EDY/.cursor/projects/d-workspace-waf/agent-transcripts/34b0f620-20a4-4811-a2ce-00504677bd4e/34b0f620-20a4-4811-a2ce-00504677bd4e.jsonl",
];

function collectReplaces(path) {
  const lines = fs.readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean);
  const reps = [];
  for (const line of lines) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const msg = obj.message?.content;
    if (!Array.isArray(msg)) continue;
    for (const item of msg) {
      if (item.type !== "tool_use" || item.name !== "StrReplace") continue;
      const inp = item.input || {};
      if (!(inp.path || "").includes("rich-content.test.ts")) continue;
      reps.push({ old: inp.old_string ?? "", new: inp.new_string ?? "" });
    }
  }
  return reps;
}

const replaces = transcriptPaths.flatMap(collectReplaces);
console.log("Total StrReplace ops:", replaces.length);

// Infer pre-9c7a7901 base: reverse first 3 replaces on forward result from seed
// Seed = minimal file reconstructed from first replace old + known structure from subagent read at line 134
// Instead: brute-force forward from seed file stored in temp after manual assembly

// Forward apply all replaces starting from seed built by reverse of last 3 ops on... 
// Use iterative: start with rep[0].old as imports, need full body - extract from applying all reps to content from Read at 134

// Strategy: reverse-apply ALL replaces on the FORWARD result.
// Forward result = apply all replaces to initial guess.
// Initial guess from 9c7a7901 line 148: rep0.old imports + body from rep1.old context

// Build initial from rep0.old + search transcript for rich-content segments describe content
// Read 9c7a7901 line 159 replace 2 new_string for parse-flow block - contains full early structure

const line159 = JSON.parse(
  fs
    .readFileSync(transcriptPaths[0], "utf8")
    .split(/\r?\n/)
    .filter(Boolean)[158],
);
const rep159 = line159.message.content.filter(
  (x) => x.type === "tool_use" && x.name === "StrReplace" && x.input.path.includes("rich-content.test.ts"),
);

// Forward from state after 9c7a7901 line 148 (3 replaces) by applying reps 3..end
// First get state after first 3 replaces from initial

// Find initial: reverse rep 2,1,0 on content after rep 3... 
// Simpler: forward from INITIAL constructed manually from rep0.old + file read simulation

// Load initial file content from 9c7a7901 line 134 - use rep0.old as start and grep assistant text
// Actually parse ALL new_string chunks >800 chars and merge unique describe blocks

let content = null;

// Try forward apply with initial = undo all replaces on a synthetic final built from largest new blocks
// Build final by forward from initial template:

const initialTemplate = `import { describe, expect, it } from "vitest";

${replaces[0].old}

describe("rich-content segments", () => {
  it("splits inline image markdown into image block", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = "![alt](https://example.com/a.png)";
    const segs = splitMarkdownSegments(md, registry, false);
    expect(segs.some((s) => s.kind === "fence" && s.block?.kind === "image")).toBe(true);
  });

  it("downgrades incomplete mermaid while streaming", () => {
    resetRichIdSeq();
    const registry = createDefaultRegistry();
    const md = "\`\`\`mermaid\\ngraph TD\\nA-->B";
    const segs = splitMarkdownSegments(md, registry, true);
    expect(segs[0]?.kind).toBe("fence");
    if (segs[0]?.kind === "fence") expect(segs[0].block?.kind).toBe("code");
  });
});

describe("linkify-paths", () => {
  it("linkifies bare file paths in markdown text", () => {
    const html = linkifyFilePaths("see src/Foo.java and done");
    expect(html).toContain('href="md-file:src/Foo.java"');
  });

  it("decodeFileLinkHref round-trips", () => {
    expect(decodeFileLinkHref("md-file:src/Foo.java")).toBe("src/Foo.java");
  });

  it("looksLikeFilePath detects posix and windows paths", () => {
    expect(looksLikeFilePath("src/Foo.java")).toBe(true);
    expect(looksLikeFilePath("C:\\\\repo\\\\Foo.java")).toBe(true);
    expect(looksLikeFilePath("hello")).toBe(false);
  });
});

describe("resolve-media", () => {
  it("detects video src extensions", () => {
    expect(isVideoSrc("clip.mp4")).toBe(true);
    expect(isVideoSrc("photo.png")).toBe(false);
  });

  it("extracts first URL line", () => {
    expect(firstUrlLine("line1\\nhttps://x.test/a\\nline3")).toBe("https://x.test/a");
  });

  it("safeExternalUrl allows http(s) only", () => {
    expect(safeExternalUrl("https://ok.test")).toBe("https://ok.test");
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
  });
});
`;

content = initialTemplate;

for (let i = 0; i < replaces.length; i++) {
  const { old, new: neu } = replaces[i];
  if (!content.includes(old)) {
    console.error(`FAIL at replace ${i + 1}/${replaces.length}, old len=${old.length}`);
    console.error("Old preview:", JSON.stringify(old.slice(0, 200)));
    const idx = content.indexOf(old.slice(0, Math.min(60, old.length)));
    console.error("Partial match at:", idx);
    process.exit(1);
  }
  content = content.replace(old, neu);
  console.log(`Applied ${i + 1}/${replaces.length}`);
}

const outPath = "d:/workspace/waf/Nerve-agent/Laji/apps/vscode-extension/test/rich-content.test.ts";
fs.writeFileSync(outPath, content, "utf8");

const describeCount = (content.match(/\bdescribe\s*\(/g) || []).length;
const itCount = (content.match(/\bit\s*\(/g) || []).length;
console.log(`Written ${outPath}`);
console.log(`Lines: ${content.split("\n").length}, describe: ${describeCount}, it: ${itCount}`);
