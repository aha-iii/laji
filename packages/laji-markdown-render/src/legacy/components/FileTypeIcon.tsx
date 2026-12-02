import { fileIconKindFromLanguage, fileIconKindFromPath, fileIconLabel } from "../file-icon-kind";

interface Props {
  path?: string;
  language?: string;
}

/** 16×16 file-type badge in code block header. */
export function FileTypeIcon({ path, language }: Props) {
  const kind = path ? fileIconKindFromPath(path) : fileIconKindFromLanguage(language ?? "");
  const label = fileIconLabel(kind);
  return (
    <span className={`rc-file-icon rc-file-icon--${kind}`} aria-hidden title={kind}>
      {label}
    </span>
  );
}
