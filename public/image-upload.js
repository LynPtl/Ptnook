// 图片预处理与后台上传队列（纯逻辑 + 浏览器端 canvas/XHR 实现）。
// 以静态资源 /image-upload.js 提供给页面动态 import，也便于单测直接 import。
//
// 设计目标：
// - 粘贴/选择图片后立即返回，不阻塞输入框发送文字；
// - 队列按顺序上传，状态 queued → uploading(progress) → waiting → sent 或 failed；
// - 失败保留已处理好的 blob，Retry 复用同一 blob，不重新压缩；
// - 上传成功后只通过回调发送一次 WS 消息；断线时停在 waiting，重连 flush 只发一次；
// - 小图/GIF/透明图保留原格式，大图按最长边与质量压缩到 2 MiB 内。

export const ALLOWED_IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
];

export const DEFAULT_IMAGE_UPLOAD_CONFIG = {
  // 压缩后最长边；小图（两边都不超过它）直接原样保留。
  maxEdge: 1600,
  // 不透明图转 JPEG 的质量；透明图优先转 WebP 以保留 alpha。
  jpegQuality: 0.8,
  webpQuality: 0.8,
  maxBytes: 2 * 1024 * 1024,
  // 默认串行上传，天然保持多图顺序；可配置为 2+ 并发（发送仍按队列顺序）。
  maxConcurrent: 1,
};

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

export function normalizeUploadConfig(overrides = {}) {
  const o = overrides && typeof overrides === "object" ? overrides : {};
  const rawEdge = Number(o.maxEdge);
  const maxEdge = Number.isFinite(rawEdge) && rawEdge >= 64
    ? Math.min(4096, Math.round(rawEdge))
    : DEFAULT_IMAGE_UPLOAD_CONFIG.maxEdge;
  const rawConcurrent = Number(o.maxConcurrent);
  const maxConcurrent = Number.isFinite(rawConcurrent)
    ? Math.min(8, Math.max(1, Math.round(rawConcurrent)))
    : DEFAULT_IMAGE_UPLOAD_CONFIG.maxConcurrent;
  return {
    maxEdge,
    jpegQuality: clampNumber(o.jpegQuality, 0.1, 0.95, DEFAULT_IMAGE_UPLOAD_CONFIG.jpegQuality),
    webpQuality: clampNumber(o.webpQuality, 0.1, 0.95, DEFAULT_IMAGE_UPLOAD_CONFIG.webpQuality),
    maxBytes: clampNumber(o.maxBytes, 1024, 64 * 1024 * 1024, DEFAULT_IMAGE_UPLOAD_CONFIG.maxBytes),
    maxConcurrent,
  };
}

export function normalizeImageType(type) {
  return String(type || "").toLowerCase().split(";")[0].trim();
}

export function isAllowedImageType(type) {
  return ALLOWED_IMAGE_TYPES.indexOf(normalizeImageType(type)) !== -1;
}

// 计算缩放后的尺寸：只缩不放，长边不超过 maxEdge。
export function computeTargetSize(width, height, maxEdge = DEFAULT_IMAGE_UPLOAD_CONFIG.maxEdge) {
  const w = Math.max(0, Math.round(Number(width) || 0));
  const h = Math.max(0, Math.round(Number(height) || 0));
  if (!w || !h) return { width: w, height: h, scaled: false };
  const edge = Math.max(64, Math.round(Number(maxEdge) || DEFAULT_IMAGE_UPLOAD_CONFIG.maxEdge));
  const longest = Math.max(w, h);
  if (longest <= edge) return { width: w, height: h, scaled: false };
  const scale = edge / longest;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    scaled: true,
  };
}

// 小图且体积不超限、格式已白名单：原样上传，避免无意义重编码。
export function shouldPreserveOriginal(file, dimensions, config = {}) {
  if (!file) return false;
  const type = normalizeImageType(file.type);
  if (!isAllowedImageType(type)) return false;
  if (type === "image/gif") return true;
  if (!dimensions || !dimensions.width || !dimensions.height) return false;
  const cfg = normalizeUploadConfig(config);
  const size = Number(file.size) || 0;
  if (size > cfg.maxBytes) return false;
  const target = computeTargetSize(dimensions.width, dimensions.height, cfg.maxEdge);
  return !target.scaled;
}

function loadImageElement(file) {
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = URL.createObjectURL(file);
    } catch (err) {
      reject(err);
      return;
    }
    const img = new Image();
    img.onload = () => {
      try { URL.revokeObjectURL(url); } catch (_) {}
      resolve(img);
    };
    img.onerror = () => {
      try { URL.revokeObjectURL(url); } catch (_) {}
      reject(new Error("图片解码失败"));
    };
    img.src = url;
  });
}

