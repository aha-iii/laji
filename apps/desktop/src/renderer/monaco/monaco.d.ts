// Ambient declarations for the Monaco modules that ship JavaScript without
// typings. They are imported for their side effects only (registering editor
// contributions), so an empty module shape is accurate.

declare module "monaco-editor/editor/browser/coreCommands";
declare module "monaco-editor/editor/browser/widget/diffEditor/diffEditor.contribution";

/** Vite's `?worker` suffix turns a module into a Worker constructor. */
declare module "monaco-editor/editor/editor.worker?worker" {
  const workerConstructor: new () => Worker;
  export default workerConstructor;
}

/** `self.MonacoEnvironment` is how Monaco asks the host for its web workers. */
interface Window {
  MonacoEnvironment?: {
    getWorker(moduleId: string, label: string): Worker;
  };
}
