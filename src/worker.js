import { DurableObject } from "cloudflare:workers";
import { sanitizeNick, parseInbound, chatMsg, systemMsg, presenceMsg, historyMsg } from "./messages.js";
import { createImageClient, extractImageIds, isAllowedImageType } from "./images.js";
import { makeDeck, deal, sortCards, resolveBids, identifyPlay, beats, computeScores, enumerateLegalPlays, pickHint, chooseHint } from "./ddz.js";
import { makeDeck as makePokerDeck, derivePositions, validateAction, evaluateHand, compareHands, buildPots } from "./holdem.js";
import {
  ScreenShareSession,
  SCREEN_CLIENT_TYPES,
  SCREEN_WIRE_MAX_CHARS,
  SCREEN_RATE_WINDOW_MS,
  SCREEN_RATE_MAX,
  normalizeStunUrls,
  screenStateMsg,
} from "./screen.js";
import {
  DanmakuBoard,
  DANMAKU_CLIENT_TYPES,
  DANMAKU_WIRE_MAX_CHARS,
  DANMAKU_RATE_WINDOW_MS,
  DANMAKU_RATE_MAX,
  sanitizeDanmakuText,
  danmakuParticipantRole,
  danmakuMsg,
  danmakuHistoryMsg,
  danmakuErrorMsg,
} from "./danmaku.js";
// 注意：不再 import renderMd。前端经 /markdown.js 的 ES module import 引入，
// 服务端无需持有它（public/markdown.js 是唯一源）。

