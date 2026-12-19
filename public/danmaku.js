// 弹幕面板的纯逻辑（不依赖 DOM），便于在 vitest 中单测。
// 页面通过动态 import("/danmaku.js") 加载；加载失败时弹幕功能整体不可用，聊天与屏幕共享不受影响。

export const DANMAKU_MAX_ITEMS = 30;
export const DANMAKU_TEXT_MAX = 200;

// 面板几何默认值（单位 px）：
//   margin      面板与挂载容器边缘的最小间距
//   gap         停靠模式下画面与面板之间保留的空隙
//   pictureMin  停靠模式至少给画面留出的宽度
//   floatHeightRatio 悬浮（画中画 / 页面内悬浮窗）模式下面板默认占容器高度的比例
export const DANMAKU_PANEL = Object.freeze({
  margin: 12,
  gap: 12,
  defaultWidth: 280,
  minWidth: 220,
  minHeight: 160,
  pictureMin: 120,
  floatHeightRatio: 0.62,
});

function num(v, fallback) {
  return Number.isFinite(v) ? v : fallback;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function boundW(bounds) {
  return Math.max(0, num(bounds && bounds.w, 0));
}

function boundH(bounds) {
  return Math.max(0, num(bounds && bounds.h, 0));
}

// 容器尺寸 + 模式 -> 面板宽高允许范围。容器太小时最小值跟着缩小，保证仍能放进容器。
export function panelLimits(bounds, mode, cfg = DANMAKU_PANEL) {
  const maxW = Math.max(1, boundW(bounds) - 2 * cfg.margin - (mode === "dock" ? cfg.pictureMin : 0));
  const maxH = Math.max(1, boundH(bounds) - 2 * cfg.margin);
  return {
    minW: Math.min(cfg.minWidth, maxW),
    maxW,
    minH: Math.min(cfg.minHeight, maxH),
    maxH,
  };
}

// 把任意矩形收进容器内并满足最小/最大尺寸。
export function clampPanelRect(rect, bounds, limits, cfg = DANMAKU_PANEL) {
  const r = rect && typeof rect === "object" ? rect : {};
  const lim = limits || panelLimits(bounds, "overlay", cfg);
  const w = clamp(num(r.w, cfg.defaultWidth), lim.minW, lim.maxW);
  const h = clamp(num(r.h, lim.maxH), lim.minH, lim.maxH);
  const maxX = Math.max(cfg.margin, boundW(bounds) - cfg.margin - w);
  const maxY = Math.max(cfg.margin, boundH(bounds) - cfg.margin - h);
  return {
    x: clamp(num(r.x, cfg.margin), cfg.margin, maxX),
    y: clamp(num(r.y, cfg.margin), cfg.margin, maxY),
    w,
    h,
  };
}

// 各模式的默认位置：
//   dock / overlay  贴右侧、上下留边距的整列（观众页面内停靠、全屏时浮在画面右侧）
//   float           右下角，高度按比例（画中画 / 页面内悬浮窗）
export function defaultPanelRect(mode, bounds, limits, cfg = DANMAKU_PANEL) {
  const lim = limits || panelLimits(bounds, mode, cfg);
  const w = clamp(cfg.defaultWidth, lim.minW, lim.maxW);
  let h;
  let y;
  if (mode === "float") {
    h = clamp(Math.round(boundH(bounds) * cfg.floatHeightRatio), lim.minH, lim.maxH);
    y = boundH(bounds) - cfg.margin - h;
  } else {
    h = lim.maxH;
    y = cfg.margin;
  }
  return { x: boundW(bounds) - cfg.margin - w, y, w, h };
}

// 拖动边缘/角（dir: n s e w ne nw se sw）后的新矩形：
// 只移动被拖动的边，对侧边保持不动；不越出容器、不小于最小尺寸。
export function resizePanelRect(rect, dir, dx, dy, bounds, limits, cfg = DANMAKU_PANEL) {
  const base = rect && typeof rect === "object" ? rect : { x: cfg.margin, y: cfg.margin, w: cfg.defaultWidth, h: cfg.minHeight };
  const lim = limits || panelLimits(bounds, "overlay", cfg);
  const d = typeof dir === "string" ? dir.toLowerCase() : "";
  const hasN = d.indexOf("n") >= 0;
  const hasS = d.indexOf("s") >= 0;
  const hasW = d.indexOf("w") >= 0;
  const hasE = d.indexOf("e") >= 0;
  const moveX = num(dx, 0);
  const moveY = num(dy, 0);
  let x = num(base.x, cfg.margin);
  let y = num(base.y, cfg.margin);
  let right = x + num(base.w, cfg.defaultWidth);
  let bottom = y + num(base.h, lim.maxH);
  if (hasE) right += moveX;
  if (hasW) x += moveX;
  if (hasS) bottom += moveY;
  if (hasN) y += moveY;
  const maxX = Math.max(cfg.margin, boundW(bounds) - cfg.margin);
  const maxY = Math.max(cfg.margin, boundH(bounds) - cfg.margin);
  if (hasE) right = Math.min(right, maxX);
  if (hasS) bottom = Math.min(bottom, maxY);
  if (hasW) x = Math.max(x, cfg.margin);
  if (hasN) y = Math.max(y, cfg.margin);
  if (right - x < lim.minW) {
    if (hasW && !hasE) x = right - lim.minW;
    else right = x + lim.minW;
  }
  if (bottom - y < lim.minH) {
    if (hasN && !hasS) y = bottom - lim.minH;
    else bottom = y + lim.minH;
  }
  return clampPanelRect({ x, y, w: right - x, h: bottom - y }, bounds, lim, cfg);
}

// 记录「距右/下边缘多少」而不是绝对坐标，容器尺寸变化后仍贴在原来的角上。
// autoH：高度跟随容器（未拖过上下边的整列面板）。
export function anchorPanelRect(rect, bounds, autoH = false, cfg = DANMAKU_PANEL) {
  const r = rect && typeof rect === "object" ? rect : {};
  const x = num(r.x, 0);
  const y = num(r.y, 0);
  const w = num(r.w, cfg.defaultWidth);
  const h = num(r.h, cfg.minHeight);
  return {
    w,
    h,
    right: boundW(bounds) - (x + w),
    bottom: boundH(bounds) - (y + h),
    autoH: autoH === true,
  };
}

export function placePanelRect(anchor, bounds, limits, cfg = DANMAKU_PANEL) {
  const a = anchor && typeof anchor === "object" ? anchor : {};
  const bw = boundW(bounds);
  const bh = boundH(bounds);
  const w = num(a.w, cfg.defaultWidth);
  const h = a.autoH === true ? bh - 2 * cfg.margin : num(a.h, bh - 2 * cfg.margin);
  const right = num(a.right, cfg.margin);
  const bottom = num(a.bottom, cfg.margin);
  return { x: bw - right - w, y: bh - bottom - h, w, h };
}

// 客户端同样只保留最新 max 条（服务端已是 30 条，这里兜底过滤与裁剪）。
export function trimDanmakuItems(items, max = DANMAKU_MAX_ITEMS) {
  const list = Array.isArray(items) ? items : [];
  const out = [];
  for (const it of list) {
    if (!it || typeof it !== "object" || typeof it.text !== "string") continue;
    out.push(it);
  }
  const cap = Number.isInteger(max) && max > 0 ? max : DANMAKU_MAX_ITEMS;
  return out.length > cap ? out.slice(out.length - cap) : out;
}
