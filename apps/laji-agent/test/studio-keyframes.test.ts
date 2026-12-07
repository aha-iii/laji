import { describe, expect, it } from "vitest";
import { drawKeyframes, keyframePrompts } from "../src/main/studio-keyframes";

type Call = { prompt: string; filename?: string; refs?: string[] };

/** 假出图：按文件名后缀决定成败，顺带把请求记下来。 */
function fakeImage(failOn: (filename: string) => boolean = () => false) {
  const calls: Call[] = [];
  const fn = (async (
    _ws: string,
    params: { prompt: string; filename?: string; refs?: string[] },
  ) => {
    calls.push(params);
    const name = params.filename ?? "";
    if (failOn(name)) return { ok: false, error: "引擎没起来" };
    return { ok: true, relPath: name, bytes: 1, elapsedMs: 1 };
  }) as never;
  return { calls, fn };
}

const ENV = { LAJI_MLX_BASE_URL: "http://127.0.0.1:11234" };

describe("关键帧", () => {
  it("首帧写全描述，尾帧只写变在哪里", () => {
    const out = keyframePrompts({ style: "胶片感", prompt: "雨夜的街", change: "霓虹熄灭" });
    expect(out.first).toBe("胶片感，雨夜的街");
    expect(out.last).toContain("结尾画面：霓虹熄灭");
    expect(out.last?.split("雨夜的街")).toHaveLength(2);
  });

  it("没给变化就不出尾帧：两张一样的图插值出来等于静止", async () => {
    const { calls, fn } = fakeImage();
    const out = await drawKeyframes("/ws", [{ id: "s1", prompt: "雨夜的街" }], {}, ENV, fn);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.filename).toBe("产物/关键帧/s1-首.png");
    expect(out.done[0]?.lastRel).toBeUndefined();
  });

  it("已经有了就跳过，只补缺的那张", async () => {
    const { calls, fn } = fakeImage();
    const out = await drawKeyframes(
      "/ws",
      [{ id: "s1", prompt: "雨夜的街", change: "霓虹熄灭", firstRel: "产物/关键帧/旧.png" }],
      {},
      ENV,
      fn,
    );
    expect(calls.map((c) => c.filename)).toEqual(["产物/关键帧/s1-尾.png"]);
    expect(out.done[0]?.firstRel).toBe("产物/关键帧/旧.png");
    expect(out.done[0]?.lastRel).toBe("产物/关键帧/s1-尾.png");
  });

  it("单张失败不阻断整批，失败的那张进 failed", async () => {
    const { fn } = fakeImage((name) => name.includes("s2-首"));
    const out = await drawKeyframes(
      "/ws",
      [
        { id: "s1", prompt: "街口" },
        { id: "s2", prompt: "楼道" },
        { id: "s3", prompt: "天台" },
      ],
      {},
      ENV,
      fn,
    );
    expect(out.canceled).toBe(false);
    expect(out.done.map((d) => d.id)).toEqual(["s1", "s2", "s3"]);
    expect(out.done[1]?.firstRel).toBeUndefined();
    expect(out.failed).toEqual([{ id: "s2", kind: "first", error: "引擎没起来" }]);
    expect(out.done[2]?.firstRel).toBe("产物/关键帧/s3-首.png");
  });

  it("id 里的斜杠和空格不会把文件写到别的目录去", async () => {
    const { calls, fn } = fakeImage();
    await drawKeyframes("/ws", [{ id: "../../etc/passwd", prompt: "街口" }], {}, ENV, fn);
    expect(calls[0]?.filename).toBe("产物/关键帧/etc_passwd-首.png");
  });

  it("取消了就当场收手，不再往下出图", async () => {
    const { calls, fn } = fakeImage();
    const gate = new AbortController();
    const out = await drawKeyframes(
      "/ws",
      [
        { id: "s1", prompt: "街口" },
        { id: "s2", prompt: "楼道" },
      ],
      { signal: gate.signal },
      ENV,
      (async (...args: never[]) => {
        gate.abort();
        return (fn as unknown as (...a: never[]) => unknown)(...args);
      }) as never,
    );
    expect(out.canceled).toBe(true);
    expect(calls).toHaveLength(1);
  });
});
