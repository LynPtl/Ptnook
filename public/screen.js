// 浏览器端屏幕共享的纯逻辑（不依赖 DOM / WebRTC），便于在 vitest 中单测。
// 页面通过动态 import("/screen.js") 加载；加载失败时屏幕共享禁用，聊天等不受影响。

export const SCREEN_CONFIG = Object.freeze({
  maxWidth: 1280,
  maxHeight: 720,
  jpegQuality: 0.55,
  fps: 1,
  chunkSize: 16 * 1024,
  headerBytes: 8,
  maxBufferedAmount: 256 * 1024,
  maxFrameBytes: 2 * 1024 * 1024,
  maxChunks: 512,
  probeWidth: 64,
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
