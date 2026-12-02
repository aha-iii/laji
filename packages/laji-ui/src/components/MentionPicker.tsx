import { Icon } from "./Icon";
import { useT } from "../i18n";

interface Props {
  paths: string[];
  loading: boolean;
  error: string | null;
  open: boolean;
  selectedIndex: number;
  onSelectedIndexChange(index: number): void;
  onPick(path: string): void;
}

export function MentionPicker({ paths, loading, error, open, selectedIndex, onSelectedIndexChange, onPick }: Props) {
  const t = useT();

  if (!open) return null;

  return (
    <div className="mention-picker" role="listbox" aria-label={t("mention.aria")}>
      {error ? (
        <div className="mention-picker-empty">{error}</div>
      ) : loading && paths.length === 0 ? (
        <div className="mention-picker-empty">{t("mention.loading")}</div>
      ) : paths.length === 0 ? (
        <div className="mention-picker-empty">{t("mention.empty")}</div>
      ) : (
        <ul className="mention-picker-list">
          {paths.map((path, i) => (
            <li key={path} data-idx={i} role="option" aria-selected={i === selectedIndex}>
              <button
                type="button"
                className={`mention-picker-item${i === selectedIndex ? " active" : ""}`}
                onMouseEnter={() => onSelectedIndexChange(i)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onPick(path)}
              >
                <Icon name="file" size={12} className="mention-picker-icon" />
                <span className="mention-picker-name">{basename(path)}</span>
                <span className="mention-picker-dir">{dirname(path)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="mention-picker-foot">{t("mention.hint")}</div>
    </div>
  );
}

function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  if (i < 0) return "";
  const d = p.slice(0, i);
  return d === "" ? "" : d;
}
