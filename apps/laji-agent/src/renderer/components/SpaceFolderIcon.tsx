// Sidebar space row: Lucide `folder` / `folder-open` (lucide-static, ISC) — both stroke, one family,
// so the closed and expanded states stop looking like two different icon sets.
// Path data copied verbatim; only the stroke weight is normalised to the sidebar's 1.7.

const LUCIDE_FOLDER =
  "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z";

const LUCIDE_FOLDER_OPEN =
  "m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2";

export function SpaceFolderIcon({
  open,
  size = 14,
  className,
}: {
  open: boolean;
  size?: number;
  className?: string;
}) {
  const root = `nd-space-folder-icon ${className ?? ""}`.trim();
  return (
    <span className={root} data-open={open ? "true" : "false"} aria-hidden="true">
      <svg
        className="nd-space-folder-layer closed"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={LUCIDE_FOLDER} />
      </svg>
      <svg
        className="nd-space-folder-layer open"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={LUCIDE_FOLDER_OPEN} />
      </svg>
    </span>
  );
}
