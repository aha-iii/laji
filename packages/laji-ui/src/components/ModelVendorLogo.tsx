import type { ModelVendorId } from "@laji/client-core/shared/model";

const SVG: Record<ModelVendorId, string> = {
  auto: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M6.6 10.2A1.35 1.35 0 0 0 5.3 8.85l-4.1-1.05a.33.33 0 0 1 0-.64L5.3 6.11A1.35 1.35 0 0 0 6.25 5.16L7.3 1.06a.33.33 0 0 1 .64 0l1.05 4.1a1.35 1.35 0 0 0 .95.95l4.1 1.05a.33.33 0 0 1 0 .64l-4.1 1.05a1.35 1.35 0 0 0-.95.95l-1.05 4.1a.33.33 0 0 1-.64 0z" stroke="currentColor" stroke-width="1.1" stroke-linecap="round" stroke-linejoin="round"/><path d="M13.2 8.4v1.6M14 9.2h-1.6" stroke="currentColor" stroke-width="1.1" stroke-linecap="round"/></svg>`,
  deepseek: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 11.5c2-3.5 6-3.5 8 0" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/><path d="M5 7.5h1.8M9.2 7.5H11" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"/><circle cx="6.2" cy="6.2" r=".65" fill="currentColor"/><circle cx="9.8" cy="6.2" r=".65" fill="currentColor"/></svg>`,
  groq: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3 4 8.5h2.5L6 13l6-6.5H9.5L11 3Z" fill="currentColor"/></svg>`,
  openai: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.5a3.2 3.2 0 0 1 2.8 4.8 3.5 3.5 0 0 1 .4 6.9A3.2 3.2 0 0 1 8 13.5a3.2 3.2 0 0 1-3.2-2.3 3.5 3.5 0 0 1-2.8-1.9A3.2 3.2 0 0 1 8 2.5Z" stroke="currentColor" stroke-width="1.15"/></svg>`,
  anthropic: `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 2.5 4.5 12h2l.7-1.8h3.6l.7 1.8h2L8 2.5Zm-.9 5.2h1.8L8 5.8l-.9 1.9Z"/></svg>`,
  ollama: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="7" r="3.2" stroke="currentColor" stroke-width="1.2"/><path d="M5.5 11.5c.8 1.2 2 2 3.5 2s2.7-.8 3.5-2" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>`,
  xai: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 4 12 12M12 4 4 12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>`,
  moonshot: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10.5 3.2a4.8 4.8 0 1 0 2.3 8.8A4.2 4.2 0 0 1 10.5 3.2Z" fill="currentColor"/></svg>`,
  zhipu: `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 4h8v2H9v6H7V6H4V4Z"/></svg>`,
  gemini: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`,
  qwen: `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5 4h6l-1 8H6L5 4Zm1.2 2 .3 4h2.5l.3-4H6.2Z"/></svg>`,
  custom: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M10.5 2.8 13.2 5.5 5.8 13 3 13v-2.8l7.7-7.4Z" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round"/></svg>`,
};

interface Props {
  vendor: ModelVendorId;
  className?: string;
}

export function ModelVendorLogo({ vendor, className }: Props) {
  return (
    <span
      className={className ? `picker-vendor-logo ${className}` : "picker-vendor-logo"}
      data-vendor={vendor}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: SVG[vendor] ?? SVG.custom }}
    />
  );
}
