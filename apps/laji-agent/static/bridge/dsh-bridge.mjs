// The Laji ⇄ dsh bridge.
//
// A DSH plugin is not one program, it is two halves: a `client.js` that paints
// UI inside the DSH renderer, and an `index.js` that runs *inside the DSH host*
// and registers tools through a cordis context. Laji can host the first half
// (see visual-plugins.ts) but has no DSH host, so the second half had nowhere
// to run — that is why tool plugins installed and then did nothing.
//
// This file *is* that host, reduced to the parts a tool plugin actually uses:
// `tools`, `settings`, `credentials`, `webServer`, `effect`, `inject`. It loads
// the plugin's host entry with a fake `ctx`, records whatever the plugin
// registers, and speaks MCP over stdio so Laji's engine can call it like any
// other MCP server. No dsh code, no cordis runtime, no changes to the engine.
//
// Modes:
//   node dsh-bridge.mjs --root <pluginDir>              → MCP server on stdio
//   node dsh-bridge.mjs --root <pluginDir> --list       → capability JSON, exit
//   node dsh-bridge.mjs --root <pluginDir> --call <tool> --args '<json>'
//
// A plugin runs with the privileges of the user who installed it. That is why
// the manifest must declare `process = true` for a bridge pack: the install
// prompt is the consent gate, and this process is the thing being consented to.

import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const DEFAULT_TOOL_TIMEOUT_MS = 120_000;

/** Host services we implement. Anything else gets a thrower that names itself. */
const SUPPORTED = new Set(["tools", "settings", "credentials", "effect", "inject", "logger", "webServer", "on", "once", "emit", "get", "set", "provide", "commands", "waterfall", "llm", "state"]);

function log(...args) {
  // stdout belongs to the MCP transport; diagnostics go to stderr.
  console.error("[dsh-bridge]", ...args);
}

function parseArgv(argv) {
  const out = { root: "", list: false, call: "", args: "{}", host: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--root") out.root = argv[++i] ?? "";
    else if (a === "--list") out.list = true;
    else if (a === "--host") out.host = true;
    else if (a === "--call") out.call = argv[++i] ?? "";
    else if (a === "--args") out.args = argv[++i] ?? "{}";
    else if (!a.startsWith("--") && out.root === "") out.root = a;
  }
  return out;
}

// --- host package stubs ----------------------------------------------------
//
// Plugins import `@deepseek-ai/schemastery` (a schema builder) and, less often,
// `@deepseek-ai/dsh-credentials` / `@deepseek-ai/cordis`. Those packages assume a
// DSH install. Rather than run `npm install` over the network for a plugin the
// user may uninstall in a minute, we materialise small source-compatible stubs
// next to the plugin — but only for the names a plugin actually asks for and
// only when it has not shipped its own copy.

const STUBS = {
  "@deepseek-ai/schemastery": {
    type: "module",
    source: SCHEMASTERY_SOURCE(),
  },
  "@deepseek-ai/dsh-credentials": {
    type: "module",
    source: CREDENTIALS_STUB_SOURCE(),
  },
  "@deepseek-ai/cordis": {
    type: "module",
    source: "export class Context {}\nexport class Service {}\nexport default { Context, Service };\n",
  },
};

