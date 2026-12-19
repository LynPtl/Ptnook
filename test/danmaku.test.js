import { env, SELF } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import {
  DanmakuBoard,
  DANMAKU_MAX_ITEMS,
  DANMAKU_TEXT_MAX,
  DANMAKU_RATE_MAX,
  DANMAKU_CLIENT_TYPES,
  sanitizeDanmakuText,
  danmakuParticipantRole,
  danmakuMsg,
  danmakuHistoryMsg,
  danmakuErrorMsg,
} from "../src/danmaku.js";
import {
  DANMAKU_PANEL,
  panelLimits,
  clampPanelRect,
  defaultPanelRect,
  resizePanelRect,
  anchorPanelRect,
  placePanelRect,
  trimDanmakuItems,
} from "../public/danmaku.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openWSCollect(room, nick) {
  const url = `https://example.com/room/${room}?nick=${encodeURIComponent(nick)}`;
  const res = await SELF.fetch(url, { headers: { Upgrade: "websocket" } });
  const ws = res.webSocket;
  const msgs = [];
  ws.addEventListener("message", (e) => { msgs.push(JSON.parse(e.data)); });
  ws.accept();
  return { ws, msgs };
}

async function waitFor(pred, timeout = 2000) {
  const start = Date.now();
  while (true) {
    const value = pred();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error("waitFor timeout");
    await sleep(10);
  }
}

function send(ctx, obj) {
  ctx.ws.send(JSON.stringify(obj));
}

function waitMsg(ctx, from, type, timeout = 2000) {
  return waitFor(() => ctx.msgs.slice(from).find((m) => m.type === type), timeout);
}

// 发一条弹幕并等自己的回执（按文本精确匹配），保证下一条一定排在这一条之后。
async function postDanmaku(ctx, sessionId, text) {
  const from = ctx.msgs.length;
  send(ctx, { type: "danmaku_send", sessionId, text });
  return waitFor(() => ctx.msgs.slice(from).find((m) => m.type === "danmaku_msg" && m.text === text.trim()));
}

async function ready(ctx) {
  const hello = await waitFor(() => ctx.msgs.find((m) => m.type === "screen_hello"));
  return hello.peerId;
}

async function startShare(ctx) {
  const from = ctx.msgs.length;
  send(ctx, { type: "screen_start" });
  return waitFor(() => ctx.msgs.slice(from).find((m) => m.type === "screen_state" && m.active));
}

async function watchShare(ctx, sessionId) {
  const from = ctx.msgs.length;
  send(ctx, { type: "screen_watch", sessionId });
  return waitFor(() => ctx.msgs.slice(from).filter((m) => m.type === "screen_state").pop());
}

async function page() {
  const res = await SELF.fetch("https://example.com/");
  return res.text();
}

