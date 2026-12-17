// 屏幕共享：服务端只负责房间内的会话状态与 WebRTC 信令路由，绝不接触画面帧。
// 会话状态只放在 Durable Object 内存里：服务重启后自然清空，不写入房间历史或存储。

export const MAX_SCREEN_VIEWERS = 4;
export const SCREEN_WIRE_MAX_CHARS = 32 * 1024;
export const SCREEN_SDP_MAX_CHARS = 16 * 1024;
export const SCREEN_CANDIDATE_MAX_CHARS = 2048;
export const SCREEN_RATE_WINDOW_MS = 10_000;
export const SCREEN_RATE_MAX = 200;
export const SCREEN_PAUSE_REASON_MAX = 80;

// STUN 可在部署时通过 SCREEN_STUN_URLS 覆盖（逗号/空白分隔）；默认 Cloudflare STUN。
// v1 只接受 stun:/stuns:，不配置 TURN 中继。
export const DEFAULT_STUN_URLS = Object.freeze(["stun:stun.cloudflare.com:3478"]);
export const SCREEN_STUN_MAX_URLS = 6;
export const SCREEN_STUN_URL_MAX_CHARS = 256;

function normalizeStunUrl(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > SCREEN_STUN_URL_MAX_CHARS) return null;
  if (!/^stuns?:/i.test(s)) return null;
  if (/[\s"'`<>\\\u0000-\u001f\u007f]/.test(s)) return null;
  const rest = s.slice(s.indexOf(":") + 1);
  if (!rest || rest.startsWith("/")) return null;
  return s;
}

export function normalizeStunUrls(raw, fallback = DEFAULT_STUN_URLS) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\s,]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const url = normalizeStunUrl(item);
    if (!url) continue;
    const key = url.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
    if (out.length >= SCREEN_STUN_MAX_URLS) break;
  }
  if (out.length) return out;
  return [...fallback].filter((s) => typeof s === "string" && s).slice(0, SCREEN_STUN_MAX_URLS);
}

// 客户端 -> 服务端允许的屏幕消息类型。服务端主动下发的 screen_hello / screen_state /
// screen_viewer_joined / screen_viewer_left / screen_ended / screen_error 不接受客户端伪造。
export const SCREEN_CLIENT_TYPES = new Set([
  "screen_start",
  "screen_stop",
  "screen_watch",
  "screen_leave",
  "screen_status",
  "screen_offer",
  "screen_answer",
  "screen_ice",
]);

export function inactiveScreenState() {
  return {
    type: "screen_state",
    active: false,
    sessionId: null,
    host: null,
    viewers: [],
    viewerCount: 0,
    paused: false,
    pauseReason: null,
    startedAt: null,
  };
}

function normalizeSdp(expectedType, sdp) {
  if (!sdp || typeof sdp !== "object" || Array.isArray(sdp)) {
    return { ok: false, error: "SDP 格式非法" };
  }
  if (sdp.type !== expectedType) return { ok: false, error: "SDP 类型不匹配" };
  if (typeof sdp.sdp !== "string" || !sdp.sdp) return { ok: false, error: "SDP 为空" };
  if (sdp.sdp.length > SCREEN_SDP_MAX_CHARS) return { ok: false, error: "SDP 过大" };
  return { ok: true, value: { type: expectedType, sdp: sdp.sdp } };
}

function normalizeCandidate(candidate) {
  // 空/end-of-candidates（浏览器收集结束事件）：安全忽略，不作为错误返回给用户。
  if (candidate == null) return { ok: true, noop: true };
  if (typeof candidate === "string") {
    if (candidate.length > SCREEN_CANDIDATE_MAX_CHARS) {
      return { ok: false, error: "ICE candidate 非法" };
    }
    if (!candidate.trim()) return { ok: true, noop: true };
    return { ok: true, value: candidate };
  }
  if (typeof candidate !== "object" || Array.isArray(candidate)) {
    return { ok: false, error: "ICE candidate 非法" };
  }
  if (candidate.candidate == null) return { ok: true, noop: true };
  if (typeof candidate.candidate !== "string") {
    return { ok: false, error: "ICE candidate 非法" };
  }
  if (candidate.candidate.length > SCREEN_CANDIDATE_MAX_CHARS) {
    return { ok: false, error: "ICE candidate 过大" };
  }
  if (!candidate.candidate.trim()) return { ok: true, noop: true };
  const out = { candidate: candidate.candidate };
  if (candidate.sdpMid != null) {
    if (typeof candidate.sdpMid !== "string" || candidate.sdpMid.length > 128) {
      return { ok: false, error: "ICE candidate 非法" };
    }
    out.sdpMid = candidate.sdpMid;
  }
  if (candidate.sdpMLineIndex != null) {
    if (!Number.isInteger(candidate.sdpMLineIndex) || candidate.sdpMLineIndex < 0 || candidate.sdpMLineIndex > 1024) {
      return { ok: false, error: "ICE candidate 非法" };
    }
    out.sdpMLineIndex = candidate.sdpMLineIndex;
  }
  if (candidate.usernameFragment != null) {
    if (typeof candidate.usernameFragment !== "string" || candidate.usernameFragment.length > 256) {
      return { ok: false, error: "ICE candidate 非法" };
    }
    out.usernameFragment = candidate.usernameFragment;
  }
  return { ok: true, value: out };
}

