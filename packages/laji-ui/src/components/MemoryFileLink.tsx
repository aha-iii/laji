import { useT } from "../i18n";

function FileIcon() {
  return (
    <svg className="memory-panel-file-icon" viewBox="0 0 24 24" aria-hidden>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
      <path d="M14 2v6h6" />
    </svg>
  );
}

/** Filename chip; hover shows full path; click opens in system default editor. */
export function MemoryFileLink({
  path,
  label,
  onOpen,
}: {
  path: string;
  label?: string;
  onOpen?: (path: string) => void;
}) {
  const t = useT();
  const name = label ?? (path.replace(/^.*[/\\]/, "") || path);
  const title = `${path}\n${t("memory.panel.openFile")}`;

  if (!onOpen) {
    return (
      <span className="memory-panel-file-link static" title={path}>
        <FileIcon />
        <span>{name}</span>
      </span>
    );
  }

  return (
    <button type="button" className="memory-panel-file-link" title={title} onClick={() => onOpen(path)}>
      <FileIcon />
      <span>{name}</span>
    </button>
  );
}