describe("弹幕板（服务端纯逻辑）", () => {
  it("只保留最新 30 条，顺序不变", () => {
    const board = new DanmakuBoard();
    for (let i = 1; i <= 35; i++) board.post({ from: "p1", nick: "A", role: "viewer", text: "m" + i, ts: i });
    expect(board.items).toHaveLength(DANMAKU_MAX_ITEMS);
    expect(board.items[0].text).toBe("m6");
    expect(board.items[29].text).toBe("m35");
  });

  it("文本清洗：去首尾空白、空内容拒绝、裁剪到 200 字且不留下半个代理对", () => {
    expect(sanitizeDanmakuText("  hi  ")).toBe("hi");
    expect(sanitizeDanmakuText("   ")).toBeNull();
    expect(sanitizeDanmakuText("")).toBeNull();
    expect(sanitizeDanmakuText(null)).toBeNull();
    expect(sanitizeDanmakuText(123)).toBeNull();
    expect(sanitizeDanmakuText("a".repeat(250))).toHaveLength(DANMAKU_TEXT_MAX);
    // 1 个字母 + 150 个 emoji：第 200 个码元正好落在某个 emoji 的高位代理上，必须去掉。
    const cut = sanitizeDanmakuText("a" + "😀".repeat(150));
    expect(cut.length).toBe(199);
    expect(/[\uD800-\uDBFF]$/.test(cut)).toBe(false);
  });

  it("非法内容不写入；快照是副本", () => {
    const board = new DanmakuBoard();
    expect(board.post({ from: "", nick: "A", role: "viewer", text: "x", ts: 1 })).toBeNull();
    expect(board.post({ from: "p", nick: "A", role: "viewer", text: "   ", ts: 1 })).toBeNull();
    expect(board.items).toHaveLength(0);
    const item = board.post({ from: "p", nick: "A", role: "host", text: "orig", ts: 2 });
    expect(item).toEqual({ from: "p", nick: "A", role: "host", text: "orig", ts: 2 });
    const snap = board.snapshot();
    snap[0].text = "changed";
    expect(board.items[0].text).toBe("orig");
  });

  it("恢复：逐条校验、丢弃非法项、只留最新 30 条；sessionId 非法则拒绝", () => {
    const board = new DanmakuBoard();
    const items = [];
    for (let i = 1; i <= 40; i++) items.push({ from: "p", nick: "A", role: "viewer", text: "m" + i, ts: i });
    items.push({ from: "", text: "无发送者" }, { from: "p", text: "   " }, null, "str", { text: "无发送者" });
    expect(board.restore("s1", items)).toBe(true);
    expect(board.sessionId).toBe("s1");
    expect(board.items).toHaveLength(30);
    expect(board.items[0].text).toBe("m11");
    expect(board.items[29].text).toBe("m40");
    expect(board.restore("", [])).toBe(false);
    expect(board.restore("s2", undefined)).toBe(true);
    expect(board.sessionId).toBe("s2");
    expect(board.items).toEqual([]);
  });

  it("换场与散场：reset 绑定新会话并清空", () => {
    const board = new DanmakuBoard();
    board.reset("s1");
    board.post({ from: "p", nick: "A", role: "viewer", text: "x", ts: 1 });
    board.reset("s2");
    expect(board.sessionId).toBe("s2");
    expect(board.items).toEqual([]);
    board.reset(null);
    expect(board.sessionId).toBeNull();
  });

  it("只有共享者与观看者算参与者", () => {
    const session = { active: true, hostPeerId: "h", viewers: new Map([["v1", { peerId: "v1" }]]) };
    expect(danmakuParticipantRole(session, "h")).toBe("host");
    expect(danmakuParticipantRole(session, "v1")).toBe("viewer");
    expect(danmakuParticipantRole(session, "x")).toBeNull();
    expect(danmakuParticipantRole({ ...session, active: false }, "h")).toBeNull();
    expect(danmakuParticipantRole(null, "h")).toBeNull();
  });

  it("消息构造：字段齐全，客户端只能发 danmaku_send", () => {
    const item = { from: "p1", nick: "A", role: "host", text: "hi", ts: 5 };
    expect(JSON.parse(danmakuMsg("s1", item))).toEqual({
      type: "danmaku_msg", sessionId: "s1", from: "p1", nick: "A", role: "host", text: "hi", ts: 5,
    });
    expect(JSON.parse(danmakuHistoryMsg("s1", [item]))).toEqual({ type: "danmaku_history", sessionId: "s1", items: [item] });
    expect(JSON.parse(danmakuErrorMsg("x"))).toEqual({ type: "danmaku_error", text: "x" });
    expect([...DANMAKU_CLIENT_TYPES]).toEqual(["danmaku_send"]);
  });
});

