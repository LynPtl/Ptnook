// 浏览器端屏幕共享的纯逻辑（不依赖 DOM / WebRTC），便于在 vitest 中单测。
// 页面通过动态 import("/screen.js") 加载；加载失败时屏幕共享禁用，聊天等不受影响。

// 清晰度预设：maxEdge 为最长边上限（保持宽高比、不放大），jpegQuality 为编码质量。
// 默认高清 1920×1080 / JPEG 0.75，明显优于旧版 1280×720 / 0.55；size 仅用于 UI 展示。
export const SCREEN_QUALITY_PRESETS = Object.freeze([
  Object.freeze({ id: "saver", label: "省流", size: "640×360", maxEdge: 640, jpegQuality: 0.4 }),
  Object.freeze({ id: "standard", label: "标准", size: "1280×720", maxEdge: 1280, jpegQuality: 0.65 }),
  Object.freeze({ id: "hd", label: "高清", size: "1920×1080", maxEdge: 1920, jpegQuality: 0.75 }),
  Object.freeze({ id: "ultra", label: "超清", size: "2560×1440", maxEdge: 2560, jpegQuality: 0.8 }),
]);
export const DEFAULT_SCREEN_QUALITY = "hd";

// 未知/非法 id 回退到默认高清，避免 localStorage 脏值导致异常。
export function getScreenQualityPreset(id) {
  for (const preset of SCREEN_QUALITY_PRESETS) {
    if (preset.id === id) return preset;
  }
  for (const preset of SCREEN_QUALITY_PRESETS) {
    if (preset.id === DEFAULT_SCREEN_QUALITY) return preset;
  }
  return SCREEN_QUALITY_PRESETS[0];
}

// 按源尺寸缩放到最长边上限内：保持宽高比、不放大；源尺寸缺失时退回上限尺寸。
export function computeScreenFrameSize(sourceWidth, sourceHeight, maxEdge) {
  const sw = Number.isFinite(sourceWidth) && sourceWidth > 0 ? sourceWidth : maxEdge;
  const sh = Number.isFinite(sourceHeight) && sourceHeight > 0 ? sourceHeight : Math.round((maxEdge * 9) / 16);
  const scale = Math.min(1, maxEdge / Math.max(sw, sh));
  return {
    width: Math.max(1, Math.round(sw * scale)),
    height: Math.max(1, Math.round(sh * scale)),
  };
}

// 把浏览器 onicecandidate 的 candidate 转为可发送的 JSON；空/end-of-candidates 返回 null。
// 部分浏览器在收集结束时会给出空字符串 candidate（"" 或 {candidate:""}），不能当作非法信令发给服务端。
export function serializeIceCandidate(candidate) {
  if (!candidate || typeof candidate !== "object") return null;
  if (typeof candidate.candidate !== "string" || !candidate.candidate.trim()) return null;
  let out = null;
  if (typeof candidate.toJSON === "function") {
    try { out = candidate.toJSON(); } catch (_) { out = null; }
  }
  if (!out || typeof out !== "object" || typeof out.candidate !== "string" || !out.candidate.trim()) {
    out = { candidate: candidate.candidate };
    if (candidate.sdpMid !== undefined) out.sdpMid = candidate.sdpMid;
    if (candidate.sdpMLineIndex !== undefined) out.sdpMLineIndex = candidate.sdpMLineIndex;
    if (candidate.usernameFragment !== undefined) out.usernameFragment = candidate.usernameFragment;
  }
  return out;
}

export const SCREEN_CONFIG = Object.freeze({
  maxEdge: 1920,
  maxWidth: 1920,
  maxHeight: 1080,
  jpegQuality: 0.75,
  fps: 1,
  chunkSize: 16 * 1024,
  headerBytes: 8,
  maxBufferedAmount: 256 * 1024,
  // 512 片 × 16KB = 8MB 上限；留出余量容纳 2560 长边 / JPEG 0.8 的复杂画面。
  maxFrameBytes: 6 * 1024 * 1024,
  maxChunks: 512,
  probeWidth: 64,
  qualityStorageKey: "ptnook:screen:quality",
  defaultQuality: DEFAULT_SCREEN_QUALITY,
  probeHeight: 36,
  blackPauseFrames: 3,
  stallPauseFrames: 12,
  connectTimeoutMs: 15000,
  // 默认仅作兜底；页面会通过服务端注入的 screenIceServers（SCREEN_STUN_URLS）覆盖。
  iceServers: [{ urls: "stun:stun.cloudflare.com:3478" }],
});

