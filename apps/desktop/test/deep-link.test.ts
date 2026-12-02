import { describe, expect, it } from "vitest";

import { deepLinkFromArgv, parseDeepLink } from "../src/shared/deep-link";
import { boundsOnScreen, normalizeWindowBounds } from "../src/shared/state";

describe("parseDeepLink", () => {
  it("accepts open links with absolute workspace paths", () => {
    expect(parseDeepLink("laji://open?workspace=%2Fhome%2Fdev%2Fproj")).toEqual({ action: "open", workspace: "/home/dev/proj" });
    expect(parseDeepLink("laji://open?workspace=C%3A%5Cwork%5Cproj")).toEqual({ action: "open", workspace: "C:\\work\\proj" });
    expect(parseDeepLink("laji:open?workspace=D:/x/y")).toEqual({ action: "open", workspace: "D:/x/y" });
    expect(parseDeepLink("laji://OPEN?workspace=/w")).toEqual({ action: "open", workspace: "/w" });
  });

  it("rejects other schemes, actions and relative paths", () => {
    expect(parseDeepLink("https://open?workspace=/w")).toBeNull();
    expect(parseDeepLink("laji://run?workspace=/w")).toBeNull();
    expect(parseDeepLink("laji://open?workspace=relative/dir")).toBeNull();
    expect(parseDeepLink("laji://open?workspace=")).toBeNull();
    expect(parseDeepLink("laji://open")).toBeNull();
    expect(parseDeepLink("not a url")).toBeNull();
  });

  it("finds the link among process arguments", () => {
    expect(deepLinkFromArgv(["electron.exe", "--flag", "laji://open?workspace=/w"])).toEqual({ action: "open", workspace: "/w" });
    expect(deepLinkFromArgv(["electron.exe", "."])).toBeNull();
  });
});

describe("window bounds", () => {
  it("normalises persisted geometry and drops too-small or malformed values", () => {
    expect(normalizeWindowBounds({ x: 10, y: 20.4, width: 1000, height: 700, maximized: true })).toEqual({ x: 10, y: 20, width: 1000, height: 700, maximized: true });
    expect(normalizeWindowBounds({ x: 10, y: 20, width: 500, height: 700 })).toBeNull();
    expect(normalizeWindowBounds({ x: "1", y: 2, width: 1000, height: 700 })).toBeNull();
    expect(normalizeWindowBounds(null)).toBeNull();
  });

  it("only reuses bounds that intersect a connected display", () => {
    const displays = [{ bounds: { x: 0, y: 0, width: 1920, height: 1080 } }];
    const inside = { x: 100, y: 100, width: 1000, height: 700, maximized: false };
    expect(boundsOnScreen(inside, displays)).toEqual(inside);
    expect(boundsOnScreen({ ...inside, x: 3000 }, displays)).toBeNull();
    expect(boundsOnScreen({ ...inside, x: -900 }, displays)).toEqual({ ...inside, x: -900 });
    expect(boundsOnScreen(null, displays)).toBeNull();
  });
});