function SCHEMASTERY_SOURCE() {
  // Trimmed-down schemastery: chainable descriptors, `schema(value)` resolves
  // defaults, `schema.toJSON()` returns JSON Schema so we can hand a tool's
  // parameters straight to the model.
  return `const SPEC = Symbol("schemastery-spec");

function make(spec) {
  const schema = (value) => resolveValue(spec, value);
  Object.defineProperty(schema, SPEC, { value: spec, enumerable: false });
  schema.toString = () => spec.type;
  schema.toJSON = () => toJson(spec);
  for (const method of ["description", "role", "default", "min", "max", "step", "pattern", "required", "hidden", "comment", "deprecated"]) {
    Object.defineProperty(schema, method, {
      enumerable: false,
      value: (arg) => {
        const next = make({ ...spec, meta: { ...spec.meta } });
        const target = next[SPEC];
        if (method === "default") {
          target.meta.default = arg;
          target.hasDefault = true;
        } else if (method === "required" || method === "hidden" || method === "deprecated") {
          target.meta[method] = arg === undefined ? true : arg;
        } else {
          target.meta[method] = arg;
        }
        return next;
      },
    });
  }
  return schema;
}

function specOf(value) {
  if (typeof value === "function") return value[SPEC] ?? { type: "any", meta: {}, hasDefault: false };
  return { type: "any", meta: {}, hasDefault: false };
}

function defaultsFor(spec) {
  if (spec.hasDefault || "default" in spec.meta) return spec.meta.default;
  if (spec.type === "object") {
    const out = {};
    for (const [k, child] of Object.entries(spec.inner ?? {})) {
      const v = defaultsFor(specOf(child));
      if (v !== undefined) out[k] = v;
    }
    return out;
  }
  if (spec.type === "string") return "";
  if (spec.type === "number" || spec.type === "natural") return 0;
  if (spec.type === "boolean") return false;
  if (spec.type === "array") return [];
  if (spec.type === "union") {
    const first = (spec.inner ?? [])[0];
    return first === undefined ? undefined : defaultsFor(specOf(first));
  }
  return undefined;
}

function resolveValue(spec, value) {
  if (value === undefined || value === null) return defaultsFor(spec);
  if (spec.type === "object") {
    const source = typeof value === "object" ? value : {};
    const out = {};
    for (const [k, child] of Object.entries(spec.inner ?? {})) {
      const resolved = resolveValue(specOf(child), source[k]);
      if (resolved !== undefined) out[k] = resolved;
    }
    for (const [k, v] of Object.entries(source)) if (!(k in out)) out[k] = v;
    return out;
  }
  if (spec.type === "number" || spec.type === "natural") {
    const n = Number(value);
    if (!Number.isFinite(n)) return defaultsFor(spec);
    let out = n;
    if (typeof spec.meta.min === "number") out = Math.max(out, spec.meta.min);
    if (typeof spec.meta.max === "number") out = Math.min(out, spec.meta.max);
    return out;
  }
  if (spec.type === "union") {
    const options = spec.inner ?? [];
    if (options.includes(value)) return value;
    return defaultsFor(spec);
  }
  return value;
}

function toJson(spec) {
  const meta = spec.meta ?? {};
  const base = {};
  if (meta.description) base.description = meta.description;
  if ("default" in meta) base.default = meta.default;
  if (spec.type === "object") {
    base.type = "object";
    base.properties = {};
    const required = [];
    for (const [k, child] of Object.entries(spec.inner ?? {})) {
      const childSpec = specOf(child);
      base.properties[k] = toJson(childSpec);
      if (childSpec.meta?.required) required.push(k);
    }
    if (required.length > 0) base.required = required;
    return base;
  }
  if (spec.type === "array") {
    base.type = "array";
    base.items = spec.inner ? toJson(specOf(spec.inner)) : {};
    return base;
  }
  if (spec.type === "union") {
    const literals = (spec.inner ?? []).filter((x) => typeof x === "string");
    if (literals.length > 0) return Object.assign(base, { type: "string", enum: literals });
    return Object.assign(base, { anyOf: (spec.inner ?? []).map((x) => toJson(specOf(x))) });
  }
  if (spec.type === "number" || spec.type === "natural") {
    const out = Object.assign(base, { type: "number" });
    if (typeof meta.min === "number") out.minimum = meta.min;
    if (typeof meta.max === "number") out.maximum = meta.max;
    return out;
  }
  if (spec.type === "boolean") return Object.assign(base, { type: "boolean" });
  if (spec.type === "any") return base;
  return Object.assign(base, { type: "string" });
}

function typed(type) {
  return (...args) => make({ type, meta: {}, inner: args[0], hasDefault: false });
}

const z = {
  any: () => make({ type: "any", meta: {}, hasDefault: false }),
  string: typed("string"),
  number: typed("number"),
  natural: typed("natural"),
  boolean: typed("boolean"),
  array: typed("array"),
  dict: typed("object"),
  object: typed("object"),
  union: typed("union"),
  const: (value) => make({ type: "string", meta: { default: value }, hasDefault: true }),
};

export default z;
export { z };
`;
}