function canvasHasTransparency(ctx, width, height) {
  try {
    const data = ctx.getImageData(0, 0, width, height).data;
    // 每像素第 4 字节是 alpha；有任一像素 < 255 视为含透明区域。
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] < 255) return true;
    }
    return false;
  } catch (_) {
    // 读像素失败（极端环境）时按输入类型保守判断：PNG/WebP/AVIF 可能含透明度。
    return true;
  }
}

function encodeCanvas(canvas, mime, quality) {
  return new Promise((resolve) => {
    try {
      if (canvas.toBlob) {
        canvas.toBlob((blob) => resolve(blob || null), mime, quality);
        return;
      }
    } catch (_) {}
    try {
      const dataUrl = canvas.toDataURL(mime, quality);
      const comma = dataUrl.indexOf(",");
      if (comma < 0) { resolve(null); return; }
      const bin = atob(dataUrl.slice(comma + 1));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      resolve(new Blob([bytes], { type: mime }));
    } catch (_) {
      resolve(null);
    }
  });
}

function qualityLadder(start) {
  const list = [start, 0.65, 0.5, 0.35];
  const out = [];
  for (const q of list) {
    if (q <= start + 1e-9 && !out.some((x) => Math.abs(x - q) < 1e-9)) out.push(q);
  }
  return out;
}

async function encodeCanvasWithinLimit(canvas, mime, startQuality, maxBytes) {
  let best = null;
  const qualities = qualityLadder(startQuality);
  for (const q of qualities) {
    const blob = await encodeCanvas(canvas, mime, q);
    if (!blob) continue;
    // 浏览器不支持目标 mime 时会回退成 image/png，质量参数不再生效，直接返回该结果。
    if (normalizeImageType(blob.type) !== mime) {
      if (!best || blob.size < best.size) best = blob;
      break;
    }
    if (blob.size <= maxBytes) return blob;
    if (!best || blob.size < best.size) best = blob;
  }
  return best;
}

function formatMaxBytes(bytes) {
  const mb = bytes / (1024 * 1024);
  return Number.isInteger(mb) ? mb + " MB" : mb.toFixed(1) + " MB";
}

// 浏览器端预处理：GIF 原样保留动画；小图原样保留；大图/超限图按最长边缩放；
// 不透明图转 JPEG，透明图优先 WebP（保留 alpha，回退 PNG 也不会变黑底）。
export async function prepareImage(file, configOverrides = {}) {
  if (!file) throw new Error("没有可上传的图片");
  const cfg = normalizeUploadConfig(configOverrides);
  const type = normalizeImageType(file.type);
  if (!isAllowedImageType(type)) throw new Error("不支持的图片类型");

  if (type === "image/gif") {
    if (file.size > cfg.maxBytes) {
      throw new Error("GIF 太大（超过 " + formatMaxBytes(cfg.maxBytes) + "）");
    }
    return { blob: file, width: null, height: null, converted: false };
  }

  let img;
  try {
    img = await loadImageElement(file);
  } catch (_) {
    // 浏览器解不了（例如旧版本不支持 AVIF）：不超限就交给服务端校验，超限则明确报错。
    if (file.size <= cfg.maxBytes) {
      return { blob: file, width: null, height: null, converted: false };
    }
    throw new Error("图片无法压缩且超过 " + formatMaxBytes(cfg.maxBytes));
  }

  const naturalWidth = img.naturalWidth || img.width || 0;
  const naturalHeight = img.naturalHeight || img.height || 0;
  if (shouldPreserveOriginal(file, { width: naturalWidth, height: naturalHeight }, cfg)) {
    return { blob: file, width: naturalWidth, height: naturalHeight, converted: false };
  }

  const target = computeTargetSize(naturalWidth, naturalHeight, cfg.maxEdge);
  if (!target.width || !target.height) {
    if (file.size <= cfg.maxBytes) return { blob: file, width: null, height: null, converted: false };
    throw new Error("无法读取图片尺寸，且图片超过 " + formatMaxBytes(cfg.maxBytes));
  }

  const canvas = document.createElement("canvas");
  canvas.width = target.width;
  canvas.height = target.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    if (file.size <= cfg.maxBytes) return { blob: file, width: naturalWidth, height: naturalHeight, converted: false };
    throw new Error("浏览器不支持图片压缩，且图片超过 " + formatMaxBytes(cfg.maxBytes));
  }
  ctx.imageSmoothingEnabled = true;
  if ("imageSmoothingQuality" in ctx) ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

  const mayHaveAlpha = type === "image/png" || type === "image/webp" || type === "image/avif";
  const transparent = mayHaveAlpha && canvasHasTransparency(ctx, canvas.width, canvas.height);

  let blob = null;
  if (transparent) {
    blob = await encodeCanvasWithinLimit(canvas, "image/webp", cfg.webpQuality, cfg.maxBytes);
    // 某些浏览器 toBlob 不支持 WebP 会回退成 PNG；PNG 同样保留透明通道。
    if (blob && normalizeImageType(blob.type) === "image/png" && blob.size > cfg.maxBytes) {
      // PNG 无质量参数：尽量别再选更差的格式；直接按超限处理。
    }
  } else {
    // 不透明图统一转 JPEG；先铺白底，避免极端情况下 alpha 合成成黑块。
    ctx.globalCompositeOperation = "destination-over";
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.globalCompositeOperation = "source-over";
    blob = await encodeCanvasWithinLimit(canvas, "image/jpeg", cfg.jpegQuality, cfg.maxBytes);
  }

  if (!blob) {
    if (file.size <= cfg.maxBytes) return { blob: file, width: naturalWidth, height: naturalHeight, converted: false };
    throw new Error("图片压缩失败，且原图超过 " + formatMaxBytes(cfg.maxBytes));
  }
  if (blob.size > cfg.maxBytes) {
    throw new Error("图片太大（压缩后仍超过 " + formatMaxBytes(cfg.maxBytes) + "）");
  }
  return { blob, width: canvas.width, height: canvas.height, converted: true, transparent };
}