export class ScreenShareSession {
  constructor({ now = () => Date.now(), newId = () => crypto.randomUUID() } = {}) {
    this.now = now;
    this.newId = newId;
    this.active = false;
    this.sessionId = null;
    this.hostPeerId = null;
    this.hostNick = null;
    this.viewers = new Map();
    this.startedAt = null;
    this.paused = false;
    this.pauseReason = null;
  }

  payload() {
    if (!this.active) return inactiveScreenState();
    return {
      type: "screen_state",
      active: true,
      sessionId: this.sessionId,
      host: { peerId: this.hostPeerId, nick: this.hostNick },
      viewers: [...this.viewers.values()].map((v) => ({ peerId: v.peerId, nick: v.nick })),
      viewerCount: this.viewers.size,
      paused: this.paused,
      pauseReason: this.pauseReason,
      startedAt: this.startedAt,
    };
  }

  start(peerId, nick) {
    if (!peerId) return { ok: false, error: "未加入房间" };
    if (this.active) return { ok: false, error: "已有成员正在共享屏幕" };
    this.active = true;
    this.sessionId = this.newId();
    this.hostPeerId = peerId;
    this.hostNick = nick || "访客";
    this.viewers = new Map();
    this.startedAt = this.now();
    this.paused = false;
    this.pauseReason = null;
    return { ok: true, state: this.payload() };
  }

  // Durable Object 进入休眠后内存字段会丢失，而 WebSocket 及其 attachment 保留。
  // 从共享者连接的 attachment 重建会话；只保留当前仍在线的 viewer。
  restore(hostPeerId, hostNick, saved, livePeerIds = null) {
    if (!hostPeerId || !saved || typeof saved !== "object") return false;
    if (typeof saved.sessionId !== "string" || !saved.sessionId) return false;
    this.active = true;
    this.sessionId = saved.sessionId.slice(0, 64);
    this.hostPeerId = hostPeerId;
    this.hostNick = hostNick || "访客";
    this.startedAt = Number.isFinite(saved.startedAt) ? saved.startedAt : this.now();
    this.paused = Boolean(saved.paused);
    this.pauseReason = this.paused && typeof saved.pauseReason === "string"
      ? saved.pauseReason.slice(0, SCREEN_PAUSE_REASON_MAX)
      : null;
    this.viewers = new Map();
    const list = Array.isArray(saved.viewers) ? saved.viewers : [];
    for (const v of list) {
      if (!v || typeof v.peerId !== "string" || !v.peerId) continue;
      if (v.peerId === hostPeerId) continue;
      if (livePeerIds && !livePeerIds.has(v.peerId)) continue;
      if (this.viewers.size >= MAX_SCREEN_VIEWERS) break;
      this.viewers.set(v.peerId, {
        peerId: v.peerId,
        nick: typeof v.nick === "string" && v.nick ? v.nick.slice(0, 32) : "访客",
      });
    }
    return true;
  }

  watch(peerId, nick, sessionId) {
    if (!peerId) return { ok: false, error: "未加入房间" };
    if (!this.active) return { ok: false, error: "当前没有屏幕共享" };
    if (sessionId && sessionId !== this.sessionId) return { ok: false, error: "该屏幕共享已结束" };
    if (peerId === this.hostPeerId) return { ok: false, error: "共享者不能观看自己的共享" };
    const old = this.viewers.get(peerId);
    if (old) return { ok: true, already: true, viewer: old, state: this.payload() };
    if (this.viewers.size >= MAX_SCREEN_VIEWERS) {
      return { ok: false, error: `观看人数已满（最多 ${MAX_SCREEN_VIEWERS} 人）` };
    }
    const viewer = { peerId, nick: nick || "访客" };
    this.viewers.set(peerId, viewer);
    return { ok: true, already: false, viewer, state: this.payload() };
  }