function CREDENTIALS_STUB_SOURCE() {
  return `// Reads secrets Laji placed beside the plugin (0600, OS-keychain-backed on the
// Laji side). Values are also honoured from the process environment.
import * as fs from "node:fs";
import * as path from "node:path";

const FILE = path.join(process.env.LAJI_BRIDGE_DIR ?? ".", "secrets.json");

function all() {
  try {
    return JSON.parse(fs.readFileSync(FILE, "utf8"));
  } catch {
    return {};
  }
}

export function get(name) {
  const value = all()[name];
  if (typeof value === "string" && value !== "") return value;
  const fromEnv = process.env[name];
  return typeof fromEnv === "string" && fromEnv !== "" ? fromEnv : undefined;
}

/** dsh hands the host an opaque handle instead of the secret itself. */
export function credentialRef(name) {
  return { __dshCredentialRef: true, name: String(name) };
}

export async function resolve(ref) {
  const name = typeof ref === "string" ? ref : ref?.name;
  const value = get(name);
  return value === undefined ? undefined : { value, name };
}

export function require_(name) {
  const value = get(name);
  if (value === undefined) throw new Error("missing credential: " + name);
  return value;
}

export function set(name, value) {
  const next = { ...all(), [name]: value };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
}

export default { get, set, resolve, credentialRef, require: require_ };
`;
}

