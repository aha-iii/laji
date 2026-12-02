/** Minimal inline icons for markdown blocks (no dependency on @laji/ui). */

type MdIconName = "copy" | "expand" | "collapse" | "external" | "fullscreen" | "x";

const PATHS: Record<MdIconName, string> = {
  copy: "M8 8h12v12H8zM4 16V4h12",
  expand: "M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7",
  collapse: "M4 14h6v6M14 10h6V4M14 14l7-7M3 21l7-7",
  external: "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3",
  fullscreen: "M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3",
  x: "M18 6 6 18M6 6l12 12",
};

export function MdIcon({ name, size = 14, className }: { name: MdIconName; size?: number; className?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
