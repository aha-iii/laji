/** Inline copy icon for pipeline HTML (matches `MdIcon` copy glyph). */
export function copyIconHtml(size = 14): string {
  return (
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" ` +
    `stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">` +
    `<path d="M8 8h12v12H8zM4 16V4h12"/></svg>`
  );
}
