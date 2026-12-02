import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Logger } from "@laji/client-core/daemon/lifecycle";

import { findDshPetExe, isPetBinaryPath } from "../src/main/pet-dsh";

const log = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => log,
} as unknown as Logger;

let root = "";

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "laji-pet-bin-"));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function touch(rel: string, mode = 0o755): string {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  fs.chmodSync(file, mode);
  return file;
}

describe("pet binary detection", () => {
  it("wants .exe on Windows and ignores the files shipped next to it", () => {
    expect(isPetBinaryPath(touch("laji-pet.exe"), "win32")).toBe(true);
    expect(isPetBinaryPath(touch("bin/ffmpeg.exe"), "win32")).toBe(false);
    expect(isPetBinaryPath(touch("bin/unins000.exe"), "win32")).toBe(false);
    // Windows 的 .exe 到了 mac 上不是可执行文件，别让它冒充。
    expect(isPetBinaryPath(path.join(root, "laji-pet.exe"), "darwin")).toBe(false);
  });

  // macOS / Linux 的 onedir 入口没有扩展名，只能靠可执行位认：这正是旧实现
  // （只认 `.exe`）在 mac 上永远返回 null 的原因。
  it("accepts the extension-less onedir entry on mac and linux", () => {
    expect(isPetBinaryPath(touch("laji-pet"), "darwin")).toBe(true);
    expect(isPetBinaryPath(touch("linux/laji-pet"), "linux")).toBe(true);
  });

  it("still refuses look-alikes without the exec bit or with an extension", () => {
    expect(isPetBinaryPath(touch("plain/laji-pet", 0o644), "darwin")).toBe(false);
    expect(isPetBinaryPath(touch("lib/liblaji-pet.dylib"), "darwin")).toBe(false);
    expect(isPetBinaryPath(touch("src/dsh_pet.py"), "linux")).toBe(false);
  });

  it.runIf(process.platform !== "win32")("finds the executable inside a mac .app bundle", () => {
    const inside = touch("LajiPet.app/Contents/MacOS/laji-pet");
    expect(findDshPetExe([root], log)).toBe(inside);
  });

  it.runIf(process.platform === "win32")("finds the exe in a Windows onedir layout", () => {
    const inside = touch("laji-pet/laji-pet.exe");
    expect(findDshPetExe([root], log)).toBe(inside);
  });
});