describe("ChatRoom 弹幕通道", () => {
  it("共享者与观看者互发弹幕，双方都收到；不进聊天历史，也不产生聊天消息", async () => {
    const host = await openWSCollect("dm-1", "主播");
    const viewer = await openWSCollect("dm-1", "观众");
    const outsider = await openWSCollect("dm-1", "路人");
    const hostPeer = await ready(host);
    const viewerPeer = await ready(viewer);
    const state = await startShare(host);
    await watchShare(viewer, state.sessionId);

    let vFrom = viewer.msgs.length;
    let hFrom = host.msgs.length;
    const oFrom = outsider.msgs.length;
    const vGot = await postDanmaku(viewer, state.sessionId, "  你好  ");
    const hGot = await waitMsg(host, hFrom, "danmaku_msg");
    expect(vGot).toMatchObject({ sessionId: state.sessionId, from: viewerPeer, nick: "观众", role: "viewer", text: "你好" });
    expect(hGot).toMatchObject({ from: viewerPeer, nick: "观众", role: "viewer", text: "你好" });
    expect(typeof vGot.ts).toBe("number");

    vFrom = viewer.msgs.length;
    hFrom = host.msgs.length;
    const hGot2 = await postDanmaku(host, state.sessionId, "欢迎");
    const vGot2 = await waitMsg(viewer, vFrom, "danmaku_msg");
    expect(hGot2).toMatchObject({ from: hostPeer, nick: "主播", role: "host", text: "欢迎" });
    expect(vGot2).toMatchObject({ from: hostPeer, role: "host", text: "欢迎" });

    await sleep(100);
    expect(outsider.msgs.slice(oFrom).some((m) => m.type === "danmaku_msg")).toBe(false);
    expect(host.msgs.slice(hFrom).some((m) => m.type === "chat")).toBe(false);
    expect(viewer.msgs.slice(vFrom).some((m) => m.type === "chat")).toBe(false);

    const late = await openWSCollect("dm-1", "后来者");
    const hist = await waitFor(() => late.msgs.find((m) => m.type === "history"));
    expect(hist.items.some((it) => it.text.includes("你好") || it.text.includes("欢迎"))).toBe(false);
    host.ws.close(); viewer.ws.close(); outsider.ws.close(); late.ws.close();
  });

  it("房间里的其他人不能发弹幕", async () => {
    const host = await openWSCollect("dm-2", "主播");
    const outsider = await openWSCollect("dm-2", "路人");
    const state = await startShare(host);
    const from = outsider.msgs.length;
    send(outsider, { type: "danmaku_send", sessionId: state.sessionId, text: "hi" });
    const err = await waitMsg(outsider, from, "danmaku_error");
    expect(err.text).toContain("共享者和观看者");
    expect(host.msgs.some((m) => m.type === "danmaku_msg")).toBe(false);
    host.ws.close(); outsider.ws.close();
  });

  it("没有共享、sessionId 不匹配、伪造服务端消息、空内容都被拒", async () => {
    const a = await openWSCollect("dm-3", "A");
    await ready(a);
    let from = a.msgs.length;
    send(a, { type: "danmaku_send", sessionId: "nope", text: "x" });
    let err = await waitMsg(a, from, "danmaku_error");
    expect(err.text).toContain("没有屏幕共享");

    const state = await startShare(a);
    from = a.msgs.length;
    send(a, { type: "danmaku_send", sessionId: "other-session", text: "x" });
    err = await waitMsg(a, from, "danmaku_error");
    expect(err.text).toContain("已结束");

    from = a.msgs.length;
    send(a, { type: "danmaku_msg", sessionId: state.sessionId, text: "x" });
    err = await waitMsg(a, from, "danmaku_error");
    expect(err.text).toContain("未知");

    from = a.msgs.length;
    send(a, { type: "danmaku_send", sessionId: state.sessionId, text: "   " });
    err = await waitMsg(a, from, "danmaku_error");
    expect(err.text).toContain("不能为空");
    expect(a.msgs.some((m) => m.type === "danmaku_msg")).toBe(false);
    a.ws.close();
  });

  it("新观看者入座收到最近 30 条历史；超过 30 条只给最新的", async () => {
    const host = await openWSCollect("dm-4", "主播");
    const viewer = await openWSCollect("dm-4", "观众");
    const state = await startShare(host);
    await watchShare(viewer, state.sessionId);
    // 两人各发 18 条（单人限流 30 条/10 秒），合计 36 条；逐条等回执，顺序确定为 h1,v1,h2,v2…
    for (let i = 1; i <= 18; i++) {
      await postDanmaku(host, state.sessionId, "h" + i);
      await postDanmaku(viewer, state.sessionId, "v" + i);
    }
    const late = await openWSCollect("dm-4", "后来者");
    const from = late.msgs.length;
    await watchShare(late, state.sessionId);
    const hist = await waitMsg(late, from, "danmaku_history");
    expect(hist.sessionId).toBe(state.sessionId);
    expect(hist.items).toHaveLength(DANMAKU_MAX_ITEMS);
    // 36 条里淘汰最早的 6 条（h1,v1,h2,v2,h3,v3），从第 7 条 h4 开始。
    expect(hist.items[0].text).toBe("h4");
    expect(hist.items[1].text).toBe("v4");
    expect(hist.items[29].text).toBe("v18");
    expect(hist.items.every((it) => typeof it.from === "string" && typeof it.ts === "number")).toBe(true);
    host.ws.close(); viewer.ws.close(); late.ws.close();
  });

  it("共享结束后弹幕清空：旧 sessionId 被拒，新一场历史为空", async () => {
    const host = await openWSCollect("dm-5", "主播");
    const viewer = await openWSCollect("dm-5", "观众");
    let state = await startShare(host);
    await watchShare(viewer, state.sessionId);
    let from = viewer.msgs.length;
    send(viewer, { type: "danmaku_send", sessionId: state.sessionId, text: "旧弹幕" });
    await waitMsg(viewer, from, "danmaku_msg");

    send(host, { type: "screen_stop", sessionId: state.sessionId });
    await waitFor(() => host.msgs.find((m) => m.type === "screen_state" && !m.active));
    from = viewer.msgs.length;
    send(viewer, { type: "danmaku_send", sessionId: state.sessionId, text: "过期" });
    let err = await waitMsg(viewer, from, "danmaku_error");
    expect(err.text).toContain("没有屏幕共享");

    state = await startShare(host);
    from = viewer.msgs.length;
    await watchShare(viewer, state.sessionId);
    const hist = await waitMsg(viewer, from, "danmaku_history");
    expect(hist.sessionId).toBe(state.sessionId);
    expect(hist.items).toEqual([]);
    host.ws.close(); viewer.ws.close();
  });

  it("停止观看后不能再发弹幕", async () => {
    const host = await openWSCollect("dm-6", "主播");
    const viewer = await openWSCollect("dm-6", "观众");
    const state = await startShare(host);
    await watchShare(viewer, state.sessionId);
    send(viewer, { type: "screen_leave", sessionId: state.sessionId });
    await waitFor(() => host.msgs.find((m) => m.type === "screen_viewer_left"));
    const from = viewer.msgs.length;
    send(viewer, { type: "danmaku_send", sessionId: state.sessionId, text: "x" });
    const err = await waitMsg(viewer, from, "danmaku_error");
    expect(err.text).toContain("共享者和观看者");
    host.ws.close(); viewer.ws.close();
  });

  it("超长弹幕裁剪到 200 字", async () => {
    const host = await openWSCollect("dm-7", "主播");
    const state = await startShare(host);
    const from = host.msgs.length;
    send(host, { type: "danmaku_send", sessionId: state.sessionId, text: "a".repeat(500) });
    const msg = await waitMsg(host, from, "danmaku_msg");
    expect(msg.text).toHaveLength(DANMAKU_TEXT_MAX);
    expect(msg.text).toBe("a".repeat(DANMAKU_TEXT_MAX));
    host.ws.close();
  });

  it("同一成员 10 秒内超过 30 条被限流", async () => {
    const host = await openWSCollect("dm-8", "主播");
    const state = await startShare(host);
    for (let i = 0; i < DANMAKU_RATE_MAX; i++) {
      await postDanmaku(host, state.sessionId, "m" + i);
    }
    const from = host.msgs.length;
    send(host, { type: "danmaku_send", sessionId: state.sessionId, text: "over" });
    const err = await waitMsg(host, from, "danmaku_error");
    expect(err.text).toContain("频繁");
    host.ws.close();
  });
});