export class ChatRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ctx = ctx;
    // 图床客户端：配置全在环境变量里，未配置时 enabled=false，图片功能静默不可用。
    this.imageClient = createImageClient(env);
    // 屏幕共享会话只存内存，不落盘；服务重启即清空。
    this.screenShare = new ScreenShareSession();
    this.screenRates = new Map();
    // 弹幕板只属于当前这一场屏幕共享，同样只存内存；散场/空房即清空。
    this.danmaku = new DanmakuBoard();
    this.danmakuRates = new Map();
    // 从 hibernation 恢复：无需额外 sessions map，用 ctx.getWebSockets() 即可
  }

  async fetch(request) {
    const url = new URL(request.url);
    const nick = sanitizeNick(url.searchParams.get("nick"));
    // 休眠恢复：内存会话可能已丢，先从现有 WebSocket attachment 重建。
    this.ensureScreenSession();

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const peerId = crypto.randomUUID();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ nick, peerId });

    // 有人进来：取消待定的空房清除闹钟
    await this.ctx.storage.deleteAlarm();

    // 先给新连接单独推送历史，再广播加入
    const history = (await this.ctx.storage.get("history")) || [];
    server.send(historyMsg(history));
    // 屏幕共享用独立的 peerId 做点对点信令，避免同昵称多开时串线。
    try { server.send(JSON.stringify({ type: "screen_hello", peerId })); } catch {}
    if (this.screenShare.active) {
      try { server.send(screenStateMsg(this.screenShare)); } catch {}
    }

    // 若房间有可加入的等待牌局，后来者也需要看到招募条；在座玩家额外标记 resumed 并补手牌。
    const g = await this.getGame();
    if (g && (g.players.includes(nick) || g.phase === "waiting")) {
      const isPlayer = g.players.includes(nick);
      try { server.send(JSON.stringify({ ...this.publicState(g), resumed: isPlayer })); } catch {}
      if (isPlayer && g.hands && g.hands[nick]) {
        try { server.send(JSON.stringify({ type: "ddz_hand", cards: sortCards(g.hands[nick]) })); } catch {}
      }
    }

    const pk = await this.getPoker();
    const pokerSeat = pk ? this.pokerSeatOf(pk, nick) : -1;
    if (pk && (pokerSeat >= 0 || pk.phase === "waiting" || pk.phase === "settled")) {
      try { server.send(JSON.stringify({ ...this.pokerPublicState(pk), resumed: pokerSeat >= 0 })); } catch {}
      const si = pokerSeat;
      if (pk.seats[si] && pk.seats[si].holeCards && pk.seats[si].holeCards.length) {
        try { server.send(JSON.stringify({ type: "poker_hole", cards: pk.seats[si].holeCards.slice() })); } catch {}
      }
    }

    const ts = Date.now();
    this.broadcast(systemMsg(`${nick} 加入了房间`, ts));
    this.broadcast(presenceMsg(this.ctx.getWebSockets().length));

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;
    // 聊天文本上限 2000 字（约 8KB UTF-8），屏幕信令上限 32K 字符；超过直接拒绝，避免大 body 解析。
    if (message.length > 64 * 1024) {
      const att = ws.deserializeAttachment() || {};
      if (att.peerId) this.screenError(ws, "消息过大");
      return;
    }
    let obj = null;
    try { obj = JSON.parse(message); } catch {}
    if (obj && typeof obj.type === "string" && obj.type.startsWith("screen_")) {
      await this.handleScreen(ws, message, obj);
      return;
    }
    if (obj && typeof obj.type === "string" && obj.type.startsWith("danmaku_")) {
      await this.handleDanmaku(ws, message, obj);
      return;
    }
    if (obj && typeof obj.type === "string" && obj.type.startsWith("ddz_")) {
      await this.handleDdz(ws, obj);
      return;
    }
    if (obj && typeof obj.type === "string" && obj.type.startsWith("poker_")) {
      await this.handlePoker(ws, obj);
      return;
    }
    const parsed = parseInbound(message);
    if (!parsed) return;
    const att = ws.deserializeAttachment() || {};
    const nick = att.nick || "访客";
    const ts = Date.now();
    this.broadcast(chatMsg(nick, parsed.text, ts));
    await this.appendHistory({ nick, text: parsed.text, ts });
  }

  async webSocketClose(ws, code, reason, wasClean) {
    const att = ws.deserializeAttachment() || {};
    const nick = att.nick || "访客";
    this.endScreenForDisconnect(att.peerId, att);
    if (att.peerId) {
      this.screenRates.delete(att.peerId);
      this.danmakuRates.delete(att.peerId);
    }
    try {
      ws.close(code, reason);
    } catch {}
    const ts = Date.now();
    const remaining = this.ctx.getWebSockets().filter((s) => s !== ws).length;
    this.broadcast(systemMsg(`${nick} 离开了房间`, ts));
    this.broadcast(presenceMsg(remaining));
    if (remaining === 0) {
      await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1000);
    }
  }

  async webSocketError(ws, error) {
    await this.webSocketClose(ws, 1006, "error", false);
  }

  async alarm() {
    // 有人已经回来（重连），保留一切，等下一次空闲。
    if (this.ctx.getWebSockets().length !== 0) return;
    this.screenShare = new ScreenShareSession();
    this.screenRates.clear();
    this.danmaku.reset(null);
    this.danmakuRates.clear();
    await this.purgeImages();
    await this.ctx.storage.delete("history");
    await this.ctx.storage.delete("ddz");
    await this.ctx.storage.delete("holdem");
  }

  // ===== 图片账本 =====
  // 一图一键（img:<id>）：账本与 rate 分两把键，避免并发 read-modify-write 丢账。
  // 只记账，不存字节——DO 单 value 上限 128 KiB。

  async trackImage(id) {
    if (typeof id !== "string" || !id) return { ok: false, reason: "bad" };
    const now = Date.now();
    const rate = (await this.ctx.storage.get("imgRate")) || { start: now, n: 0 };
    if (now - rate.start > 60 * 1000) {
      rate.start = now;
      rate.n = 0;
    }
    if (rate.n >= 20) return { ok: false, reason: "rate" };
    const existing = await this.ctx.storage.list({ prefix: "img:", limit: 201 });
    if (existing.size >= 200) return { ok: false, reason: "full" };
    rate.n += 1;
    await this.ctx.storage.put({ ["img:" + id]: now, imgRate: rate });
    // 兜底排闹钟：房间可能只被上传请求创建（WS 从未连上），
    // 那样就没有 webSocketClose 去排清理，图片会永远留着。
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1000);
    }
    return { ok: true };
  }

  // 消息被 50 条窗口淘汰时调用：只删本房间账本里登记过的 id，
  // 防止伪造 ![](/img/<别人的id>) 触发跨房间误删；
  // 仍被窗口内消息引用的 id 不删（K-Vault 去重会让同一 id 出现多次）。
  // 只有图床确认删掉（含 404）才销账，否则留着交给 alarm 重试。
  async pruneDroppedImages(items, keepItems) {
    const ids = new Set();
    for (const it of items || []) {
      for (const id of extractImageIds(it && it.text)) ids.add(id);
    }
    if (ids.size === 0) return;
    const stillUsed = new Set();
    for (const it of keepItems || []) {
      for (const id of extractImageIds(it && it.text)) stillUsed.add(id);
    }
    for (const id of ids) {
      if (stillUsed.has(id)) continue;
      const key = "img:" + id;
      if ((await this.ctx.storage.get(key)) === undefined) continue;
      let ok = false;
      try {
        ok = await this.imageClient.remove(id);
      } catch {}
      if (ok) await this.ctx.storage.delete(key);
    }
  }

  // 房间空闲兜底删除。一次 alarm 只处理一批：免费版每次调用只有 50 个子请求，
  // 200 张账本必须分轮删，否则后半截会被误判成"图床失败"而整批丢账。
  // 真失败（5xx/网络错）才计数，最多重试 2 轮后放弃。
  async purgeImages() {
    const keys = await this.ctx.storage.list({ prefix: "img:", limit: IMG_PURGE_BATCH + 1 });
    if (keys.size === 0) {
      await this.ctx.storage.delete("imgAttempts");
      return;
    }
    let failed = 0;
    for (const key of [...keys.keys()].slice(0, IMG_PURGE_BATCH)) {
      let ok = false;
      try {
        ok = await this.imageClient.remove(key.slice(4));
      } catch {}
      if (ok) await this.ctx.storage.delete(key);
      else failed += 1;
    }
    const left = await this.ctx.storage.list({ prefix: "img:", limit: 1 });
    if (left.size === 0) {
      await this.ctx.storage.delete("imgAttempts");
      // 成功即收尾：清掉上一轮失败时设置的 5 分钟重试闹钟。
      await this.ctx.storage.deleteAlarm();
      return;
    }
    if (failed === 0) {
      // 只是还有下一批，继续跑，不计失败。
      await this.ctx.storage.setAlarm(Date.now() + 60 * 1000);
      return;
    }
    const attempts = ((await this.ctx.storage.get("imgAttempts")) || 0) + 1;
    if (attempts > 2) {
      const rest = await this.ctx.storage.list({ prefix: "img:" });
      await this.ctx.storage.delete([...rest.keys(), "imgAttempts"]);
      return;
    }
    await this.ctx.storage.put("imgAttempts", attempts);
    await this.ctx.storage.setAlarm(Date.now() + 5 * 60 * 1000);
  }

  async appendHistory(item) {
    const history = (await this.ctx.storage.get("history")) || [];
    history.push(item);
    let dropped = [];
    if (history.length > 50) dropped = history.splice(0, history.length - 50);
    await this.ctx.storage.put("history", history);
    if (dropped.length) this.ctx.waitUntil(this.pruneDroppedImages(dropped, history));
  }

  broadcast(data) {
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.send(data);
      } catch {}
    }
  }

  // ===== 屏幕共享：仅状态机与 WebRTC 点对点信令 =====
  // 画面帧走 P2P DataChannel，不经过这里；服务端不接收、不转发、不存储任何 JPEG。
  allowScreenRate(peerId) {
    const now = Date.now();
    let r = this.screenRates.get(peerId);
    if (!r || now - r.start >= SCREEN_RATE_WINDOW_MS) {
      r = { start: now, n: 0 };
      this.screenRates.set(peerId, r);
    }
    if (r.n >= SCREEN_RATE_MAX) return false;
    r.n += 1;
    return true;
  }

  screenError(ws, text, scope) {
    const msg = { type: "screen_error", text };
    if (scope) msg.scope = scope;
    try { ws.send(JSON.stringify(msg)); } catch {}
  }

  wsByPeerId(peerId) {
    if (!peerId) return null;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() || {};
      if (att.peerId === peerId) return ws;
    }
    return null;
  }

  sendToPeer(peerId, obj) {
    const ws = this.wsByPeerId(peerId);
    if (!ws) return false;
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  screenAttachment(ws) {
    try { return ws.deserializeAttachment() || {}; } catch { return {}; }
  }

  // WebSocket attachment 随连接一起跨 hibernation 保留，但服务重启/断线后消失。
  // 会话元数据只备份在共享者连接的 attachment 里，不写入 storage、不落盘。
  syncHostScreenAttachment() {
    const s = this.screenShare;
    if (!s.active) return;
    const hostWs = this.wsByPeerId(s.hostPeerId);
    if (!hostWs) return;
    const att = this.screenAttachment(hostWs);
    att.screenSession = {
      sessionId: s.sessionId,
      startedAt: s.startedAt,
      paused: s.paused,
      pauseReason: s.pauseReason,
      viewers: [...s.viewers.values()].map((v) => ({ peerId: v.peerId, nick: v.nick })),
    };
    // 弹幕板跟着会话一起镜像，休眠醒来后仍能恢复最近的 30 条。
    att.danmaku = {
      sessionId: s.sessionId,
      items: this.danmaku.sessionId === s.sessionId ? this.danmaku.snapshot() : [],
    };
    try { hostWs.serializeAttachment(att); } catch {}
  }

  clearHostScreenAttachment(hostPeerId) {
    const hostWs = this.wsByPeerId(hostPeerId);
    if (!hostWs) return;
    const att = this.screenAttachment(hostWs);
    if (!att.screenSession && !att.danmaku) return;
    delete att.screenSession;
    delete att.danmaku;
    try { hostWs.serializeAttachment(att); } catch {}
  }

  ensureScreenSession(closingWs = null, closingAtt = null) {
    if (this.screenShare.active) return;
    const sockets = this.ctx.getWebSockets();
    const live = new Set();
    for (const ws of sockets) {
      const att = this.screenAttachment(ws);
      if (att.peerId) live.add(att.peerId);
    }
    const candidates = [];
    if (closingAtt && closingAtt.screenSession) candidates.push({ ws: closingWs, att: closingAtt });
    for (const ws of sockets) {
      const att = this.screenAttachment(ws);
      if (att.screenSession) candidates.push({ ws, att });
    }
    for (const { att } of candidates) {
      if (!att || !att.peerId || !att.screenSession) continue;
      const saved = att.screenSession;
      const savedViewers = Array.isArray(saved.viewers) ? saved.viewers : [];
      if (!this.screenShare.restore(att.peerId, att.nick, saved, live)) continue;
      this.danmaku.restore(saved.sessionId, att.danmaku && att.danmaku.items);
      // 休眠期间掉线的 viewer 从会话里剔除，通知共享者关闭对应 PeerConnection。
      const dropped = savedViewers.filter((v) => v && v.peerId && !this.screenShare.viewers.has(v.peerId));
      if (dropped.length) {
        for (const v of dropped) {
          this.sendToPeer(this.screenShare.hostPeerId, {
            type: "screen_viewer_left",
            sessionId: this.screenShare.sessionId,
            viewer: { peerId: v.peerId, nick: typeof v.nick === "string" ? v.nick : "访客" },
          });
        }
        this.syncHostScreenAttachment();
        this.broadcast(screenStateMsg(this.screenShare));
      }
      return;
    }
  }

  endScreenWithReason(ended, reason) {
    this.clearHostScreenAttachment(ended.hostPeerId);
    this.danmaku.reset(null);
    for (const viewer of ended.viewers) {
      this.sendToPeer(viewer.peerId, { type: "screen_ended", sessionId: ended.sessionId, reason });
    }
    this.broadcast(screenStateMsg(this.screenShare));
  }

  endScreenForDisconnect(peerId, closingAtt = null) {
    if (!peerId) return;
    this.ensureScreenSession(null, closingAtt);
    const s = this.screenShare;
    if (!s.active) return;
    if (s.hostPeerId === peerId) {
      const ended = s.end();
      this.endScreenWithReason(ended, "host_left");
      return;
    }
    if (s.viewers.has(peerId)) {
      const res = s.leave(peerId);
      if (!res.ok) return;
      this.syncHostScreenAttachment();
      this.sendToPeer(s.hostPeerId, {
        type: "screen_viewer_left",
        sessionId: res.state.sessionId,
        viewer: res.viewer,
      });
      this.broadcast(screenStateMsg(s));
    }
  }

  async handleScreen(ws, raw, obj) {
    const att = ws.deserializeAttachment() || {};
    const peerId = att.peerId;
    const nick = att.nick || "访客";
    if (!peerId) {
      this.screenError(ws, "未加入房间");
      return;
    }
    if (raw.length > SCREEN_WIRE_MAX_CHARS) {
      this.screenError(ws, "消息过大");
      return;
    }
    if (!this.allowScreenRate(peerId)) {
      this.screenError(ws, "操作过于频繁，请稍后再试");
      return;
    }
    if (!SCREEN_CLIENT_TYPES.has(obj.type)) {
      this.screenError(ws, "未知屏幕共享消息");
      return;
    }
    this.ensureScreenSession();
    const s = this.screenShare;

    if (obj.type === "screen_start") {
      const res = s.start(peerId, nick);
      if (!res.ok) { this.screenError(ws, res.error); return; }
      this.danmaku.reset(s.sessionId);
      this.syncHostScreenAttachment();
      this.broadcast(screenStateMsg(s));
      return;
    }

    if (obj.type === "screen_watch") {
      const res = s.watch(peerId, nick, obj.sessionId);
      if (!res.ok) { this.screenError(ws, res.error); return; }
      if (!res.already) {
        this.syncHostScreenAttachment();
        this.sendToPeer(s.hostPeerId, {
          type: "screen_viewer_joined",
          sessionId: s.sessionId,
          viewer: res.viewer,
        });
      }
      this.broadcast(screenStateMsg(s));
      // 新观看者入座后补发本场弹幕的最近 30 条（独立通道，不进聊天历史）。
      if (this.danmaku.sessionId !== s.sessionId) this.danmaku.reset(s.sessionId);
      try { ws.send(danmakuHistoryMsg(s.sessionId, this.danmaku.items)); } catch {}
      return;
    }

    if (obj.type === "screen_leave") {
      const res = s.leave(peerId, obj.sessionId);
      if (!res.ok) { this.screenError(ws, res.error); return; }
      this.syncHostScreenAttachment();
      this.sendToPeer(s.hostPeerId, {
        type: "screen_viewer_left",
        sessionId: res.state.sessionId,
        viewer: res.viewer,
      });
      this.broadcast(screenStateMsg(s));
      return;
    }

    if (obj.type === "screen_stop") {
      const res = s.stop(peerId, obj.sessionId);
      if (!res.ok) { this.screenError(ws, res.error); return; }
      this.endScreenWithReason(res.ended, "host_stop");
      return;
    }

    if (obj.type === "screen_status") {
      if (typeof obj.paused !== "boolean") {
        this.screenError(ws, "暂停状态非法");
        return;
      }
      const reason = typeof obj.reason === "string" ? obj.reason : "";
      const res = s.setPaused(peerId, obj.sessionId, obj.paused, reason);
      if (!res.ok) { this.screenError(ws, res.error); return; }
      this.syncHostScreenAttachment();
      this.broadcast(screenStateMsg(s));
      return;
    }

    // screen_offer / screen_answer / screen_ice：只点对点转发，绝不广播。
    const res = s.route(peerId, obj.type, obj.to, obj.sessionId, obj);
    if (!res.ok) { this.screenError(ws, res.error, "signaling"); return; }
    if (res.noop) return;
    if (!this.sendToPeer(res.targetPeerId, res.message)) {
      this.screenError(ws, "对方连接不可用", "signaling");
    }
  }

  // ===== 弹幕（直播互动）：独立通道，不进聊天历史，只发给本场共享的参与者 =====
  allowDanmakuRate(peerId) {
    const now = Date.now();
    let r = this.danmakuRates.get(peerId);
    if (!r || now - r.start >= DANMAKU_RATE_WINDOW_MS) {
      r = { start: now, n: 0 };
      this.danmakuRates.set(peerId, r);
    }
    if (r.n >= DANMAKU_RATE_MAX) return false;
    r.n += 1;
    return true;
  }

  danmakuError(ws, text) {
    try { ws.send(danmakuErrorMsg(text)); } catch {}
  }

  // 只发给共享者与本场观看者；房间里的其他人收不到弹幕。
  sendDanmakuToParticipants(session, payload) {
    const targets = [session.hostPeerId, ...session.viewers.keys()];
    for (const peerId of targets) {
      const ws = this.wsByPeerId(peerId);
      if (!ws) continue;
      try { ws.send(payload); } catch {}
    }
  }

  async handleDanmaku(ws, raw, obj) {
    const att = ws.deserializeAttachment() || {};
    const peerId = att.peerId;
    const nick = att.nick || "访客";
    if (!peerId) { this.danmakuError(ws, "未加入房间"); return; }
    if (raw.length > DANMAKU_WIRE_MAX_CHARS) { this.danmakuError(ws, "弹幕过长"); return; }
    if (!DANMAKU_CLIENT_TYPES.has(obj.type)) { this.danmakuError(ws, "未知弹幕消息"); return; }
    if (!this.allowDanmakuRate(peerId)) { this.danmakuError(ws, "弹幕发送太频繁，请稍后再试"); return; }
    this.ensureScreenSession();
    const s = this.screenShare;
    if (!s.active) { this.danmakuError(ws, "当前没有屏幕共享"); return; }
    if (obj.sessionId !== s.sessionId) { this.danmakuError(ws, "该屏幕共享已结束"); return; }
    const role = danmakuParticipantRole(s, peerId);
    if (!role) { this.danmakuError(ws, "只有共享者和观看者可以发送弹幕"); return; }
    const text = sanitizeDanmakuText(obj.text);
    if (text === null) { this.danmakuError(ws, "弹幕内容不能为空"); return; }
    if (this.danmaku.sessionId !== s.sessionId) this.danmaku.reset(s.sessionId);
    const item = this.danmaku.post({ from: peerId, nick, role, text, ts: Date.now() });
    if (!item) { this.danmakuError(ws, "弹幕内容不能为空"); return; }
    this.syncHostScreenAttachment();
    this.sendDanmakuToParticipants(s, danmakuMsg(s.sessionId, item));
  }

  cardText(c) { return c === "x" ? "小王" : c === "X" ? "大王" : c; }
  remainStr(g) {
    return "剩余 " + g.players.map((p) => {
      const tag = g.landlord ? (p === g.landlord ? "👑" : "🌾") : "";
      return `${tag}${p}(${(g.hands[p] || []).length})`;
    }).join(" ");
  }
  rankBoard(g) {
    const entries = g.players.map((p) => [p, g.scores[p] || 0]);
    if (!entries.some(([, v]) => v !== 0)) return null;
    entries.sort((x, y) => y[1] - x[1]);
    return entries.map(([p, v]) => `${p} ${v >= 0 ? "+" : ""}${v}`).join("，");
  }

  async getGame() { return (await this.ctx.storage.get("ddz")) || null; }
  async putGame(g) { await this.ctx.storage.put("ddz", g); }
  async clearGame() { await this.ctx.storage.delete("ddz"); }

  // ===== 德州扑克 =====
  async getPoker() { return (await this.ctx.storage.get("holdem")) || null; }
  async putPoker(g) { await this.ctx.storage.put("holdem", g); }
  async clearPoker() { await this.ctx.storage.delete("holdem"); }

  pokerErr(ws, text) { try { ws.send(JSON.stringify({ type: "poker_error", text })); } catch {} }

  pokerSeatOf(g, nick) {
    for (let i = 0; i < 3; i++) if (g.seats[i] && g.seats[i].nick === nick) return i;
    return -1;
  }

  shuffledPokerDeck() {
    const deck = makePokerDeck();
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32 * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
  }

  fmtBB(n) { return Number.isInteger(n) ? String(n) : Number(n.toFixed(1)).toString(); }

  pokerPot(g) { return g.seats.reduce((a, s) => a + (s ? s.totalBet : 0), 0); }

  pokerBoard(g) {
    const entries = g.seats.filter(Boolean).map((s) => [s.nick, s.stack - 50]);
    entries.sort((a, b) => b[1] - a[1]);
    return entries.map(([nick, delta]) => `${nick} ${delta >= 0 ? "+" : ""}${this.fmtBB(delta)}bb`).join("，");
  }

  pokerPos(g, i) {
    if (!g.positions) return "";
    if (i === g.positions.button) return "D";
    if (i === g.positions.sb) return "SB";
    if (i === g.positions.bb) return "BB";
    return "";
  }

  pokerPublicState(g) {
    const reveal = !!(g.lastResult && g.lastResult.reveal);
    const seats = g.seats.map((s, i) => s ? {
      seat: i, nick: s.nick, stack: s.stack, streetBet: s.streetBet,
      inHand: s.inHand, hasFolded: s.hasFolded, isAllIn: s.isAllIn,
      pos: this.pokerPos(g, i),
      hole: (reveal && s.inHand) ? s.holeCards : null,
    } : null);
    const pot = this.pokerPot(g);
    return {
      type: "poker_state", phase: g.phase, board: g.board || [], pot,
      seats, toAct: g.toAct, currentBet: g.currentBet, minRaise: g.minRaise,
      buttonSeat: g.buttonSeat, starter: g.starter, result: g.lastResult || null,
    };
  }

  async sendPokerState(g) {
    const payload = JSON.stringify(this.pokerPublicState(g));
    if (g.phase === "waiting") {
      this.broadcast(payload); // 招募阶段全房间可见【加入牌桌】
    } else {
      const seated = new Set(g.seats.filter(Boolean).map((s) => s.nick));
      for (const ws of this.ctx.getWebSockets()) {
        const att = ws.deserializeAttachment() || {};
        if (seated.has(att.nick)) { try { ws.send(payload); } catch {} }
      }
    }
  }

  clearNonPokerPlayers(g) {
    const seated = new Set(g.seats.filter(Boolean).map((s) => s.nick));
    const payload = JSON.stringify({ type: "poker_state", phase: "none" });
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() || {};
      if (!seated.has(att.nick)) { try { ws.send(payload); } catch {} }
    }
  }

  sendHole(g, seatIdx) {
    const s = g.seats[seatIdx];
    if (!s) return;
    const ws = this.wsByNick(s.nick);
    if (ws) { try { ws.send(JSON.stringify({ type: "poker_hole", cards: s.holeCards.slice() })); } catch {} }
  }

  nextActiveSeat(g, fromSeat, active) {
    for (let step = 1; step <= 3; step++) {
      const idx = ((fromSeat < 0 ? 0 : fromSeat) + step) % 3;
      if (active.includes(idx)) return idx;
    }
    return active[0];
  }

  postBlind(g, seatIdx, amt) {
    const s = g.seats[seatIdx];
    const put = Math.min(amt, s.stack);
    s.stack -= put;
    s.streetBet += put;
    s.totalBet += put;
    if (s.stack === 0) s.isAllIn = true;
  }

  startHand(g) {
    const SB = 0.5, BB = 1;
    const active = [0, 1, 2].filter((i) => g.seats[i] && g.seats[i].stack > 0);
    if (active.length < 2) return false;
    if (g.handCount > 0) g.buttonSeat = this.nextActiveSeat(g, g.buttonSeat, active);
    else if (!active.includes(g.buttonSeat)) g.buttonSeat = active[0];
    g.handCount = (g.handCount || 0) + 1;
    // 重置每手座位字段
    for (let i = 0; i < 3; i++) {
      const s = g.seats[i];
      if (!s) continue;
      s.inHand = active.includes(i);
      s.hasFolded = false;
      s.isAllIn = false;
      s.holeCards = [];
      s.streetBet = 0;
      s.totalBet = 0;
    }
    // 发底牌
    const deck = this.shuffledPokerDeck();
    let d = 0;
    for (let round = 0; round < 2; round++) {
      for (const i of active) g.seats[i].holeCards.push(deck[d++]);
    }
    g.deck = deck.slice(d);
    g.board = [];
    g.handSeats = active.slice();
    g.positions = derivePositions(active, g.buttonSeat);
    // 下盲
    this.postBlind(g, g.positions.sb, SB);
    this.postBlind(g, g.positions.bb, BB);
    g.currentBet = Math.max(...active.map((i) => g.seats[i].streetBet));
    g.minRaise = BB;
    g.phase = "preflop";
    g.needToAct = g.positions.preflopOrder.filter((i) => g.seats[i].inHand && !g.seats[i].isAllIn);
    g.toAct = g.needToAct.length ? g.needToAct[0] : null;
    g.lastResult = null;
    return true;
  }

  inHandSeats(g) { return [0, 1, 2].filter((i) => g.seats[i] && g.seats[i].inHand); }

  activeToActList(g, exceptSeat) {
    const out = [];
    for (let i = 0; i < 3; i++) {
      const s = g.seats[i];
      if (s && s.inHand && !s.isAllIn && i !== exceptSeat) out.push(i);
    }
    return out;
  }

  nextToAct(g, fromSeat) {
    for (let step = 1; step <= 3; step++) {
      const idx = (fromSeat + step) % 3;
      if (g.needToAct.includes(idx)) return idx;
    }
    return null;
  }

  async handlePokerAction(ws, msg, g, seatIdx) {
    const BB = 1;
    if (!["preflop", "flop", "turn", "river"].includes(g.phase)) { this.pokerErr(ws, "现在不能行动"); return; }
    if (seatIdx !== g.toAct) { this.pokerErr(ws, "还没轮到你"); return; }
    const s = g.seats[seatIdx];
    const ctx = { currentBet: g.currentBet, minRaise: g.minRaise, bigBlind: BB, streetBet: s.streetBet, stack: s.stack };
    const res = validateAction(ctx, msg.action, msg.amount);
    if (!res.ok) { this.pokerErr(ws, res.error); return; }

    let label;
    if (res.folded) {
      s.hasFolded = true;
      s.inHand = false;
      label = `${s.nick} 弃牌`;
    } else {
      s.stack -= res.added;
      s.streetBet = res.streetBetAfter;
      s.totalBet += res.added;
      if (res.allIn) s.isAllIn = true;
      if (msg.action === "check") label = `${s.nick} 过牌`;
      else if (msg.action === "call") label = `${s.nick} 跟注到 ${this.fmtBB(s.streetBet)}bb${res.allIn ? "（全下）" : ""}`;
      else if (msg.action === "bet") label = `${s.nick} 下注 ${this.fmtBB(s.streetBet)}bb${res.allIn ? "（全下）" : ""}`;
      else if (msg.action === "raise") label = `${s.nick} 加注到 ${this.fmtBB(s.streetBet)}bb${res.allIn ? "（全下）" : ""}`;
      else label = `${s.nick} 全下 ${this.fmtBB(s.streetBet)}bb`;
    }

    g.needToAct = g.needToAct.filter((x) => x !== seatIdx);
    if (res.raised) {
      const inc = res.streetBetAfter - g.currentBet;
      if (inc >= g.minRaise) g.minRaise = inc;
      g.currentBet = res.streetBetAfter;
      g.needToAct = this.activeToActList(g, seatIdx);
    }
    const inHand = this.inHandSeats(g);
    if (inHand.length === 1) {
      this.broadcast(systemMsg(`${label} ｜ 底池 ${this.fmtBB(this.pokerPot(g))}bb`, Date.now()));
      await this.finishHandFold(g, inHand[0]);
      return;
    }
    if (g.needToAct.length === 0) {
      this.broadcast(systemMsg(`${label} ｜ 底池 ${this.fmtBB(this.pokerPot(g))}bb ｜ 本轮下注结束`, Date.now()));
      await this.advanceStreet(g);
      return;
    }
    g.toAct = this.nextToAct(g, seatIdx);
    this.broadcast(systemMsg(`${label} ｜ 底池 ${this.fmtBB(this.pokerPot(g))}bb ｜ 当前下注 ${this.fmtBB(g.currentBet)}bb ｜ 轮到 ${g.seats[g.toAct].nick} 行动`, Date.now()));
    await this.putPoker(g);
    await this.sendPokerState(g);
  }

  async finishHandFold(g, winnerSeat) {
    const pot = g.seats.reduce((a, s) => a + (s ? s.totalBet : 0), 0);
    g.seats[winnerSeat].stack += pot;
    g.phase = "settled";
    g.toAct = null;
    g.needToAct = [];
    g.lastResult = { type: "fold", winners: [g.seats[winnerSeat].nick], pot, reveal: false };
    await this.putPoker(g);
    this.broadcast(systemMsg(`${g.seats[winnerSeat].nick} 赢得底池 ${this.fmtBB(pot)}bb（其余弃牌，不亮牌）`, Date.now()));
    await this.sendPokerState(g);
  }

  async advanceStreet(g) {
    const BB = 1;
    // 清本街下注
    for (const s of g.seats) if (s) s.streetBet = 0;
    g.currentBet = 0;
    g.minRaise = BB;
    const nextPhase = { preflop: "flop", flop: "turn", turn: "river", river: "showdown" }[g.phase];
    const dealN = nextPhase === "flop" ? 3 : (nextPhase === "turn" || nextPhase === "river") ? 1 : 0;
    for (let k = 0; k < dealN; k++) g.board.push(g.deck.shift());
    g.phase = nextPhase;
    if (g.phase === "showdown") { await this.showdown(g); return; }
    this.broadcast(systemMsg(`${g.phase} 发牌：公共牌 ${g.board.join(" ")} ｜ 底池 ${this.fmtBB(this.pokerPot(g))}bb`, Date.now()));
    const canAct = this.inHandSeats(g).filter((i) => !g.seats[i].isAllIn);
    if (canAct.length <= 1) {
      // all-in 摊直：继续发到河牌
      await this.putPoker(g);
      await this.sendPokerState(g);
      await this.advanceStreet(g);
      return;
    }
    const postflopOrder = this.orderFromButton(g, this.inHandSeats(g));
    g.needToAct = postflopOrder.filter((i) => g.seats[i].inHand && !g.seats[i].isAllIn);
    g.toAct = g.needToAct.length ? g.needToAct[0] : null;
    await this.putPoker(g);
    this.broadcast(systemMsg(`轮到 ${g.seats[g.toAct].nick} 行动`, Date.now()));
    await this.sendPokerState(g);
  }

  orderFromButton(g, seats) {
    const out = [];
    for (let step = 1; step <= 3; step++) {
      const idx = (g.buttonSeat + step) % 3;
      if (seats.includes(idx)) out.push(idx);
    }
    return out;
  }

  splitPot(g, amount, winners, winnings) {
    const units = Math.round(amount / 0.5); // 半 bb 为最小单位
    const base = Math.floor(units / winners.length);
    let rem = units - base * winners.length;
    const ordered = this.orderFromButton(g, winners); // 庄家左手第一个赢家优先拿零头
    for (const i of ordered) {
      let u = base;
      if (rem > 0) { u += 1; rem -= 1; }
      winnings[i] = (winnings[i] || 0) + u * 0.5;
    }
  }

  async showdown(g) {
    g.phase = "showdown";
    const contenders = this.inHandSeats(g);
    const evals = {};
    for (const i of contenders) evals[i] = evaluateHand(g.seats[i].holeCards.concat(g.board));
    const players = [0, 1, 2].filter((i) => g.seats[i]).map((i) => ({ seat: i, total: g.seats[i].totalBet, folded: !g.seats[i].inHand }));
    const pots = buildPots(players);
    const winnings = {};
    const potInfos = [];
    for (const pot of pots) {
      const elig = pot.eligible.filter((i) => contenders.includes(i));
      let best = [];
      for (const i of elig) {
        if (best.length === 0) best = [i];
        else {
          const c = compareHands(evals[i], evals[best[0]]);
          if (c > 0) best = [i];
          else if (c === 0) best.push(i);
        }
      }
      this.splitPot(g, pot.amount, best, winnings);
      potInfos.push({ amount: pot.amount, winners: best.map((i) => g.seats[i].nick) });
    }
    for (const key of Object.keys(winnings)) g.seats[key].stack += winnings[key];
    g.phase = "settled";
    g.toAct = null;
    g.needToAct = [];
    g.lastResult = {
      type: "showdown", reveal: true, pots: potInfos,
      hands: contenders.map((i) => ({ nick: g.seats[i].nick, hole: g.seats[i].holeCards.slice() })),
      board: g.board.slice(),
    };
    await this.putPoker(g);
    const summary = potInfos.map((p, k) => `${pots.length > 1 ? (k === 0 ? "主池" : "边池" + k) : "底池"} ${this.fmtBB(p.amount)}bb → ${p.winners.join("、")}`).join("；");
    const reveal = contenders.map((i) => `${g.seats[i].nick}: ${g.seats[i].holeCards.join(" ")}`).join("｜");
    this.broadcast(systemMsg(`摊牌 ｜ 公共牌 ${g.board.join(" ")} ｜ ${reveal} ｜ ${summary}`, Date.now()));
    await this.sendPokerState(g);
  }

  async handlePoker(ws, msg) {
    const BUYIN = 50;
    const att = ws.deserializeAttachment() || {};
    const nick = att.nick || "访客";
    let g = await this.getPoker();

    if (msg.type === "poker_start") {
      if (await this.getGame()) { this.pokerErr(ws, "本房间已有斗地主牌局，不能同时开德州"); return; }
      if (g) { this.pokerErr(ws, "已有德州牌局"); return; }
      g = {
        phase: "waiting", starter: nick, buttonSeat: 0, handCount: 0,
        seats: [
          { nick, stack: BUYIN, inHand: false, hasFolded: false, isAllIn: false, holeCards: [], streetBet: 0, totalBet: 0 },
          null, null,
        ],
        handSeats: [], positions: null, board: [], deck: [],
        currentBet: 0, minRaise: 1, toAct: null, needToAct: [], lastResult: null,
      };
      await this.putPoker(g);
      this.broadcast(systemMsg(`${nick} 发起了德州扑克，点【加入牌桌】上桌（2~3 人），到齐点【开始游戏】开局`, Date.now()));
      await this.sendPokerState(g);
      return;
    }
    if (!g) { this.pokerErr(ws, "当前没有德州牌局，输入 /poker 发起"); return; }

    if (msg.type === "poker_join") {
      if (g.phase !== "waiting" && g.phase !== "settled") { this.pokerErr(ws, "本手进行中，稍后再上桌"); return; }
      if (this.pokerSeatOf(g, nick) >= 0) { this.pokerErr(ws, "你已在牌桌上"); return; }
      const empty = [0, 1, 2].find((i) => !g.seats[i]);
      if (empty == null) { this.pokerErr(ws, "牌桌已满（3 人）"); return; }
      g.seats[empty] = { nick, stack: BUYIN, inHand: false, hasFolded: false, isAllIn: false, holeCards: [], streetBet: 0, totalBet: 0 };
      await this.putPoker(g);
      const cnt = g.seats.filter(Boolean).length;
      this.broadcast(systemMsg(`${nick} 加入了德州牌桌（${cnt}/3）${cnt >= 2 ? "，可点【开始游戏】开局" : ""}`, Date.now()));
      await this.sendPokerState(g);
      return;
    }

    if (msg.type === "poker_cancel") {
      if (g.phase !== "waiting") { this.pokerErr(ws, "牌局已开始，不能取消"); return; }
      await this.clearPoker();
      this.broadcast(systemMsg(`${nick} 取消了德州牌局`, Date.now()));
      this.broadcast(JSON.stringify({ type: "poker_state", phase: "none" }));
      return;
    }

    if (msg.type === "poker_next") {
      if (g.phase !== "waiting" && g.phase !== "settled") { this.pokerErr(ws, "本手还在进行"); return; }
      const active = [0, 1, 2].filter((i) => g.seats[i] && g.seats[i].stack > 0);
      if (active.length < 2) { this.pokerErr(ws, "有筹码的玩家不足 2 人，等待 buy-in"); return; }
      this.startHand(g);
      await this.putPoker(g);
      this.clearNonPokerPlayers(g);
      this.broadcast(systemMsg(`新一手开始：按钮 ${g.seats[g.positions.button].nick}，大盲 ${g.seats[g.positions.bb].nick}。轮到 ${g.seats[g.toAct].nick} 行动`, Date.now()));
      await this.sendPokerState(g);
      for (const i of g.handSeats) this.sendHole(g, i);
      return;
    }

    if (msg.type === "poker_action") {
      const i = this.pokerSeatOf(g, nick);
      if (i < 0) { this.pokerErr(ws, "你不在牌桌上"); return; }
      await this.handlePokerAction(ws, msg, g, i);
      return;
    }

    // Task 4/5：poker_buyin / poker_disband
    await this.handlePokerMisc(ws, msg, g, nick);
  }

  async handlePokerMisc(ws, msg, g, nick) {
    const BUYIN = 50;
    if (msg.type === "poker_buyin") {
      const i = this.pokerSeatOf(g, nick);
      if (i < 0) { this.pokerErr(ws, "你不在牌桌上"); return; }
      if (g.phase !== "waiting" && g.phase !== "settled") { this.pokerErr(ws, "只能在手间补充筹码"); return; }
      if (g.seats[i].stack > 0) { this.pokerErr(ws, "你还有筹码，无需 buy-in"); return; }
      g.seats[i].stack = BUYIN;
      await this.putPoker(g);
      this.broadcast(systemMsg(`${nick} 补充了 ${BUYIN}bb 筹码`, Date.now()));
      await this.sendPokerState(g);
      return;
    }
    // Task 5：poker_disband
    await this.handlePokerEnd(ws, msg, g, nick);
  }

  async handlePokerEnd(ws, msg, g, nick) {
    if (msg.type === "poker_disband") {
      if (this.pokerSeatOf(g, nick) < 0) { this.pokerErr(ws, "你不在牌桌上"); return; }
      const seatedNicks = g.seats.filter(Boolean).map((s) => s.nick);
      const board = this.pokerBoard(g);
      await this.clearPoker();
      this.broadcast(systemMsg(`${nick} 解散了德州牌桌`, Date.now()));
      if (board) this.broadcast(systemMsg(`本桌战绩 — ${board}。牌桌已解散。`, Date.now()));
      this.broadcast(JSON.stringify({ type: "poker_state", phase: "none" }));
      for (const p of seatedNicks) {
        const pw = this.wsByNick(p);
        if (pw) { try { pw.send(JSON.stringify({ type: "poker_state", phase: "none" })); } catch {} }
      }
      return;
    }
    this.pokerErr(ws, "未知操作");
  }


  wsByNick(nick) {
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() || {};
      if (att.nick === nick) return ws;
    }
    return null;
  }

  shuffledDeck() {
    const deck = makeDeck();
    for (let i = deck.length - 1; i > 0; i--) {
      const j = Math.floor(crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32 * (i + 1));
      [deck[i], deck[j]] = [deck[j], deck[i]];
    }
    return deck;
  }

  publicState(g) {
    const seats = g.players.map((nick) => ({
      nick,
      cardCount: g.hands[nick] ? g.hands[nick].length : 0,
      role: g.landlord ? (nick === g.landlord ? "landlord" : "farmer") : null,
      bid: g.bids[nick] == null ? null : g.bids[nick],
    }));
    return {
      type: "ddz_state",
      phase: g.phase,
      seats,
      landlord: g.landlord,
      bottom: g.phase === "playing" || g.phase === "settled" ? g.bottom : null,
      current: g.phase === "bidding" ? g.bidTurn : g.current,
      lastPlay: g.lastPlay,
      scores: g.scores,
      winnerSeat: g.winner,
    };
  }

  async sendDdzState(g) {
    const payload = JSON.stringify(this.publicState(g));
    if (g.phase === "waiting") {
      // 招募阶段：广播给房间所有人，未上桌的人才能看到并点【加入牌桌】
      this.broadcast(payload);
    } else {
      for (const nick of g.players) {
        const ws = this.wsByNick(nick);
        if (ws) { try { ws.send(payload); } catch {} }
      }
    }
  }
  // 开局后清掉房间里非玩家残留的招募 bar
  clearNonPlayers(g) {
    const payload = JSON.stringify({ type: "ddz_state", phase: "none" });
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() || {};
      if (!g.players.includes(att.nick)) { try { ws.send(payload); } catch {} }
    }
  }
  sendHand(g, nick) {
    const ws = this.wsByNick(nick);
    if (ws) {
      try { ws.send(JSON.stringify({ type: "ddz_hand", cards: sortCards(g.hands[nick] || []) })); } catch {}
    }
  }
  ddzErr(ws, text) { try { ws.send(JSON.stringify({ type: "ddz_error", text })); } catch {} }

  startBidding(g) {
    const deck = this.shuffledDeck();
    const { hands, bottom } = deal(deck);
    g.hands = {};
    g.players.forEach((nick, i) => { g.hands[nick] = hands[i]; });
    g.bottom = bottom;
    g.bids = {};
    const start = Number.isInteger(g.firstBidIndex) ? g.firstBidIndex : 0;
    g.bidOrder = g.players.slice(start).concat(g.players.slice(0, start));
    g.bidTurn = g.bidOrder[0];
    g.landlord = null;
    g.phase = "bidding";
  }

  async handleDdz(ws, msg) {
    const att = ws.deserializeAttachment() || {};
    const nick = att.nick || "访客";
    let g = await this.getGame();

    if (msg.type === "ddz_start") {
      if (await this.getPoker()) { this.ddzErr(ws, "本房间已有德州牌局，不能同时开斗地主"); return; }
      if (g) { this.ddzErr(ws, "已有牌局进行中"); return; }
      g = {
        phase: "waiting", players: [nick], starter: nick,
        hands: {}, bottom: [], bids: {}, bidOrder: [], bidTurn: null,
        landlord: null, current: null, lastPlay: null, passCount: 0,
        bombCount: 0, hasRocket: false, scores: {}, winner: null, firstBidIndex: 0,
      };
      await this.putGame(g);
      this.broadcast(systemMsg(`${nick} 发起了斗地主，点【加入牌桌】上桌（还差 2 人）`, Date.now()));
      await this.sendDdzState(g);
      return;
    }
    if (!g) { this.ddzErr(ws, "当前没有牌局，输入 /ddz 发起"); return; }

    if (msg.type === "ddz_join") {
      if (g.phase !== "waiting") { this.ddzErr(ws, "牌局已开始"); return; }
      if (g.players.includes(nick)) { this.ddzErr(ws, "你已在牌桌上"); return; }
      if (g.players.length >= 3) { this.ddzErr(ws, "牌桌已满"); return; }
      g.players.push(nick);
      this.broadcast(systemMsg(`${nick} 加入了牌桌（${g.players.length}/3）`, Date.now()));
      if (g.players.length === 3) {
        this.startBidding(g);
        await this.putGame(g);
        this.broadcast(systemMsg(`满 3 人，开始抢地主。${g.bidTurn} 先叫`, Date.now()));
        this.clearNonPlayers(g);
        await this.sendDdzState(g);
        for (const p of g.players) this.sendHand(g, p);
      } else {
        await this.putGame(g);
        await this.sendDdzState(g);
      }
      return;
    }

    if (msg.type === "ddz_cancel") {
      if (g.phase !== "waiting") { this.ddzErr(ws, "牌局已开始，不能取消"); return; }
      await this.clearGame();
      this.broadcast(systemMsg(`${nick} 取消了牌局`, Date.now()));
      // 广播重置：房间所有人的招募 bar 收起
      this.broadcast(JSON.stringify({ type: "ddz_state", phase: "none" }));
      return;
    }

    if (msg.type === "ddz_bid") {
      if (g.phase !== "bidding") { this.ddzErr(ws, "现在不是叫分阶段"); return; }
      if (nick !== g.bidTurn) { this.ddzErr(ws, "还没轮到你叫分"); return; }
      const v = [0, 1, 2, 3].includes(msg.value) ? msg.value : 0;
      const prevMax = Math.max(0, ...Object.values(g.bids));
      if (v !== 0 && v <= prevMax) { this.ddzErr(ws, "只能叫更高的分或不叫"); return; }
      g.bids[nick] = v;
      this.broadcast(systemMsg(`${nick} ${v === 0 ? "不叫" : "叫了 " + v + " 分"}`, Date.now()));
      // 叫 3 立即结束，或所有人叫过一轮
      const bidValues = g.bidOrder.map((p) => g.bids[p]);
      const allBid = g.bidOrder.every((p) => g.bids[p] != null);
      if (v === 3 || allBid) {
        const resolved = resolveBids(g.bidOrder.map((p) => (g.bids[p] == null ? 0 : g.bids[p])));
        if (!resolved) {
          this.broadcast(systemMsg("无人叫地主，重新发牌", Date.now()));
          this.startBidding(g);
          await this.putGame(g);
          await this.sendDdzState(g);
          for (const p of g.players) this.sendHand(g, p);
          return;
        }
        const landlord = g.bidOrder[resolved.landlordIndex];
        g.landlord = landlord;
        g.base = resolved.base;
        g.hands[landlord] = g.hands[landlord].concat(g.bottom);
        g.phase = "playing";
        g.current = landlord;
        g.lastPlay = null;
        g.passCount = 0;
        await this.putGame(g);
        this.broadcast(systemMsg(`${landlord} 当地主（底分 ${resolved.base}），底牌 ${g.bottom.map((c) => this.cardText(c)).join(" ")} ｜ 轮到 ${landlord} 出牌`, Date.now()));
        await this.sendDdzState(g);
        this.sendHand(g, landlord);
        return;
      }
      // 轮到下一个还没叫的人
      const i = g.bidOrder.indexOf(nick);
      g.bidTurn = g.bidOrder[(i + 1) % 3];
      this.broadcast(systemMsg(`轮到 ${g.bidTurn} 叫分`, Date.now()));
      await this.putGame(g);
      await this.sendDdzState(g);
      return;
    }

    // playing / settled 相关消息在 Task 6 处理
    await this.handleDdzPlay(ws, msg, g, nick);
  }

  async handleDdzPlay(ws, msg, g, nick) {
    if (msg.type === "ddz_hint") {
      if (g.phase !== "playing") { this.ddzErr(ws, "现在不能提示"); return; }
      if (nick !== g.current) { this.ddzErr(ws, "还没轮到你"); return; }
      const hand = g.hands[nick] || [];
      const last = g.lastPlay ? g.lastPlay.cards : null;
      const hint = chooseHint(hand, last);
      if (!hint) { this.ddzErr(ws, "没有能压过的牌，只能过"); return; }
      try { ws.send(JSON.stringify({ type: "ddz_hint", cards: sortCards(hint) })); } catch {}
      return;
    }

    if (msg.type === "ddz_pass") {
      if (g.phase !== "playing") { this.ddzErr(ws, "现在不能过"); return; }
      if (nick !== g.current) { this.ddzErr(ws, "还没轮到你"); return; }
      if (!g.lastPlay) { this.ddzErr(ws, "本轮到你先出，不能过"); return; }
      g.passCount += 1;
      if (g.passCount >= 2) {
        // 回到最后出牌者，自由出
        g.current = g.lastPlay.nick;
        g.lastPlay = null;
        g.passCount = 0;
      } else {
        g.current = this.nextSeat(g, nick);
      }
      this.broadcast(systemMsg(`${nick} 过 ｜ ${this.remainStr(g)} ｜ 轮到 ${g.current} 出牌`, Date.now()));
      await this.putGame(g);
      await this.sendDdzState(g);
      return;
    }

    if (msg.type === "ddz_play") {
      if (g.phase !== "playing") { this.ddzErr(ws, "现在不能出牌"); return; }
      if (nick !== g.current) { this.ddzErr(ws, "还没轮到你"); return; }
      const cards = Array.isArray(msg.cards) ? msg.cards : [];
      if (!this.handHasCards(g.hands[nick], cards)) { this.ddzErr(ws, "你没有这些牌"); return; }
      const info = identifyPlay(cards);
      if (!info) { this.ddzErr(ws, "不是合法牌型"); return; }
      const need = g.lastPlay ? g.lastPlay.cards : null;
      if (!beats(cards, need)) { this.ddzErr(ws, "压不过上一手"); return; }
      // 扣牌
      g.hands[nick] = this.removeCards(g.hands[nick], cards);
      if (info.type === "bomb") g.bombCount += 1;
      if (info.type === "rocket") g.hasRocket = true;
      g.lastPlay = { nick, cards: sortCards(cards), type: info.type };
      g.passCount = 0;
      const played = `${nick} 出 ${sortCards(cards).map((c) => this.cardText(c)).join(" ")} ｜ ${this.remainStr(g)}`;
      if (g.hands[nick].length === 0) {
        this.broadcast(systemMsg(played, Date.now()));
        await this.settle(g, nick);
        return;
      }
      g.current = this.nextSeat(g, nick);
      this.broadcast(systemMsg(`${played} ｜ 轮到 ${g.current} 出牌`, Date.now()));
      await this.putGame(g);
      await this.sendDdzState(g);
      this.sendHand(g, nick);
      return;
    }

    // Task 7: again / disband
    await this.handleDdzEnd(ws, msg, g, nick);
  }

  nextSeat(g, nick) {
    const i = g.players.indexOf(nick);
    return g.players[(i + 1) % 3];
  }
  handHasCards(hand, cards) {
    const pool = hand.slice();
    for (const c of cards) {
      const i = pool.indexOf(c);
      if (i < 0) return false;
      pool.splice(i, 1);
    }
    return true;
  }
  removeCards(hand, cards) {
    const pool = hand.slice();
    for (const c of cards) { const i = pool.indexOf(c); if (i >= 0) pool.splice(i, 1); }
    return pool;
  }

  async settle(g, winnerNick) {
    g.phase = "settled";
    g.winner = winnerNick;
    const landlordWon = winnerNick === g.landlord;
    const li = g.players.indexOf(g.landlord);
    const delta = computeScores(li, landlordWon, g.base, g.bombCount, g.hasRocket);
    for (let i = 0; i < 3; i++) {
      const p = g.players[i];
      g.scores[p] = (g.scores[p] || 0) + delta[i];
    }
    await this.putGame(g);
    const hands = g.players.map((p) => {
      const h = sortCards(g.hands[p] || []).map((c) => this.cardText(c)).join(" ");
      return `${p}：${h || "无"}`;
    }).join("；");
    const summary = g.players.map((p, i) => `${p} ${delta[i] >= 0 ? "+" : ""}${delta[i]}（累计 ${g.scores[p]}）`).join("，");
    this.broadcast(systemMsg(`本局结束，${landlordWon ? "地主" : "农民"}胜。剩余手牌 — ${hands}。${summary}`, Date.now()));
    await this.sendDdzState(g);
  }

  async handleDdzEnd(ws, msg, g, nick) {
    if (msg.type === "ddz_disband") {
      if (!g.players.includes(nick)) { this.ddzErr(ws, "你不在牌桌上"); return; }
      const board = this.rankBoard(g);
      await this.clearGame();
      this.broadcast(systemMsg(`${nick} ${g.phase === "settled" ? "散桌" : "退出，本局作废并散桌"}，累计分已清零`, Date.now()));
      if (board) this.broadcast(systemMsg(`本桌战绩 — ${board}。牌桌已解散。`, Date.now()));
      // 通知三家回到无牌局
      for (const p of (g.players || [])) {
        const pw = this.wsByNick(p);
        if (pw) { try { pw.send(JSON.stringify({ type: "ddz_state", phase: "none" })); } catch {} }
      }
      return;
    }
    if (msg.type === "ddz_again") {
      if (g.phase !== "settled") { this.ddzErr(ws, "本局还没结束"); return; }
      if (g.players.length !== 3) { this.ddzErr(ws, "有人离席，无法直接再来"); return; }
      const scores = g.scores; // 保留累计
      g.firstBidIndex = ((Number.isInteger(g.firstBidIndex) ? g.firstBidIndex : 0) + 1) % 3;
      this.startBidding(g);
      g.winner = null; g.lastPlay = null; g.current = null;
      g.bombCount = 0; g.hasRocket = false; g.scores = scores;
      await this.putGame(g);
      this.broadcast(systemMsg(`再来一局，${g.bidTurn} 先叫`, Date.now()));
      await this.sendDdzState(g);
      for (const p of g.players) this.sendHand(g, p);
      return;
    }
    this.ddzErr(ws, "未知操作");
  }
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/upload") {
      return handleUpload(request, url, env, ctx);
    }

    const imgMatch = url.pathname.match(/^\/img\/(.+)$/);
    if (imgMatch) {
      return handleImage(request, env, imgMatch[1]);
    }

    if (url.pathname === "/healthz") {
      return jsonResponse({ ok: true, images: Boolean(env.KVAULT_BASE && env.KVAULT_TOKEN) });
    }

    const match = url.pathname.match(/^\/room\/([^/]+)$/);

    if (match) {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }
      const roomName = decodeURIComponent(match[1]).slice(0, 32);
      const stub = env.CHAT_ROOM.getByName(roomName);
      return stub.fetch(request);
    }

    return new Response(renderPage(Boolean(env.KVAULT_BASE && env.KVAULT_TOKEN), normalizeStunUrls(env.SCREEN_STUN_URLS)), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  },
};

