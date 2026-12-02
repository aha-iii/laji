import { useCallback, useState, type MouseEvent } from "react";

import { MdIcon } from "../../MdIcon";
import { useMarkdownLabels } from "../../labels-context";

const FLASH_MS = 1_200;

interface Props {
  text: string;
  className?: string;
}

/** Cursor-style copy control: icon overlay, visible on card hover. */
export function RichCopyButton({ text, className = "rc-card-copy" }: Props) {
  const labels = useMarkdownLabels();
  const [copied, setCopied] = useState(false);

  const [failed, setFailed] = useState(false);

  const onClick = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      const btn = e.currentTarget;
      void navigator.clipboard.writeText(text).then(
        () => {
          setFailed(false);
          setCopied(true);
          window.setTimeout(() => setCopied(false), FLASH_MS);
        },
        () => {
          setCopied(false);
          setFailed(true);
          window.setTimeout(() => setFailed(false), FLASH_MS);
        },
      );
      btn.blur();
    },
    [text],
  );

  const hint = failed ? labels.copyFailed : copied ? labels.copied : labels.copy;

  return (
    <button
      type="button"
      className={className}
      title={hint}
      aria-label={hint}
      onClick={onClick}
    >
      <MdIcon name="copy" size={14} />
    </button>
  );
}
