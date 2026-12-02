import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureBundledSkins } from "../src/main/ensure-bundled-skins";

const logger = { info: () => {}, warn: () => {}, error: () => {}, child: () => logger } as never;

let root: string;
let resources: string;
let userData: string;
let originalResourcesPath: string | undefined;

function write(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "bundled-skins-"));
  resources = path.join(root, "resources");
  userData = path.join(root, "userData");
  originalResourcesPath = process.resourcesPath;
  Object.defineProperty(process, "resourcesPath", { value: resources, configurable: true, writable: true });
});

afterEach(() => {
  Object.defineProperty(process, "resourcesPath", {
    value: originalResourcesPath,
    configurable: true,
    writable: true,
  });
  fs.rmSync(root, { recursive: true, force: true });
});

describe("ensureBundledSkins", () => {
  it("seeds each bundled pack into userData/skins on first launch", () => {
    write(path.join(resources, "skins", "yoyo", "skin.json"), '{"id":"yoyo","name":"yoyo"}');
    write(path.join(resources, "skins", "yoyo", "skin.css"), "/* v1 */");

    expect(ensureBundledSkins(userData, logger)).toBe(1);

    const installed = path.join(userData, "skins", "yoyo");
    expect(fs.readFileSync(path.join(installed, "skin.json"), "utf8")).toContain('"yoyo"');
    expect(fs.readFileSync(path.join(installed, "skin.css"), "utf8")).toBe("/* v1 */");
    expect(fs.existsSync(path.join(userData, "skins", ".bundled-skins.json"))).toBe(true);
  });

  it("is a no-op when the bundled content is unchanged", () => {
    write(path.join(resources, "skins", "yoyo", "skin.json"), '{"id":"yoyo","name":"yoyo"}');
    write(path.join(resources, "skins", "yoyo", "skin.css"), "/* v1 */");
    ensureBundledSkins(userData, logger);

    // 用户手改过的文件：自带内容没变时不能被启动流程冲掉。
    const css = path.join(userData, "skins", "yoyo", "skin.css");
    fs.writeFileSync(css, "/* user edit */");

    expect(ensureBundledSkins(userData, logger)).toBe(0);
    expect(fs.readFileSync(css, "utf8")).toBe("/* user edit */");
  });

  it("replaces the pack when the shipped content changes", () => {
    write(path.join(resources, "skins", "yoyo", "skin.json"), '{"id":"yoyo","name":"yoyo"}');
    write(path.join(resources, "skins", "yoyo", "skin.css"), "/* v1 */");
    ensureBundledSkins(userData, logger);

    const css = path.join(userData, "skins", "yoyo", "skin.css");
    fs.writeFileSync(css, "/* stale */");
    write(path.join(resources, "skins", "yoyo", "skin.css"), "/* v2 longer */");

    expect(ensureBundledSkins(userData, logger)).toBe(1);
    expect(fs.readFileSync(css, "utf8")).toBe("/* v2 longer */");
  });

  it("returns 0 when the build ships no skins directory", () => {
    expect(ensureBundledSkins(userData, logger)).toBe(0);
    expect(fs.existsSync(path.join(userData, "skins"))).toBe(false);
  });
});