describe("页面弹幕界面", () => {
  it("分享者与观看者状态条都有弹幕按钮；观看区按钮顺序为 全屏 / 悬浮窗 / 弹幕 / 停止观看", async () => {
    const html = await page();
    expect(html).toContain('id="screendanmaku"');
    expect(html).toContain('id="screenviewdanmaku"');
    const head = html.slice(html.indexOf('id="screenviewbtns"'), html.indexOf('id="screenviewstage"'));
    expect(head.indexOf('id="screenfullscreen"')).toBeLessThan(head.indexOf('id="screenfloat"'));
    expect(head.indexOf('id="screenfloat"')).toBeLessThan(head.indexOf('id="screenviewdanmaku"'));
    expect(head.indexOf('id="screenviewdanmaku"')).toBeLessThan(head.indexOf('id="screenviewstop"'));
    // 状态条里的弹幕按钮排在「停止观看」之后
    const bar = html.slice(html.indexOf('id="screenbtns"'), html.indexOf('id="screenview"'));
    expect(bar.indexOf('id="screenunwatch"')).toBeLessThan(bar.indexOf('id="screendanmaku"'));
  });

  it("面板没有透明度控件，但有边缘缩放手柄、空态文案与输入区", async () => {
    const html = await page();
    const css = html.slice(html.indexOf("var DANMAKU_CSS = ["), html.indexOf('].join("\\n")'));
    expect(css.length).toBeGreaterThan(200);
    expect(css).toContain(".dm-handle.dm-h-w");
    expect(css).toContain(".dm-handle.dm-h-se");
    expect(css).not.toContain("opacity");
    expect(css).not.toMatch(/input\[type=range\]/);
    expect(html).not.toContain('type="range"');
    expect(html).toContain("展示本场直播弹幕评论等互动消息");
    expect(html).toContain("请输入文字");
    expect(html).toContain("直播互动");
    // 面板只有右上角一个关闭键，没有返回/收起键
    expect(html).toContain('close.textContent = "✕";');
    expect(html).not.toContain("↩");
    expect(html).not.toContain("dm-collapsed");
    expect(html).not.toContain("收起或展开");
  });

  it("弹幕默认关闭；打开时才挂载面板，关闭后恢复画面；主播用悬浮框", async () => {
    const html = await page();
    expect(html).toContain('import("/danmaku.js")');
    expect(html).toContain("function setDanmakuOpen(open)");
    expect(html).toContain("function resetDanmaku()");
    expect(html).toContain("function openHostDanmakuWindow()");
    expect(html).toContain("documentPictureInPicture.requestWindow({ width: 360, height: 460 })");
    expect(html).toContain("function applyDanmakuDock()");
    // 面板消息只走 textContent，不拼 HTML
    expect(html).toContain('t.textContent = it.text;');
    expect(html).toContain("dm-inner");
  });
});

