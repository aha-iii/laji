// Ref-name validation for `git push`, mirroring `git check-ref-format`.
//
// Why this is a blacklist and not a whitelist: git's own rule forbids a small
// set of characters, so `#`, `+`, `@`, `%`, `=`, CJK and friends are all legal
// ref names. An old whitelist here (`[A-Za-z0-9._/-]`) rejected them and made
// "Push to a new remote branch" fail with "invalid refspec" for perfectly
// valid names such as `fix/6.0-#setvalue-lucongming` — IDEA pushed the same
// name fine. Keep this in sync with git, not with a "looks like a branch"
// intuition. Dependency-free on purpose: unit-testable without Electron.

/** Chars git forbids anywhere in a ref name: controls, space, ~ ^ : ? * [ \ */
const BAD_CHARS = /[\u0000-\u0020\u007f~^:?*[\\]/;

/** `git check-ref-format` for a single (one-level allowed) ref name. */
export function isValidRefName(name: string): boolean {
  if (name === "" || name === "@") return false;
  /* Leading `-` would be read as a git option when the ref is passed as an
     argv entry — not a git rule, an injection guard. */
  if (name.startsWith("-")) return false;
  if (BAD_CHARS.test(name)) return false;
  if (name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".")) return false;
  return name.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

export type PushRefspecCheck =
  | { ok: true; src: string; dst: string }
  | { ok: false; error: string };

/**
 * Validate `<src>:<dst>` for `git push -u <remote> <refspec>`.
 *
 * The `<src>` half is what git actually pushes and is required by the syntax —
 * running the bare name would mean "push nothing"/different semantics, so the
 * caller stitching `currentBranch:target` is correct (IDEA does the same).
 * Only the `<dst>` half is user-typed, hence the tailored error message.
 */
export function parsePushRefspec(spec: string): PushRefspecCheck {
  const clean = spec.trim();
  /* A leading `+` is a force-push marker; an explicit "push to branch" must
     never force silently. */
  if (clean.startsWith("+") || !clean.includes(":")) {
    return { ok: false, error: `invalid refspec: ${spec}` };
  }
  const colon = clean.indexOf(":");
  const src = clean.slice(0, colon);
  const dst = clean.slice(colon + 1);
  if (dst.includes(":")) return { ok: false, error: `invalid refspec: ${spec}` };
  if (!isValidRefName(src)) return { ok: false, error: `invalid refspec: ${spec}` };
  /* Name the half the user actually typed, without the `<branch>:` prefix —
     echoing the whole refspec is what made this look like a parsing bug. */
  if (!isValidRefName(dst)) return { ok: false, error: `invalid branch name: ${dst}` };
  return { ok: true, src, dst };
}