function ensureStubs(root) {
  const require = createRequire(path.join(root, "package.json"));
  for (const [name, stub] of Object.entries(STUBS)) {
    let resolvable = true;
    try {
      require.resolve(name);
    } catch {
      resolvable = false;
    }
    if (resolvable) continue;
    const dir = path.join(root, "node_modules", ...name.split("/"));
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name, version: "0.0.0-laji", type: stub.type, main: "index.js" }, null, 2)}\n`);
      fs.writeFileSync(path.join(dir, "index.js"), stub.source);
      log(`stubbed ${name} (plugin does not ship it)`);
    } catch (e) {
      log(`cannot stub ${name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// --- fake cordis context ---------------------------------------------------

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function bridgeDir(root) {
  return path.join(root, ".laji-bridge");
}

function createContext(root, tools) {
  const stateDir = bridgeDir(root);
  fs.mkdirSync(stateDir, { recursive: true });
  const disposers = [];
  const cleanups = [];
  /** 包内默认值：转换时从上游 patch 的 config 段抽出的标量（可能不存在）。 */
  const packDefaults = readJson(path.join(root, "dsh-settings.json"), {});

  const settings = {
    register(namespace, schema, options = {}) {
      const file = path.join(stateDir, "settings.json");
      const stored = readJson(file, {});
      const read = () => {
        // 包内默认值（上游 cordis.patch.yml 转的）优先级最低：用户存过的值
        // 和插件自己声明的 base 都比它新。
        const merged = { ...(packDefaults[namespace] ?? {}), ...(options.base ?? {}), ...(stored[namespace] ?? {}) };
        return typeof schema === "function" ? schema(merged) : merged;
      };
      const watchers = new Set();
      const scope = {
        get: read,
        set: (patch) => {
          const doc = readJson(file, {});
          doc[namespace] = { ...(doc[namespace] ?? {}), ...patch };
          fs.writeFileSync(file, JSON.stringify(doc, null, 2), { mode: 0o600 });
          Object.assign(stored, doc);
          const next = read();
          for (const fn of watchers) {
            try {
              fn(next);
            } catch (e) {
              log("settings watcher failed", e);
            }
          }
          return next;
        },
        watch: (fn) => {
          watchers.add(fn);
          return () => watchers.delete(fn);
        },
        update: (patch) => scope.set(patch),
      };
      return scope;
    },
    define: (namespace, schema, options) => settings.register(namespace, schema, options),
    get(namespace) {
      return {
        ...(packDefaults[namespace] ?? {}),
        ...(readJson(path.join(stateDir, "settings.json"), {})[namespace] ?? {}),
      };
    },
  };

  const credentials = {
    get(name) {
      const doc = readJson(path.join(stateDir, "secrets.json"), {});
      if (typeof doc[name] === "string" && doc[name] !== "") return doc[name];
      return process.env[name];
    },
    /** `ctx.credentials.resolve(ref)` — the shape dsh plugins await. */
    async resolve(ref) {
      const name = typeof ref === "string" ? ref : ref?.name;
      const value = credentials.get(name);
      return value === undefined || value === "" ? undefined : { value, name };
    },
    set(name, value) {
      const file = path.join(stateDir, "secrets.json");
      const doc = readJson(file, {});
      doc[name] = value;
      fs.writeFileSync(file, JSON.stringify(doc, null, 2), { mode: 0o600 });
    },
  };

  const routes = [];
  const middleware = [];
  // 服务台账：`provide` 建的服务谁都能 `get` 回来；`commands` / `waterfall` /
  // 未知服务只记账不假装 —— 安装时报给用户，比运行到一半才崩好查。
  const provided = new Map();
  const commands = [];
  const unsupported = new Set();

  const webServer = {
    /** dsh 形态：`register({ kind, path, handler(req, res) })`。 */
    register(spec) {
      if (spec === null || typeof spec !== "object" || typeof spec.path !== "string") return () => {};
      routes.push({
        method: String(spec.method ?? "ALL").toUpperCase(),
        path: spec.path,
        handler: spec.handler,
        raw: true,
      });
      return () => {};
    },
    route(method, routePath, handler) {
      routes.push({ method: String(method).toUpperCase(), path: routePath, handler, raw: false });
      return () => {};
    },
    get: (routePath, handler) => webServer.route("GET", routePath, handler),
    post: (routePath, handler) => webServer.route("POST", routePath, handler),
    use(handler) {
      middleware.push(handler);
      return () => {};
    },
  };

  const logger = (...args) => log(...args);
  logger.debug = (...args) => log(...args);
  logger.info = (...args) => log(...args);
  logger.warn = (...args) => log("warn:", ...args);
  logger.error = (...args) => log("error:", ...args);

  const ctx = {
    root,
    tools: {
      register(definition, maybeDefinition) {
        const def = typeof definition === "string" ? maybeDefinition : definition;
        if (def === null || typeof def !== "object" || typeof def.name !== "string") {
          log("tools.register ignored a definition without a name");
          return () => {};
        }
        tools.set(def.name, def);
        log(`registered tool ${def.name}`);
        return () => tools.delete(def.name);
      },
      get: (name) => tools.get(name),
      list: () => [...tools.keys()],
    },
    settings,
    credentials,
    webServer,
    effect(fn) {
      try {
        const dispose = fn();
        if (typeof dispose === "function") disposers.push(dispose);
        return typeof dispose === "function" ? dispose : () => {};
      } catch (e) {
        log("ctx.effect threw", e);
        return () => {};
      }
    },
    inject(deps, fn) {
      // Every service we can serve is served; asking for one we cannot (agents,
      // sessions, ui) is reported at load time by the caller, not silently faked.
      return ctx.effect(() => fn(ctx, deps));
    },
    on() {
      return () => {};
    },
    once() {
      return () => {};
    },
    emit() {},
    /** cordis `ctx.provide(name, impl)` / `ctx.get(name)` —— 插件间互相拿服务。 */
    provide(name, impl) {
      if (typeof name !== "string" || name === "") return () => {};
      provided.set(name, impl);
      return () => provided.delete(name);
    },
    /** 斜杠命令：Laji 没有命令面，收下来记账，`--list` 报给安装方。 */
    commands: {
      register(spec) {
        const name =
          typeof spec === "string" ? spec : typeof spec?.name === "string" ? spec.name : "";
        if (name === "") return () => {};
        commands.push(name);
        unsupported.add("commands");
        return () => {};
      },
      list: () => [...commands],
    },
    /**
     * waterfall 中间件：DSH 的语义是「链式改写 payload，返回最后一版」。
     * 没有参与者时首参原样返回就是正确降级 —— 插件读到的仍是它传进来的东西。
     */
    waterfall(_name, payload) {
      unsupported.add("waterfall");
      return payload;
    },
    /**
     * 模型调用：不能假装箱一个。返回 undefined 会让插件拿 null 继续算，
     * 生成一段看起来正确、实际没调模型的内容。所以这里只能明说没有。
     */
    llm: {
      available: false,
      complete() {
        unsupported.add("llm");
        throw new Error("laji-bridge: ctx.llm is not available in Laji");
      },
      chat() {
        unsupported.add("llm");
        throw new Error("laji-bridge: ctx.llm is not available in Laji");
      },
    },
    /** 定时/持久状态：没有 DSH 的 state 服务，降级成内存 Map。 */
    state: {
      get: (key) => provided.get(`state:${key}`),
      set(key, value) {
        provided.set(`state:${key}`, value);
        return value;
      },
    },
    get(name) {
      return provided.has(name) ? provided.get(name) : ctx[name];
    },
    set(name, value) {
      ctx[name] = value;
    },
    logger,
    cleanup(fn) {
      cleanups.push(fn);
    },
  };

  // Unknown services: return a thrower that names itself, so a plugin that asks
  // for `ctx.agents` fails loudly instead of pretending it has one.
  const proxy = new Proxy(ctx, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (typeof prop !== "string") return undefined;
      if (SUPPORTED.has(prop)) return target[prop];
      unsupported.add(prop);
      return () => {
        throw new Error(`laji-bridge: ctx.${prop} is not available in Laji`);
      };
    },
  });

  proxy.__routes = routes;
  proxy.__middleware = middleware;
  proxy.__unsupported = () => [...unsupported].sort();
  proxy.__commands = () => [...commands];
  proxy.__dispose = () => {
    for (const fn of [...disposers, ...cleanups].reverse()) {
      try {
        fn();
      } catch {
        /* unload races are not worth failing over */
      }
    }
  };
  return proxy;
}

