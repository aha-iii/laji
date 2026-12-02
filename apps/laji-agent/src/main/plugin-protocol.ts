// `laji-plugin://` custom scheme: serves a plugin's own install directory to the
// renderer, so a DSH-style client module can be `import()`ed while the production
// CSP stays strict (`script-src 'self' laji-plugin:`, no inline/eval).
//
// The path rules live in `shared/plugin-asset-path.ts` (pure, unit-tested); this
// file is only the Electron wiring. The one non-file branch — `/__proxy/<path>`,
// forwarded to a plugin's own loopback server — lives in `main/plugin-proxy.ts`
// (also pure, so it can be tested against a real server without Electron).

import { protocol } from "electron";
import type { CustomScheme } from "electron";
import * as fs from "node:fs/promises";

import { PLUGIN_SCHEME, isValidPluginId, pluginAssetMime, resolvePluginAssetPath } from "../shared/plugin-asset-path";
import { PROXY_PREFIX, proxyToPluginServer } from "./plugin-proxy";

/**
 * Declared by `index.ts` together with the studio-media scheme: Electron replaces
 * the privileged list on every registerSchemesAsPrivileged() call, so both
 * schemes must go in one array or the earlier one loses supportFetchAPI.
 */
export const PLUGIN_SCHEME_REGISTRATION: CustomScheme = {
  scheme: PLUGIN_SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
};

/**
 * A plugin's client module calls `fetch('laji-plugin://<id>/__proxy/...')` from the
 * renderer, which is a cross-origin request (dev serves the page from the Vite
 * origin, packaged builds from `file://`). Without these headers Chromium turns
 * every such call into `TypeError: Failed to fetch`. The scheme only ever exposes
 * registered plugin directories on this machine, so `*` is the right origin here.
 */
function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", "*");
  headers.set("access-control-allow-headers", "*");
  headers.set("access-control-allow-methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
  headers.set("access-control-expose-headers", "*");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * Serve plugin files. `pluginRoot` maps a plugin id to its install directory
 * (from the plugin registry) — returning null refuses the request, so nothing
 * outside a registered plugin directory is ever reachable.
 */
export function handlePluginProtocol(pluginRoot: (id: string) => string | null): void {
  protocol.handle(PLUGIN_SCHEME, async (request) => {
    // Answer the preflight here: forwarding it to a plugin's own server would
    // depend on that server knowing how to reply to OPTIONS.
    if (request.method === "OPTIONS") return withCors(new Response(null, { status: 204 }));
    let url: URL;
    try {
      url = new URL(request.url);
    } catch {
      return withCors(new Response("bad url", { status: 400 }));
    }
    if (!isValidPluginId(url.host)) return withCors(new Response("forbidden", { status: 403 }));
    const root = pluginRoot(url.host);
    if (root === null) return withCors(new Response("forbidden", { status: 403 }));
    // `pathname` always carries a leading slash; the resolver takes a relative path.
    const relative = url.pathname.replace(/^\/+/, "");
    if (relative.startsWith(PROXY_PREFIX)) {
      // `pathname` is normalized but still decoded-relative; the query lives on `url`.
      return withCors(await proxyToPluginServer(root, relative.slice(PROXY_PREFIX.length) + url.search, request));
    }
    const target = resolvePluginAssetPath(root, relative);
    if (target === null) return withCors(new Response("forbidden", { status: 403 }));
    try {
      const body = await fs.readFile(target);
      return withCors(
        new Response(body, {
          headers: { "content-type": pluginAssetMime(target) ?? "application/octet-stream" },
        }),
      );
    } catch {
      return withCors(new Response("not found", { status: 404 }));
    }
  });
}
