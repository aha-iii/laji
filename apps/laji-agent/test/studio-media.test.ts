import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  MEDIA_DIR,
  OUTPUT_DIR,
  acceptsMediaKind,
  importStudioMedia,
  listStudioAssets,
  mediaDataUrl,
  mediaKindOf,
  studioMediaUrl,
  studioUploadFilters,
} from "../src/main/studio-media";
import { relFromMediaUrl } from "../src/shared/studio-media-path";

let root = "";
let outside = "";

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "laji-studio-media-"));
  outside = await mkdtemp(path.join(os.tmpdir(), "laji-studio-outside-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

describe("mediaDataUrl", () => {
  it("builds a well-formed data URL", async () => {
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    await writeFile(path.join(root, "a.png"), png);
    const url = await mediaDataUrl(root, "a.png");
    expect(url).not.toBeNull();
    expect(url?.includes("image/png")).toBe(true);
    // 分号少一个（data:image/png:base64,...）浏览器会当成破图，provider 也会拒。
    expect(url?.includes(";base64,")).toBe(true);
    expect(url?.endsWith(png.toString("base64"))).toBe(true);
  });

  it("takes the mime from the extension", async () => {
    await writeFile(path.join(root, "a.MP4"), Buffer.from([0, 1, 2]));
    const url = await mediaDataUrl(root, "a.MP4");
    expect(url?.includes(":video/mp4")).toBe(true);
  });

  it("refuses paths outside the workspace and missing files", async () => {
    await writeFile(path.join(outside, "secret.png"), Buffer.from([1]));
    expect(await mediaDataUrl(root, "../" + path.basename(outside) + "/secret.png")).toBeNull();
    expect(await mediaDataUrl(root, "nope.png")).toBeNull();
  });
});

describe("upload filters", () => {
  it("narrows the dialog to one media kind", () => {
    expect(studioUploadFilters("image").map((f) => f.name)).toEqual(["图片"]);
    expect(studioUploadFilters("video").map((f) => f.name)).toEqual(["视频"]);
    expect(studioUploadFilters("audio").map((f) => f.name)).toEqual(["音频"]);
    expect(studioUploadFilters("all").at(-1)?.extensions).toEqual(["*"]);
  });

  it("offers both pictures and clips for the video node", async () => {
    expect(studioUploadFilters("image-video").map((f) => f.name)).toEqual(["图片", "视频"]);
    const clip = path.join(outside, "motion.mp4");
    await writeFile(clip, Buffer.from([9]));
    const res = await importStudioMedia(root, [clip], "image-video");
    expect(res.failed).toEqual([]);
    expect(res.items[0]?.kind).toBe("video");
    expect(acceptsMediaKind("image-video", "audio")).toBe(false);
  });

  it("rejects a file whose kind does not match the entry", async () => {
    const clip = path.join(outside, "clip.mp4");
    await writeFile(clip, Buffer.from([0, 1, 2]));
    const res = await importStudioMedia(root, [clip], "image");
    expect(res.items).toEqual([]);
    expect(res.failed).toHaveLength(1);
  });

  it("maps extensions to kinds", () => {
    expect(mediaKindOf("a.PNG")).toBe("image");
    expect(mediaKindOf("a.webm")).toBe("video");
    expect(mediaKindOf("a.m4a")).toBe("audio");
    expect(mediaKindOf("a.txt")).toBe("text");
    expect(acceptsMediaKind(undefined, "text")).toBe(true);
  });
});

describe("importStudioMedia", () => {
  it("copies into the media dir and keeps the original name", async () => {
    const src = path.join(outside, "参考图.png");
    await writeFile(src, Buffer.from([1, 2, 3]));
    const res = await importStudioMedia(root, [src], "image");
    expect(res.failed).toEqual([]);
    expect(res.items).toHaveLength(1);
    const rel = res.items[0]?.rel ?? "";
    expect(rel.startsWith(MEDIA_DIR + "/")).toBe(true);
    expect(await readFile(path.join(root, rel))).toEqual(Buffer.from([1, 2, 3]));
  });

  it("does not overwrite an earlier upload with the same name", async () => {
    const src = path.join(outside, "same.png");
    await writeFile(src, Buffer.from([1]));
    await importStudioMedia(root, [src], "image");
    const second = await importStudioMedia(root, [src], "image");
    expect(second.items[0]?.rel.endsWith("same-2.png")).toBe(true);
  });
});

describe("listStudioAssets", () => {
  it("lists uploads and outputs together, newest first", async () => {
    const upload = path.join(outside, "参考.png");
    await writeFile(upload, Buffer.from([1, 2]));
    await importStudioMedia(root, [upload], "image");
    await mkdir(path.join(root, OUTPUT_DIR), { recursive: true });
    await writeFile(path.join(root, OUTPUT_DIR, "studio-1.mp4"), Buffer.from([0, 1, 2, 3]));

    const items = await listStudioAssets(root);
    expect(items.map((it) => it.source).sort()).toEqual(["output", "upload"]);
    expect(items[0]?.kind).toBe("video");
    expect(items[0]?.bytes).toBe(4);
    expect(items.every((it) => it.mtimeMs > 0)).toBe(true);
  });

  it("skips text files and a media dir that does not exist yet", async () => {
    expect(await listStudioAssets(root)).toEqual([]);
    await mkdir(path.join(root, MEDIA_DIR), { recursive: true });
    await writeFile(path.join(root, MEDIA_DIR, "notes.txt"), "hi");
    expect(await listStudioAssets(root)).toEqual([]);
  });
});

describe("media url", () => {
  it("round-trips a chinese path through the scheme", () => {
    const rel = MEDIA_DIR + "/首帧图.png";
    const url = studioMediaUrl(rel);
    expect(url.startsWith("laji-media://media/")).toBe(true);
    expect(relFromMediaUrl(new URL(url).pathname)).toBe(rel);
  });

  it("rejects traversal in the pathname", () => {
    expect(relFromMediaUrl("/%E9%81%93/../a.png")).toBeNull();
    expect(relFromMediaUrl("/")).toBeNull();
  });
});
