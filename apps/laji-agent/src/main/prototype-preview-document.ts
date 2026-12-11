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
  const root = document.documentElement;
  let lastHeight = 0;
  let pending = false;

  /**
   * 原型页常写 min-height: 100vh 铺满浏览器视口。在预览 iframe 里 100vh 就是 iframe 现在的
   * 高度，直接量会把视口当内容上报：报高 → iframe 变高 → 100vh 跟着变大 → 再报更高，一路顶到
   * 宿主上限，用户看到的就是预览框一直往下滑。测量时先把两处 min-height 压成 0，量内容自己
   * 的高度，同一帧内还原（不触发绘制，页面不闪）。
   */
  const measureHeight = () => {
    const saved = [root, body].map((el) => ({
      el,
      value: el.style.getPropertyValue('min-height'),
      priority: el.style.getPropertyPriority('min-height'),
    }));
    root.style.setProperty('min-height', '0', 'important');
    body.style.setProperty('min-height', '0', 'important');
    const box = body.getBoundingClientRect();
    const marginBottom = Number.parseFloat(getComputedStyle(body).marginBottom) || 0;
    const height = Math.ceil(box.top + scrollY + Math.max(box.height, body.scrollHeight) + marginBottom);
    for (const s of saved) {
      if (s.value === '') s.el.style.removeProperty('min-height');
      else s.el.style.setProperty('min-height', s.value, s.priority);
    }
    return height;
  };

  const scheduleMeasurement = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      const height = measureHeight();
      if (height === lastHeight) return;
      // 兜底：测得高度贴着当前视口（±4）却还要变高，说明是被 100vh 类回授撞上去的
      // （内层写死 height:100vh 时压 min-height 也拦不住），接受它等于每帧 +2 往上涨。
      if (height > lastHeight && Math.abs(height - window.innerHeight) <= 4) return;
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