  leave(peerId, sessionId) {
    if (!peerId) return { ok: false, error: "未加入房间" };
    if (!this.active) return { ok: false, error: "当前没有屏幕共享" };
    if (sessionId && sessionId !== this.sessionId) return { ok: false, error: "该屏幕共享已结束" };
    const viewer = this.viewers.get(peerId);
    if (!viewer) return { ok: false, error: "你不在观看该共享" };
    this.viewers.delete(peerId);
    return { ok: true, viewer, state: this.payload() };
  }

  stop(peerId, sessionId) {
    if (!peerId) return { ok: false, error: "未加入房间" };
    if (!this.active) return { ok: false, error: "当前没有屏幕共享" };
    if (sessionId && sessionId !== this.sessionId) return { ok: false, error: "该屏幕共享已结束" };
    if (peerId !== this.hostPeerId) return { ok: false, error: "只有共享者可以停止共享" };
    return { ok: true, ended: this.end() };
  }

  setPaused(peerId, sessionId, paused, reason) {
    if (!peerId) return { ok: false, error: "未加入房间" };
    if (!this.active) return { ok: false, error: "当前没有屏幕共享" };
    if (sessionId !== this.sessionId) return { ok: false, error: "该屏幕共享已结束" };
    if (peerId !== this.hostPeerId) return { ok: false, error: "只有共享者可以暂停共享" };
    this.paused = Boolean(paused);
    this.pauseReason = this.paused
      ? (typeof reason === "string" && reason.trim() ? reason.trim().slice(0, SCREEN_PAUSE_REASON_MAX) : "已暂停发送")
      : null;
    return { ok: true, state: this.payload() };
  }

  // 只校验并构造发给指定 peer 的单条信令。调用方负责用 sendToPeer 点对点投递，
  // 绝不广播 SDP / ICE，也不接受任何画面帧。
  route(peerId, type, to, sessionId, payload = {}) {
    if (!peerId) return { ok: false, error: "未加入房间" };
    if (!this.active) return { ok: false, error: "当前没有屏幕共享" };
    if (sessionId !== this.sessionId) return { ok: false, error: "该屏幕共享已结束" };
    if (typeof to !== "string" || !to || to.length > 64) return { ok: false, error: "缺少目标成员" };

    const isHost = peerId === this.hostPeerId;
    const isViewer = this.viewers.has(peerId);
    if (!isHost && !isViewer) return { ok: false, error: "你不在该屏幕共享会话中" };

    if (type === "screen_offer") {
      if (!isHost) return { ok: false, error: "只有共享者可以发送 offer" };
      if (!this.viewers.has(to)) return { ok: false, error: "目标不在观看该共享" };
      const sdp = normalizeSdp("offer", payload.sdp);
      if (!sdp.ok) return sdp;
      return {
        ok: true,
        targetPeerId: to,
        message: { type: "screen_offer", sessionId: this.sessionId, from: peerId, sdp: sdp.value },
      };
    }

    if (type === "screen_answer") {
      if (!isViewer) return { ok: false, error: "只有观看者可以发送 answer" };
      if (to !== this.hostPeerId) return { ok: false, error: "answer 只能发送给共享者" };
      const sdp = normalizeSdp("answer", payload.sdp);
      if (!sdp.ok) return sdp;
      return {
        ok: true,
        targetPeerId: to,
        message: { type: "screen_answer", sessionId: this.sessionId, from: peerId, sdp: sdp.value },
      };
    }

    if (type === "screen_ice") {
      if (isHost) {
        if (!this.viewers.has(to)) return { ok: false, error: "目标不在观看该共享" };
      } else if (to !== this.hostPeerId) {
        return { ok: false, error: "ICE 只能发送给共享者" };
      }
      const candidate = normalizeCandidate(payload.candidate);
      if (!candidate.ok) return candidate;
      if (candidate.noop) return { ok: true, noop: true };
      return {
        ok: true,
        targetPeerId: to,
        message: { type: "screen_ice", sessionId: this.sessionId, from: peerId, candidate: candidate.value },
      };
    }

    return { ok: false, error: "未知屏幕共享信令" };
  }

  end() {
    const ended = {
      sessionId: this.sessionId,
      hostPeerId: this.hostPeerId,
      hostNick: this.hostNick,
      viewers: [...this.viewers.values()],
    };
    this.active = false;
    this.sessionId = null;
    this.hostPeerId = null;
    this.hostNick = null;
    this.viewers = new Map();
    this.startedAt = null;
    this.paused = false;
    this.pauseReason = null;
    return ended;
  }
}

export function screenStateMsg(session) {
  return JSON.stringify(session && session.active ? session.payload() : inactiveScreenState());
}
