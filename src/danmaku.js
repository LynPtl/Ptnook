// 弹幕（直播互动）：屏幕共享期间的一个独立聊天区。
// 与聊天室主体完全隔离——不进聊天历史、不广播给房间全体，只发给本场共享的参与者
// （共享者 + 观看者）；只保留最新 30 条，会话结束即清空。
// 与屏幕共享会话一样只放在 Durable Object 内存里（临时镜像在共享者 WebSocket attachment
// 以跨 hibernation 恢复），不写入 storage。

export const DANMAKU_MAX_ITEMS = 30;
export const DANMAKU_TEXT_MAX = 200;
export const DANMAKU_NICK_MAX = 32;
export const DANMAKU_PEER_ID_MAX = 64;
export const DANMAKU_WIRE_MAX_CHARS = 4 * 1024;
export const DANMAKU_RATE_WINDOW_MS = 10_000;
export const DANMAKU_RATE_MAX = 30;

// 客户端 -> 服务端只允许 danmaku_send；danmaku_msg / danmaku_history / danmaku_error
// 只由服务端下发，客户端伪造的一律拒绝。
export const DANMAKU_CLIENT_TYPES = new Set(["danmaku_send"]);

function clipText(s, max) {
  let out = s.slice(0, max);
  // 截断可能把一个代理对（emoji）切成两半，留下孤立的高位代理，去掉它避免乱码。
  if (/[\uD800-\uDBFF]$/.test(out)) out = out.slice(0, -1);
  return out;
}

export function sanitizeDanmakuText(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  return clipText(s, DANMAKU_TEXT_MAX);
}

function normalizeNick(raw) {
  const s = typeof raw === "string" ? raw.trim() : "";
  return s ? clipText(s, DANMAKU_NICK_MAX) : "访客";
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const text = sanitizeDanmakuText(raw.text);
  if (text === null) return null;
  const from = typeof raw.from === "string" ? raw.from.slice(0, DANMAKU_PEER_ID_MAX) : "";
  if (!from) return null;
  const ts = Number.isFinite(raw.ts) ? raw.ts : 0;
  return {
    from,
    nick: normalizeNick(raw.nick),
    role: raw.role === "host" ? "host" : "viewer",
    text,
    ts,
  };
}

export class DanmakuBoard {
  constructor({ max = DANMAKU_MAX_ITEMS } = {}) {
    this.max = Number.isInteger(max) && max > 0 ? max : DANMAKU_MAX_ITEMS;
    this.sessionId = null;
    this.items = [];
  }

  // 换场/散场：绑定到新的会话（null 表示当前没有弹幕板）并清空。
  reset(sessionId = null) {
    this.sessionId = typeof sessionId === "string" && sessionId ? sessionId.slice(0, DANMAKU_PEER_ID_MAX) : null;
    this.items = [];
    return this.sessionId;
  }

  // 追加一条并裁剪到最新 max 条；非法内容返回 null。
  post({ from, nick, role, text, ts }) {
    const item = normalizeItem({ from, nick, role, text, ts });
    if (!item) return null;
    this.items.push(item);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
    return item;
  }

  snapshot() {
    return this.items.map((it) => ({ ...it }));
  }

  // hibernation 后从共享者 attachment 恢复；数据不可信，逐条校验并裁剪。
  restore(sessionId, items) {
    if (typeof sessionId !== "string" || !sessionId) return false;
    const list = Array.isArray(items) ? items : [];
    const out = [];
    for (const raw of list) {
      const item = normalizeItem(raw);
      if (item) out.push(item);
    }
    this.sessionId = sessionId.slice(0, DANMAKU_PEER_ID_MAX);
    this.items = out.slice(-this.max);
    return true;
  }
}

// 只有本场共享的共享者与观看者可以收发弹幕；房间里的其他人不行。
export function danmakuParticipantRole(session, peerId) {
  if (!session || !session.active || typeof peerId !== "string" || !peerId) return null;
  if (session.hostPeerId === peerId) return "host";
  if (session.viewers && typeof session.viewers.has === "function" && session.viewers.has(peerId)) return "viewer";
  return null;
}

export function danmakuMsg(sessionId, item) {
  return JSON.stringify({
    type: "danmaku_msg",
    sessionId,
    from: item.from,
    nick: item.nick,
    role: item.role,
    text: item.text,
    ts: item.ts,
  });
}

export function danmakuHistoryMsg(sessionId, items) {
  const list = Array.isArray(items) ? items : [];
  return JSON.stringify({
    type: "danmaku_history",
    sessionId,
    items: list.map((it) => ({ from: it.from, nick: it.nick, role: it.role, text: it.text, ts: it.ts })),
  });
}

export function danmakuErrorMsg(text) {
  return JSON.stringify({ type: "danmaku_error", text });
}
