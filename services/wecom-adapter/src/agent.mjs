// 引擎侧 gRPC 客户端：只做适配器需要的那几个 RPC。
//
// 连接方式照抄 packages/laji-client-core/src/daemon/socket.ts：端点文件发现的
// 回环 TCP 目标 + 每次调用注入 `authorization: Bearer <token>`（unix / pipe
// 端点靠文件系统权限，不带 token）。

import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { readEndpoint } from "./endpoint.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const PROTO_FILES = ["laji/agent/v1/daemon.proto", "laji/agent/v1/session.proto", "laji/agent/v1/event.proto"];

/** 与 client-core 一致：keepCase + 枚举转名字 + default 值补齐。 */
const LOAD_OPTIONS = { keepCase: true, longs: String, enums: String, defaults: true, oneofs: true };
const UNARY_DEADLINE_MS = 20_000;

export function resolveProtoDir() {
  const override = process.env.LAJI_PROTO_DIR?.trim();
  if (override) return override;
  // services/wecom-adapter/src -> <repo>/proto
  return path.resolve(HERE, "..", "..", "..", "proto");
}

function bearerInterceptor(token) {
  const value = `Bearer ${token}`;
  return (options, nextCall) =>
    new grpc.InterceptingCall(nextCall(options), {
      start(metadata, listener, next) {
        metadata.set("authorization", value);
        next(metadata, listener);
      },
    });
}

function target(ep) {
  if (ep.kind === "tcp") return ep.addr;
  return `unix:${ep.kind === "unix" ? ep.path : ep.name}`;
}

function unary(fn, req, deadlineMs = UNARY_DEADLINE_MS) {
  return new Promise((resolve, reject) => {
    fn(req, { deadline: Date.now() + deadlineMs }, (err, res) => (err ? reject(err) : resolve(res)));
  });
}

/**
 * 打开到引擎的连接。
 * @returns {{ endpoint: object, createRun: Function, streamRun: Function, approveTool: Function, close: Function }}
 */
export function openAgent({ endpointFile, protoDir } = {}) {
  const endpoint = readEndpoint(endpointFile);
  const root = protoDir ?? resolveProtoDir();
  // .proto 里的 import 是相对 proto 根目录写的（`laji/agent/v1/event.proto`），
  // 所以文件名保持相对、用 includeDirs 指定根，否则 protobufjs 会按第一个文件的
  // 目录再拼一次路径。
  const loaded = protoLoader.loadSync(PROTO_FILES, { ...LOAD_OPTIONS, includeDirs: [root] });
  const proto = grpc.loadPackageDefinition(loaded);
  const Session = proto?.laji?.agent?.v1?.AgentSession;
  if (!Session) throw new Error("proto 里找不到 laji.agent.v1.AgentSession");

  const options = endpoint.kind === "tcp" ? { interceptors: [bearerInterceptor(endpoint.token)] } : {};
  const session = new Session(target(endpoint), grpc.credentials.createInsecure(), options);

  return {
    endpoint,
    createRun(req) {
      return unary(session.createRun.bind(session), req);
    },
    approveTool(req) {
      return unary(session.approveTool.bind(session), req);
    },
    cancelRun(runId) {
      return unary(session.cancelRun.bind(session), { run_id: runId });
    },
    getRun(runId) {
      return unary(session.getRun.bind(session), { run_id: runId });
    },
    /** 服务端流。返回 grpc 的 ClientReadableStream，可直接 `for await`。 */
    streamRun(runId, afterEventSeq = 0) {
      return session.streamRun({ run_id: runId, after_event_seq: afterEventSeq });
    },
    close() {
      session.close();
    },
  };
}