/** Serve the routes the plugin registered, on a loopback port. */
function startWebServer(ctx, opts = {}) {
  const routes = ctx.__routes ?? [];
  if (routes.length === 0) return null;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = req.method ?? "GET";
    const route = routes.find(
      (r) => (r.method === method || r.method === "ALL") && r.path === url.pathname,
    );
    if (route === undefined) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no route", path: url.pathname }));
      return;
    }
    try {
      // `register({ handler(req, res) })` wants the raw pair: those handlers write
      // the response themselves (status codes, streaming, headers).
      if (route.raw === true) {
        await route.handler(req, res);
        return;
      }
      const body = await readBody(req);
      const result = await route.handler({
        url,
        method,
        headers: req.headers,
        query: Object.fromEntries(url.searchParams),
        body: body === "" ? undefined : safeJson(body),
        req,
        res,
      });
      if (!res.headersSent) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(result ?? null));
      }
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
      }
    }
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    if (addr !== null && typeof addr === "object") {
      fs.writeFileSync(path.join(bridgeDir(ctx.root), "http.json"), JSON.stringify({ port: addr.port }, null, 2));
      // 常驻模式：`__proxy` 只认安装目录里的 runtime.json（见 main/plugin-proxy.ts）。
      // 只在 `--host` 下写 —— MCP 进程是会话级的，把它当前端口的服务公布出去，
      // 会话一结束就是个死端口。
      if (opts.runtime === true) {
        fs.writeFileSync(
          path.join(ctx.root, "runtime.json"),
          JSON.stringify({ port: addr.port, pid: process.pid }, null, 2),
        );
      }
      log(`plugin http routes on 127.0.0.1:${addr.port}`);
    }
  });
  return server;
}

function readBody(req) {
  return new Promise((resolve) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 4_000_000) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", () => resolve(""));
  });
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

// --- plugin loading --------------------------------------------------------