const MAX_UPLOAD_BYTES = 2 * 1024 * 1024;
// 免费版 Workers 每次调用上限 50 个子请求，留出余量给 trackImage/其它调用。
const IMG_PURGE_BATCH = 40;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

// 浏览器粘贴图片 -> 服务端转发到自建图床。Token 只在这里用到，绝不下发前端。
// 房间名同时是记账用的 DO 名字，必须与 /room/ 路由一样截断到 32。
async function handleUpload(request, url, env, ctx) {
  if (request.method !== "POST") return jsonResponse({ error: "只支持 POST" }, 405);

  const room = (url.searchParams.get("room") || "").trim().slice(0, 32);
  if (!room) return jsonResponse({ error: "缺少房间名" }, 400);

  // 只接受本站页面发起的上传：挡住任意站点把这里当免费图床。
  const origin = request.headers.get("Origin");
  if (!origin) return jsonResponse({ error: "禁止跨站上传" }, 403);
  let originHost = "";
  try {
    originHost = new URL(origin).host;
  } catch {}
  if (originHost !== url.host) return jsonResponse({ error: "禁止跨站上传" }, 403);

  const client = createImageClient(env);
  if (!client.enabled) return jsonResponse({ error: "图床未配置" }, 503);

  const type = (request.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
  if (!isAllowedImageType(type)) return jsonResponse({ error: "不支持的图片类型" }, 415);

  // 先看声明的长度再读 body：缺失/非法长度直接拒，避免按平台上限缓冲。
  const declared = Number(request.headers.get("Content-Length"));
  if (!Number.isFinite(declared) || declared <= 0) {
    return jsonResponse({ error: "缺少合法的 Content-Length" }, 411);
  }
  if (declared > MAX_UPLOAD_BYTES) return jsonResponse({ error: "图片不能超过 2 MB" }, 413);
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > MAX_UPLOAD_BYTES) return jsonResponse({ error: "图片不能超过 2 MB" }, 413);
  if (bytes.byteLength === 0) return jsonResponse({ error: "空文件" }, 400);

  let uploaded;
  try {
    uploaded = await client.upload(bytes, type);
  } catch (err) {
    return jsonResponse({ error: (err && err.message) || "图床上传失败" }, 502);
  }

  const tracked = await env.CHAT_ROOM.getByName(room).trackImage(uploaded.id);
  if (!tracked.ok) {
    // 记账失败就不要留下孤儿对象。
    ctx.waitUntil(client.remove(uploaded.id));
    return jsonResponse({ error: "上传太频繁或图片过多" }, 429);
  }
  return jsonResponse({ url: uploaded.url });
}

