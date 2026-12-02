export type OpenDoc =
  | { id: string; kind: "file"; path: string; line?: number; endLine?: number; revealSeq?: number }
  | { id: string; kind: "diff"; title: string; path: string | null; original: string; modified: string };

export type TreeEntryKind = "file" | "dir";

export interface TreeEntry {
  name: string;
  path: string;
  kind: TreeEntryKind;
  ignored: boolean;
}

export interface FileContent {
  path: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
  binary: boolean;
}

export type WorkbenchDesktopEvent =
  | { type: "terminal:data"; id: string; data: string }
  | { type: "terminal:exit"; id: string; exitCode: number };
