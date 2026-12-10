import { HTML_FILE_PREVIEW_CONTENT } from "../shared/prototype-preview-path";

/** Receives an unsaved editor buffer once, inside the same sandbox as saved HTML. */
export const HTML_FILE_PREVIEW_SHELL = `<!doctype html><meta charset="utf-8">
<script>
function renderDraft(event) {
  if (event.source !== parent || event.data?.type !== ${JSON.stringify(HTML_FILE_PREVIEW_CONTENT)}) return;
  if (typeof event.data.html !== 'string') return;
  window.removeEventListener('message', renderDraft);
  document.open();
  document.write(event.data.html);
  document.close();
}
window.addEventListener('message', renderDraft);
</script>`;

/** Runs in the preview's sandbox and reports only the dimensions of its content. */
export const PROTOTYPE_PREVIEW_LAYOUT = `
<script>
(() => {
  const style = document.createElement('style');
  style.textContent = ':where(:root) { color-scheme: light dark; }';
  document.head.prepend(style);

  const body = document.body;
  let lastHeight = 0;
  let pending = false;
  const scheduleMeasurement = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const box = body.getBoundingClientRect();
      const marginBottom = Number.parseFloat(getComputedStyle(body).marginBottom) || 0;
      const height = Math.ceil(box.top + scrollY + Math.max(box.height, body.scrollHeight) + marginBottom);
      if (height === lastHeight) return;
      lastHeight = height;
      parent.postMessage({ type: 'laji:prototype-height', height }, '*');
    });
  };
  const observer = new ResizeObserver(scheduleMeasurement);
  observer.observe(body);
  window.addEventListener('resize', scheduleMeasurement);
  scheduleMeasurement();
})();
</script>`;
