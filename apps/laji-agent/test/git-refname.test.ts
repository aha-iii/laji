// Regression: "Push to a new remote branch" rejected legal ref names.
// `fix/6.0-#setvalue-lucongming` is a valid git ref (`git check-ref-format`
// exits 0) and IDEA pushes it fine, but Laji validated the refspec against a
// `[A-Za-z0-9._/-]` whitelist and failed with `invalid refspec:
// release/6.0:fix/6.0-#setvalue-lucongming`. The validator must follow git's
// blacklist, and the error must name the half the user actually typed.
import { describe, expect, it } from "vitest";

import { isValidRefName, parsePushRefspec } from "../src/main/git-refname";

describe("isValidRefName", () => {
  it("accepts names git accepts, including # and non-ASCII", () => {
    for (const name of [
      "release/6.0",
      "fix/6.0-#setvalue-lucongming",
      "master",
      "feature/a+b",
      "hotfix/@me",
      "修复/登录%2Fbug",
    ]) {
      expect(isValidRefName(name), name).toBe(true);
    }
  });

  it("rejects what git check-ref-format rejects", () => {
    for (const name of [
      "",
      "@",
      "-x",
      "a b",
      "a~b",
      "a^b",
      "a:b",
      "a?b",
      "a*b",
      "a[b",
      "a\\b",
      "a..b",
      "a@{b",
      "a//b",
      "/a",
      "a/",
      "a.",
      "a/.b",
      "a.lock",
      "a/b.lock",
    ]) {
      expect(isValidRefName(name), name).toBe(false);
    }
  });
});

describe("parsePushRefspec", () => {
  it("accepts <current>:<new target> — the src half is required by the syntax", () => {
    expect(parsePushRefspec("release/6.0:fix/6.0-#setvalue-lucongming")).toEqual({
      ok: true,
      src: "release/6.0",
      dst: "fix/6.0-#setvalue-lucongming",
    });
  });

  it("blames the target, not the whole refspec", () => {
    const res = parsePushRefspec("release/6.0:bad name");
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.error).toBe("invalid branch name: bad name");
  });

  it("rejects a missing src, extra colons and an accidental force marker", () => {
    for (const spec of [":target", "release/6.0", "a:b:c", "+release/6.0:target"]) {
      const res = parsePushRefspec(spec);
      expect(res.ok, spec).toBe(false);
      expect(res.ok === false && res.error.startsWith("invalid refspec: ")).toBe(true);
    }
  });
});
