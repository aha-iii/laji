interface Props {
  size?: number;
  className?: string;
}

/** Laji mark — synced from apps/laji-agent/assets/agent-corex-logo.svg via scripts/sync-laji-logo.mjs */
export function AppLogo({ size = 16, className }: Props) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 512 512"
      width={size}
      height={size}
      className={className}
      aria-hidden
    >
      <defs>
      <linearGradient id="laji-mark" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stopColor="#7dd3fc"/>
      <stop offset="0.55" stopColor="#a78bfa"/>
      <stop offset="1" stopColor="#ef7b78"/>
      </linearGradient>
      </defs>
      <rect width="512" height="512" rx="112" fill="#14121c"/>
      <path d="M202 132V340H362" fill="none" stroke="url(#laji-mark)" strokeWidth="62" strokeLinecap="round" strokeLinejoin="round"/>
      <circle cx="202" cy="132" r="31" fill="#14121c"/>
      <circle cx="202" cy="132" r="19" fill="#7dd3fc"/>
    </svg>
  );
}
