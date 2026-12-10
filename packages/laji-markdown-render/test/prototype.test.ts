import { describe, expect, it } from "vitest";

import { prepareMarkdownDocument } from "../src/prepare-document";

function parsePrototype(path: string) {
  const reply = `试用输入栏方案。\n\n\`\`\`prototype\n${path}\n\`\`\`\n\n你想选哪套？`;
  const document = prepareMarkdownDocument(reply, { profile: "answer", streaming: false });
  return document.segments.find((segment) => segment.kind === "fence")?.block;
}

describe("prototype fence in a reply", () => {
  it("recognizes a workspace HTML file with spaces and Chinese characters", () => {
    expect(parsePrototype(".\\docs\\输入栏 方案.html")).toMatchObject({
      kind: "prototype",
      path: "docs/输入栏 方案.html",
    });
  });

  it.each(["../outside.html", "C:\\outside.html", "/outside.html", "https://example.com/a.html", "out/data.json"])(
    "leaves %s as code",
    (path) => expect(parsePrototype(path)?.kind).toBe("code"),
  );
});
