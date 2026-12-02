/** Poll the Vite dev server until it serves the renderer (Windows may need 127.0.0.1, not localhost). */

export function normalizeDevServerUrl(url) {
  try {
    const u = new URL(url);
    if (u.hostname === "localhost") {
      u.hostname = "127.0.0.1";
    }
    return u.href;
  } catch {
    return "http://127.0.0.1:5173/";
  }
}

export function devServerCandidates(url) {
  try {
    const base = new URL(normalizeDevServerUrl(url));
    const urls = [base.href];
    if (base.hostname === "127.0.0.1") {
      const alt = new URL(base.href);
      alt.hostname = "localhost";
      urls.push(alt.href);
    } else if (base.hostname === "localhost") {
      const alt = new URL(base.href);
      alt.hostname = "127.0.0.1";
      urls.push(alt.href);
    }
    return urls;
  } catch {
    return ["http://127.0.0.1:5173/", "http://localhost:5173/"];
  }
}

/**
 * @param {string} url
 * @param {{ timeoutMs?: number; pollMs?: number }} [opts]
 * @returns {Promise<string>} URL that responded
 */
export async function waitForVite(url, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const pollMs = opts.pollMs ?? 500;
  const candidates = devServerCandidates(url);
  const deadline = Date.now() + timeoutMs;
  let lastLog = Date.now();

  while (Date.now() < deadline) {
    for (const target of candidates) {
      try {
        const res = await fetch(target, { method: "GET", redirect: "follow" });
        if (res.ok || (res.status >= 200 && res.status < 500)) {
          return target;
        }
      } catch {
        // try next candidate
      }
    }
    if (Date.now() - lastLog >= 10_000) {
      console.log("[dev] still waiting for Vite (first run may pre-bundle deps for ~1–2 min)…");
      lastLog = Date.now();
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }

  throw new Error(
    `vite dev server did not answer at ${candidates.join(" or ")} within ${timeoutMs / 1000}s`,
  );
}
