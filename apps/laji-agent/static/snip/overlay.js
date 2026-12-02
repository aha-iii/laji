/* Screenshot overlay. Selection coordinates are CSS pixels of the frozen display.
   Annotation style follows WeCom: each tool keeps its own color / size,
   mosaic pixelates the screenshot, text is a box you can frame and drag. */
(function () {
  const stage = document.getElementById("stage");
  const shot = document.getElementById("shot");
  const selEl = document.getElementById("sel");
  const sizeTag = document.getElementById("sizeTag");
  const toolbar = document.getElementById("toolbar");
  const stylebar = document.getElementById("stylebar");
  const draw = document.getElementById("draw");
  const toast = document.getElementById("toast");
  const scrollBar = document.getElementById("scrollbar");
  const dim = document.getElementById("dim");
  const ctx = draw.getContext("2d");
  const api = window.lajiSnip;

  const COLORS = ["#fa5151", "#ffc300", "#07c160", "#1485ee", "#8f959e", "#ffffff"];
  const WIDTHS = [2, 4, 8];
  const FONT_SIZES = [14, 20, 32];
  const MOSAIC_BLOCKS = [10, 16, 28];
  const TOOLS = [
    ["rect", "矩形"],
    ["ellipse", "椭圆"],
    ["arrow", "箭头"],
    ["pen", "画笔"],
    ["mosaic", "马赛克"],
    ["text", "文字"],
  ];
  const ACTIONS = [
    ["undo", "撤销"],
    ["download", "保存"],
    ["scroll", "长截图"],
    ["cancel", "取消"],
    ["done", "完成"],
  ];
  const ICONS = {
    rect: '<rect x="4" y="4" width="16" height="16" rx="2.5"/>',
    ellipse: '<circle cx="12" cy="12" r="7.25"/>',
    arrow: '<path d="M6 18 L18 6"/><path d="M10.5 6 H18 V13.5"/>',
    pen: '<path d="M13.2 4.6 l6.2 6.2 L8.4 22 H2.2 v-6.2 Z"/><path d="M11.2 6.6 l6.2 6.2"/>',
    mosaic: '<rect x="3.5" y="3.5" width="17" height="17" rx="2"/><path d="M12 4.2 v15.6 M4.2 12 h15.6"/><rect class="ink" x="12.6" y="4.4" width="7" height="6.8"/><rect class="ink" x="4.4" y="12.6" width="6.8" height="7"/>',
    text: '<path d="M5.5 5 h13"/><path d="M12 5 v13"/><path d="M8.2 18 h7.6"/>',
    scroll: '<rect x="7" y="4" width="10" height="16" rx="2"/><path d="M12 7 v10"/><path d="M9.5 9.5 L12 7 l2.5 2.5"/><path d="M9.5 14.5 L12 17 l2.5-2.5"/>',
    stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
    undo: '<path d="M9 8 H5.5 V4.5"/><path d="M6 8.2 a6.5 6.5 0 1 1-1.4 6.6"/>',
    download: '<path d="M12 4.5 v9"/><path d="M8 11 l4 4 4-4"/><path d="M5.5 19.5 h13"/>',
    copy: '<rect x="8" y="4" width="12" height="12" rx="1.5"/><path d="M4 8.5 V20 h11.5"/>',
    cancel:
      '<circle cx="12" cy="12" r="8.6" fill="#f2f3f5" stroke="none"/><path d="M9.4 9.4 l5.2 5.2 M14.6 9.4 l-5.2 5.2" stroke="#4e5969" stroke-width="1.9"/>',
    done:
      '<circle cx="12" cy="12" r="8.6" fill="#1485ee" stroke="none"/><path d="M8.1 12.3 l2.6 2.6 L15.9 9.8" stroke="#fff" stroke-width="2"/>',
  };
  const INK = ["rect", "ellipse", "arrow", "pen"];

  let windows = [];
  let phase = "idle";
  let sel = null;
  let tool = null;
  let strokes = [];
  let drag = null;
  let toastTimer = 0;
  let busy = false;
  /** True while a scrolling capture is in flight. */
  let scrollBusy = false;
  /** Set when 下载 ends a running capture: save the stitched image as soon as it lands. */
  let scrollSaveAfter = false;
  /** Whether the overlay is currently letting mouse input through to the window underneath. */
  let passThrough = false;
  let textEditor = null;
  let selected = null;
  let draftBox = null;
  let plate = null;
  let plateKey = "";
  let strokeSeq = 1;
  /** Cached dock position so the toolbar does not jump when the style bubble opens. */
  let barDock = null;
  const BAR_GAP = 8;
  const styleOf = {
    rect: { color: COLORS[0], width: 4 },
    ellipse: { color: COLORS[0], width: 4 },
    arrow: { color: COLORS[0], width: 4 },
    pen: { color: COLORS[0], width: 4 },
    mosaic: { block: MOSAIC_BLOCKS[1] },
    text: { color: COLORS[0], size: FONT_SIZES[1] },
  };

  function showToast(text) {
    toast.textContent = text;
    toast.style.display = "block";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toast.style.display = "none"; }, 1600);
  }
  function pt(ev) {
    const r = stage.getBoundingClientRect();
    return { x: ev.clientX - r.left, y: ev.clientY - r.top };
  }
  function norm(a, b) {
    return {
      x: Math.min(a.x, b.x),
      y: Math.min(a.y, b.y),
      w: Math.abs(a.x - b.x),
      h: Math.abs(a.y - b.y),
    };
  }
  function hitWin(x, y) {
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i];
      if (x >= w.x && y >= w.y && x <= w.x + w.w && y <= w.y + w.h) return w;
    }
    return null;
  }
  function insideSel(p) {
    return sel && p.x >= sel.x && p.y >= sel.y && p.x <= sel.x + sel.w && p.y <= sel.y + sel.h;
  }
  function localInSel(p) { return { x: p.x - sel.x, y: p.y - sel.y }; }
  function styleKind() {
    if (selected && selected.kind === "text") return "text";
    return tool;
  }

  function iconButton(id, label, className, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = className;
    b.title = label;
    b.setAttribute("aria-label", label);
    b.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + ICONS[id] + "</svg>";
    b.onclick = function (e) { e.stopPropagation(); onClick(); };
    return b;
  }

  function softColor(hex) {
    if (hex.toLowerCase() === "#ffffff") return "rgba(0, 0, 0, 0.06)";
    const n = parseInt(hex.slice(1), 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    return "rgba(" + r + "," + g + "," + b + ",0.18)";
  }

  function appendSep() {
    const sep = document.createElement("div");
    sep.className = "sep";
    stylebar.appendChild(sep);
  }

  function appendSizes(values, current, titles, onPick) {
    values.forEach(function (value, i) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "size-dot" + (value === current ? " on" : "");
      b.title = titles[i];
      const mark = document.createElement("span");
      const px = 5 + i * 4;
      mark.style.width = px + "px";
      mark.style.height = px + "px";
      b.appendChild(mark);
      b.onclick = function (e) { e.stopPropagation(); onPick(value); };
      stylebar.appendChild(b);
    });
  }

  function appendColors(current, title, onPick) {
    COLORS.forEach(function (c) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "chip" + (current === c ? " on" : "");
      b.title = title;
      if (current === c) b.style.background = softColor(c);
      const ink = document.createElement("i");
      ink.style.background = c;
      b.appendChild(ink);
      b.onclick = function (e) { e.stopPropagation(); onPick(c); };
      stylebar.appendChild(b);
    });
  }

  function renderBars() {
    const kind = styleKind();
    stylebar.innerHTML = "";
    if (kind === "mosaic") {
      appendSizes(MOSAIC_BLOCKS, styleOf.mosaic.block, ["小", "中", "大"], function (block) {
        styleOf.mosaic.block = block;
        renderBars();
      });
    } else if (kind === "text") {
      appendSizes(FONT_SIZES, styleOf.text.size, ["小", "中", "大"], function (size) {
        styleOf.text.size = size;
        if (selected && selected.kind === "text") selected.size = size;
        syncTextEditorStyle();
        renderBars();
        redraw();
      });
      appendSep();
      appendColors(styleOf.text.color, "文字颜色", function (c) {
        styleOf.text.color = c;
        if (selected && selected.kind === "text") selected.color = c;
        syncTextEditorStyle();
        renderBars();
        redraw();
      });
    } else if (INK.indexOf(kind) >= 0) {
      const st = styleOf[kind];
      appendSizes(WIDTHS, st.width, ["细", "中", "粗"], function (w) {
        st.width = w;
        renderBars();
      });
      appendSep();
      appendColors(st.color, "颜色", function (c) {
        st.color = c;
        renderBars();
      });
    }
    toolbar.innerHTML = "";
    TOOLS.forEach(function (pair) {
      const id = pair[0];
      const label = pair[1];
      toolbar.appendChild(iconButton(id, label, "tb" + (tool === id ? " on" : ""), function () {
        const next = tool === id ? null : id;
        if (textEditor && next !== "text") commitText();
        if (next !== "text") selected = null;
        tool = next;
        renderBars();
        layout();
      }));
    });
    const actionSep = document.createElement("div");
    actionSep.className = "sep";
    toolbar.appendChild(actionSep);
    ACTIONS.forEach(function (pair) {
      const id = pair[0];
      const label = pair[1];
      const cls = "tb" + (id === "done" ? " ok" : id === "cancel" ? " no" : "");
      toolbar.appendChild(iconButton(id, label, cls, function () { void onAction(id); }));
    });
    if (toolbar.classList.contains("show")) placeStyleBubble();
  }

  function setFont(g, size) {
    g.font = size + 'px "Microsoft YaHei", "Segoe UI", sans-serif';
    g.textBaseline = "top";
  }

  function wrapLines(g, text, maxW) {
    const paras = String(text).split("\n");
    if (!maxW) return paras;
    const out = [];
    paras.forEach(function (para) {
      if (para === "") { out.push(""); return; }
      let line = "";
      for (let i = 0; i < para.length; i++) {
        const trial = line + para[i];
        if (line && g.measureText(trial).width > maxW) {
          out.push(line);
          line = para[i];
        } else line = trial;
      }
      out.push(line);
    });
    return out.length ? out : [""];
  }

  function textMetrics(s) {
    const size = s.size || 20;
    setFont(ctx, size);
    const lines = wrapLines(ctx, s.text, s.w || 0);
    const lineH = size * 1.25;
    let w = s.w || 0;
    if (!s.w) {
      lines.forEach(function (line) { w = Math.max(w, ctx.measureText(line).width); });
    }
    return { x: s.x, y: s.y, w: Math.max(8, w), h: Math.max(lineH, lines.length * lineH), lines: lines, lineH: lineH, size: size };
  }

  function hitText(lp) {
    for (let i = strokes.length - 1; i >= 0; i--) {
      const s = strokes[i];
      if (s.kind !== "text" || s.live) continue;
      const b = textMetrics(s);
      if (lp.x >= b.x - 4 && lp.y >= b.y - 4 && lp.x <= b.x + b.w + 4 && lp.y <= b.y + b.h + 4) return s;
    }
    return null;
  }

  function ensurePlate() {
    const key = [sel.x, sel.y, sel.w, sel.h, shot.naturalWidth].join(",");
    if (plate && plateKey === key) return plate;
    plate = document.createElement("canvas");
    plate.width = Math.max(1, Math.round(sel.w));
    plate.height = Math.max(1, Math.round(sel.h));
    const g = plate.getContext("2d", { willReadFrequently: true });
    const scale = shot.naturalWidth / Math.max(1, stage.clientWidth);
    g.drawImage(shot, sel.x * scale, sel.y * scale, sel.w * scale, sel.h * scale, 0, 0, plate.width, plate.height);
    plate._g = g;
    plateKey = key;
    return plate;
  }

  function paintMosaic(g, s) {
    const block = s.block || 16;
    const src = ensurePlate();
    const sg = src._g;
    const cells = {};
    const pts = s.pts || [];
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[Math.min(pts.length - 1, i + 1)];
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / Math.max(4, block / 2)));
      for (let t = 0; t <= steps; t++) {
        const x = a.x + (b.x - a.x) * t / steps;
        const y = a.y + (b.y - a.y) * t / steps;
        const gx = Math.floor(x / block);
        const gy = Math.floor(y / block);
        cells[gx + "," + gy] = [gx, gy];
      }
    }
    Object.keys(cells).forEach(function (key) {
      const cell = cells[key];
      const x = cell[0] * block;
      const y = cell[1] * block;
      if (x >= src.width || y >= src.height || x + block < 0 || y + block < 0) return;
      const px = Math.min(src.width - 1, Math.max(0, Math.floor(x + block / 2)));
      const py = Math.min(src.height - 1, Math.max(0, Math.floor(y + block / 2)));
      const d = sg.getImageData(px, py, 1, 1).data;
      g.fillStyle = "rgb(" + d[0] + "," + d[1] + "," + d[2] + ")";
      g.fillRect(x, y, block, block);
    });
  }

  function paintStroke(g, s) {
    g.save();
    g.strokeStyle = s.color;
    g.fillStyle = s.color;
    g.lineWidth = s.width;
    g.lineCap = "round";
    g.lineJoin = "round";
    if (s.kind === "pen") {
      g.beginPath();
      s.pts.forEach(function (p, i) { if (i) g.lineTo(p.x, p.y); else g.moveTo(p.x, p.y); });
      g.stroke();
    } else if (s.kind === "mosaic") {
      paintMosaic(g, s);
    } else if (s.kind === "rect") {
      g.strokeRect(s.x, s.y, s.w, s.h);
    } else if (s.kind === "ellipse") {
      g.beginPath();
      g.ellipse(s.x + s.w / 2, s.y + s.h / 2, Math.max(1, Math.abs(s.w / 2)), Math.max(1, Math.abs(s.h / 2)), 0, 0, Math.PI * 2);
      g.stroke();
    } else if (s.kind === "arrow") {
      const dx = s.x2 - s.x1;
      const dy = s.y2 - s.y1;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len;
      const uy = dy / len;
      const head = Math.max(10, (s.width || 4) * 3.5);
      g.beginPath();
      g.moveTo(s.x1, s.y1);
      g.lineTo(s.x2, s.y2);
      g.stroke();
      g.beginPath();
      g.moveTo(s.x2, s.y2);
      g.lineTo(s.x2 - ux * head - uy * head * 0.45, s.y2 - uy * head + ux * head * 0.45);
      g.lineTo(s.x2 - ux * head + uy * head * 0.45, s.y2 - uy * head - ux * head * 0.45);
      g.closePath();
      g.fill();
    } else if (s.kind === "text") {
      const m = textMetrics(s);
      setFont(g, m.size);
      g.fillStyle = s.color;
      m.lines.forEach(function (line, i) {
        g.fillText(line, s.x, s.y + i * m.lineH);
      });
    }
    g.restore();
  }

  function paintSelectionChrome() {
    if (!selected || selected.kind !== "text" || textEditor) return;
    const b = textMetrics(selected);
    ctx.save();
    ctx.strokeStyle = "#1677ff";
    ctx.setLineDash([4, 3]);
    ctx.lineWidth = 1;
    ctx.strokeRect(b.x - 3, b.y - 3, b.w + 6, b.h + 6);
    ctx.restore();
  }

  function redraw() {
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, sel ? sel.w : 0, sel ? sel.h : 0);
    strokes.forEach(function (s) { paintStroke(ctx, s); });
    paintSelectionChrome();
  }

  function layout() {
    if (!sel || phase === "dragging") {
      selEl.style.display = sel && phase === "dragging" ? "block" : "none";
      toolbar.classList.remove("show");
      stylebar.classList.remove("show");
      if (sel && phase === "dragging") placeSel(false);
      return;
    }
    placeSel(true);
  }

  /** Toolbar sits on the selection corner. The style bubble anchors to the active tool. */
  function resolveBarDock(barW, barH) {
    const pad = 8;
    const key = [
      Math.round(sel.x),
      Math.round(sel.y),
      Math.round(sel.w),
      Math.round(sel.h),
      stage.clientWidth,
      stage.clientHeight,
      Math.round(barW),
      Math.round(barH),
    ].join(",");
    if (barDock && barDock.key === key) return barDock;
    const belowTop = sel.y + sel.h + BAR_GAP;
    let top = belowTop;
    if (belowTop + barH > stage.clientHeight - pad) {
      const aboveTop = sel.y - BAR_GAP - barH;
      top = aboveTop >= pad ? aboveTop : Math.max(pad, stage.clientHeight - pad - barH);
    }
    let left = sel.x + sel.w - barW;
    if (left < pad) left = pad;
    if (left + barW > stage.clientWidth - pad) left = Math.max(pad, stage.clientWidth - barW - pad);
    barDock = { key: key, top: top, left: left };
    return barDock;
  }

  function placeStyleBubble() {
    const kind = styleKind();
    const show = kind === "mosaic" || kind === "text" || INK.indexOf(kind) >= 0;
    stylebar.classList.toggle("show", show);
    if (!show) return;
    const btn = toolbar.querySelector(".tb.on");
    if (!btn) {
      stylebar.classList.remove("show");
      return;
    }
    const popW = stylebar.offsetWidth || 220;
    const popH = stylebar.offsetHeight || 40;
    const anchorX = btn.offsetLeft + btn.offsetWidth / 2;
    const toolbarLeft = parseFloat(toolbar.style.left) || 0;
    const toolbarTop = parseFloat(toolbar.style.top) || 0;
    const gap = 10;
    const roomBelow = stage.clientHeight - (toolbarTop + toolbar.offsetHeight + gap);
    let caret = "up";
    let top = toolbarTop + toolbar.offsetHeight + gap;
    if (roomBelow < popH + 8) {
      caret = "down";
      top = toolbarTop - gap - popH;
      if (top < 8) top = 8;
    }
    let left = toolbarLeft + anchorX - popW / 2;
    const pad = 8;
    if (left < pad) left = pad;
    if (left + popW > stage.clientWidth - pad) left = Math.max(pad, stage.clientWidth - popW - pad);
    const caretX = Math.max(18, Math.min(popW - 18, toolbarLeft + anchorX - left));
    stylebar.style.left = left + "px";
    stylebar.style.top = top + "px";
    stylebar.dataset.caret = caret;
    stylebar.style.setProperty("--caret-x", caretX + "px");
  }

  function placeSel(withBars) {
    selEl.style.display = "block";
    selEl.style.left = sel.x + "px";
    selEl.style.top = sel.y + "px";
    selEl.style.width = sel.w + "px";
    selEl.style.height = sel.h + "px";
    sizeTag.textContent = Math.round(sel.w) + " × " + Math.round(sel.h);
    const dpr = window.devicePixelRatio || 1;
    draw.width = Math.max(1, Math.round(sel.w * dpr));
    draw.height = Math.max(1, Math.round(sel.h * dpr));
    draw.style.width = sel.w + "px";
    draw.style.height = sel.h + "px";
    redraw();
    selEl.querySelectorAll(".handle").forEach(function (n) { n.remove(); });
    if (!withBars) {
      toolbar.classList.remove("show");
      stylebar.classList.remove("show");
      return;
    }
    const spots = {
      nw: [0, 0], n: [sel.w / 2, 0], ne: [sel.w, 0], e: [sel.w, sel.h / 2],
      se: [sel.w, sel.h], s: [sel.w / 2, sel.h], sw: [0, sel.h], w: [0, sel.h / 2],
    };
    Object.keys(spots).forEach(function (name) {
      const xy = spots[name];
      const h = document.createElement("div");
      h.className = "handle";
      h.style.left = xy[0] + "px";
      h.style.top = xy[1] + "px";
      h.onmousedown = function (e) { startHandle(e, name); };
      selEl.appendChild(h);
    });
    toolbar.classList.add("show");
    const barW = toolbar.offsetWidth || 360;
    const barH = toolbar.offsetHeight || 48;
    const dock = resolveBarDock(barW, barH);
    toolbar.style.left = dock.left + "px";
    toolbar.style.top = dock.top + "px";
    placeStyleBubble();
    stage.style.cursor = tool === "text" ? "text" : "crosshair";
  }

  function syncTextEditorStyle() {
    if (!textEditor) return;
    const size = styleOf.text.size;
    textEditor.ta.style.color = styleOf.text.color;
    textEditor.ta.style.fontSize = size + "px";
    textEditor.ta.dataset.color = styleOf.text.color;
    textEditor.ta.dataset.size = String(size);
    fitTextEditor();
  }

  function fitTextEditor() {
    if (!textEditor) return;
    const ta = textEditor.ta;
    const frame = textEditor.frame;
    const size = Number(ta.dataset.size) || 20;
    const pad = 12;
    const minH = Math.ceil(size * 1.25 + pad);
    if (textEditor.wrap) {
      ta.style.height = "0px";
      const h = Math.max(minH, ta.scrollHeight + pad);
      frame.style.height = h + "px";
      ta.style.height = Math.max(size * 1.25, h - pad) + "px";
      return;
    }
    frame.style.width = "28px";
    frame.style.height = minH + "px";
    ta.style.width = "20px";
    ta.style.height = size + "px";
    const w = Math.max(28, ta.scrollWidth + pad + 8);
    const h = Math.max(minH, ta.scrollHeight + pad);
    frame.style.width = w + "px";
    frame.style.height = h + "px";
    ta.style.width = "100%";
    ta.style.height = "100%";
  }

  function commitText() {
    const ed = textEditor;
    if (!ed) return;
    textEditor = null;
    const text = ed.ta.value.replace(/\n+$/g, "");
    const x = parseFloat(ed.frame.style.left) || 0;
    const y = parseFloat(ed.frame.style.top) || 0;
    const editorColor = ed.ta.dataset.color || styleOf.text.color;
    const editorSize = Number(ed.ta.dataset.size) || styleOf.text.size;
    const wrapW = ed.wrap ? Math.max(24, ed.ta.clientWidth) : 0;
    ed.frame.remove();
    if (!text.trim()) {
      selected = null;
      redraw();
      return;
    }
    const stroke = {
      id: strokeSeq++,
      kind: "text",
      text: text,
      x: x,
      y: y,
      color: editorColor,
      size: editorSize,
    };
    if (wrapW) stroke.w = wrapW;
    strokes.push(stroke);
    selected = stroke;
    redraw();
  }

  function cancelText() {
    const ed = textEditor;
    if (!ed) return;
    textEditor = null;
    ed.frame.remove();
  }

  function keepEditorFocus(e) {
    const next = e.relatedTarget;
    if (next && next.closest && (next.closest("#toolbar") || next.closest("#stylebar") || next.closest(".text-grip") || next.closest(".text-frame"))) {
      const ta = textEditor && textEditor.ta;
      setTimeout(function () { if (ta && textEditor && textEditor.ta === ta) ta.focus(); }, 0);
      return true;
    }
    return false;
  }

  function openTextEditor(box) {
    if (textEditor) commitText();
    if (!sel) return;
    const size = box.size || styleOf.text.size;
    const col = box.color || styleOf.text.color;
    styleOf.text.size = size;
    styleOf.text.color = col;
    const frame = document.createElement("div");
    frame.className = "text-frame" + (box.wrap ? " wrap" : "");
    frame.style.left = Math.max(0, box.x) + "px";
    frame.style.top = Math.max(0, box.y) + "px";
    if (box.w) frame.style.width = Math.max(28, box.w) + "px";
    if (box.h) frame.style.height = Math.max(28, box.h) + "px";
    const ta = document.createElement("textarea");
    ta.id = "textedit";
    ta.spellcheck = false;
    ta.style.color = col;
    ta.style.fontSize = size + "px";
    ta.dataset.color = col;
    ta.dataset.size = String(size);
    if (box.text) ta.value = box.text;
    ta.wrap = box.wrap ? "soft" : "off";
    const grip = document.createElement("div");
    grip.className = "text-grip";
    grip.title = "拖动调整文字宽度";
    frame.appendChild(ta);
    frame.appendChild(grip);
    textEditor = { frame: frame, ta: ta, wrap: !!box.wrap };
    ta.addEventListener("mousedown", function (e) { e.stopPropagation(); });
    ta.addEventListener("input", function () { fitTextEditor(); });
    ta.addEventListener("keydown", function (e) {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        cancelText();
      }
    });
    ta.addEventListener("blur", function (e) {
      if (keepEditorFocus(e)) return;
      const ed = textEditor;
      setTimeout(function () {
        if (textEditor === ed && document.activeElement !== ta) commitText();
      }, 0);
    });
    frame.addEventListener("mousedown", function (e) {
      if (e.target === ta) return;
      e.stopPropagation();
      e.preventDefault();
      const origin = { x: parseFloat(frame.style.left) || 0, y: parseFloat(frame.style.top) || 0, w: frame.offsetWidth, h: frame.offsetHeight };
      if (e.target === grip) {
        textEditor.wrap = true;
        frame.classList.add("wrap");
        ta.wrap = "soft";
        drag = { kind: "text-resize", start: pt(e), origin: origin, frame: frame };
      } else {
        drag = { kind: "text-move", start: pt(e), origin: origin, frame: frame };
      }
    });
    selEl.appendChild(frame);
    fitTextEditor();
    renderBars();
    setTimeout(function () { if (textEditor && textEditor.ta === ta) ta.focus(); }, 0);
  }

  function editText(hit) {
    strokes = strokes.filter(function (s) { return s !== hit; });
    if (selected === hit) selected = null;
    openTextEditor({
      x: hit.x,
      y: hit.y,
      w: hit.w ? hit.w + 14 : 0,
      h: 0,
      wrap: !!hit.w,
      color: hit.color,
      size: hit.size,
      text: hit.text,
    });
    redraw();
  }

  function showDraft(r) {
    if (!draftBox) {
      draftBox = document.createElement("div");
      draftBox.className = "text-draft";
      selEl.appendChild(draftBox);
    }
    draftBox.style.display = "block";
    draftBox.style.left = r.x + "px";
    draftBox.style.top = r.y + "px";
    draftBox.style.width = Math.max(1, r.w) + "px";
    draftBox.style.height = Math.max(1, r.h) + "px";
  }
  function hideDraft() {
    if (draftBox) draftBox.style.display = "none";
  }

  function resize(name, o, start, p) {
    let x = o.x;
    let y = o.y;
    let r = o.x + o.w;
    let b = o.y + o.h;
    const dx = p.x - start.x;
    const dy = p.y - start.y;
    if (name.indexOf("w") >= 0) x = o.x + dx;
    if (name.indexOf("e") >= 0) r = o.x + o.w + dx;
    if (name.indexOf("n") >= 0) y = o.y + dy;
    if (name.indexOf("s") >= 0) b = o.y + o.h + dy;
    const rect = norm({ x: x, y: y }, { x: r, y: b });
    if (rect.w < 16 || rect.h < 16) return o;
    return rect;
  }

  function exportPng() {
    const scale = shot.naturalWidth / Math.max(1, stage.clientWidth);
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(sel.w * scale));
    c.height = Math.max(1, Math.round(sel.h * scale));
    const g = c.getContext("2d");
    g.drawImage(shot, sel.x * scale, sel.y * scale, sel.w * scale, sel.h * scale, 0, 0, c.width, c.height);
    g.save();
    g.scale(scale, scale);
    strokes.forEach(function (s) { paintStroke(g, s); });
    g.restore();
    const url = c.toDataURL("image/png");
    const comma = url.indexOf(",");
    return comma >= 0 ? url.slice(comma + 1) : url;
  }

  /* Scrolling capture keeps the overlay up (WeChat-style): the selection frame stays where it is,
     the frozen bitmap is hidden so the live content shows through it, and the panel reports
     progress with a stop button. The result waits for the user's 完成 instead of auto-copying. */
  function setScrollMode(on) {
    document.body.classList.toggle("scrolling", !!on);
    passThrough = !!on;
    if (api.setMousePassThrough) void api.setMousePassThrough(!!on);
  }

  /**
   * The overlay ignores mouse events while capturing, so the user's wheel reaches the window
   * underneath. Move events are still forwarded here, which is how the panel becomes clickable
   * again as soon as the cursor is over it.
   */
  function trackPassThrough(e) {
    if (!scrollBusy) return;
    const box = scrollBar.getBoundingClientRect();
    const overPanel =
      e.clientX >= box.left - 10 && e.clientX <= box.right + 10 && e.clientY >= box.top - 10 && e.clientY <= box.bottom + 10;
    const next = !overPanel;
    if (next !== passThrough) {
      passThrough = next;
      if (api.setMousePassThrough) void api.setMousePassThrough(next);
    }
  }

  stage.addEventListener("mousemove", trackPassThrough);

  function placeScrollBar() {
    if (!sel || !scrollBar.classList.contains("show")) return;
    const w = scrollBar.offsetWidth;
    const h = scrollBar.offsetHeight;
    const x = Math.min(Math.max(4, sel.x), Math.max(4, window.innerWidth - w - 8));
    let y = sel.y + sel.h + 10;
    if (y + h > window.innerHeight - 8) y = sel.y - h - 10;
    if (y < 8) y = Math.min(window.innerHeight - h - 8, sel.y + sel.h + 10);
    scrollBar.style.left = Math.round(x) + "px";
    scrollBar.style.top = Math.round(y) + "px";
  }

  /** Save the stitched image to a file the user picks; while a capture runs, end it first. */
  async function downloadScroll() {
    if (scrollBusy) {
      scrollSaveAfter = true;
      await api.scrollStop();
      return;
    }
    const ok = await api.scrollDownload().catch(function () { return false; });
    showToast(ok ? "已下载" : "下载失败");
  }

  function renderScrollBar(mode) {
    scrollBar.innerHTML = "";
    if (!mode) {
      scrollBar.classList.remove("show");
      return;
    }
    // Only the three round buttons, like WeChat: 下载 saves a file, ✕ abandons, ✓ finishes.
    scrollBar.appendChild(iconButton("download", "下载", "tb", function () { void downloadScroll(); }));
    scrollBar.appendChild(iconButton("cancel", "取消", "tb no", function () { void api.cancel(); }));
    scrollBar.appendChild(
      iconButton("done", mode === "running" ? "完成滚动" : "完成", "tb ok", function () {
        if (mode === "running") void api.scrollStop();
        else void api.scrollFinish();
      }),
    );
    scrollBar.classList.add("show");
    placeScrollBar();
  }

  /** Fresh pixels of the region, taken with the overlay excluded, just before an export. */
  async function refreshShot() {
    if (!api.refresh) return;
    try {
      const url = await api.refresh();
      if (!url) return;
      await new Promise(function (resolve) {
        shot.onload = function () { resolve(); };
        shot.onerror = function () { resolve(); };
        shot.src = url;
      });
    } catch (err) {
      // Keep the bitmap captured when the overlay opened.
    }
  }

  /** The whole screen is dimmed until something is selected, like WeChat's snipping view. */
  function syncDim() {
    dim.classList.toggle("off", !!sel);
  }

  stage.addEventListener("mousedown", function () { dim.classList.add("off"); });
  window.addEventListener("mouseup", function () { window.setTimeout(syncDim, 0); });

  async function startScrollCapture(box) {
    scrollBusy = true;
    setScrollMode(true);
    renderScrollBar("running");
    let res = null;
    try {
      res = await api.scroll(box);
    } catch (err) {
      res = null;
    }
    scrollBusy = false;
    if (!res || !res.ok) {
      setScrollMode(false);
      renderScrollBar(null);
      showToast("长截图失败：" + ((res && res.reason) || "未知原因"));
      return;
    }
    renderScrollBar("done");
    if (scrollSaveAfter) {
      scrollSaveAfter = false;
      await downloadScroll();
    }
  }

  async function onAction(id) {
    if (busy) return;
    if (id !== "cancel" && id !== "undo") commitText();
    if (id === "scroll") {
      if (!sel) return;
      busy = true;
      await startScrollCapture({ x: sel.x, y: sel.y, w: sel.w, h: sel.h });
      busy = false;
      return;
    }
    if (id === "undo") {
      const dropped = strokes.pop();
      if (dropped && selected === dropped) selected = null;
      redraw();
      return;
    }
    if (id === "cancel") { await api.cancel(); return; }
    if (!sel) return;
    await refreshShot();
    const png = exportPng();
    if (id === "download") {
      const ok = await api.download(png);
      if (ok) showToast("已下载");
      return;
    }
    if (id === "copy") {
      const ok = await api.copy(png);
      showToast(ok ? "已复制" : "复制失败");
      return;
    }
    if (id === "done") {
      busy = true;
      await api.finish(png);
    }
  }

  function selectText(hit) {
    selected = hit;
    tool = "text";
    styleOf.text.color = hit.color || styleOf.text.color;
    styleOf.text.size = hit.size || styleOf.text.size;
    renderBars();
    redraw();
  }

  stage.addEventListener("mousedown", function (ev) {
    if (
      ev.target.closest("#textedit") ||
      ev.target.closest(".text-frame") ||
      ev.target.closest("#toolbar") ||
      ev.target.closest("#stylebar") ||
      ev.target.closest(".handle")
    ) {
      return;
    }
    if (textEditor) commitText();
    const p = pt(ev);
    if (phase === "locked" && insideSel(p)) {
      const lp = localInSel(p);
      const hit = hitText(lp);
      if (hit) {
        if (ev.detail >= 2) {
          editText(hit);
          return;
        }
        selectText(hit);
        drag = { kind: "move-text", stroke: hit, start: lp, ox: hit.x, oy: hit.y };
        return;
      }
      if (tool === "text") {
        selected = null;
        redraw();
        drag = { kind: "text-new", start: lp, moved: false };
        return;
      }
      if (tool) {
        selected = null;
        drag = { kind: "draw", start: lp, pts: [lp] };
        return;
      }
      drag = { kind: "move", start: p, origin: { x: sel.x, y: sel.y, w: sel.w, h: sel.h } };
      return;
    }
    drag = { kind: "new", start: p, moved: false };
  });

  window.addEventListener("mousemove", function (ev) {
    if (!drag) return;
    const p = pt(ev);
    if (drag.kind === "new") {
      if (Math.hypot(p.x - drag.start.x, p.y - drag.start.y) > 4) drag.moved = true;
      if (!drag.moved) return;
      phase = "dragging";
      sel = norm(drag.start, p);
      strokes = [];
      selected = null;
      plate = null;
      layout();
    } else if (drag.kind === "move") {
      const dx = p.x - drag.start.x;
      const dy = p.y - drag.start.y;
      sel = {
        x: Math.max(0, Math.min(stage.clientWidth - drag.origin.w, drag.origin.x + dx)),
        y: Math.max(0, Math.min(stage.clientHeight - drag.origin.h, drag.origin.y + dy)),
        w: drag.origin.w,
        h: drag.origin.h,
      };
      plate = null;
      layout();
    } else if (drag.kind === "draw") {
      const lp = localInSel(p);
      const kept = strokes.filter(function (s) { return !s.live; });
      const st = styleOf[tool] || styleOf.pen;
      if (tool === "pen") {
        drag.pts.push(lp);
        strokes = kept.concat([{ id: "live", kind: "pen", pts: drag.pts.slice(), color: st.color, width: st.width, live: true }]);
      } else if (tool === "mosaic") {
        drag.pts.push(lp);
        strokes = kept.concat([{ id: "live", kind: "mosaic", pts: drag.pts.slice(), block: st.block, live: true }]);
      } else if (tool === "arrow") {
        strokes = kept.concat([{ id: "live", kind: "arrow", x1: drag.start.x, y1: drag.start.y, x2: lp.x, y2: lp.y, color: st.color, width: st.width, live: true }]);
      } else {
        const r = norm(drag.start, lp);
        strokes = kept.concat([{ id: "live", kind: tool, x: r.x, y: r.y, w: r.w, h: r.h, color: st.color, width: st.width, live: true }]);
      }
      redraw();
    } else if (drag.kind === "text-new") {
      const r = norm(drag.start, localInSel(p));
      drag.moved = r.w > 6 || r.h > 6;
      drag.rect = r;
      if (drag.moved) showDraft(r);
      else hideDraft();
    } else if (drag.kind === "move-text") {
      const lp = localInSel(p);
      drag.stroke.x = drag.ox + (lp.x - drag.start.x);
      drag.stroke.y = drag.oy + (lp.y - drag.start.y);
      redraw();
    } else if (drag.kind === "text-move") {
      const dx = p.x - drag.start.x;
      const dy = p.y - drag.start.y;
      drag.frame.style.left = (drag.origin.x + dx) + "px";
      drag.frame.style.top = (drag.origin.y + dy) + "px";
    } else if (drag.kind === "text-resize") {
      const dx = p.x - drag.start.x;
      drag.frame.style.width = Math.max(48, drag.origin.w + dx) + "px";
      fitTextEditor();
    } else if (drag.kind === "handle") {
      sel = resize(drag.name, drag.origin, drag.start, p);
      plate = null;
      layout();
    }
  });

  window.addEventListener("mouseup", function (ev) {
    if (!drag) return;
    const p = pt(ev);
    const kind = drag.kind;
    if (kind === "new" && !drag.moved) {
      const w = hitWin(p.x, p.y);
      if (w) {
        sel = { x: w.x, y: w.y, w: w.w, h: w.h };
        strokes = [];
        selected = null;
        plate = null;
      }
      phase = sel ? "locked" : "idle";
    } else if (kind === "new" && drag.moved) {
      phase = "locked";
      if (!sel || sel.w < 8 || sel.h < 8) {
        sel = null;
        phase = "idle";
      }
    } else if (kind === "draw") {
      strokes.forEach(function (s) {
        if (s.live) {
          delete s.live;
          s.id = strokeSeq++;
        }
      });
    } else if (kind === "text-new") {
      hideDraft();
      const r = drag.rect || { x: drag.start.x, y: drag.start.y, w: 0, h: 0 };
      if (drag.moved && r.w >= 24) {
        openTextEditor({ x: r.x, y: r.y, w: r.w, h: Math.max(r.h, 28), wrap: true });
      } else {
        openTextEditor({ x: drag.start.x, y: drag.start.y, wrap: false });
      }
    }
    drag = null;
    if (kind !== "text-new") layout();
  });

  function startHandle(e, name) {
    e.stopPropagation();
    e.preventDefault();
    if (textEditor) commitText();
    drag = { kind: "handle", name: name, start: pt(e), origin: { x: sel.x, y: sel.y, w: sel.w, h: sel.h } };
  }

  window.addEventListener("keydown", function (e) {
    if (e.target && e.target.id === "textedit") return;
    if (e.key === "Escape") { e.preventDefault(); void api.cancel(); }
    else if (e.key === "Enter" && phase === "locked") { e.preventDefault(); void onAction("done"); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); void onAction("download"); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && phase === "locked") { e.preventDefault(); void onAction("copy"); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      const dropped = strokes.pop();
      if (dropped && selected === dropped) selected = null;
      redraw();
    }
  });

  function boot(session) {
    setScrollMode(false);
    renderScrollBar(null);
    scrollBusy = false;
    windows = session.windows || [];
    shot.src = session.imageDataUrl;
    shot.onload = function () {
      renderBars();
      // Always start in drag-select mode. Click without drag still snaps to a window (mouseup "new").
      phase = "idle";
      sel = null;
      layout();
      syncDim();
    };
  }

  api.load().then(function (session) {
    if (!session || !session.imageDataUrl) {
      showToast("没有截到画面");
      return;
    }
    boot(session);
  }).catch(function () {
    showToast("截图界面没有连上");
  });
})();