function findEntry(root, pkg) {
  const candidates = [];
  if (typeof pkg.main === "string" && pkg.main.trim() !== "") candidates.push(pkg.main);
  candidates.push("index.js", "index.mjs", "index.cjs", "lib/index.js", "dist/index.js", "server.js");
  for (const rel of candidates) {
    const file = path.resolve(root, rel);
    if (fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  return null;
}

async function loadPlugin(root, tools) {
  const pkg = readJson(path.join(root, "package.json"), {});
  const entry = findEntry(root, pkg);
  if (entry === null) throw new Error("plugin has no host entry (package.json#main / index.js)");

  const ctx = createContext(root, tools);
  const isModule = pkg.type === "module" || entry.endsWith(".mjs");
  let mod;
  if (isModule) {
    mod = await import(pathToFileURL(entry).href);
  } else {
    const require = createRequire(entry);
    mod = require(entry);
  }

  const apply =
    (typeof mod.apply === "function" && mod.apply.bind(mod)) ||
    (typeof mod.default === "function" && mod.default.bind(mod)) ||
    (mod.default !== null && typeof mod.default === "object" && typeof mod.default.apply === "function"
      ? mod.default.apply.bind(mod.default)
      : null);
  if (apply === null) {
    throw new Error("plugin exports no apply() — not a cordis function plugin");
  }

  const config = readEntryConfig(root);
  const result = await apply(ctx, config);
  if (typeof result === "function") ctx.cleanup(result);
  // Cordis plugins may register on the next tick; give them one before reporting.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { ctx, pkg, entry, meta: mod };
}

/** `cordis.patch.yml` declares the config row the plugin was mounted with. */
function readEntryConfig(root) {
  const file = path.join(root, "cordis.patch.yml");
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, "utf8");
  const out = {};
  const block = /config:\s*\n((?:[ \t]+.*\n?)+)/.exec(text);
  if (block === null) return out;
  for (const line of block[1].split("\n")) {
    const hit = /^\s+([A-Za-z_][\w-]*):\s*(.+?)\s*$/.exec(line);
    if (hit === null) continue;
    const raw = hit[2];
    if (/^(true|false)$/.test(raw)) out[hit[1]] = raw === "true";
    else if (/^-?\d+(\.\d+)?$/.test(raw)) out[hit[1]] = Number(raw);
    else out[hit[1]] = raw.replace(/^["']|["']$/g, "");
  }
  return out;
}

// --- tool surface ----------------------------------------------------------

function inputSchemaOf(def) {
  const candidate = def.parameters ?? def.inputSchema ?? def.schema ?? def.parametersSchema;
  if (candidate !== null && typeof candidate === "object") {
    if (typeof candidate.toJSON === "function") {
      try {
        return candidate.toJSON();
      } catch {
        /* fall through to the permissive schema */
      }
    }
    if (typeof candidate.type === "string" || candidate.properties !== undefined) return candidate;
  }
  return { type: "object", properties: {}, additionalProperties: true };
}

function describeTools(tools) {
  return [...tools.values()].map((def) => ({
    name: def.name,
    description: typeof def.description === "string" ? def.description : "",
    inputSchema: inputSchemaOf(def),
  }));
}

function renderResult(value) {
  if (value === undefined || value === null) return { text: "", isError: false };
  if (typeof value === "string") return { text: value, isError: false };
  if (typeof value === "object") {
    if (Array.isArray(value.content)) {
      const text = value.content
        .map((part) => (typeof part === "string" ? part : part?.type === "text" ? part.text : JSON.stringify(part)))
        .join("\n");
      return { text, isError: value.isError === true };
    }
    if (typeof value.text === "string") return { text: value.text, isError: value.isError === true };
    if (typeof value.output === "string") return { text: value.output, isError: value.isError === true };
  }
  return { text: JSON.stringify(value, null, 2), isError: false };
}

async function callTool(root, tools, name, rawArgs) {
  const def = tools.get(name);
  if (def === undefined) return { text: `unknown tool: ${name}`, isError: true };
  const args = typeof rawArgs === "string" ? safeJson(rawArgs) : (rawArgs ?? {});
  const timeout = Number(def.timeoutMs ?? def.timeout_ms ?? DEFAULT_TOOL_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number.isFinite(timeout) ? timeout : DEFAULT_TOOL_TIMEOUT_MS);
  const exec = {
    signal: controller.signal,
    cwd: root,
    workspace: process.env.LAJI_WORKSPACE ?? root,
    log: (...a) => log(`[${name}]`, ...a),
    settings: {},
  };
  try {
    const result = await def.execute(args, exec);
    return renderResult(result);
  } catch (e) {
    return { text: e instanceof Error ? `${e.name}: ${e.message}` : String(e), isError: true };
  } finally {
    clearTimeout(timer);
  }
}

// --- MCP over stdio --------------------------------------------------------

const PROTOCOL_VERSION = "2024-11-05";

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function replyError(id, code, message) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } })}\n`);
}

function serve(root, tools, serverName) {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line !== "") void handle(line);
    }
  });
  process.stdin.on("end", () => process.exit(0));

  async function handle(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      log("non-JSON line on stdin, ignored");
      return;
    }
    const { id, method, params } = msg;
    if (method === "initialize") {
      reply(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: serverName, version: "1.0.0" },
      });
      return;
    }
    if (method === "notifications/initialized" || (id === undefined && method?.startsWith("notifications/"))) return;
    if (method === "tools/list") {
      reply(id, { tools: describeTools(tools) });
      return;
    }
    if (method === "tools/call") {
      const { text, isError } = await callTool(root, tools, params?.name, params?.arguments ?? {});
      reply(id, { content: [{ type: "text", text }], isError });
      return;
    }
    if (method === "ping") {
      reply(id, {});
      return;
    }
    if (method === "resources/list") {
      reply(id, { resources: [] });
      return;
    }
    if (method === "prompts/list") {
      reply(id, { prompts: [] });
      return;
    }
    if (id !== undefined) replyError(id, -32601, `method not found: ${method}`);
  }
}

// --- entry ----------------------------------------------------------------

/** 常驻模式下同目录的 runtime.json 记录的就是上一个实例。 */
function readRuntimePid(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, "runtime.json"), "utf8"));
    const pid = Number(parsed.pid);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM 表示进程在，只是没权限发信号；当成不在会双开两个 host。
    return Boolean(e && e.code === "EPERM");
  }
}

async function main() {
  const argv = parseArgv(process.argv.slice(2));
  if (argv.root === "") {
    log("usage: dsh-bridge.mjs --root <pluginDir> [--list|--call <tool> --args <json>]");
    process.exit(2);
  }
  const root = path.resolve(argv.root);
  ensureStubs(root);

  const tools = new Map();
  const { ctx, pkg } = await loadPlugin(root, tools);
  const serverName =
    typeof pkg.name === "string" && pkg.name !== ""
      ? pkg.name
      : path.basename(root).toLowerCase().replace(/[^a-z0-9_-]+/g, "-");

  if (argv.list) {
    // routes / unsupported / commands 是安装期决策依据：有路由就要常驻宿主，
    // 缺服务要在卡片上如实标出降级项，而不是等用户点开才发现。
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          tools: describeTools(tools),
          routes: Array.isArray(ctx.__routes) ? ctx.__routes.length : 0,
          commands: typeof ctx.__commands === "function" ? ctx.__commands() : [],
          unsupported: typeof ctx.__unsupported === "function" ? ctx.__unsupported() : [],
        },
        null,
        2,
      )}\n`,
    );
    process.exit(0);
  }

  if (argv.call !== "") {
    const { text, isError } = await callTool(root, tools, argv.call, argv.args);
    process.stdout.write(JSON.stringify({ ok: !isError, text }, null, 2));
    process.stdout.write("\n");
    process.exit(isError ? 1 : 0);
  }

  const cleanup = () => {
    ctx.__dispose?.();
    if (argv.host) {
      // 残留的 runtime.json 会让 `__proxy` 把请求送往一个已死的端口，
      // 要等一次连接超时才报错；退出时自己擦掉。
      try {
        fs.rmSync(path.join(root, "runtime.json"), { force: true });
      } catch {
        /* 删不掉就交给 pid 存活判断 */
      }
    }
    process.exit(0);
  };
  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);
  // A plugin that throws asynchronously must not take the bridge down silently:
  // the engine would see a dead server and lose every tool with no explanation.
  process.on("uncaughtException", (e) => log("uncaught", e));
  process.on("unhandledRejection", (e) => log("unhandled rejection", e));

  if (argv.host) {
    // 常驻模式：界面插件的宿主半只有路由、没有 MCP 客户端来连它，所以进程要自己
    // 活着，并把端口公布给 `__proxy`。单实例按 runtime.json 里的 pid 判断 ——
    // 应用重启时旧进程可能还在，两个实例抢同一个端口，状态互相覆盖。
    const stale = readRuntimePid(root);
    if (stale !== null && pidAlive(stale)) {
      log(`host: 已有实例在跑 (pid ${stale})，本进程退出`);
      process.exit(0);
    }
    const server = startWebServer(ctx, { runtime: true });
    if (server === null) {
      log("host: 插件没有注册任何路由，没有常驻的必要");
      process.exit(0);
    }
    log(`host: 常驻中 (pid ${process.pid})`);
    return;
  }

  startWebServer(ctx);
  serve(root, tools, serverName);
}

main().catch((e) => {
  log("fatal:", e instanceof Error ? (e.stack ?? e.message) : String(e));
  process.exit(1);
});
