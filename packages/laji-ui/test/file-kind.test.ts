import { describe, expect, it } from "vitest";

import { fileExtension, fileKindBadge, fileKindOf } from "../src/file-kind";

describe("fileKindOf", () => {
  it("classifies the attachment types people actually drag in", () => {
    expect(fileKindOf(".laji/paste/a.xlsx")).toBe("sheet");
    expect(fileKindOf("report.csv")).toBe("sheet");
    expect(fileKindOf("bundle.zip")).toBe("archive");
    expect(fileKindOf("README.md")).toBe("markdown");
    expect(fileKindOf("notes.txt")).toBe("text");
    expect(fileKindOf("src/main.ts")).toBe("code");
    expect(fileKindOf("data.json")).toBe("data");
    expect(fileKindOf("photo.PNG")).toBe("image");
    expect(fileKindOf("Makefile")).toBe("file");
  });

  it("shows the extension as a short badge", () => {
    expect(fileKindBadge("a.xlsx")).toBe("XLSX");
    expect(fileKindBadge("a.zip")).toBe("ZIP");
    expect(fileKindBadge("a.md")).toBe("MD");
    expect(fileKindBadge("a.txt")).toBe("TXT");
    expect(fileKindBadge("Makefile")).toBe("FILE");
    expect(fileKindBadge(".env")).toBe("ENV");
    expect(fileExtension(".env")).toBe("");
  });
});