// 浏览器上传：XMLHttpRequest 才能拿到上传进度；返回 {url}。
export function uploadImageViaXHR(blob, options = {}) {
  const room = options.room;
  return new Promise((resolve, reject) => {
    if (!room) {
      reject(new Error("请先进入房间"));
      return;
    }
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/upload?room=" + encodeURIComponent(room), true);
    xhr.setRequestHeader("Content-Type", blob.type || "image/jpeg");
    const signal = options.signal;
    if (signal) {
      if (signal.aborted) {
        const err = new Error("上传已取消");
        err.name = "AbortError";
        reject(err);
        return;
      }
      signal.addEventListener("abort", () => {
        try { xhr.abort(); } catch (_) {}
      }, { once: true });
    }
    if (options.onProgress && xhr.upload) {
      xhr.upload.onprogress = (ev) => {
        if (ev && ev.lengthComputable && ev.total > 0) options.onProgress(ev.loaded / ev.total);
      };
      xhr.upload.onload = () => options.onProgress(1);
    }
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch (_) {}
      if (xhr.status >= 200 && xhr.status < 300 && data && data.url) {
        resolve({ url: data.url });
      } else {
        reject(new Error((data && data.error) || ("上传失败（HTTP " + xhr.status + "）")));
      }
    };
    xhr.onerror = () => reject(new Error("网络错误，图片上传失败，请重试"));
    xhr.ontimeout = () => reject(new Error("图片上传超时，请重试"));
    xhr.onabort = () => {
      const err = new Error("上传已取消");
      err.name = "AbortError";
      reject(err);
    };
    xhr.send(blob);
  });
}

function cloneItem(item) {
  return {
    id: item.id,
    name: item.name,
    status: item.status,
    progress: item.progress,
    error: item.error,
    url: item.url,
    previewUrl: item.previewUrl,
    attempts: item.attempts,
    size: item.size,
    type: item.type,
  };
}