// 二进制帧分片头（8 字节，大端）：
//   offset 0: uint32 frameId
//   offset 4: uint16 chunkIndex
//   offset 6: uint16 chunkCount
//   offset 8: payload
export function chunkFrame(frameBytes, frameId, chunkSize = SCREEN_CONFIG.chunkSize) {
  const bytes = frameBytes instanceof Uint8Array ? frameBytes : new Uint8Array(frameBytes);
  if (!bytes.byteLength) throw new Error("空帧");
  if (!Number.isInteger(frameId) || frameId < 0 || frameId > 0xffffffff) throw new Error("frameId 非法");
  if (!Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize > 65535) throw new Error("chunkSize 非法");
  const chunkCount = Math.ceil(bytes.byteLength / chunkSize);
  if (chunkCount > 0xffff) throw new Error("帧过大");
  const out = [];
  for (let i = 0; i < chunkCount; i++) {
    const start = i * chunkSize;
    const payload = bytes.subarray(start, Math.min(start + chunkSize, bytes.byteLength));
    const buf = new ArrayBuffer(SCREEN_CONFIG.headerBytes + payload.byteLength);
    const view = new DataView(buf);
    view.setUint32(0, frameId);
    view.setUint16(4, i);
    view.setUint16(6, chunkCount);
    new Uint8Array(buf, SCREEN_CONFIG.headerBytes).set(payload);
    out.push(buf);
  }
  return out;
}

// 接收端重组：每收到一个更新的 frameId 就丢弃未完成的旧帧；只完整返回最新帧。
export class FrameReassembler {
  constructor({ maxFrameBytes = SCREEN_CONFIG.maxFrameBytes, maxChunks = SCREEN_CONFIG.maxChunks } = {}) {
    this.maxFrameBytes = maxFrameBytes;
    this.maxChunks = maxChunks;
    this.current = null;
    this.lastFrameId = null;
  }

  reset() {
    this.current = null;
    this.lastFrameId = null;
  }

  push(buffer) {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    if (bytes.byteLength <= SCREEN_CONFIG.headerBytes) return null;
    if (bytes.byteLength > SCREEN_CONFIG.headerBytes + 65535) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const frameId = view.getUint32(0);
    const chunkIndex = view.getUint16(4);
    const chunkCount = view.getUint16(6);
    if (chunkCount < 1 || chunkCount > this.maxChunks || chunkIndex >= chunkCount) return null;
    const payload = bytes.subarray(SCREEN_CONFIG.headerBytes);

    // 32 位序号回绕安全的“更旧”判断；旧帧（即使上一帧已重组完成）的迟到分片也直接丢弃。
    if (this.lastFrameId !== null && frameId !== this.lastFrameId && ((frameId - this.lastFrameId) | 0) < 0) {
      return null;
    }
    if (this.current && this.current.frameId !== frameId) this.current = null;
    if (!this.current) {
      // 同一 frameId 已完成过的重复分片不再开启新帧。
      if (this.lastFrameId === frameId) return null;
      this.current = { frameId, chunkCount, chunks: new Array(chunkCount), received: 0, bytes: 0 };
    }
    this.lastFrameId = frameId;
    const cur = this.current;
    if (cur.chunkCount !== chunkCount) return null;
    if (cur.chunks[chunkIndex]) return null;
    if (cur.bytes + payload.byteLength > this.maxFrameBytes) {
      this.current = null;
      return null;
    }
    cur.chunks[chunkIndex] = payload.slice();
    cur.bytes += payload.byteLength;
    cur.received += 1;
    if (cur.received !== cur.chunkCount) return null;

    const frame = new Uint8Array(cur.bytes);
    let offset = 0;
    for (let i = 0; i < cur.chunkCount; i++) {
      frame.set(cur.chunks[i], offset);
      offset += cur.chunks[i].byteLength;
    }
    this.current = null;
    return frame;
  }
}

// 对 64x36 的采样画布做轻量指纹与黑帧比例判断，避免整帧 getImageData/JPEG 编码。
export function probeFrame(rgba) {
  if (!rgba || rgba.length < 4) return { hash: 0, blackRatio: 1, black: true };
  let hash = 2166136261;
  let dark = 0;
  let total = 0;
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    const r = rgba[i];
    const g = rgba[i + 1];
    const b = rgba[i + 2];
    hash ^= r;
    hash = Math.imul(hash, 16777619);
    hash ^= g;
    hash = Math.imul(hash, 16777619);
    hash ^= b;
    hash = Math.imul(hash, 16777619);
    const lum = (r * 299 + g * 587 + b * 114) / 1000;
    if (lum < 16) dark += 1;
    total += 1;
  }
  const blackRatio = total ? dark / total : 1;
  return { hash: hash >>> 0, blackRatio, black: total > 0 && blackRatio >= 0.98 };
}
