// Implementation lives in `@laji/client-core/shared/args`.
// The webview components import the view model by relative path and the desktop
// app reuses those components by alias, so this path stays as the single import
// site for both clients.
export * from "@laji/client-core/shared/args";