// 后台上传队列：
// options.upload(blob, {signal, onProgress}) -> Promise<string | {url}>
// options.prepare(file, {config}) -> Promise<Blob | {blob}>（可选，默认原样上传）
// options.send({id, url, text}) -> boolean（WS 是否发送成功；同步返回；发送成功即标记 sent 永不重发）
export function createUploadQueue(options = {}) {
  const config = normalizeUploadConfig(options.config);
  const maxConcurrent = normalizeUploadConfig({
    ...config,
    maxConcurrent: options.maxConcurrent != null ? options.maxConcurrent : config.maxConcurrent,
  }).maxConcurrent;
  const upload = options.upload;
  if (typeof upload !== "function") throw new Error("createUploadQueue 需要 upload 函数");
  const prepare = typeof options.prepare === "function" ? options.prepare : async (file) => ({ blob: file });
  const send = typeof options.send === "function" ? options.send : () => true;

  let seq = 0;
  let items = [];
  let listeners = [];
  let destroyed = false;

  function emit() {
    if (destroyed) return;
    const list = getItems();
    for (const fn of listeners.slice()) {
      try { fn(list); } catch (_) {}
    }
  }

  function getItems() {
    return items.map(cloneItem);
  }

  function getItem(id) {
    const it = items.find((x) => x.id === id);
    return it ? cloneItem(it) : null;
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    listeners.push(fn);
    return () => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  function sendPending() {
    if (destroyed) return;
    for (const item of items) {
      if (item.canceled) continue;
      if (item.status === "sent") continue;
      if (item.status === "failed") continue;
      if (item.status === "waiting") {
        if (!item.url) continue;
        let ok = false;
        try {
          ok = send({ id: item.id, url: item.url, text: "![](" + item.url + ")" }) === true;
        } catch (_) {
          ok = false;
        }
        if (!ok) return; // 断线：保留 waiting，等重连 flush，顺序不越过前面的图片
        item.status = "sent";
        item.error = "";
        item.sentAt = Date.now();
        emit();
        continue;
      }
      // queued / uploading：前面的图片尚未确定结果，暂停发送以保证顺序。
      return;
    }
  }

  function pump() {
    if (destroyed) return;
    let active = 0;
    for (const it of items) if (it.status === "uploading") active += 1;
    for (const item of items) {
      if (active >= maxConcurrent) break;
      if (item.status === "queued" && !item.canceled) {
        active += 1;
        startUpload(item);
      }
    }
    sendPending();
  }

  async function startUpload(item) {
    item.status = "uploading";
    item.progress = null;
    item.error = "";
    item.attempts += 1;
    const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
    item._abort = controller;
    emit();
    try {
      let blob = item.blob;
      if (!blob) {
        const prepared = await prepare(item.file, { config });
        if (item.canceled || destroyed) return;
        blob = prepared && prepared.blob ? prepared.blob : prepared;
        if (!blob) throw new Error("图片处理失败");
        item.blob = blob;
        item.type = normalizeImageType(blob.type || (prepared && prepared.type) || item.type);
        item.size = Number(blob.size) || item.size;
      }
      if (item.canceled || destroyed) return;
      const result = await upload(blob, {
        signal: controller ? controller.signal : undefined,
        onProgress: (fraction) => {
          if (item.canceled || destroyed || item.status !== "uploading") return;
          const n = Number(fraction);
          if (!Number.isFinite(n)) return;
          item.progress = Math.min(1, Math.max(0, n));
          emit();
        },
      });
      if (item.canceled || destroyed) return;
      const url = typeof result === "string" ? result : result && result.url;
      if (!url) throw new Error("上传成功但未返回图片地址");
      item.url = url;
      item.progress = 1;
      item.status = "waiting";
      item._abort = null;
      emit();
    } catch (err) {
      if (item.canceled || destroyed) return;
      item._abort = null;
      item.status = "failed";
      const msg = err && err.message ? String(err.message) : "图片上传失败";
      item.error = msg || "图片上传失败";
      emit();
    } finally {
      item._abort = null;
      if (!destroyed) pump();
    }
  }

  function enqueue(file, meta = {}) {
    if (destroyed) throw new Error("上传队列已销毁");
    if (!file) throw new Error("没有可上传的图片");
    const item = {
      id: "img-" + (++seq),
      file,
      name: (meta && meta.name) || file.name || "粘贴的图片",
      previewUrl: (meta && meta.previewUrl) || "",
      type: normalizeImageType(file.type),
      size: Number(file.size) || 0,
      status: "queued",
      progress: null,
      error: "",
      url: "",
      blob: null,
      attempts: 0,
      canceled: false,
      _abort: null,
    };
    items.push(item);
    emit();
    pump();
    return item.id;
  }

  function retry(id) {
    const item = items.find((x) => x.id === id);
    if (!item || item.canceled || destroyed) return false;
    if (item.status === "failed") {
      item.status = "queued";
      item.error = "";
      item.progress = null;
      emit();
      pump();
      return true;
    }
    if (item.status === "queued" || item.status === "waiting") {
      pump(); // waiting 且已重连时触发补发；不会重复发送 sent 项
      return true;
    }
    return false;
  }

  function remove(id) {
    const idx = items.findIndex((x) => x.id === id);
    if (idx < 0) return false;
    const item = items[idx];
    item.canceled = true;
    if (item._abort) {
      try { item._abort.abort(); } catch (_) {}
    }
    items.splice(idx, 1);
    emit();
    if (!destroyed) pump();
    return true;
  }

  function flush() {
    if (!destroyed) sendPending();
  }

  function cancelAll() {
    for (const item of items) {
      item.canceled = true;
      if (item._abort) {
        try { item._abort.abort(); } catch (_) {}
      }
    }
    items = [];
    emit();
  }

  function destroy() {
    if (destroyed) return;
    for (const item of items) {
      item.canceled = true;
      if (item._abort) {
        try { item._abort.abort(); } catch (_) {}
      }
    }
    items = [];
    destroyed = true;
    listeners = [];
  }

  return {
    config,
    enqueue,
    retry,
    remove,
    flush,
    cancelAll,
    destroy,
    getItems,
    getItem,
    subscribe,
  };
}
