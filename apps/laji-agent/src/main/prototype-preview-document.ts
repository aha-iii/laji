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
const PROTOTYPE_PREVIEW_HEIGHT = `
<script>
(() => {
  const style = document.createElement('style');
  style.textContent = ':where(:root) { color-scheme: light dark; }';
  document.head.prepend(style);

  /* 离屏时父级会给 :root 打上 data-preview-idle：预览里的装饰动画全部按下去。
     一个会话里三五个预览各跑一套无限动画，就是三五个永不休息的合成层，
     滚动时合成排不上队，画面会一阵一阵地闪。 */
  const idleStyle = document.createElement('style');
  idleStyle.textContent = ':root[data-preview-idle] * { animation-play-state: paused !important; }';
  document.head.prepend(idleStyle);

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

  window.addEventListener('message', (event) => {
    const data = event.data;
    if (!data || data.type !== 'laji:prototype-active') return;
    if (data.active === false) root.setAttribute('data-preview-idle', '');
    else root.removeAttribute('data-preview-idle');
  });
})();
</script>`;

/**
 * 滚轮在这里也走一条显式的路。iframe 的 `wheel` 事件不跨文档边界：读者把滚轮落在预览上时，
 * 父窗口的滚动区靠电子滚动链跟着动，却**收不到那一记 wheel**，于是拿不到手势、跟随底部仍是
 * armed，下一次高度回授就把他拽回最后一条 —— 表现是「往上滚到 HTML 区域，页面自己滑到底」。
 *
 * 预览自己滚得动时只上报手势（`mark`，父级不跟着动）；滚不动时拦下默认行为，把增量交给父级，
 * 免得电子滚动链和转发各滚一次。
 */
const PROTOTYPE_PREVIEW_WHEEL = `
<script>
(() => {
  // 全屏里 iframe 自己就是滚动容器，转出去没人接（父级不再是会话滚动区），只会把滚轮弄失效。
  if (location.hash === '#laji-fullscreen') return;
  const LINE_PX = 16;
  const canScroll = (node, dy) => {
    if (!node || node.nodeType !== 1) return false;
    const oy = getComputedStyle(node).overflowY;
    if (oy !== 'auto' && oy !== 'scroll' && oy !== 'overlay') return false;
    const max = node.scrollHeight - node.clientHeight;
    if (max <= 1) return false;
    return dy < 0 ? node.scrollTop > 0 : node.scrollTop < max - 1;
  };
  window.addEventListener('wheel', (ev) => {
    if (ev.defaultPrevented || ev.ctrlKey) return;
    let dy = ev.deltaY;
    if (ev.deltaMode === 1) dy *= LINE_PX;
    else if (ev.deltaMode === 2) dy *= window.innerHeight || 1;
    if (!dy) return;
    let node = ev.target && ev.target.nodeType === 1 ? ev.target : null;
    while (node && node !== document.documentElement) {
      if (canScroll(node, dy)) {
        parent.postMessage({ type: 'laji:prototype-wheel', deltaY: dy, mark: true }, '*');
        return;
      }
      node = node.parentElement;
    }
    if (canScroll(document.documentElement, dy)) {
      parent.postMessage({ type: 'laji:prototype-wheel', deltaY: dy, mark: true }, '*');
      return;
    }
    ev.preventDefault();
    parent.postMessage({ type: 'laji:prototype-wheel', deltaY: dy }, '*');
  }, { passive: false });
})();
</script>`;

export const PROTOTYPE_PREVIEW_LAYOUT = `${PROTOTYPE_PREVIEW_HEIGHT}${PROTOTYPE_PREVIEW_WHEEL}`;
