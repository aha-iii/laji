import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { API_KEY_ENV, withInjectedApiKey } from "../src/main/daemon";
import {
  CURSOR_API_KEY_ENV,
  SecretStore,
  buildDaemonSpawnEnv,
  loadDevLocalApiKeys,
  looksLikeCursorApiKey,
  resolveCursorApiKey,
  resolveDaemonApiKey,
} from "../src/main/secrets";
import type { SafeStorageLike } from "../src/main/secrets";

let tmp: string;
let file: string;
const logged: string[] = [];
const log = {
  info: (m: string) => logged.push(m),
  warn: (m: string) => logged.push(m),
  error: (m: string) => logged.push(m),
};

/** Reversible stand-in for the OS keychain: the store must not depend on the ciphertext format. */
function fakeSafeStorage(available: boolean): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (s) => Buffer.from(`enc:${s}`, "utf8"),
    decryptString: (b) => {
      const text = b.toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("not encrypted by this backend");
      return text.slice(4);
    },
  };
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nerve-secrets-"));
  file = path.join(tmp, "secrets.bin");
  logged.length = 0;
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("SecretStore", () => {
  it("reports no key when nothing is stored", () => {
    const store = new SecretStore(file, fakeSafeStorage(true), log);
    expect(store.apiKey()).toBeNull();
    expect(store.status()).toEqual({ present: false, envPresent: false, effective: false, encryptionAvailable: true });
  });

  it("stores, reads back and removes a key without writing plaintext", () => {
    const store = new SecretStore(file, fakeSafeStorage(true), log);
    store.setApiKey("sk-secret-value");
    expect(store.apiKey()).toBe("sk-secret-value");
    expect(store.status().present).toBe(true);
    const onDisk = fs.readFileSync(file, "utf8");
    expect(onDisk).not.toContain("sk-secret-value");

    // A fresh instance decrypts the same file.
    expect(new SecretStore(file, fakeSafeStorage(true), log).apiKey()).toBe("sk-secret-value");

    store.setApiKey("");
    expect(store.apiKey()).toBeNull();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("refuses to store a key when the OS provides no encryption", () => {
    const store = new SecretStore(file, fakeSafeStorage(false), log);
    expect(() => store.setApiKey("sk-x")).toThrow(/encryption is not available/);
    expect(fs.existsSync(file)).toBe(false);
    expect(store.status()).toEqual({ present: false, envPresent: false, effective: false, encryptionAvailable: false });
  });

  it("ignores a foreign or corrupt secrets file and says so", () => {
    fs.writeFileSync(file, JSON.stringify({ version: 99, apiKey: "x" }));
    expect(new SecretStore(file, fakeSafeStorage(true), log).apiKey()).toBeNull();
    expect(logged.join("\n")).toMatch(/unknown layout/);

    logged.length = 0;
    fs.writeFileSync(file, "not json");
    expect(new SecretStore(file, fakeSafeStorage(true), log).apiKey()).toBeNull();
    expect(logged.join("\n")).toMatch(/could not be decrypted/);

    logged.length = 0;
    fs.writeFileSync(file, JSON.stringify({ version: 1, apiKey: Buffer.from("garbage").toString("base64") }));
    expect(new SecretStore(file, fakeSafeStorage(true), log).apiKey()).toBeNull();
    expect(logged.join("\n")).toMatch(/could not be decrypted/);
  });

  it("does not expose a stored key when encryption became unavailable", () => {
    new SecretStore(file, fakeSafeStorage(true), log).setApiKey("sk-x");
    expect(new SecretStore(file, fakeSafeStorage(false), log).apiKey()).toBeNull();
    expect(logged.join("\n")).toMatch(/encryption is unavailable/);
  });
});

describe("withInjectedApiKey", () => {
  it("sets the variable for the call and restores the previous state", async () => {
    const env: NodeJS.ProcessEnv = {};
    await withInjectedApiKey(env, "sk-desktop", async () => {
      expect(env[API_KEY_ENV]).toBe("sk-desktop");
    });
    expect(env[API_KEY_ENV]).toBeUndefined();
  });

  it("never overrides a key already present in the environment", async () => {
    const env: NodeJS.ProcessEnv = { [API_KEY_ENV]: "sk-operator" };
    await withInjectedApiKey(env, "sk-desktop", async () => {
      expect(env[API_KEY_ENV]).toBe("sk-operator");
    });
    expect(env[API_KEY_ENV]).toBe("sk-operator");
  });

  it("is a no-op without a stored key and restores on failure", async () => {
    const env: NodeJS.ProcessEnv = {};
    await withInjectedApiKey(env, null, async () => {
      expect(env[API_KEY_ENV]).toBeUndefined();
    });
    await expect(
      withInjectedApiKey(env, "sk-x", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(env[API_KEY_ENV]).toBeUndefined();
  });

  it("resolveDaemonApiKey falls back to env when secrets are absent", () => {
    const store = new SecretStore(file, fakeSafeStorage(true), log);
    const prevNerve = process.env.LAJI_API_KEY;
    const prevGroq = process.env.GROQ_API_KEY;
    delete process.env.LAJI_API_KEY;
    process.env.GROQ_API_KEY = "gsk-from-env";
    try {
      expect(resolveDaemonApiKey(store)).toBe("gsk-from-env");
    } finally {
      if (prevNerve === undefined) delete process.env.LAJI_API_KEY;
      else process.env.LAJI_API_KEY = prevNerve;
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
    }
  });
});

describe("resolveCursorApiKey", () => {
  it("prefers CURSOR_API_KEY env over stored Groq key", () => {
    const store = new SecretStore(file, fakeSafeStorage(true), log);
    store.setApiKey("gsk-groq-stored");
    const prev = process.env[CURSOR_API_KEY_ENV];
    process.env[CURSOR_API_KEY_ENV] = "cursor_from_env";
    try {
      expect(resolveCursorApiKey(store)).toBe("cursor_from_env");
    } finally {
      if (prev === undefined) delete process.env[CURSOR_API_KEY_ENV];
      else process.env[CURSOR_API_KEY_ENV] = prev;
    }
  });

  it("uses stored key only when it looks like a Cursor key", () => {
    const store = new SecretStore(file, fakeSafeStorage(true), log);
    store.setApiKey("cursor_abc123");
    const prevCursor = process.env[CURSOR_API_KEY_ENV];
    const prevGroq = process.env.GROQ_API_KEY;
    delete process.env[CURSOR_API_KEY_ENV];
    delete process.env.GROQ_API_KEY;
    try {
      expect(resolveCursorApiKey(store)).toBe("cursor_abc123");
      expect(looksLikeCursorApiKey("cursor_abc123")).toBe(true);
      expect(looksLikeCursorApiKey("crsr_abc123")).toBe(true);
      expect(looksLikeCursorApiKey("gsk-groq")).toBe(false);
    } finally {
      if (prevCursor === undefined) delete process.env[CURSOR_API_KEY_ENV];
      else process.env[CURSOR_API_KEY_ENV] = prevCursor;
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
    }
  });

  it("does not fall back to GROQ_API_KEY env", () => {
    const store = new SecretStore(file, fakeSafeStorage(true), log);
    const prevCursor = process.env[CURSOR_API_KEY_ENV];
    const prevGroq = process.env.GROQ_API_KEY;
    delete process.env[CURSOR_API_KEY_ENV];
    process.env.GROQ_API_KEY = "gsk-from-env";
    try {
      expect(resolveCursorApiKey(store)).toBeNull();
    } finally {
      if (prevCursor === undefined) delete process.env[CURSOR_API_KEY_ENV];
      else process.env[CURSOR_API_KEY_ENV] = prevCursor;
      if (prevGroq === undefined) delete process.env.GROQ_API_KEY;
      else process.env.GROQ_API_KEY = prevGroq;
    }
  });
});

describe("buildDaemonSpawnEnv", () => {
  it("injects per-model keys into NERVE_MODEL_* and provider env names", () => {
    const store = new SecretStore(file, fakeSafeStorage(true), log);
    store.setModelApiKey("deepseek", "sk-deepseek-test");
    const env = buildDaemonSpawnEnv(
      {
        models: [
          {
            id: "deepseek",
            presetId: "deepseek",
            modelId: "deepseek-chat",
            baseUrl: "https://api.deepseek.com/v1",
            enabled: true,
          },
        ],
      },
      store,
      {},
    );
    expect(env.NERVE_MODEL_DEEPSEEK).toBe("sk-deepseek-test");
    expect(env.DEEPSEEK_API_KEY).toBe("sk-deepseek-test");
  });

  it("loads gitignored dev/local-api-keys.json when path is set", () => {
    const devFile = path.join(tmp, "local-api-keys.json");
    fs.writeFileSync(
      devFile,
      JSON.stringify({ NERVE_MODEL_DEEPSEEK: "sk-from-dev-file", DEEPSEEK_API_KEY: "sk-from-dev-file" }),
    );
    const store = new SecretStore(file, fakeSafeStorage(true), log);
    const env = buildDaemonSpawnEnv({ models: [] }, store, {}, { devKeysPath: devFile });
    expect(env.NERVE_MODEL_DEEPSEEK).toBe("sk-from-dev-file");
    expect(loadDevLocalApiKeys(devFile)).toEqual({
      NERVE_MODEL_DEEPSEEK: "sk-from-dev-file",
      DEEPSEEK_API_KEY: "sk-from-dev-file",
    });
  });
});