// 读取走本站代理：页面只跟自己的 origin 通信，图床地址不外露，
// 也能补上图床自己发的 no-store 之外我们想要的缓存策略。
async function handleImage(request, env, rawId) {
  if (request.method !== "GET") return jsonResponse({ error: "只支持 GET" }, 405);

  let id;
  try {
    id = decodeURIComponent(rawId);
  } catch {
    return new Response("not found", { status: 404 });
  }
  if (!id || id.length > 512) return new Response("not found", { status: 404 });

  const client = createImageClient(env);
  if (!client.enabled) return new Response("not found", { status: 404 });

  const upstream = await client.fetchFile(id);
  if (!upstream || !upstream.ok) return new Response("not found", { status: 404 });

  const type = upstream.headers.get("Content-Type") || "";
  // 与上传侧同一白名单：image/svg+xml 会在本站 origin 下执行脚本，必须挡掉。
  if (!isAllowedImageType(type)) return new Response("not found", { status: 404 });

  return new Response(upstream.body, {
    status: 200,
    headers: {
      "Content-Type": type,
      "Cache-Control": "public, max-age=1800",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function renderPage(imagesEnabled, stunUrls = ["stun:stun.cloudflare.com:3478"]) {
  const iceServersJson = JSON.stringify(stunUrls.map((urls) => ({ urls }))).replace(/</g, "\\u003c");
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>聊天室</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, system-ui, sans-serif; height: 100vh; display: flex; flex-direction: column; background: #f5f5f5; }
  #join { margin: auto; padding: 24px; background: #fff; border-radius: 12px; box-shadow: 0 2px 12px rgba(0,0,0,.1); display: flex; flex-direction: column; gap: 12px; width: 280px; }
  #join h1 { font-size: 18px; margin: 0 0 8px; }
  #join input, #composer textarea { padding: 10px; border: 1px solid #ccc; border-radius: 8px; font-size: 15px; }
  button { padding: 10px 16px; border: 0; border-radius: 8px; background: #2f6feb; color: #fff; font-size: 15px; cursor: pointer; }
  button:hover { background: #2559c9; }
  #chat { display: none; flex-direction: column; height: 100%; }
  header { padding: 12px 16px; background: #fff; border-bottom: 1px solid #eee; display: flex; justify-content: space-between; align-items: center; }
  header .room { font-weight: 600; }
  header .count { color: #888; font-size: 13px; }
  header .header-toggle { padding: 5px 9px; border: 1px solid #ddd; border-radius: 999px; background: #f7f7f7; color: #444; font-size: 12px; line-height: 1.2; }
  header .header-toggle:hover { background: #eee; }
  #messages { flex: 1; overflow-y: auto; padding: 12px 16px; }
  .msg { margin: 10px 0; word-break: break-word; }
  .msg .head { margin-bottom: 2px; }
  .msg .nick { font-weight: 600; margin-right: 6px; }
  .msg .time { color: #bbb; font-size: 12px; margin-right: 6px; }
  .msg .body { white-space: pre-wrap; }
  /* Markdown 渲染元素的样式。
     renderMd 输出的标签集合为 h1-h6/p/ul/ol/li/blockquote/pre/code/hr/strong/em/del/a，
     必须与之一一对应，否则渲染正确但视觉不可辨（例如中文删除线几乎看不出）。 */
  .msg .body > :first-child { margin-top: 0; }
  .msg .body > :last-child { margin-bottom: 0; }
  .msg .body h1, .msg .body h2, .msg .body h3,
  .msg .body h4, .msg .body h5, .msg .body h6 {
    margin: 8px 0 4px; line-height: 1.3; font-weight: 700;
  }
  .msg .body h1 { font-size: 20px; }
  .msg .body h2 { font-size: 18px; }
  .msg .body h3 { font-size: 16px; }
  .msg .body h4, .msg .body h5, .msg .body h6 { font-size: 15px; }
  .msg .body p { margin: 4px 0; }
  .msg .body ul, .msg .body ol { margin: 4px 0; padding-left: 22px; }
  .msg .body li { margin: 2px 0; }
  .msg .body blockquote {
    margin: 6px 0; padding: 2px 0 2px 10px;
    border-left: 3px solid #d0d0d0; color: #555;
  }
  .msg .body code {
    background: #e0e0e0; border-radius: 4px; padding: 1px 4px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 13px;
  }
  .msg .body pre {
    background: #e0e0e0; border: 1px solid #d0d0d0; border-radius: 6px;
    padding: 8px 10px; margin: 6px 0; overflow-x: auto; white-space: pre;
  }
  .msg .body pre code { background: none; padding: 0; font-size: 13px; }
  .msg .body img { max-width: 100%; max-height: 360px; border-radius: 8px; display: block; margin: 4px 0; }
  .msg .body del { text-decoration: line-through; color: #888; }
  .msg .body hr { border: 0; border-top: 1px solid #ddd; margin: 10px 0; }
  .msg .body a { color: #2f6feb; text-decoration: underline; word-break: break-all; }
  .sys { color: #999; font-size: 13px; text-align: center; margin: 8px 0; }
  .divider { color: #e0533d; font-size: 12px; text-align: center; margin: 12px 0; border-top: 1px solid #f0c9c2; padding-top: 6px; }
  #ddzbar { border-top: 1px solid #eee; background: #fff; padding: 8px 12px; display: none; }
  #ddzbar .btns { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 6px; }
  #ddzbar .btns button { padding: 6px 10px; font-size: 14px; }
  #ddzhand { display: flex; flex-wrap: wrap; gap: 4px; }
  #ddzhand .card { border: 1px solid #ccc; border-radius: 6px; padding: 4px 8px; font-size: 15px; cursor: pointer; user-select: none; background: #fafafa; }
  #ddzhand .card.sel { background: #2f6feb; color: #fff; border-color: #2f6feb; transform: translateY(-4px); }
  #pokertable { border-top: 1px solid #eee; background: #0f5132; color: #fff; padding: 8px 12px; display: none; }
  #pokertable .board { min-height: 26px; margin-bottom: 6px; font-size: 13px; }
  #pokertable .card { display: inline-block; background: #fff; color: #111; border-radius: 4px; padding: 2px 6px; margin-right: 4px; font-weight: 600; }
  #pokertable .card.red { color: #d11; }
  #pokertable .pot { font-size: 13px; margin-bottom: 6px; }
  #pokertable .seats { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
  #pokertable .seat { background: rgba(255,255,255,.12); border-radius: 6px; padding: 4px 8px; font-size: 13px; }
  #pokertable .seat.act { outline: 2px solid #ffd43b; }
  #pokertable .seat.fold { opacity: .45; }
  #pokertable .seat .tag { font-weight: 700; margin-left: 4px; }
  #pokerbtns { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  #pokerbtns button { padding: 6px 10px; font-size: 14px; }
  #pokerbtns input { width: 64px; padding: 4px 6px; border-radius: 6px; border: 1px solid #ccc; }
  #composer { display: flex; gap: 8px; padding: 12px 16px; background: #fff; border-top: 1px solid #eee; align-items: flex-end; }
  #composer textarea { flex: 1; resize: none; height: 40px; max-height: 120px; line-height: 20px; font-family: inherit; }
  #composer #imagePick { background: #f7f7f7; color: #444; border: 1px solid #ddd; padding: 8px 10px; font-size: 13px; }
  #composer #imagePick:hover { background: #eee; }
  #status { font-size: 12px; color: #c00; padding: 0 16px; }
  .pending-msg { opacity: .94; border: 1px dashed #d5d5d5; border-radius: 8px; padding: 8px 10px; background: #fafafa; }
  .pending-msg[data-status="failed"] { border-color: #e0a09a; background: #fff6f5; }
  .pending-msg .pending-preview { max-width: 100%; max-height: 240px; border-radius: 8px; display: block; margin: 4px 0; opacity: .85; }
  .pending-msg .pending-status { font-size: 12px; color: #555; }
  .pending-msg .pending-progress { height: 4px; background: #e2e2e2; border-radius: 2px; margin: 4px 0; overflow: hidden; }
  .pending-msg .pending-progress-fill { height: 100%; width: 0; background: #2f6feb; transition: width .12s linear; }
  .pending-msg .pending-progress-fill.indeterminate { width: 40%; animation: pending-indeterminate 1.2s ease-in-out infinite; }
  @keyframes pending-indeterminate { 0% { margin-left: -40%; } 100% { margin-left: 100%; } }
  .pending-msg .pending-error { color: #c00; font-size: 12px; margin-top: 2px; white-space: pre-wrap; }
  .pending-msg .pending-actions { display: flex; gap: 6px; margin-top: 4px; }
  .pending-msg .pending-actions button { padding: 4px 10px; font-size: 12px; }
  .pending-msg .pending-actions button.secondary { background: #888; }
  .pending-msg .pending-actions button.secondary:hover { background: #6f6f6f; }
  #screenbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 8px 16px; background: #eef4ff; border-bottom: 1px solid #dbe5f5; font-size: 13px; }
  #screenstatus { font-weight: 600; color: #234; }
  #screenhint { color: #a35a00; font-size: 12px; }
  #screenhint.err { color: #c00; }
  #screenbtns { display: flex; flex-wrap: wrap; gap: 6px; margin-left: auto; }
  #screenbar button { padding: 5px 9px; font-size: 12px; }
  #screenqualitywrap { display: inline-flex; align-items: center; gap: 4px; color: #234; }
  #screenquality { padding: 4px 6px; font-size: 12px; border: 1px solid #c8d4ea; border-radius: 6px; background: #fff; }
  #screenqualitynote { color: #7a869a; font-size: 11px; }
  #screenview { display: none; background: #111; color: #fff; padding: 8px 12px; border-bottom: 1px solid #333; }
  #screenview:fullscreen { display: flex !important; flex-direction: column; width: 100vw; height: 100vh; padding: 12px; background: #000; }
  #screenviewhead { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; font-size: 13px; margin-bottom: 6px; }
  #screenviewbtns { display: flex; flex-wrap: wrap; gap: 6px; }
  #screenviewhead button { padding: 4px 8px; font-size: 12px; background: #444; }
  #screenviewhead button:hover { background: #555; }
  #screenviewstatus { color: #ddd; }
  #screenviewstatus.err { color: #ff9b8f; }
  #screenviewstage { position: relative; display: flex; justify-content: center; align-items: center; background: #000; border: 1px solid #333; border-radius: 6px; width: min(100%, 1600px); height: min(75vh, 900px); min-width: 240px; min-height: 160px; max-width: 100%; max-height: 75vh; margin: 0 auto; overflow: hidden; resize: both; }
  #screenframe { display: none; width: 100%; height: 100%; max-width: 100%; max-height: 100%; object-fit: contain; image-rendering: auto; }
  #screenview:fullscreen #screenviewstage { flex: 1; width: 100%; height: auto; max-width: none; max-height: none; min-height: 0; resize: none; margin: 0; }
  #screenview:fullscreen #screenframe { width: 100%; height: 100%; max-width: none; max-height: none; }
  #screenviewhint { color: #aaa; font-size: 12px; margin-top: 4px; }
  #screenview:fullscreen #screenviewhint { display: none; }
  #screenfloatwin { display: none; position: fixed; right: 24px; top: 140px; width: 480px; height: 300px; min-width: 240px; min-height: 160px; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px); background: #111; color: #fff; border: 1px solid #555; border-radius: 10px; box-shadow: 0 8px 30px rgba(0,0,0,.45); z-index: 9999; overflow: hidden; resize: both; flex-direction: column; }
  #screenfloatwin.open { display: flex; }
  #screenfloathead { display: flex; align-items: center; gap: 6px; padding: 6px 8px; background: #222; cursor: move; user-select: none; font-size: 12px; flex: 0 0 auto; touch-action: none; }
  #screenfloatstatus { margin-right: auto; min-width: 0; flex: 0 1 auto; color: #ddd; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  #screenfloathead button { flex: 0 0 auto; padding: 4px 8px; font-size: 12px; background: #444; white-space: nowrap; }
  #screenfloathead button:hover { background: #555; }
  #screenfloatbody { position: relative; flex: 1; min-height: 0; background: #000; display: flex; align-items: center; justify-content: center; overflow: hidden; }
  #screenfloatimg { display: none; width: 100%; height: 100%; object-fit: contain; image-rendering: auto; }
</style>
</head>
<body>
  <div id="join">
    <h1>进入聊天室</h1>
    <input id="room" placeholder="房间名（即口令）" maxlength="32" autofocus>
    <input id="nick" placeholder="你的昵称" maxlength="32">
    <button id="enter">进入</button>
  </div>
  <div id="chat">
    <header>
      <span class="room" id="roomLabel"></span>
      <span class="count" id="countLabel"></span>
      <button id="ddzquit" style="display:none">退出牌局</button>
      <button id="soundBtn" class="header-toggle" title="点击切换提示音">提示音 开</button>
      <button id="pokerquit" style="display:none">散桌</button>
      <button id="leave">离开</button>
    </header>
    <div id="screenbar">
      <span id="screenstatus">屏幕共享：未开始</span>
      <span id="screenhint"></span>
      <span id="screenqualitywrap" title="清晰度越高，本机 CPU 与上传带宽占用越大">
        <label for="screenquality">清晰度：</label>
        <select id="screenquality" aria-label="屏幕共享清晰度"></select>
        <span id="screenqualitynote">（越高越耗 CPU / 带宽）</span>
      </span>
      <span id="screenbtns">
        <button id="screenstart" type="button">共享屏幕</button>
        <button id="screenwatch" type="button" style="display:none">观看</button>
        <button id="screenstop" type="button" style="display:none">停止共享</button>
        <button id="screenpause" type="button" style="display:none">暂停</button>
        <button id="screenresume" type="button" style="display:none">恢复</button>
        <button id="screenunwatch" type="button" style="display:none">停止观看</button>
        <button id="screendanmaku" type="button" style="display:none" title="打开/关闭弹幕聊天区">弹幕</button>
      </span>
    </div>
    <div id="screenview">
      <div id="screenviewhead">
        <span id="screenviewstatus">正在连接共享端…</span>
        <span id="screenviewbtns">
          <button id="screenfullscreen" type="button" title="全屏观看 / 退出全屏">全屏</button>
          <button id="screenfloat" type="button" title="在画中画或可拖拽悬浮窗中观看">悬浮窗</button>
          <button id="screenviewdanmaku" type="button" title="打开/关闭弹幕聊天区">弹幕</button>
          <button id="screenviewstop" type="button" title="停止观看并关闭画面">停止观看</button>
        </span>
      </div>
      <div id="screenviewstage">
        <img id="screenframe" alt="屏幕共享画面">
      </div>
      <div id="screenviewhint">拖动画面右下角可调整大小；全屏/悬浮窗可再次点击退出</div>
    </div>
    <div id="status"></div>
    <div id="messages"></div>
    <div id="ddzbar">
      <div class="btns" id="ddzbtns"></div>
      <div id="ddzhand"></div>
    </div>
    <div id="pokertable">
      <div class="board" id="pokerboard"></div>
      <div class="pot" id="pokerpot"></div>
      <div class="seats" id="pokerseats"></div>
      <div id="pokerbtns"></div>
    </div>
    <form id="composer">
      <input id="imageFile" type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" multiple style="display:none">
      <button id="imagePick" type="button" title="选择图片（也可以直接粘贴）" style="display:none">图片</button>
      <textarea id="text" placeholder="说点什么…（Enter 发送，Shift+Enter 换行）" maxlength="2000" rows="1"></textarea>
      <button type="submit">发送</button>
    </form>
  </div>
<script type="module">
// 最小 Markdown 渲染器以静态资源 /markdown.js 提供（public/markdown.js，单一源）。
// 早期版本用 renderMd.toString() 内联注入，导致函数体内不得出现任何嵌套函数
// （esbuild keepNames 会插入 __name(...)，在内联脚本中 ReferenceError），
// 块级解析无法实现；迁移到 [assets] + ES module 后该约束已解除。
//
// 必须是**动态** import 且包在 try 里，不能写静态 import：
// static import 一旦失败（asset 未上传、被拦截、路由改动），整个 module 体都不会
// 执行，而它是页面唯一的脚本 —— 登录框/WebSocket/UI 全部失效且用户看不到提示。
// 实测：asset 未命中时请求回落到 Worker 并返回 200 text/html，浏览器报 MIME 错误。
// 动态 import 失败时 renderMd 保持 null，addChat 退化为纯文本，聊天功能不受影响。
let renderMd = null;
// 图床未配置时整块粘贴上传逻辑不启用：粘贴走浏览器默认行为，不发任何请求。
var imagesEnabled = ${imagesEnabled ? "true" : "false"};
// 屏幕共享 ICE 配置由服务端按 SCREEN_STUN_URLS 注入；默认 Cloudflare STUN，可换成国内/自建 STUN。
var screenIceServers = ${iceServersJson};
try {
  ({ renderMd } = await import("/markdown.js"));
} catch (err) {
  console.error("markdown.js 加载失败，消息退化为纯文本显示", err);
}
let screenLib = null;
// 屏幕共享模块只承载纯逻辑（分片/重组/采样）。动态 import 失败时仅禁用共享，聊天不受影响。
try {
  screenLib = await import("/screen.js");
} catch (err) {
  console.error("screen.js 加载失败，屏幕共享不可用", err);
}
let danmakuLib = null;
// 弹幕模块只承载纯逻辑（面板几何与条数上限）。动态 import 失败时仅禁用弹幕，聊天与屏幕共享不受影响。
try {
  danmakuLib = await import("/danmaku.js");
} catch (err) {
  console.error("danmaku.js 加载失败，弹幕功能不可用", err);
}
let imageUploadLib = null;
// 图片预处理与后台上传队列。未配置图床时不加载；加载失败仅禁用图片上传，聊天不受影响。
if (imagesEnabled) {
  try {
    imageUploadLib = await import("/image-upload.js");
  } catch (err) {
    console.error("image-upload.js 加载失败，图片上传不可用", err);
  }
}
(function () {
  var room, nick, ws, reconnectDelay = 500, manualClose = false, reconnectTimer = null, pendingDivider = false, lastHintAt = 0;
  var $ = function (id) { return document.getElementById(id); };
  var SCREEN_QUALITY_FALLBACK = { id: "hd", label: "高清", size: "1920×1080", maxEdge: 1920, jpegQuality: 0.75 };
  function readQualityPreference() {
    try { return localStorage.getItem("ptnook:screen:quality") || ""; } catch (_) { return ""; }
  }
  function writeQualityPreference(id) {
    try { localStorage.setItem("ptnook:screen:quality", id); } catch (_) {}
  }
  function currentQualityPreset() {
    if (screenLib) return screenLib.getScreenQualityPreset(screenShare.quality);
    return SCREEN_QUALITY_FALLBACK;
  }
  var screenPeerId = null;
  var screenShare = {
    state: null, role: null, pendingWatch: null, shareStarting: false,
    error: "", localHint: "",
    stream: null, track: null, video: null,
    captureCanvas: null, captureCtx: null, probeCanvas: null, probeCtx: null,
    timer: null, capturing: false, frameId: 0, forceFrame: false,
    lastHash: null, unchanged: 0, black: 0,
    quality: readQualityPreference(),
    paused: false, pauseKind: null, pauseReason: null,
    peers: {},
    viewer: null,
    pipWindow: null, pipImg: null, pipStatus: null, pipStage: null, pipDanmakuBtn: null,
    floatWin: null, floatImg: null, floatStatus: null, floatDragCleanup: null, floatDanmakuBtn: null
  };
  // 弹幕（直播互动）状态。必须和 screenShare 放在一起：URL 参数自动进房时
  // applyJoinQuery -> joinRoom -> teardown -> cleanupScreenLocal 会先于弹幕区块执行。
  var danmaku = {
    open: false, sessionId: null, items: [], dirty: false, stick: true,
    hint: "", hintTimer: null, view: null, geom: {}, hostPip: null, hostFloat: null
  };
  function inactiveScreenState() {
    return { type: "screen_state", active: false, sessionId: null, host: null, viewers: [], viewerCount: 0, paused: false, pauseReason: null, startedAt: null };
  }

  // 与 src/messages.js 的 firstUnreadIndex 保持一致（浏览器内联脚本无法 import，故镜像一份）
  function firstUnreadIndex(items, lastReadTs) {
    if (!lastReadTs) return -1;
    for (var i = 0; i < items.length; i++) {
      if (items[i].ts > lastReadTs) return i;
    }
    return -1;
  }
  function lsKey() { return "ptnook:lastread:" + room; }
  function lsGet() {
    try { var v = localStorage.getItem(lsKey()); return v ? Number(v) : null; } catch (_) { return null; }
  }
  function lsSet(ts) {
    try { if (ts) localStorage.setItem(lsKey(), String(ts)); } catch (_) {}
  }
  function msgEls() {
    return Array.prototype.slice.call($("messages").querySelectorAll(".msg:not(.pending-msg)"));
  }
  function lastMsgTs() {
    var els = msgEls();
    if (!els.length) return null;
    return Number(els[els.length - 1].dataset.ts);
  }
  function markRead() {
    var ts = lastMsgTs();
    if (ts) lsSet(ts);
  }
  // 移除旧分隔线，按 lastReadTs 在第一条未读前插入新分隔线；返回是否插入
  function showDivider(lastReadTs) {
    var old = $("messages").querySelector(".divider");
    if (old) old.parentNode.removeChild(old);
    var els = msgEls();
    var items = els.map(function (el) { return { ts: Number(el.dataset.ts) }; });
    var idx = firstUnreadIndex(items, lastReadTs);
    if (idx < 0) return false;
    var div = document.createElement("div");
    div.className = "divider";
    div.textContent = "—— 以下是新消息 ——";
    els[idx].parentNode.insertBefore(div, els[idx]);
    div.scrollIntoView({ block: "center" });
    return true;
  }

  // 断开当前连接并清理，确保同一时刻只有一个活动连接
  function teardown() {
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    // 离开房间前主动告知服务器：共享者结束共享，观看者只退出观看，不影响共享端和其他观看者。
    var sid = currentScreenSessionId();
    if (ws && ws.readyState === 1 && sid) {
      if (screenShare.role === "host") sendScreen("screen_stop", { sessionId: sid });
      else if (screenShare.role === "viewer") sendScreen("screen_leave", { sessionId: sid });
    }
    cleanupScreenLocal();
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try { ws.close(); } catch (_) {}
      ws = null;
    }
  }

  function atBottom() {
    var box = $("messages");
    return box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
  }
  function scrollToBottom() {
    var box = $("messages");
    box.scrollTop = box.scrollHeight;
  }
  function clearChatMessages() {
    var box = $("messages");
    var old = box.querySelectorAll(".msg:not(.pending-msg), .sys, .divider");
    for (var i = 0; i < old.length; i++) {
      if (old[i].parentNode) old[i].parentNode.removeChild(old[i]);
    }
  }
  function appendMessageNode(el) {
    var box = $("messages");
    var pending = box.querySelector(".pending-msg");
    if (pending) box.insertBefore(el, pending);
    else box.appendChild(el);
  }
  function fmtTime(ts) {
    if (!ts) return "";
    var d = new Date(ts);
    var h = ("0" + d.getHours()).slice(-2);
    var m = ("0" + d.getMinutes()).slice(-2);
    return h + ":" + m;
  }

  var ROOM_MAX = 32;
  var NICK_MAX = 32;
  // 表单按钮与 URL 参数自动加入共用同一流程，保证连接、历史、分隔线、图片队列、屏幕共享行为一致。
  function joinRoom() {
    room = $("room").value.trim();
    nick = $("nick").value.trim();
    if (!room) { $("room").focus(); return false; }
    if (imageQueue) imageQueue.cancelAll();
    teardown();
    manualClose = false;
    pendingDivider = true;
    reconnectDelay = 500;
    $("join").style.display = "none";
    $("chat").style.display = "flex";
    $("roomLabel").textContent = "房间：" + room;
    connect();
    return true;
  }
  $("enter").onclick = function () { joinRoom(); };

  // 支持 /?room=<room>&nick=<nick>（URL 编码）。只做预填与校验；通过后走 joinRoom 自动进入。
  // 规则：room 必填且 room/nick 均不得超过输入框 maxlength(32)；nick 可省略（与手动加入一致，服务端默认“访客”）。
  // 任一参数超长或 room 为空时不自动加入，只保留预填后的正常加入表单。
  function applyJoinQuery() {
    var params;
    try { params = new URLSearchParams(location.search); } catch (_) { return; }
    var hasRoom = params.has("room");
    var hasNick = params.has("nick");
    if (!hasRoom && !hasNick) return;
    var qRoom = (params.get("room") || "").trim();
    var qNick = (params.get("nick") || "").trim();
    var roomInvalid = qRoom.length > ROOM_MAX;
    var nickInvalid = qNick.length > NICK_MAX;
    if (hasRoom) $("room").value = qRoom.slice(0, ROOM_MAX);
    if (hasNick) $("nick").value = qNick.slice(0, NICK_MAX);
    if (!qRoom || roomInvalid || nickInvalid) return;
    joinRoom();
  }
  applyJoinQuery();

  $("leave").onclick = function () {
    manualClose = true;
    markRead();
    teardown();
    if (imageQueue) imageQueue.cancelAll();
    $("chat").style.display = "none";
    $("join").style.display = "flex";
    $("messages").innerHTML = "";
  };

  $("soundBtn").onclick = toggleSound;

  $("ddzquit").onclick = function () { ddzSend("ddz_disband"); };
  $("pokerquit").onclick = function () { pokerSend("poker_disband"); };

  function connect() {
    // 建立新连接前，先清掉任何遗留的连接/重连定时器
    teardown();
    if (manualClose) return;
    var proto = location.protocol === "https:" ? "wss:" : "ws:";
    var url = proto + "//" + location.host + "/room/" + encodeURIComponent(room) + "?nick=" + encodeURIComponent(nick);
    ws = new WebSocket(url);
    ws.onopen = function () {
      reconnectDelay = 500;
      $("status").textContent = "";
      if (imageQueue) imageQueue.flush();
    };
    ws.onmessage = function (e) {
      var m;
      try { m = JSON.parse(e.data); } catch (_) { return; }
      if (m.type === "chat") {
        addChat(m.nick, m.text, m.ts);
        reconcileSentPending(m.nick, m.text);
        // 新消息响铃：非自己发的、且（不在前台或不在底部）
        if (m.nick !== nick && (document.hidden || !atBottom())) {
          playNotificationSound();
        }
      }
      else if (m.type === "system") addSystem(m.text);
      else if (m.type === "presence") $("countLabel").textContent = "在线 " + m.count + " 人";
      else if (m.type === "history") {
        clearChatMessages();
        (m.items || []).forEach(function (it) { addChat(it.nick, it.text, it.ts); reconcileSentPending(it.nick, it.text); });
        if (pendingDivider) {
          pendingDivider = false;
          if (!showDivider(lsGet())) scrollToBottom();
        } else {
          scrollToBottom();
        }
      }
      else if (m.type === "ddz_state") { if (m.resumed) addSystem(ddzResumeSummary(m)); renderDdz(m); }
      else if (m.type === "ddz_hand") { ddz.hand = m.cards || []; ddz.selected = {}; renderHand(); }
      else if (m.type === "ddz_hint") applyHint(m.cards || []);
      else if (m.type === "ddz_error") addSystem("⚠️ " + m.text);
      else if (m.type === "poker_state") { if (m.resumed) addSystem("【牌局恢复】德州扑克，阶段 " + m.phase); renderPoker(m); }
      else if (m.type === "poker_hole") { poker.hole = m.cards || []; renderPoker(poker.last); }
      else if (m.type === "poker_error") addSystem("♠ " + m.text);
      else if (m.type === "screen_hello") { screenPeerId = m.peerId || null; renderScreenUi(); }
      else if (m.type === "screen_state") onScreenState(m);
      else if (m.type === "screen_ended") onScreenEnded(m);
      else if (m.type === "screen_viewer_joined") onScreenViewerJoined(m);
      else if (m.type === "screen_viewer_left") onScreenViewerLeft(m);
      else if (m.type === "screen_offer") onScreenOffer(m);
      else if (m.type === "screen_answer") onScreenAnswer(m);
      else if (m.type === "screen_ice") onScreenIce(m);
      else if (m.type === "screen_error") onScreenError(m);
      else if (m.type === "danmaku_history") onDanmakuHistory(m);
      else if (m.type === "danmaku_msg") onDanmakuMsg(m);
      else if (m.type === "danmaku_error") onDanmakuError(m);
    };
    ws.onclose = function () {
      ws = null;
      cleanupScreenLocal();
      if (manualClose) return;
      $("status").textContent = "连接断开，重连中…";
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(connect, reconnectDelay);
      reconnectDelay = Math.min(reconnectDelay * 2, 8000);
    };
    ws.onerror = function () { try { ws.close(); } catch (_) {} };
  }

  // ===== 屏幕共享（浏览器端） =====
  function screenErrText(err) {
    if (!err) return "未知错误";
    return err.message ? String(err.message) : String(err);
  }
  function currentScreenSessionId() {
    return screenShare.state && screenShare.state.active ? screenShare.state.sessionId : null;
  }
  function sendScreen(type, extra) {
    if (!ws || ws.readyState !== 1) return false;
    var o = { type: type };
    if (extra) for (var k in extra) o[k] = extra[k];
    try { ws.send(JSON.stringify(o)); return true; } catch (_) { return false; }
  }
  function rtcConfig() {
    var servers = (typeof screenIceServers !== "undefined" && screenIceServers && screenIceServers.length)
      ? screenIceServers
      : (screenLib ? screenLib.SCREEN_CONFIG.iceServers : []);
    return { iceServers: servers };
  }
  function stopMediaStream(stream) {
    if (!stream) return;
    try { stream.getTracks().forEach(function (t) { try { t.stop(); } catch (_) {} }); } catch (_) {}
  }
  function viewerPlaybackStatusText() {
    var v = screenShare.viewer;
    if (!v) return "";
    if (v.error) return v.error;
    var st = screenShare.state;
    if (st && st.active && st.paused) {
      var r = st.pauseReason && st.pauseReason !== "已暂停发送" ? st.pauseReason : "";
      return r ? "已暂停：" + r : "已暂停";
    }
    if (v.hasFrame) return "观看中";
    return "连接中…";
  }
  function applyFrameToScreenImg(img) {
    if (!img) return;
    var v = screenShare.viewer;
    var url = v && v.lastUrl;
    if (!url) { img.style.display = "none"; return; }
    if (img.getAttribute("src") !== url) img.src = url;
    img.style.display = "block";
  }
  function updateScreenPlaybackUi() {
    applyFrameToScreenImg($("screenframe"));
    if (screenShare.pipImg) applyFrameToScreenImg(screenShare.pipImg);
    if (screenShare.floatImg) applyFrameToScreenImg(screenShare.floatImg);
    var floatBtn = $("screenfloat");
    if (floatBtn) floatBtn.textContent = (screenShare.pipWindow || screenShare.floatWin) ? "退出悬浮窗" : "悬浮窗";
    var fsBtn = $("screenfullscreen");
    var view = $("screenview");
    if (fsBtn) fsBtn.textContent = (view && document.fullscreenElement === view) ? "退出全屏" : "全屏";
    var status = viewerPlaybackStatusText();
    if (screenShare.pipStatus) screenShare.pipStatus.textContent = status || "观看中";
    if (screenShare.floatStatus) screenShare.floatStatus.textContent = status || "观看中";
  }
  function onScreenPipPageHide() {
    screenShare.pipWindow = null;
    screenShare.pipImg = null;
    screenShare.pipStatus = null;
    screenShare.pipStage = null;
    screenShare.pipDanmakuBtn = null;
    renderScreenUi();
  }
  function closeScreenPip() {
    var w = screenShare.pipWindow;
    screenShare.pipWindow = null;
    screenShare.pipImg = null;
    screenShare.pipStatus = null;
    screenShare.pipStage = null;
    screenShare.pipDanmakuBtn = null;
    if (w) {
      try { w.removeEventListener("pagehide", onScreenPipPageHide); } catch (_) {}
      try { w.close(); } catch (_) {}
    }
  }
  function closeCssFloat() {
    if (screenShare.floatDragCleanup) {
      try { screenShare.floatDragCleanup(); } catch (_) {}
      screenShare.floatDragCleanup = null;
    }
    var w = screenShare.floatWin;
    screenShare.floatWin = null;
    screenShare.floatImg = null;
    screenShare.floatStatus = null;
    screenShare.floatDanmakuBtn = null;
    if (w && w.parentNode) w.parentNode.removeChild(w);
  }
  function closeScreenPlaybackWindows() {
    closeScreenPip();
    closeCssFloat();
    var view = $("screenview");
    if (view && document.fullscreenElement === view && typeof document.exitFullscreen === "function") {
      try {
        var p = document.exitFullscreen();
        if (p && p.catch) p.catch(function () {});
      } catch (_) {}
    }
  }
  function clearFullscreenError() {
    if (screenShare.error && (screenShare.error.indexOf("无法进入全屏") === 0 || screenShare.error.indexOf("当前浏览器不支持全屏") === 0)) {
      screenShare.error = "";
    }
  }
  function requestScreenFullscreen() {
    var view = $("screenview");
    if (!view) return;
    if (document.fullscreenElement === view) {
      clearFullscreenError();
      if (typeof document.exitFullscreen === "function") {
        try {
          var p = document.exitFullscreen();
          if (p && p.catch) p.catch(function () {});
        } catch (_) {}
      }
      return;
    }
    clearFullscreenError();
    if (typeof view.requestFullscreen !== "function") {
      screenShare.error = "当前浏览器不支持全屏观看";
      renderScreenUi();
      return;
    }
    try {
      var req = view.requestFullscreen();
      Promise.resolve(req).then(function () {
        clearFullscreenError();
        closeScreenPip();
        closeCssFloat();
        renderScreenUi();
      }).catch(function (err) {
        screenShare.error = "无法进入全屏：" + screenErrText(err);
        renderScreenUi();
      });
    } catch (err) {
      screenShare.error = "无法进入全屏：" + screenErrText(err);
      renderScreenUi();
    }
  }
  function openCssFloat() {
    if (screenShare.floatWin || screenShare.role !== "viewer" || !screenShare.viewer) return;
    closeScreenPip();
    var w = document.createElement("div");
    w.id = "screenfloatwin";
    w.className = "open";
    var head = document.createElement("div");
    head.id = "screenfloathead";
    var st = document.createElement("span");
    st.id = "screenfloatstatus";
    st.textContent = "观看中";
    var fs = document.createElement("button");
    fs.type = "button"; fs.textContent = "全屏"; fs.title = "全屏观看";
    fs.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); requestScreenFullscreen(); };
    var back = document.createElement("button");
    back.type = "button"; back.textContent = "还原"; back.title = "回到页面内观看";
    back.onclick = function (ev) {
      if (ev && ev.stopPropagation) ev.stopPropagation();
      closeCssFloat();
      if (screenShare.localHint && screenShare.localHint.indexOf("画中画") !== -1) screenShare.localHint = "";
      renderScreenUi();
    };
    var close = document.createElement("button");
    close.type = "button"; close.textContent = "关闭"; close.title = "停止观看并关闭悬浮窗";
    close.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); stopWatching(); };
    var dm = document.createElement("button");
    dm.type = "button"; dm.textContent = "弹幕"; dm.title = "打开/关闭弹幕聊天区";
    dm.onclick = function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); setDanmakuOpen(!danmaku.open); };
    head.appendChild(st); head.appendChild(fs); head.appendChild(back); head.appendChild(dm); head.appendChild(close);
    var body = document.createElement("div");
    body.id = "screenfloatbody";
    var img = document.createElement("img");
    img.id = "screenfloatimg"; img.alt = "屏幕共享画面";
    body.appendChild(img);
    w.appendChild(head); w.appendChild(body);
    document.body.appendChild(w);
    screenShare.floatWin = w;
    screenShare.floatImg = img;
    screenShare.floatStatus = st;
    screenShare.floatDanmakuBtn = dm;
    var dragging = null;
    function onPointerDown(ev) {
      if (ev.button !== undefined && ev.button !== 0) return;
      if (ev.target && ev.target.tagName === "BUTTON") return;
      var rect = w.getBoundingClientRect();
      dragging = { dx: ev.clientX - rect.left, dy: ev.clientY - rect.top };
      try { head.setPointerCapture(ev.pointerId); } catch (_) {}
      if (ev.preventDefault) ev.preventDefault();
    }
    function onPointerMove(ev) {
      if (!dragging) return;
      var rect = w.getBoundingClientRect();
      var maxX = Math.max(0, window.innerWidth - rect.width);
      var maxY = Math.max(0, window.innerHeight - rect.height);
      var x = Math.min(maxX, Math.max(0, ev.clientX - dragging.dx));
      var y = Math.min(maxY, Math.max(0, ev.clientY - dragging.dy));
      w.style.left = x + "px"; w.style.top = y + "px";
      w.style.right = "auto"; w.style.bottom = "auto";
    }
    function onPointerUp(ev) {
      dragging = null;
      try { head.releasePointerCapture(ev.pointerId); } catch (_) {}
    }
    head.addEventListener("pointerdown", onPointerDown);
    head.addEventListener("pointermove", onPointerMove);
    head.addEventListener("pointerup", onPointerUp);
    head.addEventListener("pointercancel", onPointerUp);
    screenShare.floatDragCleanup = function () {
      head.removeEventListener("pointerdown", onPointerDown);
      head.removeEventListener("pointermove", onPointerMove);
      head.removeEventListener("pointerup", onPointerUp);
      head.removeEventListener("pointercancel", onPointerUp);
    };
    updateScreenPlaybackUi();
  }
  function openScreenDocumentPip() {
    if (!window.documentPictureInPicture || typeof window.documentPictureInPicture.requestWindow !== "function") return false;
    var request;
    try { request = window.documentPictureInPicture.requestWindow({ width: 480, height: 300 }); }
    catch (_) { return false; }
    Promise.resolve(request).then(function (pipWin) {
      if (screenShare.role !== "viewer" || !screenShare.viewer) { try { pipWin.close(); } catch (_) {} return; }
      closeScreenPip();
      closeCssFloat();
      var doc = pipWin.document;
      doc.title = "屏幕共享悬浮窗";
      var style = doc.createElement("style");
      style.textContent = "html,body{margin:0;height:100%;background:#000;color:#fff;font-family:-apple-system,system-ui,sans-serif;overflow:hidden}body{display:flex;flex-direction:column}.bar{display:flex;align-items:center;gap:6px;padding:6px 8px;background:#222;font-size:12px;flex:0 0 auto}.st{margin-right:auto;min-width:0;flex:0 1 auto;color:#ddd;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.bar button{flex:0 0 auto;border:0;border-radius:6px;padding:4px 8px;font-size:12px;background:#444;color:#fff;cursor:pointer;white-space:nowrap}.bar button:hover{background:#555}.bar button.dm-on{background:#2f6feb}.stage{position:relative;flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#000}img{width:100%;height:100%;object-fit:contain;display:none}";
      doc.head.appendChild(style);
      var bar = doc.createElement("div");
      bar.className = "bar";
      var st = doc.createElement("span");
      st.className = "st";
      st.textContent = "观看中";
      var dm = doc.createElement("button");
      dm.type = "button"; dm.textContent = "弹幕"; dm.title = "打开/关闭弹幕聊天区";
      dm.onclick = function () { setDanmakuOpen(!danmaku.open); };
      var back = doc.createElement("button");
      back.type = "button"; back.textContent = "退出悬浮";
      back.onclick = function () { closeScreenPip(); renderScreenUi(); };
      var stop = doc.createElement("button");
      stop.type = "button"; stop.textContent = "停止观看";
      stop.onclick = function () { stopWatching(); };
      bar.appendChild(st); bar.appendChild(dm); bar.appendChild(back); bar.appendChild(stop);
      doc.body.appendChild(bar);
      var stage = doc.createElement("div");
      stage.className = "stage";
      var img = doc.createElement("img");
      img.alt = "屏幕共享画面";
      stage.appendChild(img);
      doc.body.appendChild(stage);
      screenShare.pipWindow = pipWin;
      screenShare.pipImg = img;
      screenShare.pipStatus = st;
      screenShare.pipStage = stage;
      screenShare.pipDanmakuBtn = dm;
      pipWin.addEventListener("pagehide", onScreenPipPageHide);
      screenShare.localHint = "";
      updateScreenPlaybackUi();
      renderScreenUi();
    }).catch(function () {
      if (screenShare.role !== "viewer" || !screenShare.viewer) return;
      openCssFloat();
      screenShare.localHint = "无法打开画中画悬浮窗，已切换为页面内悬浮窗（可拖拽、可调整大小）";
      renderScreenUi();
    });
    return true;
  }
  function toggleScreenFloat() {
    if (screenShare.role !== "viewer" || !screenShare.viewer) return;
    if (screenShare.pipWindow) { closeScreenPip(); renderScreenUi(); return; }
    if (screenShare.floatWin) {
      closeCssFloat();
      if (screenShare.localHint && screenShare.localHint.indexOf("画中画") !== -1) screenShare.localHint = "";
      renderScreenUi();
      return;
    }
    screenShare.error = "";
    if (openScreenDocumentPip()) return;
    openCssFloat();
    screenShare.localHint = "当前浏览器不支持画中画悬浮窗，已打开可拖拽、可调整大小的页面内悬浮窗";
    renderScreenUi();
  }
  function renderScreenUi() {
    var st = screenShare.state;
    var active = !!(st && st.active);
    var host = active && st.host ? st.host : null;
    var iAmHost = !!(active && screenShare.role === "host" && host && host.peerId === screenPeerId);
    var iAmViewer = !!(active && screenShare.role === "viewer");
    var status = "屏幕共享：当前无人共享";
    if (active && host) {
      status = host.nick + " 正在共享屏幕 · " + (st.viewerCount || 0) + " 人观看";
      if (st.paused) status += " · 已暂停";
      if (iAmHost) {
        status = "你正在共享屏幕（" + host.nick + "） · " + (st.viewerCount || 0) + " 人观看" + (st.paused ? " · 已暂停" : "");
      }
    } else if (screenShare.shareStarting) {
      status = "正在请求屏幕…";
    }
    $("screenstatus").textContent = status;
    var hint = "";
    var hintErr = false;
    if (screenShare.error) { hint = screenShare.error; hintErr = true; }
    else if (screenShare.localHint) { hint = screenShare.localHint; }
    else if (active && st.paused && iAmHost) {
      var pr = st.pauseReason || "";
      hint = (!pr || pr === "已暂停发送") ? "已暂停发送" : pr + "，已暂停发送";
    }
    $("screenhint").textContent = hint;
    $("screenhint").className = hintErr ? "err" : "";
    $("screenstart").style.display = (!active && !screenShare.role && !screenShare.shareStarting) ? "" : "none";
    $("screenstart").disabled = !!screenShare.shareStarting;
    $("screenwatch").style.display = (active && !iAmHost && !iAmViewer && !screenShare.pendingWatch) ? "" : "none";
    $("screenstop").style.display = iAmHost ? "" : "none";
    $("screenpause").style.display = (iAmHost && !st.paused) ? "" : "none";
    $("screenresume").style.display = (iAmHost && st.paused) ? "" : "none";
    $("screenunwatch").style.display = iAmViewer ? "" : "none";
    var qualityWrap = $("screenqualitywrap");
    if (qualityWrap) {
      // 仅在共享者或尚未开始共享时显示；观看他人共享时隐藏。
      qualityWrap.style.display = (iAmHost || (!active && !iAmViewer)) ? "" : "none";
    }
    var qualitySelect = $("screenquality");
    if (qualitySelect) qualitySelect.value = currentQualityPreset().id;
    if (iAmViewer) {
      $("screenview").style.display = "block";
      var vs = "正在连接共享端…";
      var vErr = false;
      var v = screenShare.viewer;
      if (v && v.error) { vs = v.error; vErr = true; }
      else if (active && st.paused) {
        var vr = st.pauseReason && st.pauseReason !== "已暂停发送" ? st.pauseReason : "";
        vs = vr ? "共享已暂停：" + vr + "（保留最后一帧）" : "共享已暂停（保留最后一帧）";
      }
      else if (v && v.hasFrame) { vs = "已连接"; }
      else if (v && v.pc && v.pc.connectionState === "connected") { vs = "已连接，等待画面…"; }
      else if (screenShare.pendingWatch) { vs = "正在加入共享…"; }
      $("screenviewstatus").textContent = vs;
      $("screenviewstatus").className = vErr ? "err" : "";
    } else {
      $("screenview").style.display = "none";
      if (screenShare.pipWindow || screenShare.floatWin || document.fullscreenElement === $("screenview")) {
        closeScreenPlaybackWindows();
      }
    }
    updateScreenPlaybackUi();
    syncDanmakuUi();
  }
  function resetHostFrameState() {
    screenShare.frameId = 0;
    screenShare.lastHash = null;
    screenShare.unchanged = 0;
    screenShare.black = 0;
    screenShare.capturing = false;
    screenShare.forceFrame = false;
  }
  function closeHostPeer(peerId) {
    var p = screenShare.peers[peerId];
    if (!p) return;
    delete screenShare.peers[peerId];
    if (p.dc) {
      p.dc.onopen = p.dc.onclose = p.dc.onerror = p.dc.onmessage = null;
      try { p.dc.close(); } catch (_) {}
    }
    if (p.pc) {
      p.pc.onicecandidate = p.pc.onconnectionstatechange = p.pc.ondatachannel = null;
      try { p.pc.close(); } catch (_) {}
    }
    p.pendingCandidates = [];
  }
  function closeAllHostPeers() {
    Object.keys(screenShare.peers).forEach(function (pid) { closeHostPeer(pid); });
    screenShare.peers = {};
  }
  function cleanupHost() {
    if (screenShare.timer) { clearInterval(screenShare.timer); screenShare.timer = null; }
    closeAllHostPeers();
    if (screenShare.track) {
      screenShare.track.onended = screenShare.track.onmute = screenShare.track.onunmute = null;
      try { screenShare.track.stop(); } catch (_) {}
      screenShare.track = null;
    }
    if (screenShare.stream) {
      stopMediaStream(screenShare.stream);
      screenShare.stream = null;
    }
    if (screenShare.video) {
      try { screenShare.video.pause(); screenShare.video.srcObject = null; } catch (_) {}
      screenShare.video = null;
    }
    screenShare.captureCanvas = null;
    screenShare.captureCtx = null;
    screenShare.probeCanvas = null;
    screenShare.probeCtx = null;
    screenShare.capturing = false;
    screenShare.forceFrame = false;
    screenShare.lastHash = null;
    screenShare.unchanged = 0;
    screenShare.black = 0;
    screenShare.paused = false;
    screenShare.pauseKind = null;
    screenShare.pauseReason = null;
    screenShare.shareStarting = false;
  }
  function cleanupViewer() {
    closeScreenPlaybackWindows();
    var v = screenShare.viewer;
    if (!v) return;
    screenShare.viewer = null;
    v.frameSeq += 1;
    if (v.timeoutTimer) { clearTimeout(v.timeoutTimer); v.timeoutTimer = null; }
    if (v.reassembler) v.reassembler.reset();
    if (v.dc) {
      v.dc.onmessage = v.dc.onopen = v.dc.onclose = v.dc.onerror = null;
      try { v.dc.close(); } catch (_) {}
    }
    if (v.pc) {
      v.pc.ondatachannel = v.pc.onicecandidate = v.pc.onconnectionstatechange = null;
      try { v.pc.close(); } catch (_) {}
    }
    if (v.lastUrl) { try { URL.revokeObjectURL(v.lastUrl); } catch (_) {} v.lastUrl = null; }
    var img = $("screenframe");
    if (img) {
      img.onload = null;
      img.onerror = null;
      img.removeAttribute("src");
      img.style.display = "none";
    }
  }
  function cleanupScreenLocal() {
    cleanupHost();
    cleanupViewer();
    resetDanmaku();
    screenShare.role = null;
    screenShare.pendingWatch = null;
    screenShare.shareStarting = false;
    screenShare.state = inactiveScreenState();
    screenShare.error = "";
    screenShare.localHint = "";
    screenShare.paused = false;
    screenShare.pauseKind = null;
    screenShare.pauseReason = null;
    screenShare.pageClosing = false;
    screenPeerId = null;
    renderScreenUi();
  }
  function stopScreenOnPageClose() {
    if (screenShare.pageClosing) return;
    screenShare.pageClosing = true;
    var sid = currentScreenSessionId();
    if (sid && screenShare.role === "host") sendScreen("screen_stop", { sessionId: sid });
    else if (sid && screenShare.role === "viewer") sendScreen("screen_leave", { sessionId: sid });
    cleanupHost();
    cleanupViewer();
    screenShare.role = null;
    screenShare.pendingWatch = null;
  }
  function waitVideoReady(video) {
    return new Promise(function (resolve) {
      if (video.readyState >= 2) { resolve(); return; }
      var done = false;
      function fin() { if (done) return; done = true; resolve(); }
      video.addEventListener("loadeddata", fin, { once: true });
      video.addEventListener("canplay", fin, { once: true });
      setTimeout(fin, 2000);
    });
  }
  function startHostCaptureTimer() {
    clearInterval(screenShare.timer);
    var fps = screenLib ? screenLib.SCREEN_CONFIG.fps : 1;
    var interval = Math.max(200, Math.round(1000 / fps));
    screenShare.timer = setInterval(captureTick, interval);
  }
  function startScreenSharing() {
    if (screenShare.shareStarting || screenShare.role) return;
    if (!screenLib || !navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== "function" || typeof window.RTCPeerConnection !== "function") {
      screenShare.error = "当前页面不支持屏幕共享：请使用支持 WebRTC 的现代浏览器，并通过 HTTPS 或 localhost 访问";
      renderScreenUi();
      return;
    }
    if (!ws || ws.readyState !== 1 || !screenPeerId) {
      screenShare.error = "尚未连接到房间，无法开始共享";
      renderScreenUi();
      return;
    }
    var st = screenShare.state;
    if (st && st.active) {
      screenShare.error = "已有成员正在共享屏幕";
      renderScreenUi();
      return;
    }
    cleanupHost();
    cleanupViewer();
    screenShare.error = "";
    screenShare.localHint = "";
    screenShare.role = null;
    screenShare.shareStarting = true;
    renderScreenUi();
    navigator.mediaDevices.getDisplayMedia({ video: true }).then(function (stream) {
      if (!screenShare.shareStarting) { stopMediaStream(stream); return; }
      var track = stream.getVideoTracks()[0];
      if (!track) { stopMediaStream(stream); throw new Error("没有获取到屏幕视频轨道"); }
      screenShare.stream = stream;
      screenShare.track = track;
      var video = document.createElement("video");
      video.muted = true;
      video.playsInline = true;
      video.autoplay = true;
      video.srcObject = stream;
      screenShare.video = video;
      var cfg = screenLib.SCREEN_CONFIG;
      screenShare.captureCanvas = document.createElement("canvas");
      screenShare.captureCtx = screenShare.captureCanvas.getContext("2d");
      screenShare.probeCanvas = document.createElement("canvas");
      screenShare.probeCanvas.width = cfg.probeWidth;
      screenShare.probeCanvas.height = cfg.probeHeight;
      screenShare.probeCtx = screenShare.probeCanvas.getContext("2d");
      track.onended = function () {
        if (screenShare.role === "host" || screenShare.shareStarting) stopScreenSharing(true);
      };
      track.onmute = function () {
        if (screenShare.role === "host") setHostPaused(true, "源窗口可能已最小化", "source");
      };
      track.onunmute = function () {
        if (screenShare.role === "host" && screenShare.paused && screenShare.pauseKind === "source") {
          setHostPaused(false, null, null);
        }
      };
      var playPromise = null;
      try { playPromise = video.play(); } catch (_) {}
      return Promise.resolve(playPromise).catch(function () {}).then(function () { return waitVideoReady(video); });
    }).then(function () {
      if (!screenShare.shareStarting) return;
      resetHostFrameState();
      startHostCaptureTimer();
      if (!sendScreen("screen_start", {})) {
        screenShare.shareStarting = false;
        screenShare.error = "连接已断开，无法开始共享";
        cleanupHost();
        renderScreenUi();
      }
    }).catch(function (err) {
      if (!screenShare.shareStarting) return;
      var msg = err && err.name === "NotAllowedError" ? "已取消屏幕共享或未授予抓屏权限" : screenErrText(err);
      screenShare.shareStarting = false;
      screenShare.error = msg || "无法开始屏幕共享";
      cleanupHost();
      renderScreenUi();
    });
  }
  function setHostPaused(paused, reason, kind) {
    if (screenShare.role !== "host") return;
    paused = !!paused;
    var nextKind = paused ? (kind || "manual") : null;
    if (paused === screenShare.paused && screenShare.pauseKind === nextKind) return;
    // 用户手动暂停时，源窗口的 mute 事件不要覆盖成自动暂停（否则 unmute 会意外恢复发送）
    if (paused && screenShare.paused && screenShare.pauseKind === "manual" && nextKind === "source") return;
    screenShare.paused = paused;
    screenShare.pauseKind = nextKind;
    screenShare.pauseReason = paused ? (reason || (nextKind === "source" ? "源窗口可能已最小化" : "已暂停发送")) : null;
    if (screenShare.state && screenShare.state.active) {
      screenShare.state.paused = paused;
      screenShare.state.pauseReason = screenShare.pauseReason;
    }
    if (!paused) {
      screenShare.lastHash = null;
      screenShare.unchanged = 0;
      screenShare.black = 0;
      for (var pid in screenShare.peers) screenShare.peers[pid].needsFrame = true;
    }
    sendScreen("screen_status", { sessionId: currentScreenSessionId(), paused: paused, reason: screenShare.pauseReason || "" });
    renderScreenUi();
    if (!paused) captureTick();
  }
  function captureTick() {
    if (screenShare.role !== "host" || screenShare.paused || screenShare.capturing || !screenLib) return;
    var video = screenShare.video;
    var track = screenShare.track;
    if (!video || !track || !screenShare.probeCtx || !screenShare.captureCanvas || !screenShare.captureCtx) return;
    if (track.readyState !== "live") { stopScreenSharing(true); return; }
    if (track.muted) { setHostPaused(true, "源窗口可能已最小化", "source"); return; }
    if (video.readyState < 2) return;
    var anyOpen = false;
    var needsFrame = false;
    for (var pid in screenShare.peers) {
      var peer = screenShare.peers[pid];
      if (peer.dc && peer.dc.readyState === "open") {
        anyOpen = true;
        if (peer.needsFrame) needsFrame = true;
      }
    }
    if (!anyOpen) {
      screenShare.unchanged = 0;
      screenShare.black = 0;
      return;
    }
    var cfg = screenLib.SCREEN_CONFIG;
    try {
      screenShare.probeCtx.drawImage(video, 0, 0, cfg.probeWidth, cfg.probeHeight);
    } catch (_) { return; }
    var info;
    try {
      info = screenLib.probeFrame(screenShare.probeCtx.getImageData(0, 0, cfg.probeWidth, cfg.probeHeight).data);
    } catch (_) { return; }
    if (info.black) screenShare.black += 1; else screenShare.black = 0;
    if (screenShare.lastHash === info.hash) screenShare.unchanged += 1;
    else { screenShare.unchanged = 0; screenShare.lastHash = info.hash; }
    if (screenShare.black >= cfg.blackPauseFrames || screenShare.unchanged >= cfg.stallPauseFrames) {
      setHostPaused(true, "源窗口可能已最小化", "source");
      return;
    }
    if (screenShare.unchanged > 0 && !needsFrame && !screenShare.forceFrame) return;
    var quality = currentQualityPreset();
    var vw = video.videoWidth || 0;
    var vh = video.videoHeight || 0;
    var size = screenLib.computeScreenFrameSize(vw, vh, quality.maxEdge);
    var cw = size.width;
    var ch = size.height;
    if (screenShare.captureCanvas.width !== cw) screenShare.captureCanvas.width = cw;
    if (screenShare.captureCanvas.height !== ch) screenShare.captureCanvas.height = ch;
    // 尺寸变化会重置 canvas 上下文状态，因此每帧确保高质量平滑缩放。
    if (screenShare.captureCtx.imageSmoothingQuality !== "high") screenShare.captureCtx.imageSmoothingQuality = "high";
    try {
      screenShare.captureCtx.drawImage(video, 0, 0, cw, ch);
    } catch (_) { return; }
    screenShare.forceFrame = false;
    screenShare.capturing = true;
    var frameId = screenShare.frameId;
    screenShare.frameId = (screenShare.frameId + 1) >>> 0;
    screenShare.captureCanvas.toBlob(function (blob) {
      if (!blob) { screenShare.capturing = false; return; }
      blob.arrayBuffer().then(function (buf) {
        screenShare.capturing = false;
        if (screenShare.role !== "host" || screenShare.paused) return;
        var chunks;
        try { chunks = screenLib.chunkFrame(new Uint8Array(buf), frameId, cfg.chunkSize); } catch (_) { return; }
        for (var pid2 in screenShare.peers) {
          var p = screenShare.peers[pid2];
          var dc = p.dc;
          if (!dc || dc.readyState !== "open") continue;
          if (dc.bufferedAmount > cfg.maxBufferedAmount) {
            p.needsFrame = true;
            p.skipped += 1;
            continue;
          }
          try {
            for (var i = 0; i < chunks.length; i++) dc.send(chunks[i]);
            p.needsFrame = false;
          } catch (_) {
            closeHostPeer(pid2);
          }
        }
      }).catch(function () { screenShare.capturing = false; });
    }, "image/jpeg", quality.jpegQuality);
  }
  function setScreenQuality(id) {
    var preset = screenLib ? screenLib.getScreenQualityPreset(id) : SCREEN_QUALITY_FALLBACK;
    if (preset.id === screenShare.quality) return;
    screenShare.quality = preset.id;
    writeQualityPreference(preset.id);
    // 下一帧起按新清晰度编码：重置去重状态并强制编码一帧（不重连、不重建 PeerConnection）。
    screenShare.lastHash = null;
    screenShare.unchanged = 0;
    screenShare.black = 0;
    screenShare.forceFrame = true;
    for (var pid in screenShare.peers) screenShare.peers[pid].needsFrame = true;
    if (screenShare.role === "host" && !screenShare.paused) captureTick();
  }
  function flushHostCandidates(peer) {
    var list = peer.pendingCandidates || [];
    peer.pendingCandidates = [];
    for (var i = 0; i < list.length; i++) {
      peer.pc.addIceCandidate(list[i]).catch(function () {});
    }
  }
  function createHostPeer(viewerPeerId) {
    if (screenShare.role !== "host" || !screenLib || typeof window.RTCPeerConnection !== "function") return;
    if (screenShare.peers[viewerPeerId]) closeHostPeer(viewerPeerId);
    var pc;
    try {
      pc = new window.RTCPeerConnection(rtcConfig());
    } catch (err) {
      screenShare.localHint = "创建 WebRTC 连接失败：" + screenErrText(err);
      renderScreenUi();
      return;
    }
    var dc = pc.createDataChannel("screen", { ordered: true });
    dc.binaryType = "arraybuffer";
    var peer = { pc: pc, dc: dc, pendingCandidates: [], needsFrame: true, skipped: 0 };
    screenShare.peers[viewerPeerId] = peer;
    dc.onopen = function () {
      if (screenShare.peers[viewerPeerId] !== peer) return;
      peer.needsFrame = true;
      screenShare.lastHash = null;
      screenShare.unchanged = 0;
      screenShare.black = 0;
      if (!screenShare.paused) captureTick();
    };
    // viewer 点击停止观看/离开房间时，DataChannel 可能先于 screen_viewer_left 到达而关闭；
    // 这是预期内的单 viewer 离开，只关闭对应 PeerConnection，不打断共享端抓屏和其他 viewer。
    dc.onclose = function () {
      if (screenShare.peers[viewerPeerId] !== peer) return;
      closeHostPeer(viewerPeerId);
      renderScreenUi();
    };
    dc.onerror = function () {
      if (screenShare.peers[viewerPeerId] !== peer) return;
      closeHostPeer(viewerPeerId);
      renderScreenUi();
    };
    pc.onicecandidate = function (e) {
      if (screenShare.peers[viewerPeerId] !== peer) return;
      var cand = screenLib && screenLib.serializeIceCandidate ? screenLib.serializeIceCandidate(e.candidate) : null;
      if (!cand) return;
      sendScreen("screen_ice", { to: viewerPeerId, sessionId: currentScreenSessionId(), candidate: cand });
    };
    pc.onconnectionstatechange = function () {
      if (screenShare.peers[viewerPeerId] !== peer) return;
      if (pc.connectionState === "failed") {
        closeHostPeer(viewerPeerId);
        screenShare.localHint = "与一位观看者的 P2P 连接失败（当前未配置 TURN 中继）";
        renderScreenUi();
      } else if (pc.connectionState === "disconnected") {
        screenShare.localHint = "与一位观看者的连接暂时中断，正在重试…";
        renderScreenUi();
      } else if (pc.connectionState === "connected" && screenShare.localHint) {
        screenShare.localHint = "";
        renderScreenUi();
      }
    };
    var localOffer = null;
    pc.createOffer().then(function (offer) {
      localOffer = offer;
      return pc.setLocalDescription(offer);
    }).then(function () {
      if (screenShare.peers[viewerPeerId] !== peer) return;
      var ld = pc.localDescription || localOffer;
      if (!ld || !ld.sdp) throw new Error("offer 为空");
      sendScreen("screen_offer", {
        to: viewerPeerId,
        sessionId: currentScreenSessionId(),
        sdp: { type: ld.type || "offer", sdp: ld.sdp }
      });
    }).catch(function (err) {
      if (screenShare.peers[viewerPeerId] !== peer) return;
      closeHostPeer(viewerPeerId);
      screenShare.localHint = "创建 WebRTC offer 失败：" + screenErrText(err);
      renderScreenUi();
    });
  }
  function onScreenViewerJoined(m) {
    if (screenShare.role !== "host" || !m || !m.viewer || !m.viewer.peerId) return;
    if (m.sessionId && currentScreenSessionId() && m.sessionId !== currentScreenSessionId()) return;
    if (!screenShare.peers[m.viewer.peerId]) createHostPeer(m.viewer.peerId);
  }
  function onScreenViewerLeft(m) {
    if (screenShare.role !== "host" || !m || !m.viewer || !m.viewer.peerId) return;
    closeHostPeer(m.viewer.peerId);
    if (screenShare.localHint && screenShare.localHint.indexOf("与一位观看者") === 0) screenShare.localHint = "";
  }
  function onScreenAnswer(m) {
    if (screenShare.role !== "host" || !m || !m.from) return;
    if (m.sessionId !== currentScreenSessionId()) return;
    var peer = screenShare.peers[m.from];
    if (!peer || !m.sdp || m.sdp.type !== "answer" || typeof m.sdp.sdp !== "string") return;
    peer.pc.setRemoteDescription({ type: "answer", sdp: m.sdp.sdp }).then(function () {
      if (screenShare.peers[m.from] === peer) flushHostCandidates(peer);
    }).catch(function (err) {
      if (screenShare.peers[m.from] !== peer) return;
      closeHostPeer(m.from);
      screenShare.localHint = "设置 WebRTC answer 失败：" + screenErrText(err);
      renderScreenUi();
    });
  }
  function bindViewerDataChannel(v, dc) {
    v.dc = dc;
    dc.binaryType = "arraybuffer";
    dc.onopen = function () {
      if (screenShare.viewer === v) renderScreenUi();
    };
    dc.onclose = function () {
      if (screenShare.viewer !== v) return;
      v.error = "与共享端的数据通道已断开";
      renderScreenUi();
    };
    dc.onerror = function () {
      if (screenShare.viewer !== v) return;
      v.error = "与共享端的数据通道出错";
      renderScreenUi();
    };
    dc.onmessage = function (e) {
      if (screenShare.viewer !== v) return;
      if (!(e.data instanceof ArrayBuffer)) return;
      var frame = v.reassembler.push(e.data);
      if (frame) onViewerFrame(v, frame);
    };
  }
  function startViewerPeer(sessionId, hostPeerId) {
    cleanupViewer();
    if (!screenLib || typeof window.RTCPeerConnection !== "function") {
      screenShare.error = "当前浏览器不支持 WebRTC，无法观看共享";
      return null;
    }
    var pc;
    try {
      pc = new window.RTCPeerConnection(rtcConfig());
    } catch (err) {
      screenShare.error = "创建 WebRTC 连接失败：" + screenErrText(err);
      return null;
    }
    var v = {
      pc: pc,
      dc: null,
      sessionId: sessionId,
      hostPeerId: hostPeerId,
      pendingCandidates: [],
      reassembler: new screenLib.FrameReassembler(),
      hasFrame: false,
      frameSeq: 0,
      lastUrl: null,
      error: "",
      timeoutTimer: null
    };
    screenShare.viewer = v;
    pc.onicecandidate = function (e) {
      if (screenShare.viewer !== v) return;
      var cand = screenLib && screenLib.serializeIceCandidate ? screenLib.serializeIceCandidate(e.candidate) : null;
      if (!cand) return;
      sendScreen("screen_ice", { to: v.hostPeerId, sessionId: v.sessionId, candidate: cand });
    };
    pc.ondatachannel = function (e) {
      if (screenShare.viewer === v) bindViewerDataChannel(v, e.channel);
    };
    pc.onconnectionstatechange = function () {
      if (screenShare.viewer !== v) return;
      if (pc.connectionState === "failed") {
        v.error = "P2P 连接失败：无法建立直连（当前未配置 TURN 中继）";
        renderScreenUi();
      } else if (pc.connectionState === "disconnected") {
        v.error = "P2P 连接中断，正在尝试恢复…";
        renderScreenUi();
      } else if (pc.connectionState === "connected") {
        if (v.hasFrame || /中断/.test(v.error || "")) v.error = "";
        renderScreenUi();
      }
    };
    v.timeoutTimer = setTimeout(function () {
      if (screenShare.viewer !== v) return;
      var st = screenShare.state;
      if (v.hasFrame || (st && st.active && st.paused)) return;
      v.error = "P2P 连接超时：未收到共享端画面（可能受 NAT/防火墙限制，当前未配置 TURN 中继）";
      renderScreenUi();
    }, screenLib.SCREEN_CONFIG.connectTimeoutMs);
    return v;
  }
  function onScreenOffer(m) {
    if (screenShare.role !== "viewer" || !m || !m.sdp || m.sdp.type !== "offer" || typeof m.sdp.sdp !== "string") return;
    var v = screenShare.viewer;
    if (!v) {
      v = startViewerPeer(m.sessionId, m.from);
      if (!v) { renderScreenUi(); return; }
    }
    if (m.sessionId !== v.sessionId) return;
    if (!v.hostPeerId) v.hostPeerId = m.from;
    if (m.from && v.hostPeerId !== m.from) return;
    v.pc.setRemoteDescription({ type: "offer", sdp: m.sdp.sdp }).then(function () {
      var list = v.pendingCandidates || [];
      v.pendingCandidates = [];
      for (var i = 0; i < list.length; i++) v.pc.addIceCandidate(list[i]).catch(function () {});
      return v.pc.createAnswer();
    }).then(function (answer) {
      return v.pc.setLocalDescription(answer);
    }).then(function () {
      if (screenShare.viewer !== v) return;
      var ld = v.pc.localDescription;
      if (!ld || !ld.sdp) throw new Error("answer 为空");
      sendScreen("screen_answer", {
        to: v.hostPeerId,
        sessionId: v.sessionId,
        sdp: { type: ld.type || "answer", sdp: ld.sdp }
      });
    }).catch(function (err) {
      if (screenShare.viewer !== v) return;
      v.error = "建立 P2P 连接失败：" + screenErrText(err);
      renderScreenUi();
    });
  }
  function onScreenIce(m) {
    if (!m || !m.from || !m.candidate) return;
    var cand = m.candidate;
    if (screenShare.role === "host") {
      if (m.sessionId !== currentScreenSessionId()) return;
      var peer = screenShare.peers[m.from];
      if (!peer) return;
      var init = typeof cand === "string" ? { candidate: cand } : cand;
      if (peer.pc.remoteDescription) peer.pc.addIceCandidate(init).catch(function () {});
      else peer.pendingCandidates.push(init);
    } else if (screenShare.role === "viewer" && screenShare.viewer) {
      var v = screenShare.viewer;
      if (m.sessionId !== v.sessionId) return;
      if (v.hostPeerId && m.from !== v.hostPeerId) return;
      var init2 = typeof cand === "string" ? { candidate: cand } : cand;
      if (v.pc.remoteDescription) v.pc.addIceCandidate(init2).catch(function () {});
      else v.pendingCandidates.push(init2);
    }
  }
  function onViewerFrame(v, frame) {
    if (screenShare.viewer !== v) return;
    if (v.timeoutTimer) { clearTimeout(v.timeoutTimer); v.timeoutTimer = null; }
    v.hasFrame = true;
    v.error = "";
    var seq = ++v.frameSeq;
    var blob = new Blob([frame], { type: "image/jpeg" });
    var url = URL.createObjectURL(blob);
    var img = new Image();
    img.onload = function () {
      if (screenShare.viewer !== v || seq !== v.frameSeq) {
        try { URL.revokeObjectURL(url); } catch (_) {}
        return;
      }
      var old = v.lastUrl;
      v.lastUrl = url;
      updateScreenPlaybackUi();
      if (old) { try { URL.revokeObjectURL(old); } catch (_) {} }
      renderScreenUi();
    };
    img.onerror = function () {
      try { URL.revokeObjectURL(url); } catch (_) {}
      if (screenShare.viewer === v && seq === v.frameSeq) {
        v.error = "画面解码失败";
        renderScreenUi();
      }
    };
    img.src = url;
  }
  function watchScreen() {
    var st = screenShare.state;
    if (!st || !st.active || !st.sessionId) {
      screenShare.error = "当前没有屏幕共享";
      renderScreenUi();
      return;
    }
    if (screenShare.role || screenShare.pendingWatch || screenShare.shareStarting) return;
    if (!screenLib || typeof window.RTCPeerConnection !== "function") {
      screenShare.error = "当前浏览器不支持 WebRTC，无法观看共享";
      renderScreenUi();
      return;
    }
    if (!ws || ws.readyState !== 1 || !screenPeerId) {
      screenShare.error = "尚未连接到房间，无法观看共享";
      renderScreenUi();
      return;
    }
    screenShare.error = "";
    screenShare.localHint = "";
    screenShare.pendingWatch = st.sessionId;
    screenShare.role = "viewer";
    var v = startViewerPeer(st.sessionId, st.host.peerId);
    if (!v) {
      screenShare.role = null;
      screenShare.pendingWatch = null;
      renderScreenUi();
      return;
    }
    sendScreen("screen_watch", { sessionId: st.sessionId });
    renderScreenUi();
  }
  function stopWatching() {
    var st = screenShare.state;
    if (screenShare.role === "viewer" && st && st.active && st.sessionId) {
      sendScreen("screen_leave", { sessionId: st.sessionId });
    }
    cleanupViewer();
    resetDanmaku();
    screenShare.role = null;
    screenShare.pendingWatch = null;
    screenShare.error = "";
    screenShare.localHint = "";
    renderScreenUi();
  }
  function stopScreenSharing(sendStop) {
    var st = screenShare.state;
    if (sendStop && screenShare.role === "host" && st && st.active && st.sessionId) {
      sendScreen("screen_stop", { sessionId: st.sessionId });
    }
    cleanupHost();
    resetDanmaku();
    if (screenShare.role === "host") screenShare.role = null;
    screenShare.shareStarting = false;
    screenShare.paused = false;
    screenShare.pauseKind = null;
    screenShare.pauseReason = null;
    if (sendStop && st && st.active) {
      screenShare.state = inactiveScreenState();
      screenShare.error = "";
      screenShare.localHint = "已停止共享";
    }
    renderScreenUi();
  }
  function onScreenState(m) {
    var prev = screenShare.state;
    screenShare.state = m;
    if (!m.active) {
      if (screenShare.role === "host" || screenShare.stream) cleanupHost();
      if (screenShare.role === "viewer" || screenShare.viewer) cleanupViewer();
      resetDanmaku();
      screenShare.role = null;
      screenShare.pendingWatch = null;
      screenShare.shareStarting = false;
      screenShare.error = "";
      screenShare.paused = false;
      screenShare.pauseKind = null;
      screenShare.pauseReason = null;
      renderScreenUi();
      return;
    }
    if (screenShare.role === "viewer" && screenShare.viewer && screenShare.viewer.sessionId !== m.sessionId) {
      cleanupViewer();
      screenShare.role = null;
      screenShare.pendingWatch = null;
    }
    if (screenShare.pendingWatch && screenShare.pendingWatch !== m.sessionId) {
      screenShare.pendingWatch = null;
      if (screenShare.role === "viewer") {
        cleanupViewer();
        screenShare.role = null;
      }
    }
    if (screenShare.shareStarting && m.host && m.host.peerId === screenPeerId) {
      screenShare.shareStarting = false;
      screenShare.role = "host";
      screenShare.paused = false;
      screenShare.pauseKind = null;
      screenShare.pauseReason = null;
      screenShare.error = "";
      screenShare.localHint = "";
      resetHostFrameState();
      captureTick();
    }
    if (screenShare.role === "host") {
      if (!m.host || m.host.peerId !== screenPeerId) {
        cleanupHost();
        screenShare.role = null;
      } else {
        // 共享者对本地暂停/恢复状态拥有权威，避免与服务器广播的短暂竞态把按钮闪回。
        m.paused = screenShare.paused;
        m.pauseReason = screenShare.pauseReason;
        var activeViewers = {};
        var viewers = m.viewers || [];
        for (var i = 0; i < viewers.length; i++) {
          var vw = viewers[i];
          activeViewers[vw.peerId] = true;
          if (!screenShare.peers[vw.peerId]) createHostPeer(vw.peerId);
        }
        for (var pid in screenShare.peers) {
          if (!activeViewers[pid]) closeHostPeer(pid);
        }
      }
    } else if (screenShare.role === "viewer") {
      var inViewers = false;
      var list = m.viewers || [];
      for (var j = 0; j < list.length; j++) if (list[j].peerId === screenPeerId) inViewers = true;
      if (inViewers) {
        screenShare.pendingWatch = null;
        if (!screenShare.viewer) startViewerPeer(m.sessionId, m.host.peerId);
        else {
          screenShare.viewer.sessionId = m.sessionId;
          screenShare.viewer.hostPeerId = m.host.peerId;
        }
      } else if (!screenShare.pendingWatch) {
        cleanupViewer();
        screenShare.role = null;
      }
    }
    if (!prev || !prev.active) {
      screenShare.localHint = "";
      if (screenShare.role !== null && screenShare.role !== "viewer") screenShare.error = "";
    }
    renderScreenUi();
  }
  function onScreenEnded(m) {
    if (screenShare.role === "host") cleanupHost();
    if (screenShare.role === "viewer" || screenShare.viewer) cleanupViewer();
    resetDanmaku();
    screenShare.role = null;
    screenShare.pendingWatch = null;
    screenShare.shareStarting = false;
    screenShare.state = inactiveScreenState();
    screenShare.paused = false;
    screenShare.pauseKind = null;
    screenShare.pauseReason = null;
    screenShare.error = "";
    screenShare.localHint = m && m.reason === "host_left" ? "共享者已离开，屏幕共享结束" : "屏幕共享已结束";
    renderScreenUi();
  }
  function onScreenError(m) {
    var text = m && m.text ? String(m.text) : "屏幕共享请求失败";
    // 信令阶段（offer/answer/ICE）错误不重置正在进行的共享/观看状态：仅作为提示展示，
    // 真正结束/失败由 screen_state / screen_ended 决定；启动或加入阶段失败仍走下面的清理。
    if (m && m.scope === "signaling" && (screenShare.role === "host" || screenShare.role === "viewer")) {
      screenShare.localHint = text;
      renderScreenUi();
      return;
    }
    screenShare.error = text;
    if (screenShare.shareStarting) {
      screenShare.shareStarting = false;
      cleanupHost();
      screenShare.role = null;
    } else if (screenShare.pendingWatch) {
      cleanupViewer();
      screenShare.role = null;
      screenShare.pendingWatch = null;
    }
    renderScreenUi();
  }
  // ===== 弹幕（直播互动）独立聊天区 =====
  // 与聊天室主体不互通：消息走 danmaku_* 通道，不进 #messages，也不读写聊天历史。
  // 同一时刻面板只挂在当前这一种界面里：观众为页面内停靠 / 全屏 / 画中画 / 页面内悬浮窗，
  // 主播为悬浮框（Document PiP，不支持或打开失败时回退为页面内可拖拽、可调整大小的悬浮窗）。
  // 样式只有这一份：主文档与画中画文档都注入它；面板不提供透明度调节。
  var DANMAKU_CSS = [
    ".dm-panel{position:absolute;z-index:5;display:flex;flex-direction:column;min-width:0;min-height:0;color:#f2f4f7;font-size:13px;line-height:1.55;-webkit-font-smoothing:antialiased}",
    ".dm-panel.dm-fill{position:relative;width:100%;height:100%}",
    ".dm-inner{flex:1 1 auto;min-width:0;min-height:0;display:flex;flex-direction:column;border:1px solid rgba(255,255,255,.08);border-radius:14px;background:rgba(20,22,26,.92);box-shadow:0 16px 44px rgba(0,0,0,.4);overflow:hidden}",
    ".dm-fill .dm-inner{border:0;border-radius:0;box-shadow:none;background:#14161a}",
    ".dm-head{flex:0 0 44px;display:flex;align-items:center;gap:5px;padding:0 8px 0 14px;border-bottom:1px solid rgba(255,255,255,.08)}",
    ".dm-head h2{margin:0;flex:0 0 auto;font-size:13.5px;font-weight:600;letter-spacing:.3px;white-space:nowrap}",
    ".dm-spacer{flex:1 1 auto;min-width:0}",
    ".dm-icon{flex:0 0 auto;display:flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:0;border-radius:7px;background:transparent;color:rgba(255,255,255,.58);font-size:15px;line-height:1;cursor:pointer}",
    ".dm-icon:hover{background:rgba(255,255,255,.08);color:#f2f4f7}",
    ".dm-body{flex:1 1 auto;min-height:0;padding:13px 14px;overflow-x:hidden;overflow-y:auto}",
    ".dm-empty{display:flex;align-items:center;justify-content:center;height:100%;padding:0 12px;text-align:center;font-size:12.5px;line-height:1.8;color:rgba(255,255,255,.36)}",
    ".dm-msgs{display:flex;flex-direction:column;gap:10px}",
    ".dm-msg{font-size:13px;line-height:1.55;color:#f2f4f7;word-break:break-word;overflow-wrap:anywhere}",
    ".dm-nick{margin-right:5px;font-size:11.5px;color:#9dbeff}",
    ".dm-tag{margin-right:5px;padding:2px 4px;border:1px solid rgba(76,141,255,.45);border-radius:4px;font-size:9.5px;line-height:1;color:#9dbeff;vertical-align:1px}",
    ".dm-msg.self .dm-nick{color:rgba(255,255,255,.58)}",
    ".dm-input{flex:0 0 auto;display:flex;align-items:center;gap:4px;height:36px;margin:9px 10px 10px;padding:0 5px 0 12px;border-radius:10px;background:rgba(255,255,255,.08)}",
    ".dm-input input{flex:1 1 auto;min-width:0;border:0;outline:0;background:transparent;color:#f2f4f7;font:inherit;font-size:13px}",
    ".dm-input input::placeholder{color:rgba(255,255,255,.36)}",
    ".dm-input button{flex:0 0 auto;padding:5px 8px;border:0;border-radius:7px;background:transparent;color:#4c8dff;font:inherit;font-size:13px;font-weight:600;cursor:pointer}",
    ".dm-input button:hover{background:rgba(76,141,255,.16)}",
    ".dm-hint{flex:0 0 auto;padding:0 12px 8px;font-size:11.5px;color:#ff9b8f}",
    ".dm-hint:empty{display:none}",
    ".dm-drag{cursor:move}",
    ".dm-handle{position:absolute;z-index:6;touch-action:none}",
    ".dm-handle.dm-h-n{left:8px;right:8px;top:-6px;height:8px;cursor:ns-resize}",
    ".dm-handle.dm-h-s{left:8px;right:8px;bottom:-6px;height:8px;cursor:ns-resize}",
    ".dm-handle.dm-h-w{top:8px;bottom:8px;left:-6px;width:8px;cursor:ew-resize}",
    ".dm-handle.dm-h-e{top:8px;bottom:8px;right:-6px;width:8px;cursor:ew-resize}",
    ".dm-handle.dm-h-ne{right:-6px;top:-6px;width:14px;height:14px;cursor:nesw-resize}",
    ".dm-handle.dm-h-nw{left:-6px;top:-6px;width:14px;height:14px;cursor:nwse-resize}",
    ".dm-handle.dm-h-se{right:-6px;bottom:-6px;width:14px;height:14px;cursor:nwse-resize}",
    ".dm-handle.dm-h-sw{left:-6px;bottom:-6px;width:14px;height:14px;cursor:nesw-resize}",
    "#danmakufloatwin{display:none;position:fixed;right:24px;top:140px;width:360px;height:460px;min-width:240px;min-height:220px;max-width:calc(100vw - 16px);max-height:calc(100vh - 16px);border:1px solid #555;border-radius:12px;background:#14161a;color:#f2f4f7;box-shadow:0 8px 30px rgba(0,0,0,.45);z-index:9999;overflow:hidden;resize:both}",
    "#danmakufloatwin.open{display:block}",
    "#screenbar button.dm-on{background:#0b3fb8;box-shadow:inset 0 0 0 2px rgba(255,255,255,.85)}",
    "#screenviewhead button.dm-on,#screenfloathead button.dm-on{background:#2f6feb}",
  ].join("\\n");

  function ensureDanmakuStyle(doc) {
    if (!doc || !doc.head || doc.getElementById("danmaku-style")) return;
    var st = doc.createElement("style");
    st.id = "danmaku-style";
    st.textContent = DANMAKU_CSS;
    doc.head.appendChild(st);
  }
  ensureDanmakuStyle(document);

  function danmakuRole() {
    if (!currentScreenSessionId()) return null;
    return screenShare.role === "host" || screenShare.role === "viewer" ? screenShare.role : null;
  }
  // 面板当前应挂在哪：观众跟随观看方式（画中画 / 页面内悬浮窗 / 全屏 / 页面内），
  // 主播跟随自己的悬浮框；其余情况没有挂载点。
  function danmakuSurface() {
    var role = danmakuRole();
    if (role === "host") {
      if (danmaku.hostPip) return { key: "host-pip", mode: "fill", doc: danmaku.hostPip.document, container: danmaku.hostPip.document.body, drag: null };
      if (danmaku.hostFloat) return { key: "host-float", mode: "fill", doc: document, container: danmaku.hostFloat, drag: danmaku.hostFloat };
      return null;
    }
    if (role !== "viewer") return null;
    if (screenShare.pipWindow && screenShare.pipStage) {
      return { key: "pip", mode: "float", doc: screenShare.pipWindow.document, container: screenShare.pipStage, drag: null };
    }
    if (screenShare.floatWin) {
      return { key: "float", mode: "float", doc: document, container: screenShare.floatWin.querySelector("#screenfloatbody"), drag: null };
    }
    if (document.fullscreenElement === $("screenview")) {
      return { key: "full", mode: "overlay", doc: document, container: $("screenviewstage"), drag: null };
    }
    return { key: "page", mode: "dock", doc: document, container: $("screenviewstage"), drag: null };
  }
  function danmakuBounds(view) {
    return { w: view.container.clientWidth, h: view.container.clientHeight };
  }
  // 页面内停靠：画面区域只占面板左缘以左；关闭弹幕后清掉内边距，画面恢复原样。
  function applyDanmakuDock() {
    var stage = $("screenviewstage");
    if (!stage) return;
    var v = danmaku.view;
    if (v && v.mode === "dock" && v.rect && v.container === stage) {
      stage.style.paddingRight = Math.max(0, Math.round(danmakuBounds(v).w - v.rect.x + danmakuLib.DANMAKU_PANEL.gap)) + "px";
    } else if (stage.style.paddingRight) {
      stage.style.paddingRight = "";
    }
  }
  function setDanmakuRect(view, rect) {
    var prev = view.rect;
    if (prev && prev.x === rect.x && prev.y === rect.y && prev.w === rect.w && prev.h === rect.h) return;
    view.rect = rect;
    var st = view.root.style;
    st.left = rect.x + "px";
    st.top = rect.y + "px";
    st.width = rect.w + "px";
    st.height = rect.h + "px";
    if (view.mode === "dock") applyDanmakuDock();
  }
  function layoutDanmakuView(view) {
    if (view.mode === "fill") return;
    var b = danmakuBounds(view);
    if (b.w <= 0 || b.h <= 0) return;
    var limits = danmakuLib.panelLimits(b, view.mode);
    var g = danmaku.geom[view.key];
    var rect = g ? danmakuLib.placePanelRect(g, b, limits) : danmakuLib.defaultPanelRect(view.mode, b, limits);
    setDanmakuRect(view, danmakuLib.clampPanelRect(rect, b, limits));
  }
  // 拖动期间把 move/up 挂到文档上：指针移出手柄、甚至指针捕获不可用时也不会丢事件。
  function bindDanmakuDrag(view, onMove, onUp) {
    var doc = view.doc;
    var bound = false;
    function bind() {
      if (bound) return;
      bound = true;
      doc.addEventListener("pointermove", onMove, true);
      doc.addEventListener("pointerup", onUp, true);
      doc.addEventListener("pointercancel", onUp, true);
    }
    function unbind() {
      if (!bound) return;
      bound = false;
      doc.removeEventListener("pointermove", onMove, true);
      doc.removeEventListener("pointerup", onUp, true);
      doc.removeEventListener("pointercancel", onUp, true);
    }
    return { bind: bind, unbind: unbind };
  }
  // 鼠标放在面板边缘/角上拖动即可调整大小（只移动被拖动的那条边，对侧不动）。
  function attachDanmakuResize(view) {
    var dirs = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];
    // 页面内停靠时右缘贴着展示区，右侧手柄没有意义，右下角还是展示区自己的缩放角；
    // 页面内悬浮窗的右下角同样是窗口自己的缩放角，不抢它。
    if (view.key === "page") dirs = ["w", "n", "s", "nw", "sw"];
    else if (view.key === "float") dirs = ["n", "s", "e", "w", "ne", "nw", "sw"];
    dirs.forEach(function (dir) {
      var h = view.doc.createElement("div");
      h.className = "dm-handle dm-h-" + dir;
      view.root.appendChild(h);
      var drag = null;
      var listeners = null;
      function onDown(ev) {
        if (ev.button !== undefined && ev.button !== 0) return;
        if (!view.rect || drag) return;
        drag = { x: ev.clientX, y: ev.clientY, rect: { x: view.rect.x, y: view.rect.y, w: view.rect.w, h: view.rect.h } };
        view.dragging = true;
        try { h.setPointerCapture(ev.pointerId); } catch (_) {}
        listeners.bind();
        if (ev.preventDefault) ev.preventDefault();
        if (ev.stopPropagation) ev.stopPropagation();
      }
      function onMove(ev) {
        if (!drag) return;
        var b = danmakuBounds(view);
        if (b.w <= 0 || b.h <= 0) return;
        var limits = danmakuLib.panelLimits(b, view.mode);
        setDanmakuRect(view, danmakuLib.resizePanelRect(drag.rect, dir, ev.clientX - drag.x, ev.clientY - drag.y, b, limits));
      }
      function onUp(ev) {
        if (!drag) return;
        drag = null;
        view.dragging = false;
        listeners.unbind();
        try { h.releasePointerCapture(ev.pointerId); } catch (_) {}
        if (!view.rect) return;
        var autoH = (view.mode === "dock" || view.mode === "overlay") && dir.indexOf("n") < 0 && dir.indexOf("s") < 0;
        danmaku.geom[view.key] = danmakuLib.anchorPanelRect(view.rect, danmakuBounds(view), autoH);
      }
      listeners = bindDanmakuDrag(view, onMove, onUp);
      h.addEventListener("pointerdown", onDown);
      view.cleanups.push(function () {
        h.removeEventListener("pointerdown", onDown);
        listeners.unbind();
      });
    });
  }
  // 主播的页面内悬浮框：按住面板标题栏可拖动整个悬浮框。
  function attachDanmakuDrag(view, target) {
    var head = view.head;
    head.classList.add("dm-drag");
    var dragging = null;
    var listeners = null;
    function onDown(ev) {
      if (ev.button !== undefined && ev.button !== 0) return;
      if (dragging) return;
      if (ev.target && ev.target.tagName === "BUTTON") return;
      var rect = target.getBoundingClientRect();
      dragging = { dx: ev.clientX - rect.left, dy: ev.clientY - rect.top };
      try { head.setPointerCapture(ev.pointerId); } catch (_) {}
      listeners.bind();
      if (ev.preventDefault) ev.preventDefault();
    }
    function onMove(ev) {
      if (!dragging) return;
      var rect = target.getBoundingClientRect();
      var maxX = Math.max(0, window.innerWidth - rect.width);
      var maxY = Math.max(0, window.innerHeight - rect.height);
      target.style.left = Math.min(maxX, Math.max(0, ev.clientX - dragging.dx)) + "px";
      target.style.top = Math.min(maxY, Math.max(0, ev.clientY - dragging.dy)) + "px";
      target.style.right = "auto";
      target.style.bottom = "auto";
    }
    function onUp(ev) {
      if (!dragging) return;
      dragging = null;
      listeners.unbind();
      try { head.releasePointerCapture(ev.pointerId); } catch (_) {}
    }
    listeners = bindDanmakuDrag(view, onMove, onUp);
    head.addEventListener("pointerdown", onDown);
    view.cleanups.push(function () {
      head.removeEventListener("pointerdown", onDown);
      listeners.unbind();
    });
  }
  function observeDanmakuContainer(view) {
    var win = view.doc.defaultView || window;
    var RO = win.ResizeObserver || window.ResizeObserver;
    if (typeof RO !== "function") return;
    try {
      view.ro = new RO(function () { if (!view.dragging) layoutDanmakuView(view); });
      // 必须观察边框盒：停靠时面板伸缩会改展示区的内边距，内容盒变化不应再触发重排。
      try { view.ro.observe(view.container, { box: "border-box" }); }
      catch (_) { view.ro.observe(view.container); }
    } catch (_) { view.ro = null; }
  }
  function danmakuMsgEl(doc, it) {
    var self = !!(it.from && it.from === screenPeerId);
    var row = doc.createElement("div");
    row.className = "dm-msg" + (self ? " self" : "");
    if (it.role === "host") {
      var tag = doc.createElement("span");
      tag.className = "dm-tag";
      tag.textContent = "主播";
      row.appendChild(tag);
    }
    var n = doc.createElement("span");
    n.className = "dm-nick";
    n.textContent = self ? "我" : (it.nick || "访客");
    var t = doc.createElement("span");
    t.className = "dm-text";
    t.textContent = it.text;
    row.title = fmtTime(it.ts);
    row.appendChild(n);
    row.appendChild(t);
    return row;
  }
  function renderDanmakuView(view) {
    if (!view || !view.root) return;
    view.root.className = "dm-panel dm-" + view.mode;
    var list = view.list;
    var stick = danmaku.stick || list.scrollTop + list.clientHeight >= list.scrollHeight - 24;
    while (list.firstChild) list.removeChild(list.firstChild);
    var items = danmaku.items;
    view.empty.style.display = items.length ? "none" : "";
    for (var i = 0; i < items.length; i++) list.appendChild(danmakuMsgEl(view.doc, items[i]));
    if (stick) list.scrollTop = list.scrollHeight;
    view.hint.textContent = danmaku.hint || "";
    danmaku.stick = false;
  }
  function destroyDanmakuView(view) {
    if (!view) return;
    if (view.ro) { try { view.ro.disconnect(); } catch (_) {} view.ro = null; }
    for (var i = 0; i < view.cleanups.length; i++) { try { view.cleanups[i](); } catch (_) {} }
    view.cleanups = [];
    if (view.root && view.root.parentNode) view.root.parentNode.removeChild(view.root);
  }
  function buildDanmakuView(s) {
    var doc = s.doc;
    ensureDanmakuStyle(doc);
    var root = doc.createElement("div");
    root.className = "dm-panel dm-" + s.mode;
    var inner = doc.createElement("div");
    inner.className = "dm-inner";
    var head = doc.createElement("div");
    head.className = "dm-head";
    var title = doc.createElement("h2");
    title.textContent = "直播互动";
    var spacer = doc.createElement("span");
    spacer.className = "dm-spacer";
    var close = doc.createElement("button");
    close.type = "button";
    close.className = "dm-icon";
    close.textContent = "✕";
    close.title = "关闭弹幕";
    close.setAttribute("aria-label", "关闭弹幕");
    head.appendChild(title); head.appendChild(spacer); head.appendChild(close);
    var body = doc.createElement("div");
    body.className = "dm-body";
    var empty = doc.createElement("div");
    empty.className = "dm-empty";
    empty.textContent = "展示本场直播弹幕评论等互动消息";
    var list = doc.createElement("div");
    list.className = "dm-msgs";
    body.appendChild(empty); body.appendChild(list);
    var foot = doc.createElement("div");
    foot.className = "dm-input";
    var input = doc.createElement("input");
    input.type = "text";
    input.placeholder = "请输入文字";
    input.maxLength = danmakuLib.DANMAKU_TEXT_MAX;
    input.setAttribute("aria-label", "弹幕输入框");
    var send = doc.createElement("button");
    send.type = "button";
    send.textContent = "发送";
    foot.appendChild(input); foot.appendChild(send);
    var hint = doc.createElement("div");
    hint.className = "dm-hint";
    inner.appendChild(head); inner.appendChild(body); inner.appendChild(foot); inner.appendChild(hint);
    root.appendChild(inner);
    var view = {
      key: s.key, mode: s.mode, doc: doc, container: s.container, root: root, head: head,
      list: list, empty: empty, input: input, hint: hint, rect: null, ro: null, dragging: false, cleanups: []
    };
    close.onclick = function () { setDanmakuOpen(false); };
    function submit() {
      var text = input.value.trim();
      if (!text) return;
      if (!sendDanmaku(text)) { showDanmakuHint("连接已断开，弹幕未发送"); return; }
      input.value = "";
      danmaku.stick = true;
    }
    send.onclick = submit;
    input.addEventListener("keydown", function (e) {
      if (e.isComposing) return;
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
    });
    if (s.mode !== "fill") attachDanmakuResize(view);
    if (s.drag) attachDanmakuDrag(view, s.drag);
    s.container.appendChild(root);
    layoutDanmakuView(view);
    observeDanmakuContainer(view);
    return view;
  }
  function showDanmakuHint(text) {
    danmaku.hint = text || "";
    if (danmaku.hintTimer) { clearTimeout(danmaku.hintTimer); danmaku.hintTimer = null; }
    if (danmaku.hint) {
      danmaku.hintTimer = setTimeout(function () {
        danmaku.hint = "";
        danmaku.hintTimer = null;
        if (danmaku.view) renderDanmakuView(danmaku.view);
      }, 4000);
    }
    if (danmaku.view) renderDanmakuView(danmaku.view);
  }
  function sendDanmaku(text) {
    var sid = currentScreenSessionId();
    if (!ws || ws.readyState !== 1 || !sid) return false;
    try {
      ws.send(JSON.stringify({ type: "danmaku_send", sessionId: sid, text: text }));
      return true;
    } catch (_) { return false; }
  }
  function onDanmakuHistory(m) {
    if (!danmakuLib || !m || !currentScreenSessionId() || m.sessionId !== currentScreenSessionId()) return;
    danmaku.items = danmakuLib.trimDanmakuItems(m.items);
    danmaku.stick = true;
    danmaku.dirty = true;
    if (danmaku.view) renderDanmakuView(danmaku.view);
  }
  function onDanmakuMsg(m) {
    if (!danmakuLib || !m || !currentScreenSessionId() || m.sessionId !== currentScreenSessionId()) return;
    if (typeof m.text !== "string" || !m.text) return;
    danmaku.items = danmakuLib.trimDanmakuItems(danmaku.items.concat([{ from: m.from, nick: m.nick, role: m.role, text: m.text, ts: m.ts }]));
    danmaku.dirty = true;
    if (danmaku.view) renderDanmakuView(danmaku.view);
  }
  function onDanmakuError(m) {
    if (!danmakuLib) return;
    showDanmakuHint(m && m.text ? String(m.text) : "弹幕发送失败");
  }
  // 主播悬浮框：用户直接关掉画中画窗口等同于关闭弹幕。
  function onHostPipPageHide() {
    danmaku.hostPip = null;
    danmaku.open = false;
    syncDanmakuUi();
  }
  function closeHostDanmakuWindow() {
    var w = danmaku.hostPip;
    danmaku.hostPip = null;
    if (w) {
      try { w.removeEventListener("pagehide", onHostPipPageHide); } catch (_) {}
      try { w.close(); } catch (_) {}
    }
    var f = danmaku.hostFloat;
    danmaku.hostFloat = null;
    if (f && f.parentNode) f.parentNode.removeChild(f);
  }
  function openHostCssFloat() {
    if (danmaku.hostFloat || danmaku.hostPip) return;
    var w = document.createElement("div");
    w.id = "danmakufloatwin";
    w.className = "open";
    document.body.appendChild(w);
    danmaku.hostFloat = w;
    syncDanmakuUi();
  }
  function openHostDanmakuWindow() {
    if (danmaku.hostPip || danmaku.hostFloat) return;
    if (!window.documentPictureInPicture || typeof window.documentPictureInPicture.requestWindow !== "function") {
      openHostCssFloat();
      return;
    }
    var request;
    try { request = window.documentPictureInPicture.requestWindow({ width: 360, height: 460 }); }
    catch (_) { openHostCssFloat(); return; }
    Promise.resolve(request).then(function (pipWin) {
      if (!danmaku.open || screenShare.role !== "host") { try { pipWin.close(); } catch (_) {} return; }
      closeHostDanmakuWindow();
      var doc = pipWin.document;
      doc.title = "直播互动";
      var meta = doc.createElement("meta");
      meta.setAttribute("charset", "utf-8");
      doc.head.appendChild(meta);
      var style = doc.createElement("style");
      style.textContent = "html,body{margin:0;height:100%;background:#14161a;overflow:hidden}";
      doc.head.appendChild(style);
      danmaku.hostPip = pipWin;
      pipWin.addEventListener("pagehide", onHostPipPageHide);
      syncDanmakuUi();
    }).catch(function () {
      if (!danmaku.open || screenShare.role !== "host") return;
      openHostCssFloat();
      screenShare.localHint = "无法打开画中画悬浮窗，已改为页面内悬浮窗（可拖拽、可调整大小）";
      renderScreenUi();
    });
  }
  function updateDanmakuButtons() {
    var role = danmakuLib ? danmakuRole() : null;
    var on = !!danmaku.open;
    var btn = $("screendanmaku");
    if (btn) {
      btn.style.display = role ? "" : "none";
      btn.className = on ? "dm-on" : "";
      btn.title = on ? "关闭弹幕聊天区" : "打开弹幕聊天区";
    }
    var vbtn = $("screenviewdanmaku");
    if (vbtn) {
      vbtn.className = on ? "dm-on" : "";
      vbtn.title = on ? "关闭弹幕聊天区" : "打开弹幕聊天区";
    }
    if (screenShare.pipDanmakuBtn) screenShare.pipDanmakuBtn.className = on ? "dm-on" : "";
    if (screenShare.floatDanmakuBtn) screenShare.floatDanmakuBtn.className = on ? "dm-on" : "";
  }
  // 每次界面状态变化都会走到这里（renderScreenUi 末尾）；只有列表变脏时才重建 DOM。
  function syncDanmakuUi() {
    updateDanmakuButtons();
    if (!danmakuLib) return;
    var sid = currentScreenSessionId();
    if (danmaku.sessionId !== sid) {
      // 换场或散场：弹幕默认关闭，历史清空，下一场共享不继承上一场的弹幕。
      danmaku.sessionId = sid;
      danmaku.open = false;
      danmaku.items = [];
      danmaku.hint = "";
      danmaku.stick = true;
      danmaku.dirty = true;
      closeHostDanmakuWindow();
    }
    var want = danmaku.open ? danmakuSurface() : null;
    var cur = danmaku.view;
    if (cur && (!want || cur.key !== want.key || cur.container !== want.container)) {
      destroyDanmakuView(cur);
      danmaku.view = null;
      cur = null;
    }
    if (want && !cur) {
      danmaku.view = buildDanmakuView(want);
      danmaku.stick = true;
      danmaku.dirty = true;
    }
    if (danmaku.view && danmaku.dirty) {
      danmaku.dirty = false;
      renderDanmakuView(danmaku.view);
    }
    applyDanmakuDock();
  }
  function setDanmakuOpen(open) {
    if (!danmakuLib) return;
    var role = danmakuRole();
    open = !!open && !!role;
    if (open === danmaku.open) { syncDanmakuUi(); return; }
    danmaku.open = open;
    if (open) {
      danmaku.hint = "";
      danmaku.stick = true;
      danmaku.dirty = true;
      if (role === "host") openHostDanmakuWindow();
    } else {
      closeHostDanmakuWindow();
    }
    syncDanmakuUi();
  }
  // 散场 / 停止观看 / 停止共享 / 离开房间 / 断线：弹幕回到默认的关闭状态并清空。
  function resetDanmaku() {
    danmaku.open = false;
    danmaku.sessionId = null;
    danmaku.items = [];
    danmaku.hint = "";
    danmaku.stick = true;
    danmaku.dirty = true;
    if (danmaku.hintTimer) { clearTimeout(danmaku.hintTimer); danmaku.hintTimer = null; }
    closeHostDanmakuWindow();
    if (danmaku.view) { destroyDanmakuView(danmaku.view); danmaku.view = null; }
    applyDanmakuDock();
    updateDanmakuButtons();
  }

  $("screenstart").onclick = startScreenSharing;
  $("screenwatch").onclick = watchScreen;
  $("screenstop").onclick = function () { stopScreenSharing(true); };
  $("screenpause").onclick = function () { setHostPaused(true, null, "manual"); };
  $("screenresume").onclick = function () { setHostPaused(false, null, null); };
  $("screenunwatch").onclick = stopWatching;
  (function initScreenQualityUi() {
    var sel = $("screenquality");
    if (!sel) return;
    var presets = screenLib ? screenLib.SCREEN_QUALITY_PRESETS : [SCREEN_QUALITY_FALLBACK];
    for (var i = 0; i < presets.length; i++) {
      var p = presets[i];
      var opt = document.createElement("option");
      opt.value = p.id;
      opt.textContent = p.label + "（" + p.size + "）";
      opt.title = p.label + "：最长边 " + p.maxEdge + "px，JPEG " + p.jpegQuality;
      sel.appendChild(opt);
    }
    screenShare.quality = currentQualityPreset().id;
    sel.value = screenShare.quality;
    sel.onchange = function () { setScreenQuality(sel.value); };
  })();
  $("screenviewstop").onclick = stopWatching;
  $("screenfullscreen").onclick = requestScreenFullscreen;
  $("screenfloat").onclick = toggleScreenFloat;
  $("screendanmaku").onclick = function () { setDanmakuOpen(!danmaku.open); };
  $("screenviewdanmaku").onclick = function () { setDanmakuOpen(!danmaku.open); };
  document.addEventListener("fullscreenchange", function () { renderScreenUi(); });
  renderScreenUi();

  var ddz = { phase: "none", hand: [], selected: {} };

  // 消息提示音
  var soundMuted = false, audioCtx = null;
  try { soundMuted = localStorage.getItem("ptnook:sound:muted") === "1"; } catch (_) {}
  function soundBtnLabel() { return soundMuted ? "提示音 关" : "提示音 开"; }
  $("soundBtn").textContent = soundBtnLabel();
  function ensureAudioCtx() {
    if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
  }
  function toggleSound() {
    soundMuted = !soundMuted;
    try { localStorage.setItem("ptnook:sound:muted", soundMuted ? "1" : ""); } catch (_) {}
    $("soundBtn").textContent = soundBtnLabel();
  }
  function playNotificationSound() {
    if (soundMuted) return;
    try {
      ensureAudioCtx();
      var osc = audioCtx.createOscillator();
      var gain = audioCtx.createGain();
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.frequency.value = 660;
      osc.type = "sine";
      gain.gain.setValueAtTime(0.25, audioCtx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.01, audioCtx.currentTime + 0.2);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.2);
    } catch (_) {}
  }

  function ddzSend(type, extra) {
    if (!ws || ws.readyState !== 1) return;
    var o = { type: type };
    if (extra) for (var k in extra) o[k] = extra[k];
    ws.send(JSON.stringify(o));
  }

  function ddzResumeSummary(state) {
    var seats = state.seats || [];
    var remain = seats.map(function (s) { return s.nick + "(" + s.cardCount + ")"; }).join(" ");
    if (state.phase === "bidding") {
      return "【牌局恢复】抢地主中，轮到 " + (state.current || "?") + " 叫分 ｜ 剩余 " + remain;
    }
    if (state.phase === "playing") {
      var last = "";
      if (state.lastPlay && state.lastPlay.cards && state.lastPlay.cards.length) {
        last = "，上一手 " + state.lastPlay.nick + " 出 " + state.lastPlay.cards.map(cardLabel).join(" ");
      } else {
        last = "，当前自由出";
      }
      return "【牌局恢复】地主 " + (state.landlord || "?") + "，轮到 " + (state.current || "?") + " 出牌" + last + " ｜ 剩余 " + remain;
    }
    if (state.phase === "settled") {
      return "【牌局恢复】本局已结束，可点【再来一局】或【散桌】";
    }
    if (state.phase === "waiting") {
      return "【牌局恢复】等待玩家加入牌桌";
    }
    return "【牌局恢复】";
  }

  function renderDdz(state) {
    ddz.phase = state.phase;
    var bar = $("ddzbar");
    var quit = $("ddzquit");
    if (state.phase === "none" || !state.phase) { bar.style.display = "none"; quit.style.display = "none"; $("ddzhand").innerHTML = ""; $("ddzbtns").innerHTML = ""; ddz.hand = []; ddz.selected = {}; return; }
    // 记录本次重渲染前是否贴底：ddzbar 面板高度变化（弹出/手牌增减/按钮增减）会改变消息区可视高度，
    // 若之前贴底则重渲染后重新滚到底，避免出牌等广播被面板顶上去；未贴底（在翻历史）则不打扰。
    var wasBottom = atBottom();
    bar.style.display = "block";
    // 招募阶段与结算阶段没有可出的手牌：清空手牌数据，避免残留旧牌
    if (state.phase === "waiting" || state.phase === "settled") { ddz.hand = []; ddz.selected = {}; }
    var me = nick;
    var mySeat = (state.seats || []).some(function (s) { return s.nick === me; });
    // 退出牌局按钮挪到右上角，仅牌局进行中（叫分/出牌）且自己在座时显示，避免与出牌按钮挤在一起误触
    quit.style.display = (mySeat && (state.phase === "bidding" || state.phase === "playing")) ? "" : "none";
    var btns = $("ddzbtns");
    btns.innerHTML = "";
    function addBtn(label, fn) {
      var b = document.createElement("button");
      b.textContent = label;
      b.onclick = fn;
      btns.appendChild(b);
    }
    if (state.phase === "waiting") {
      if (!mySeat) addBtn("加入牌桌", function () { ddzSend("ddz_join"); });
      addBtn("取消", function () { ddzSend("ddz_cancel"); });
    } else if (state.phase === "bidding") {
      if (state.current === me) {
        addBtn("叫1", function () { ddzSend("ddz_bid", { value: 1 }); });
        addBtn("叫2", function () { ddzSend("ddz_bid", { value: 2 }); });
        addBtn("叫3", function () { ddzSend("ddz_bid", { value: 3 }); });
        addBtn("不叫", function () { ddzSend("ddz_bid", { value: 0 }); });
      }
    } else if (state.phase === "playing") {
      if (state.current === me) {
        addBtn("出牌", playSelected);
        addBtn("提示", function () {
          var now = Date.now();
          if (now - lastHintAt < 800) return;
          lastHintAt = now;
          ddzSend("ddz_hint");
        });
        addBtn("取消选中", function () { ddz.selected = {}; renderHand(); });
        addBtn("过", function () { ddzSend("ddz_pass"); });
      }
    } else if (state.phase === "settled") {
      addBtn("再来一局", function () { ddzSend("ddz_again"); });
      addBtn("散桌", function () { ddzSend("ddz_disband"); });
    }
    renderHand();
    // 面板高度可能已变化，等布局回流后若原本贴底则重新贴底
    if (wasBottom) {
      if (window.requestAnimationFrame) requestAnimationFrame(scrollToBottom);
      else scrollToBottom();
    }
  }

  function renderHand() {
    var box = $("ddzhand");
    box.innerHTML = "";
    ddz.hand.forEach(function (c, i) {
      var el = document.createElement("div");
      el.className = "card" + (ddz.selected[i] ? " sel" : "");
      el.textContent = cardLabel(c);
      el.onclick = function () { ddz.selected[i] = !ddz.selected[i]; el.classList.toggle("sel"); };
      box.appendChild(el);
    });
  }
  function cardLabel(c) { return c === "x" ? "小王" : c === "X" ? "大王" : c; }

  function playSelected() {
    var cards = [];
    ddz.hand.forEach(function (c, i) { if (ddz.selected[i]) cards.push(c); });
    if (!cards.length) return;
    ddzSend("ddz_play", { cards: cards });
    ddz.selected = {};
  }

  function applyHint(cards) {
    ddz.selected = {};
    // 按令牌逐张匹配 ddz.hand 中尚未选中的同点数位置（处理重复点数）
    cards.forEach(function (c) {
      for (var i = 0; i < ddz.hand.length; i++) {
        if (ddz.hand[i] === c && !ddz.selected[i]) { ddz.selected[i] = true; break; }
      }
    });
    renderHand();
  }

  var poker = { phase: "none", hole: [], last: null };

  function pokerSend(type, extra) {
    if (!ws || ws.readyState !== 1) return;
    var o = { type: type };
    if (extra) for (var k in extra) o[k] = extra[k];
    ws.send(JSON.stringify(o));
  }

  function pokerCard(tok) {
    if (!tok) return "";
    var r = tok.slice(0, -1), s = tok.slice(-1);
    var sym = { s: "♠", h: "♥", d: "♦", c: "♣" }[s] || "";
    var rank = r === "T" ? "10" : r;
    return { text: rank + sym, red: (s === "h" || s === "d") };
  }

  function pokerCardEl(tok) {
    var info = pokerCard(tok);
    var el = document.createElement("span");
    el.className = "card" + (info.red ? " red" : "");
    el.textContent = info.text;
    return el;
  }

  function fmtBB(n) {
    if (n == null) return "0";
    return (Math.round(n * 10) / 10).toString();
  }

  function renderPoker(state) {
    if (!state) return;
    poker.last = state;
    poker.phase = state.phase;
    var table = $("pokertable");
    var pokerQuit = $("pokerquit");
    if (state.phase === "none" || !state.phase) {
      table.style.display = "none";
      pokerQuit.style.display = "none";
      $("pokerboard").innerHTML = ""; $("pokerseats").innerHTML = ""; $("pokerbtns").innerHTML = ""; $("pokerpot").textContent = "";
      poker.hole = [];
      return;
    }
    var wasBottom = atBottom();
    table.style.display = "block";
    var me = nick;
    var seats = state.seats || [];
    var mySeat = null;
    seats.forEach(function (s) { if (s && s.nick === me) mySeat = s; });
    var isSeated = !!mySeat;
    pokerQuit.style.display = (isSeated && state.phase !== "waiting" && state.phase !== "none") ? "" : "none";

    // 公共牌（+ 自己底牌）
    var boardBox = $("pokerboard");
    boardBox.innerHTML = "";
    var lbl = document.createElement("span"); lbl.textContent = "公共牌 "; boardBox.appendChild(lbl);
    (state.board || []).forEach(function (c) { boardBox.appendChild(pokerCardEl(c)); });
    if (poker.hole && poker.hole.length) {
      var ml = document.createElement("span"); ml.textContent = "  我的手牌 "; boardBox.appendChild(ml);
      poker.hole.forEach(function (c) { boardBox.appendChild(pokerCardEl(c)); });
    }

    // 底池
    $("pokerpot").textContent = "底池 " + fmtBB(state.pot) + "bb" + (state.currentBet ? "（当前下注 " + fmtBB(state.currentBet) + "bb）" : "");

    // 座位
    var seatsBox = $("pokerseats");
    seatsBox.innerHTML = "";
    seats.forEach(function (s) {
      if (!s) return;
      var el = document.createElement("div");
      el.className = "seat" + (state.toAct === s.seat ? " act" : "") + (s.hasFolded ? " fold" : "");
      var name = document.createElement("span");
      name.textContent = s.nick + " " + fmtBB(s.stack) + "bb";
      el.appendChild(name);
      if (s.pos) { var tg = document.createElement("span"); tg.className = "tag"; tg.textContent = s.pos; el.appendChild(tg); }
      var st = "";
      if (s.hasFolded) st = " 弃";
      else if (s.isAllIn) st = " 全下";
      else if (s.streetBet) st = " 下" + fmtBB(s.streetBet);
      if (st) { var stEl = document.createElement("span"); stEl.textContent = st; el.appendChild(stEl); }
      if (s.hole) { s.hole.forEach(function (c) { el.appendChild(pokerCardEl(c)); }); }
      seatsBox.appendChild(el);
    });

    // 按钮区
    var btns = $("pokerbtns");
    btns.innerHTML = "";
    function addBtn(label, fn) { var b = document.createElement("button"); b.textContent = label; b.onclick = fn; btns.appendChild(b); }
    if (state.phase === "waiting") {
      if (!isSeated) addBtn("加入牌桌", function () { pokerSend("poker_join"); });
      if (isSeated) addBtn("开始游戏", function () { pokerSend("poker_next"); });
      addBtn("取消", function () { pokerSend("poker_cancel"); });
    } else if (state.phase === "settled") {
      if (mySeat && mySeat.stack > 0) addBtn("下一手", function () { pokerSend("poker_next"); });
      if (mySeat && mySeat.stack === 0) addBtn("buy-in（+50bb）", function () { pokerSend("poker_buyin"); });
      if (!isSeated) addBtn("加入牌桌", function () { pokerSend("poker_join"); });
    } else if (state.toAct != null && mySeat && state.toAct === mySeat.seat) {
      var toCall = (state.currentBet || 0) - (mySeat.streetBet || 0);
      if (toCall <= 0) addBtn("过牌", function () { pokerSend("poker_action", { action: "check" }); });
      else addBtn("跟注 " + fmtBB(Math.min(toCall, mySeat.stack)) + "bb", function () { pokerSend("poker_action", { action: "call" }); });
      var input = document.createElement("input");
      input.type = "number"; input.step = "0.5";
      var minTo = (state.currentBet ? state.currentBet + (state.minRaise || 1) : (state.minRaise || 1));
      input.value = fmtBB(minTo); input.min = fmtBB(minTo);
      btns.appendChild(input);
      function inputAmount() { return Math.round(Number(input.value) * 2) / 2; }
      if (!state.currentBet) addBtn("下注", function () { pokerSend("poker_action", { action: "bet", amount: inputAmount() }); });
      else addBtn("加注到", function () { pokerSend("poker_action", { action: "raise", amount: inputAmount() }); });
      addBtn("½池", function () { var half = (state.currentBet || 0) + (state.pot || 0) / 2; input.value = fmtBB(half); });
      addBtn("全下", function () { input.value = fmtBB(mySeat.stack + (mySeat.streetBet || 0)); });
      addBtn("弃牌", function () { pokerSend("poker_action", { action: "fold" }); });
    }
    if (wasBottom) { if (window.requestAnimationFrame) requestAnimationFrame(scrollToBottom); else scrollToBottom(); }
  }

  function addChat(n, t, ts) {
    var wasBottom = atBottom();
    var div = document.createElement("div");
    div.className = "msg";
    div.dataset.ts = ts;
    var head = document.createElement("div");
    head.className = "head";
    var s = document.createElement("span");
    s.className = "nick";
    s.textContent = n;
    var tm = document.createElement("span");
    tm.className = "time";
    tm.textContent = fmtTime(ts);
    head.appendChild(s); head.appendChild(tm);
    var b = document.createElement("div");
    b.className = "body";
    // 全项目唯一允许用 HTML 承载服务端文本的位置。renderMd 先按行识别块级结构
    // （h1-h6/ul/ol/li/pre/blockquote/hr/p），行内容再整体转义后仅对白名单标记
    // （strong/em/code/del/a/img）套标签，标签均由常量拼接、无属性入口，
    // 故此处 innerHTML 安全。其余位置（昵称、系统消息、牌面等）保持 textContent，勿改。
    // renderMd 为 null 时（见文件顶部动态 import 的降级说明）退化为纯文本，
    // 保证聊天这一核心功能不依赖静态资源能否取到。
    if (renderMd) {
      b.innerHTML = renderMd(t);
    } else {
      b.textContent = t;
    }
    div.appendChild(head); div.appendChild(b);
    appendMessageNode(div);
    if (wasBottom) scrollToBottom();
  }
  function addSystem(t) {
    var wasBottom = atBottom();
    var div = document.createElement("div");
    div.className = "sys";
    div.textContent = t;
    appendMessageNode(div);
    if (wasBottom) scrollToBottom();
  }

  var imageQueue = null;
  var pendingUi = {};
  var imageUploadConfig = {};
  try {
    if (window.PTNOOK_IMAGE_UPLOAD_CONFIG && typeof window.PTNOOK_IMAGE_UPLOAD_CONFIG === "object") {
      imageUploadConfig = window.PTNOOK_IMAGE_UPLOAD_CONFIG;
    }
  } catch (_) {}

  function uploadImageBlob(blob, opts) {
    return imageUploadLib.uploadImageViaXHR(blob, {
      room: room,
      signal: opts && opts.signal,
      onProgress: opts && opts.onProgress,
    });
  }

  function sendImageViaWs(item) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify({ type: "chat", text: item.text || ("![](" + item.url + ")") }));
      return true;
    } catch (_) {
      return false;
    }
  }

  function pendingStatusText(item) {
    if (item.status === "queued") return "排队中…";
    if (item.status === "uploading") {
      if (typeof item.progress !== "number") return "图片上传中…";
      var pct = Math.max(0, Math.min(100, Math.round(item.progress * 100)));
      if (pct >= 100) return "图片上传中…（等待图床处理）";
      return "图片上传中… " + pct + "%";
    }
    if (item.status === "waiting") return "图片已上传，等待连接后发送…";
    if (item.status === "failed") return "图片上传失败";
    if (item.status === "sent") return "已发送";
    return "";
  }

  function createPendingRow(item) {
    var wrap = document.createElement("div");
    wrap.className = "msg pending-msg";
    wrap.dataset.pendingId = item.id;
    var head = document.createElement("div");
    head.className = "head";
    var s = document.createElement("span");
    s.className = "nick";
    s.textContent = nick || "我";
    var tm = document.createElement("span");
    tm.className = "time";
    tm.textContent = "图片";
    head.appendChild(s); head.appendChild(tm);
    var body = document.createElement("div");
    body.className = "body";
    if (item.previewUrl) {
      var img = document.createElement("img");
      img.className = "pending-preview";
      img.alt = "待发送图片预览";
      img.src = item.previewUrl;
      body.appendChild(img);
    }
    var status = document.createElement("div");
    status.className = "pending-status";
    var bar = document.createElement("div");
    bar.className = "pending-progress";
    var fill = document.createElement("div");
    fill.className = "pending-progress-fill";
    bar.appendChild(fill);
    var err = document.createElement("div");
    err.className = "pending-error";
    err.style.display = "none";
    var actions = document.createElement("div");
    actions.className = "pending-actions";
    var retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.textContent = "重试";
    retryBtn.onclick = function () { if (imageQueue) imageQueue.retry(item.id); };
    var removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "secondary";
    removeBtn.onclick = function () { if (imageQueue) imageQueue.remove(item.id); };
    actions.appendChild(retryBtn); actions.appendChild(removeBtn);
    body.appendChild(status); body.appendChild(bar); body.appendChild(err); body.appendChild(actions);
    wrap.appendChild(head); wrap.appendChild(body);
    return {
      el: wrap,
      statusEl: status,
      bar: bar,
      fill: fill,
      errEl: err,
      retryBtn: retryBtn,
      removeBtn: removeBtn,
      previewUrl: item.previewUrl || "",
    };
  }

  function updatePendingRow(ui, item) {
    ui.el.dataset.status = item.status;
    ui.statusEl.textContent = pendingStatusText(item);
    if (item.status === "uploading") {
      ui.bar.style.display = "block";
      if (typeof item.progress === "number") {
        ui.fill.classList.remove("indeterminate");
        ui.fill.style.width = Math.max(0, Math.min(100, Math.round(item.progress * 100))) + "%";
      } else {
        ui.fill.classList.add("indeterminate");
        ui.fill.style.width = "";
      }
    } else if (item.status === "waiting") {
      ui.bar.style.display = "block";
      ui.fill.classList.remove("indeterminate");
      ui.fill.style.width = "100%";
    } else {
      ui.bar.style.display = "none";
    }
    if (item.status === "failed") {
      ui.errEl.textContent = item.error || "图片上传失败";
      ui.errEl.style.display = "block";
    } else {
      ui.errEl.textContent = "";
      ui.errEl.style.display = "none";
    }
    ui.retryBtn.style.display = item.status === "failed" ? "" : "none";
    ui.removeBtn.textContent = item.status === "failed" || item.status === "sent" ? "移除" : "取消";
  }

  function destroyPendingRow(id) {
    var ui = pendingUi[id];
    if (!ui) return;
    if (ui.previewUrl) {
      try { URL.revokeObjectURL(ui.previewUrl); } catch (_) {}
    }
    if (ui.el.parentNode) ui.el.parentNode.removeChild(ui.el);
    delete pendingUi[id];
  }

  function syncPendingDom(items) {
    var box = $("messages");
    var seen = {};
    for (var i = 0; i < items.length; i++) {
      var item = items[i];
      seen[item.id] = true;
      var ui = pendingUi[item.id];
      if (!ui) {
        ui = createPendingRow(item);
        pendingUi[item.id] = ui;
        box.appendChild(ui.el);
      }
      updatePendingRow(ui, item);
    }
    Object.keys(pendingUi).forEach(function (id) {
      if (!seen[id]) destroyPendingRow(id);
    });
  }

  function reconcileSentPending(n, t) {
    if (!imageQueue || n !== nick) return;
    var items = imageQueue.getItems();
    for (var i = 0; i < items.length; i++) {
      if (items[i].status === "sent" && t.indexOf("![](" + items[i].url + ")") !== -1) {
        imageQueue.remove(items[i].id);
        return;
      }
    }
  }

  function queueImageFile(file) {
    if (!imageQueue || !file) return;
    var wasBottom = atBottom();
    var previewUrl = "";
    try { previewUrl = URL.createObjectURL(file); } catch (_) {}
    try {
      imageQueue.enqueue(file, { previewUrl: previewUrl });
    } catch (_) {
      if (previewUrl) {
        try { URL.revokeObjectURL(previewUrl); } catch (_) {}
      }
      return;
    }
    if (wasBottom) scrollToBottom();
  }

  if (imagesEnabled && imageUploadLib) {
    imageQueue = imageUploadLib.createUploadQueue({
      config: imageUploadConfig,
      prepare: function (file, ctx) {
        return imageUploadLib.prepareImage(file, (ctx && ctx.config) || imageUploadConfig);
      },
      upload: uploadImageBlob,
      send: sendImageViaWs,
    });
    imageQueue.subscribe(syncPendingDom);
    $("imagePick").style.display = "";
    $("imagePick").onclick = function () { $("imageFile").click(); };
    $("imageFile").onchange = function () {
      var files = $("imageFile").files || [];
      for (var i = 0; i < files.length; i++) {
        if (String(files[i].type || "").indexOf("image/") === 0) queueImageFile(files[i]);
      }
      $("imageFile").value = "";
    };
  }

  $("text").addEventListener("paste", function (e) {
    if (!imagesEnabled || !imageQueue) return; // 未配置图床：交给浏览器默认粘贴
    var items = e.clipboardData && e.clipboardData.items;
    if (!items) return;
    var files = [];
    for (var i = 0; i < items.length; i++) {
      if (items[i].kind === "file" && String(items[i].type || "").indexOf("image/") === 0) {
        var file = items[i].getAsFile();
        if (file) files.push(file);
      }
    }
    if (!files.length) return;
    e.preventDefault();
    for (var j = 0; j < files.length; j++) queueImageFile(files[j]);
  });

  function sendMessage() {
    var t = $("text").value.trim();
    if (!t || !ws || ws.readyState !== 1) return;
    if (t === "/ddz") {
      ws.send(JSON.stringify({ type: "ddz_start" }));
      $("text").value = "";
      return;
    }
    if (t === "/poker") {
      ws.send(JSON.stringify({ type: "poker_start" }));
      $("text").value = "";
      return;
    }
    ws.send(JSON.stringify({ type: "chat", text: t }));
    $("text").value = "";
  }

  $("composer").onsubmit = function (e) {
    e.preventDefault();
    sendMessage();
  };
  $("text").addEventListener("keydown", function (e) {
    if (e.isComposing) return;
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendMessage();
    }
  });

  window.addEventListener("blur", function () {
    if (room) markRead();
  });
  window.addEventListener("focus", function () {
    if (room) showDivider(lsGet());
  });
  window.addEventListener("beforeunload", function () {
    if (room) markRead();
    stopScreenOnPageClose();
  });
  window.addEventListener("pagehide", function () {
    stopScreenOnPageClose();
  });
})();
</script>
</body>
</html>`;
}
