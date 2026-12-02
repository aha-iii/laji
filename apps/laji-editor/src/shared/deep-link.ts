import { EDITOR_SCHEME } from "@laji/bridge-client/schemes";
import {
  buildEditorFileUrl,
  buildEditorFocusUrl,
  buildEditorOpenUrl,
  editorDeepLinkFromArgv,
  parseEditorDeepLink,
} from "@laji/bridge-client/editor";

export type { EditorDeepLink as DeepLink } from "@laji/bridge-client/editor";

/** Registered scheme for this app (`electron-builder` protocols + setAsDefaultProtocolClient). */
export const DEEP_LINK_SCHEME = EDITOR_SCHEME;

export const deepLinkFromArgv = editorDeepLinkFromArgv;
export const parseDeepLink = parseEditorDeepLink;

export { buildEditorFileUrl, buildEditorFocusUrl, buildEditorOpenUrl };
