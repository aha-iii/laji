// Minimal IPC contract for the standalone Zaomeng client. The full daemon /
// session / settings surface arrives with the engine integration phase; this
// keeps the preload bridge typed from day one.

import type { StudioModelConfig } from "./studio-models";
import type { ModelProbeRequest, ModelProbeResult } from "./providers";

export const IPC_CHANNELS = {
  invoke: "nerve:invoke",
  desktopEvent: "nerve:desktop-event",
} as const;

export type PlatformName = "darwin" | "win32" | "linux" | string;

export interface AppInfo {
  name: string;
  version: string;
  platform: PlatformName;
}

export interface DesktopInvokeMap {
  "app:info": { params: Record<string, never>; result: AppInfo };
  "studio:pickUpload": { params: { accept?: StudioAccept }; result: StudioUploadResult };
  "studio:importFiles": {
    params: { files: { name: string; dataBase64: string }[]; accept?: StudioAccept };
    result: StudioUploadResult;
  };
  "studio:assets": { params: Record<string, never>; result: StudioAssetItem[] };
  "studio:generate": {
    params: {
      prompt: string;
      kind?: "image" | "video" | "audio";
      model?: string;
      duration?: number;
      resolution?: "480p" | "720p" | "1080p" | "4K";
      aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
      filename?: string;
      refs?: string[];
      refMode?: string;
      lastFrame?: string;
      jobId?: string;
    };
    result: { ok: boolean; relPath?: string; bytes?: number; jobId?: string; elapsedMs?: number; error?: string };
  };
  "studio:cancel": { params: { jobId: string }; result: { ok: boolean; canceled: boolean } };
  "studio:active": { params: Record<string, never>; result: string[] };
  "studio:keyframes": {
    params: {
      shots: { id: string; prompt: string; change?: string; firstRel?: string; lastRel?: string }[];
      style?: string;
      model?: string;
      resolution?: "480p" | "720p" | "1080p" | "4K";
      aspectRatio?: "16:9" | "9:16" | "1:1" | "21:9" | "4:3" | "3:4";
      refs?: string[];
      jobId?: string;
    };
    result: {
      done: { id: string; firstRel?: string; lastRel?: string }[];
      failed: { id: string; kind: "first" | "last"; error: string }[];
      canceled?: boolean;
    };
  };
  "studio:concat": {
    params: { parts?: string[]; filename?: string; resolution?: string; aspectRatio?: string };
    result: { ok: boolean; relPath?: string; bytes?: number; parts?: number; skipped?: string[]; note?: string; error?: string };
  };
  "studio:queue": {
    params: Record<string, never>;
    result: { running?: string; queued: string[]; etaMs: number | null };
  };
  "studio:space": { params: { specId: string }; result: string };
  "studio:models": { params: { specId: string }; result: StudioModelConfig };
  "studio:models:save": { params: { specId: string; config: StudioModelConfig }; result: StudioModelConfig };
  "secrets:setModelApiKey": { params: { modelId: string; apiKey: string }; result: boolean };
  "model:probe": { params: { request: ModelProbeRequest }; result: ModelProbeResult };
}

export type StudioAccept = "image" | "video" | "audio" | "image-video" | "all";

export interface StudioUploadItem {
  rel: string;
  name: string;
  kind: "image" | "video" | "audio" | "text";
  bytes: number;
}

export interface StudioUploadResult {
  canceled: boolean;
  items: StudioUploadItem[];
  failed: { path: string; error: string }[];
}

export interface StudioAssetItem {
  rel: string;
  name: string;
  kind: "image" | "video" | "audio";
  bytes: number;
  mtimeMs: number;
  source: "upload" | "output";
}

export type InvokeMethod = keyof DesktopInvokeMap;
export type InvokeParams<M extends InvokeMethod> = DesktopInvokeMap[M]["params"];
export type InvokeResult<M extends InvokeMethod> = DesktopInvokeMap[M]["result"];

export interface InvokeRequest<M extends InvokeMethod = InvokeMethod> {
  method: M;
  params: InvokeParams<M>;
}

export type InvokeResponse<T> = { ok: true; result: T } | { ok: false; error: string };

export type DesktopEvent =
  | { type: "systemTheme"; dark: boolean }
  | { type: "settings"; settings: Record<string, unknown> }
  | { type: "studio:progress"; jobId: string; stage: string; elapsedMs: number };