describe("弹幕面板几何（前端纯逻辑）", () => {
  const bounds = { w: 1200, h: 700 };

  it("停靠默认贴右侧整列（宽 280）；悬浮默认在右下角，高度约 62%", () => {
    const dock = defaultPanelRect("dock", bounds, panelLimits(bounds, "dock"));
    expect(dock).toEqual({ x: 1200 - 12 - 280, y: 12, w: 280, h: 700 - 24 });
    const overlay = defaultPanelRect("overlay", bounds, panelLimits(bounds, "overlay"));
    expect(overlay).toEqual(dock);
    const float = defaultPanelRect("float", bounds, panelLimits(bounds, "float"));
    expect(float.w).toBe(280);
    expect(float.h).toBe(Math.round(700 * DANMAKU_PANEL.floatHeightRatio));
    expect(float.x).toBe(1200 - 12 - 280);
    expect(float.y).toBe(700 - 12 - float.h);
  });

  it("停靠模式给画面留出至少 120px；容器过小时最小宽度跟着缩", () => {
    expect(panelLimits(bounds, "dock").maxW).toBe(1200 - 24 - 120);
    expect(panelLimits(bounds, "overlay").maxW).toBe(1200 - 24);
    const tiny = { w: 300, h: 200 };
    const lim = panelLimits(tiny, "dock");
    expect(lim.maxW).toBe(300 - 24 - 120);
    expect(lim.minW).toBe(lim.maxW);
    expect(lim.minH).toBeLessThanOrEqual(lim.maxH);
  });

  it("拖动左缘只改宽度、右缘不动；不越界、不小于最小宽度", () => {
    const lim = panelLimits(bounds, "dock");
    const start = { x: 908, y: 12, w: 280, h: 676 };
    expect(resizePanelRect(start, "w", -100, 0, bounds, lim)).toEqual({ x: 808, y: 12, w: 380, h: 676 });
    const narrower = resizePanelRect(start, "w", 1000, 0, bounds, lim);
    expect(narrower.x + narrower.w).toBe(start.x + start.w);
    expect(narrower.w).toBe(DANMAKU_PANEL.minWidth);
    const beyond = resizePanelRect(start, "w", -5000, 0, bounds, lim);
    expect(beyond.x).toBe(DANMAKU_PANEL.margin);
    expect(beyond.w).toBe(lim.maxW);
  });

  it("拖动上缘只改高度、下缘不动；拖右下角同时改宽高；右缘不越出容器", () => {
    const lim = panelLimits(bounds, "overlay");
    const start = { x: 500, y: 300, w: 300, h: 200 };
    expect(resizePanelRect(start, "n", 0, -50, bounds, lim)).toEqual({ x: 500, y: 250, w: 300, h: 250 });
    expect(resizePanelRect(start, "se", 40, 30, bounds, lim)).toEqual({ x: 500, y: 300, w: 340, h: 230 });
    const east = resizePanelRect(start, "e", 5000, 0, bounds, lim);
    expect(east.x + east.w).toBe(bounds.w - DANMAKU_PANEL.margin);
    const north = resizePanelRect(start, "n", 0, -5000, bounds, lim);
    expect(north.y).toBe(DANMAKU_PANEL.margin);
    expect(north.y + north.h).toBe(start.y + start.h);
  });

  it("锚点记录：容器变大后仍贴右下角；autoH 的整列面板高度跟随容器", () => {
    const rect = { x: 908, y: 12, w: 280, h: 676 };
    const anchor = anchorPanelRect(rect, bounds, true);
    expect(anchor).toEqual({ w: 280, h: 676, right: 12, bottom: 12, autoH: true });
    const bigger = { w: 1600, h: 900 };
    expect(placePanelRect(anchor, bigger, panelLimits(bigger, "overlay"))).toEqual({ x: 1308, y: 12, w: 280, h: 876 });
    const fixed = anchorPanelRect({ x: 908, y: 488, w: 280, h: 200 }, bounds, false);
    expect(placePanelRect(fixed, bigger, panelLimits(bigger, "overlay"))).toEqual({ x: 1308, y: 688, w: 280, h: 200 });
  });

  it("clampPanelRect：越界与过小矩形被收进容器", () => {
    const lim = panelLimits(bounds, "overlay");
    expect(clampPanelRect({ x: -50, y: -50, w: 10, h: 10 }, bounds, lim)).toEqual({ x: 12, y: 12, w: 220, h: 160 });
    expect(clampPanelRect({ x: 5000, y: 5000, w: 5000, h: 5000 }, bounds, lim)).toEqual({ x: 12, y: 12, w: 1176, h: 676 });
    expect(clampPanelRect(null, bounds, lim)).toEqual({ x: 12, y: 12, w: 280, h: 676 });
  });

  it("trimDanmakuItems：只留最新 30 条并过滤非法项", () => {
    const items = Array.from({ length: 35 }, (_, i) => ({ text: "m" + i }));
    const out = trimDanmakuItems(items.concat([null, { text: 1 }, "x", { nick: "无正文" }]));
    expect(out).toHaveLength(30);
    expect(out[0].text).toBe("m5");
    expect(out[29].text).toBe("m34");
    expect(trimDanmakuItems("nope")).toEqual([]);
  });
});
