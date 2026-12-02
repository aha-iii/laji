// The resolver decides which executable every git call runs. Getting it wrong is
// either a silent 2x slowdown (`cmd\git.exe` launcher) or a broken install, so the
// mapping rules are tested against a fake filesystem instead of the real machine.

import { describe, expect, it } from "vitest";
import { resolveGitBinary } from "../src/main/git-binary";

const ROOT = "D:\\soft\\Git";

/** isFile over an explicit set of paths (forward-slash comparison, Windows-style). */
function files(...paths: string[]): (p: string) => boolean {
  const set = new Set(paths.map((p) => p.replace(/\//g, "\\").toLowerCase()));
  return (p) => set.has(p.replace(/\//g, "\\").toLowerCase());
}

describe("resolveGitBinary", () => {
  it("skips the Git for Windows launcher in favour of the real binary", () => {
    const bin = resolveGitBinary({
      platform: "win32",
      env: {},
      pathValue: `C:\\Windows\\system32;${ROOT}\\cmd`,
      isFile: files(`${ROOT}\\cmd\\git.exe`, `${ROOT}\\mingw64\\bin\\git.exe`),
    });
    expect(bin).toBe(`${ROOT}\\mingw64\\bin\\git.exe`);
  });

  it("also rewrites a launcher found under bin\\", () => {
    const bin = resolveGitBinary({
      platform: "win32",
      env: {},
      pathValue: `${ROOT}\\bin`,
      isFile: files(`${ROOT}\\bin\\git.exe`, `${ROOT}\\mingw64\\bin\\git.exe`),
    });
    expect(bin).toBe(`${ROOT}\\mingw64\\bin\\git.exe`);
  });

  it("keeps a standalone git.exe that has no mingw64 tree", () => {
    const bin = resolveGitBinary({
      platform: "win32",
      env: {},
      pathValue: "C:\\scoop\\apps\\git\\current\\bin",
      isFile: files("C:\\scoop\\apps\\git\\current\\bin\\git.exe"),
    });
    expect(bin).toBe("C:\\scoop\\apps\\git\\current\\bin\\git.exe");
  });

  it("honours LAJI_GIT_BINARY without touching PATH", () => {
    const bin = resolveGitBinary({
      platform: "win32",
      env: { LAJI_GIT_BINARY: "  E:\\custom\\git.exe  " },
      pathValue: `${ROOT}\\cmd`,
      isFile: files(`${ROOT}\\cmd\\git.exe`),
    });
    expect(bin).toBe("E:\\custom\\git.exe");
  });

  it("falls back to bare `git` when nothing is found or the platform has no launcher", () => {
    expect(
      resolveGitBinary({ platform: "win32", env: {}, pathValue: "C:\\nothing-here", isFile: () => false }),
    ).toBe("git");
    expect(resolveGitBinary({ platform: "linux", env: {}, pathValue: "/usr/bin", isFile: () => true })).toBe("git");
  });

  it("ignores empty PATH entries and quoted directories", () => {
    const bin = resolveGitBinary({
      platform: "win32",
      env: {},
      pathValue: `;;"${ROOT}\\cmd";`,
      isFile: files(`${ROOT}\\cmd\\git.exe`, `${ROOT}\\mingw64\\bin\\git.exe`),
    });
    expect(bin).toBe(`${ROOT}\\mingw64\\bin\\git.exe`);
  });

  it("skips the host app's private PortableGit and uses the user's own git", () => {
    const HOST = "C:\\Users\\EDY\\AppData\\Local\\Programs\\WorkBuddy\\resources\\vendor\\PortableGit";
    const bin = resolveGitBinary({
      platform: "win32",
      env: {},
      pathValue: `${HOST}\\cmd;${ROOT}\\cmd`,
      isFile: files(`${HOST}\\cmd\\git.exe`, `${HOST}\\mingw64\\bin\\git.exe`, `${ROOT}\\cmd\\git.exe`, `${ROOT}\\mingw64\\bin\\git.exe`),
    });
    expect(bin).toBe(`${ROOT}\\mingw64\\bin\\git.exe`);
  });

  it("accepts an injected foreign-dir predicate", () => {
    const bin = resolveGitBinary({
      platform: "win32",
      env: {},
      pathValue: `C:\\first;C:\\second`,
      isFile: files("C:\\first\\git.exe", "C:\\second\\git.exe"),
      isForeignDir: (d) => d.toLowerCase() === "c:\\first",
    });
    expect(bin).toBe("C:\\second\\git.exe");
  });
});
