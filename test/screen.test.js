import { env, SELF, runInDurableObject } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { renderPage } from "../src/worker.js";
import {
  ScreenShareSession,
  SCREEN_CLIENT_TYPES,
  SCREEN_RATE_MAX,
  DEFAULT_STUN_URLS,
  normalizeStunUrls,
  inactiveScreenState,
  screenStateMsg,
} from "../src/screen.js";
import {
  SCREEN_CONFIG,
  SCREEN_QUALITY_PRESETS,
  DEFAULT_SCREEN_QUALITY,
  getScreenQualityPreset,
  computeScreenFrameSize,
  serializeIceCandidate,
  chunkFrame,
  FrameReassembler,
  probeFrame,
} from "../public/screen.js";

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

async function ready(ctx) {
  const hello = await waitFor(() => ctx.msgs.find((m) => m.type === "screen_hello"));
  return hello.peerId;
}

function send(ctx, obj) {
  ctx.ws.send(JSON.stringify(obj));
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

function lastState(ctx) {
  return ctx.msgs.filter((m) => m.type === "screen_state").pop();
}

function waitMsg(ctx, from, type, timeout = 2000) {
  return waitFor(() => ctx.msgs.slice(from).find((m) => m.type === type), timeout);
}

describe("屏幕分片协议（前端纯逻辑）", () => {
  it("配置：默认高清 1920x1080、JPEG 0.75、1fps、16KB 分片、Cloudflare STUN", () => {
    expect(SCREEN_CONFIG.maxEdge).toBe(1920);
    expect(SCREEN_CONFIG.maxWidth).toBe(1920);
    expect(SCREEN_CONFIG.maxHeight).toBe(1080);
    expect(SCREEN_CONFIG.jpegQuality).toBe(0.75);
    expect(SCREEN_CONFIG.fps).toBe(1);
    expect(SCREEN_CONFIG.chunkSize).toBe(16 * 1024);
    expect(SCREEN_CONFIG.maxFrameBytes).toBeGreaterThanOrEqual(6 * 1024 * 1024);
    expect(SCREEN_CONFIG.iceServers[0].urls).toContain("stun.cloudflare.com");
  });

  it("清晰度预设：覆盖省流/标准/高清/超清，默认高清 1920x1080 / JPEG 0.75 优于旧版 1280x720 / 0.55", () => {
    expect(DEFAULT_SCREEN_QUALITY).toBe("hd");
    expect(SCREEN_QUALITY_PRESETS.map((p) => p.id)).toEqual(["saver", "standard", "hd", "ultra"]);
    expect(SCREEN_QUALITY_PRESETS.map((p) => [p.label, p.size, p.maxEdge, p.jpegQuality])).toEqual([
      ["省流", "640×360", 640, 0.4],
      ["标准", "1280×720", 1280, 0.65],
      ["高清", "1920×1080", 1920, 0.75],
      ["超清", "2560×1440", 2560, 0.8],
    ]);
    const def = getScreenQualityPreset("hd");
    expect(def.maxEdge).toBeGreaterThan(1280);
    expect(def.jpegQuality).toBeGreaterThan(0.55);
    expect(SCREEN_CONFIG.maxEdge).toBe(def.maxEdge);
    expect(SCREEN_CONFIG.maxWidth).toBe(1920);
    expect(SCREEN_CONFIG.maxHeight).toBe(1080);
    expect(SCREEN_CONFIG.jpegQuality).toBe(def.jpegQuality);
  });

  it("质量选择：已知 id 返回对应预设，未知/空值回退高清", () => {
    expect(getScreenQualityPreset("saver").jpegQuality).toBe(0.4);
    expect(getScreenQualityPreset("standard").maxEdge).toBe(1280);
    expect(getScreenQualityPreset("standard").jpegQuality).toBe(0.65);
    expect(getScreenQualityPreset("ultra").maxEdge).toBe(2560);
    expect(getScreenQualityPreset("ultra").jpegQuality).toBe(0.8);
    expect(getScreenQualityPreset("hd").maxEdge).toBe(1920);
    expect(getScreenQualityPreset("")).toEqual(getScreenQualityPreset("hd"));
    expect(getScreenQualityPreset("4k")).toEqual(getScreenQualityPreset("hd"));
    expect(getScreenQualityPreset(null)).toEqual(getScreenQualityPreset("hd"));
    expect(getScreenQualityPreset(undefined)).toEqual(getScreenQualityPreset("hd"));
  });

  it("缩放计算：保持宽高比、不放大，最长边不超过所选预设上限", () => {
    // 16:9 大屏按预设最长边缩放
    expect(computeScreenFrameSize(3840, 2160, 640)).toEqual({ width: 640, height: 360 });
    expect(computeScreenFrameSize(3840, 2160, 1280)).toEqual({ width: 1280, height: 720 });
    expect(computeScreenFrameSize(3840, 2160, 1920)).toEqual({ width: 1920, height: 1080 });
    expect(computeScreenFrameSize(3840, 2160, 2560)).toEqual({ width: 2560, height: 1440 });
    // 不放大超过源尺寸：1080p 源选超清仍保持 1920x1080
    expect(computeScreenFrameSize(1920, 1080, 2560)).toEqual({ width: 1920, height: 1080 });
    expect(computeScreenFrameSize(320, 180, 640)).toEqual({ width: 320, height: 180 });
    expect(computeScreenFrameSize(640, 360, 1920)).toEqual({ width: 640, height: 360 });
    // 非 16:9：最长边受限，保持宽高比
    expect(computeScreenFrameSize(1080, 1920, 1280)).toEqual({ width: 720, height: 1280 });
    expect(computeScreenFrameSize(1080, 1920, 1920)).toEqual({ width: 1080, height: 1920 });
    expect(computeScreenFrameSize(2560, 1080, 1920)).toEqual({ width: 1920, height: 810 });
    expect(computeScreenFrameSize(1600, 1200, 1280)).toEqual({ width: 1280, height: 960 });
    expect(computeScreenFrameSize(1600, 1200, 1920)).toEqual({ width: 1600, height: 1200 });
    // 源尺寸缺失时退回上限尺寸（16:9）
    expect(computeScreenFrameSize(0, 0, 1920)).toEqual({ width: 1920, height: 1080 });
    expect(computeScreenFrameSize(undefined, undefined, 640)).toEqual({ width: 640, height: 360 });
  });

  it("chunkFrame 写入 frameId/chunkIndex/chunkCount 头，可重组回原字节", () => {
    const frame = new Uint8Array(20000);
    for (let i = 0; i < frame.length; i++) frame[i] = i % 251;
    const chunks = chunkFrame(frame, 7, 16 * 1024);
    expect(chunks.length).toBe(2);
    const v0 = new DataView(chunks[0]);
    expect(v0.getUint32(0)).toBe(7);
    expect(v0.getUint16(4)).toBe(0);
    expect(v0.getUint16(6)).toBe(2);
    expect(chunks[0].byteLength).toBe(8 + 16384);
    const v1 = new DataView(chunks[1]);
    expect(v1.getUint32(0)).toBe(7);
    expect(v1.getUint16(4)).toBe(1);
    expect(v1.getUint16(6)).toBe(2);

    const ra = new FrameReassembler();
    expect(ra.push(chunks[1])).toBeNull();
    const out = ra.push(chunks[0]);
    expect(out).toBeInstanceOf(Uint8Array);
    expect(out.length).toBe(frame.length);
    expect(Array.from(out.slice(0, 20))).toEqual(Array.from(frame.slice(0, 20)));
    expect(out[19999]).toBe(frame[19999]);
  });

  it("outbound ICE candidate 序列化：过滤空/end-of-candidates，正常 candidate 保留字段", () => {
    expect(serializeIceCandidate(null)).toBeNull();
    expect(serializeIceCandidate(undefined)).toBeNull();
    expect(serializeIceCandidate({})).toBeNull();
    expect(serializeIceCandidate({ candidate: "" })).toBeNull();
    expect(serializeIceCandidate({ candidate: "   " })).toBeNull();
    expect(serializeIceCandidate({ candidate: "", sdpMid: "0", sdpMLineIndex: 0 })).toBeNull();
    expect(serializeIceCandidate({ candidate: "candidate:1", toJSON: () => ({ candidate: "" }) })).toEqual({ candidate: "candidate:1" });
    expect(serializeIceCandidate({
      candidate: "candidate:1 1 udp 1 127.0.0.1 1 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "ufrag",
      toJSON() {
        return { candidate: this.candidate, sdpMid: this.sdpMid, sdpMLineIndex: this.sdpMLineIndex, usernameFragment: this.usernameFragment };
      },
    })).toEqual({
      candidate: "candidate:1 1 udp 1 127.0.0.1 1 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
      usernameFragment: "ufrag",
    });
  });

  it("只保留最新帧：未完成的旧帧被新帧丢弃，迟到旧帧忽略", () => {
    const ra = new FrameReassembler();
    const oldChunks = chunkFrame(new Uint8Array([1, 1, 1, 1]), 10, 2); // 2 片
    const newChunks = chunkFrame(new Uint8Array([2, 2, 2, 2]), 11, 2);
    expect(ra.push(oldChunks[0])).toBeNull();
    // 新帧先到齐，旧帧尚未完成 -> 旧帧被丢弃
    expect(ra.push(newChunks[0])).toBeNull();
    const out = ra.push(newChunks[1]);
    expect(Array.from(out)).toEqual([2, 2, 2, 2]);
    // 迟到的旧帧不能再显示
    expect(ra.push(oldChunks[1])).toBeNull();
    expect(ra.push(oldChunks[0])).toBeNull();
  });

  it("拒绝畸形分片、重复分片、超大 chunkCount", () => {
    const ra = new FrameReassembler({ maxChunks: 4, maxFrameBytes: 32 });
    expect(ra.push(new Uint8Array([1, 2, 3]))).toBeNull();
    const good = chunkFrame(new Uint8Array([9, 9]), 1, 1);
    expect(good.length).toBe(2);
    expect(ra.push(good[0])).toBeNull();
    expect(ra.push(good[1])).toEqual(new Uint8Array([9, 9]));
    const dupFrame = chunkFrame(new Uint8Array([5, 5, 5, 5]), 2, 2);
    expect(ra.push(dupFrame[0])).toBeNull();
    expect(ra.push(dupFrame[0])).toBeNull(); // 重复分片被忽略
    expect(ra.push(dupFrame[1])).toEqual(expect.any(Uint8Array));

    const bad = new ArrayBuffer(9);
    const bv = new DataView(bad);
    bv.setUint32(0, 3);
    bv.setUint16(4, 0);
    bv.setUint16(6, 5); // 超过 maxChunks
    expect(ra.push(bad)).toBeNull();

    const mismatch = chunkFrame(new Uint8Array([1, 2, 3, 4]), 4, 2);
    expect(ra.push(mismatch[0])).toBeNull();
    const other = chunkFrame(new Uint8Array([7, 7, 7]), 4, 1); // 新的同 frameId 不同 chunkCount
    expect(ra.push(other[0])).toBeNull();
  });

  it("probeFrame 识别黑帧并生成稳定像素指纹", () => {
    const white = new Uint8ClampedArray(64 * 36 * 4);
    white.fill(255);
    const a = probeFrame(white);
    expect(a.black).toBe(false);
    expect(a.hash).toBe(a.hash >>> 0);
    const b = probeFrame(white);
    expect(b.hash).toBe(a.hash);
    white[0] = 10;
    expect(probeFrame(white).hash).not.toBe(a.hash);

    const black = new Uint8ClampedArray(64 * 36 * 4);
    black.fill(0);
    expect(probeFrame(black).black).toBe(true);
  });
});

describe("屏幕共享状态机（服务端）", () => {
  const make = () => new ScreenShareSession({ now: () => 1000, newId: () => "sid-1" });

  it("同一房间只能有一个共享者；重复 start 被拒", () => {
    const s = make();
    expect(s.start("h1", "A").ok).toBe(true);
    expect(s.active).toBe(true);
    expect(s.payload().host).toEqual({ peerId: "h1", nick: "A" });
    const dup = s.start("h2", "B");
    expect(dup.ok).toBe(false);
    expect(dup.error).toContain("已有成员");
    expect(s.payload().host.peerId).toBe("h1");
    expect(s.payload().startedAt).toBe(1000);
  });

  it("观看者加入/离开、重复 watch 幂等、迟到者按 sessionId 校验", () => {
    const s = make();
    s.start("h1", "A");
    const sid = s.sessionId;
    expect(s.payload().viewerCount).toBe(0);
    const w = s.watch("v1", "B", sid);
    expect(w.ok).toBe(true);
    expect(w.already).toBe(false);
    expect(s.payload().viewerCount).toBe(1);
    const again = s.watch("v1", "B", sid);
    expect(again.ok).toBe(true);
    expect(again.already).toBe(true);
    expect(s.payload().viewerCount).toBe(1);
    expect(s.watch("v2", "C", "stale").ok).toBe(false);
    const left = s.leave("v1", sid);
    expect(left.ok).toBe(true);
    expect(left.viewer.nick).toBe("B");
    expect(s.payload().viewerCount).toBe(0);
    expect(s.leave("v1", sid).ok).toBe(false);
  });

  it("最多 4 个观看者，满员拒绝且离开后可再进", () => {
    const s = make();
    s.start("h1", "A");
    const sid = s.sessionId;
    for (let i = 1; i <= 4; i++) expect(s.watch("v" + i, "V" + i, sid).ok).toBe(true);
    const full = s.watch("v5", "V5", sid);
    expect(full.ok).toBe(false);
    expect(full.error).toContain("4");
    expect(s.payload().viewerCount).toBe(4);
    expect(s.leave("v2", sid).ok).toBe(true);
    expect(s.watch("v5", "V5", sid).ok).toBe(true);
    expect(s.payload().viewerCount).toBe(4);
  });

  it("从 attachment 恢复会话并过滤离线 viewer", () => {
    const s = make();
    const saved = {
      sessionId: "sid-restore",
      startedAt: 123,
      paused: true,
      pauseReason: "源窗口可能已最小化",
      viewers: [{ peerId: "v1", nick: "B" }, { peerId: "v2", nick: "C" }],
    };
    expect(s.restore("h1", "A", saved, new Set(["h1", "v1"]))).toBe(true);
    expect(s.active).toBe(true);
    expect(s.sessionId).toBe("sid-restore");
    expect(s.payload().startedAt).toBe(123);
    expect(s.payload().host).toEqual({ peerId: "h1", nick: "A" });
    expect(s.payload().viewers).toEqual([{ peerId: "v1", nick: "B" }]);
    expect(s.payload().viewerCount).toBe(1);
    expect(s.payload().paused).toBe(true);
    expect(s.payload().pauseReason).toBe("源窗口可能已最小化");
    expect(s.restore("h1", "A", null)).toBe(false);
  });

  it("只有共享者能停止/暂停；停止后清空会话", () => {
    const s = make();
    s.start("h1", "A");
    const sid = s.sessionId;
    s.watch("v1", "B", sid);
    expect(s.stop("v1", sid).ok).toBe(false);
    expect(s.setPaused("v1", sid, true, "x").ok).toBe(false);
    const paused = s.setPaused("h1", sid, true, "源窗口可能已最小化");
    expect(paused.ok).toBe(true);
    expect(s.payload().paused).toBe(true);
    expect(s.payload().pauseReason).toBe("源窗口可能已最小化");
    expect(s.setPaused("h1", sid, false, "").ok).toBe(true);
    expect(s.payload().paused).toBe(false);

    const stopped = s.stop("h1", sid);
    expect(stopped.ok).toBe(true);
    expect(stopped.ended.viewers.map((v) => v.peerId)).toEqual(["v1"]);
    expect(s.active).toBe(false);
    expect(s.payload()).toEqual(inactiveScreenState());
    expect(JSON.parse(screenStateMsg(s)).active).toBe(false);
    expect(s.start("h1", "A").ok).toBe(true); // 结束后可重新开始
  });

  it("信令只允许对端角色，SDP/ICE 目标必须匹配", () => {
    const s = make();
    s.start("h1", "A");
    const sid = s.sessionId;
    s.watch("v1", "B", sid);
    s.watch("v2", "C", sid);

    const offer = s.route("h1", "screen_offer", "v1", sid, { sdp: { type: "offer", sdp: "OFFER" } });
    expect(offer.ok).toBe(true);
    expect(offer.targetPeerId).toBe("v1");
    expect(offer.message).toEqual({ type: "screen_offer", sessionId: sid, from: "h1", sdp: { type: "offer", sdp: "OFFER" } });

    expect(s.route("v1", "screen_offer", "v2", sid, { sdp: { type: "offer", sdp: "X" } }).ok).toBe(false);
    expect(s.route("h1", "screen_offer", "v2", "bad", { sdp: { type: "offer", sdp: "X" } }).ok).toBe(false);
    expect(s.route("h1", "screen_offer", "nobody", sid, { sdp: { type: "offer", sdp: "X" } }).ok).toBe(false);
    expect(s.route("h1", "screen_offer", "v1", sid, { sdp: { type: "answer", sdp: "X" } }).ok).toBe(false);
    expect(s.route("h1", "screen_offer", "v1", sid, { sdp: { type: "offer", sdp: "x".repeat(17000) } }).ok).toBe(false);

    const ans = s.route("v1", "screen_answer", "h1", sid, { sdp: { type: "answer", sdp: "ANSWER" } });
    expect(ans.ok).toBe(true);
    expect(ans.targetPeerId).toBe("h1");
    expect(ans.message.from).toBe("v1");
    expect(s.route("h1", "screen_answer", "v1", sid, { sdp: { type: "answer", sdp: "A" } }).ok).toBe(false);
    expect(s.route("v1", "screen_answer", "v2", sid, { sdp: { type: "answer", sdp: "A" } }).ok).toBe(false);

    const iceHost = s.route("h1", "screen_ice", "v1", sid, { candidate: { candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 } });
    expect(iceHost.ok).toBe(true);
    expect(iceHost.message.candidate).toEqual({ candidate: "candidate:1", sdpMid: "0", sdpMLineIndex: 0 });
    const iceViewer = s.route("v1", "screen_ice", "h1", sid, { candidate: "candidate:2" });
    expect(iceViewer.ok).toBe(true);
    expect(iceViewer.message.candidate).toBe("candidate:2");
    expect(s.route("v1", "screen_ice", "v2", sid, { candidate: "c" }).ok).toBe(false);
    expect(s.route("v1", "screen_ice", "h1", sid, { candidate: "c".repeat(3000) }).ok).toBe(false);

    // 非会话成员（房间内其他人）不能路由任何信令
    expect(s.route("outsider", "screen_ice", "h1", sid, { candidate: "c" }).ok).toBe(false);
    expect(s.route("outsider", "screen_offer", "v1", sid, { sdp: { type: "offer", sdp: "x" } }).ok).toBe(false);
  });

  it("空/end-of-candidates 被忽略：route 返回 noop、状态不变；畸形/超长/越权仍拒绝", () => {
    const s = make();
    s.start("h1", "A");
    const sid = s.sessionId;
    s.watch("v1", "B", sid);
    const before = s.payload();
    for (const cand of [null, undefined, "", "   ", { candidate: "" }, { candidate: "  " }, { candidate: null }, {}]) {
      const hostRes = s.route("h1", "screen_ice", "v1", sid, { candidate: cand });
      expect(hostRes).toEqual({ ok: true, noop: true });
      const viewerRes = s.route("v1", "screen_ice", "h1", sid, { candidate: cand });
      expect(viewerRes).toEqual({ ok: true, noop: true });
    }
    expect(s.payload()).toEqual(before);

    // 真正畸形 / 超长 / 越权 / 过期 session 仍拒绝
    for (const cand of [123, true, [], { candidate: 123 }, { candidate: "x", sdpMid: 5 }, { candidate: "x", sdpMLineIndex: -1 }]) {
      expect(s.route("h1", "screen_ice", "v1", sid, { candidate: cand }).ok).toBe(false);
    }
    expect(s.route("h1", "screen_ice", "v1", sid, { candidate: "x".repeat(2049) }).ok).toBe(false);
    expect(s.route("h1", "screen_ice", "v1", sid, { candidate: { candidate: "x".repeat(2049) } }).ok).toBe(false);
    expect(s.route("h1", "screen_ice", "v1", "stale", { candidate: "" }).ok).toBe(false);
    expect(s.route("outsider", "screen_ice", "v1", sid, { candidate: "" }).ok).toBe(false);
    expect(s.route("v1", "screen_ice", "v2", sid, { candidate: "" }).ok).toBe(false);
    expect(s.payload()).toEqual(before);
  });

  it("客户端消息白名单不包含画面帧或服务端下行类型", () => {
    expect(SCREEN_CLIENT_TYPES.has("screen_start")).toBe(true);
    expect(SCREEN_CLIENT_TYPES.has("screen_offer")).toBe(true);
    expect(SCREEN_CLIENT_TYPES.has("screen_frame")).toBe(false);
    expect(SCREEN_CLIENT_TYPES.has("screen_state")).toBe(false);
  });

  it("STUN 配置可替换：默认 Cloudflare，支持逗号/空白/数组，过滤非 STUN 与注入字符", () => {
    expect(DEFAULT_STUN_URLS).toEqual(["stun:stun.cloudflare.com:3478"]);
    expect(normalizeStunUrls(undefined)).toEqual(["stun:stun.cloudflare.com:3478"]);
    expect(normalizeStunUrls("")).toEqual(["stun:stun.cloudflare.com:3478"]);
    expect(normalizeStunUrls(" stun:stun.qq.com:3478, stun:stun.miwifi.com:3478\nstun:stun.qq.com:3478 ")).toEqual([
      "stun:stun.qq.com:3478",
      "stun:stun.miwifi.com:3478",
    ]);
    expect(normalizeStunUrls(["stuns:stun.example.com:5349", "turn:turn.example.com:3478", "https://evil.example/a", "stun:bad\"</script>", "stun:a b"])).toEqual([
      "stuns:stun.example.com:5349",
    ]);
    expect(normalizeStunUrls("not-a-stun, turn:x")).toEqual(["stun:stun.cloudflare.com:3478"]);
    expect(normalizeStunUrls("STUN:Stun.Example.com:3478")).toEqual(["STUN:Stun.Example.com:3478"]);
    expect(normalizeStunUrls("stun:[2001:db8::1]:3478")).toEqual(["stun:[2001:db8::1]:3478"]);
    const many = Array.from({ length: 10 }, (_, i) => `stun:s${i}.example.com:3478`).join(",");
    expect(normalizeStunUrls(many)).toHaveLength(6);
  });
});

describe("ChatRoom 屏幕共享集成", () => {
  it("页面包含屏幕共享 UI、动态加载 screen.js 与错误提示", async () => {
    const html = await (await SELF.fetch("https://example.com/")).text();
    expect(html).toContain('id="screenbar"');
    expect(html).toContain('id="screenstart"');
    expect(html).toContain('id="screenquality"');
    expect(html).toContain("ptnook:screen:quality");
    expect(html).toContain("computeScreenFrameSize");
    expect(html).toContain("getScreenQualityPreset");
    expect(html).toContain('imageSmoothingQuality = "high"');
    expect(html).toContain("width: min(100%, 1600px)");
    expect(html).toContain("image-rendering: auto");
    expect(html).toContain('id="screenwatch"');
    expect(html).toContain('id="screenstop"');
    expect(html).toContain('id="screenresume"');
    expect(html).toContain('id="screenframe"');
    expect(html).toContain('id="screenfullscreen"');
    expect(html).toContain('id="screenfloat"');
    expect(html).toContain('id="screenviewstage"');
    expect(html).toContain('w.id = "screenfloatwin"');
    expect(html).toContain("documentPictureInPicture");
    expect(html).toContain("resize: both");
    expect(html).toContain('var screenIceServers = [{"urls":"stun:stun.cloudflare.com:3478"}];');
    expect(html).toContain("await import(\"/screen.js\")");
    expect(html).toContain("正在共享屏幕");
    expect(html).toContain("源窗口可能已最小化");
    expect(html).toContain("当前未配置 TURN");
    // 离开房间前主动发 screen_leave/screen_stop；host 的 DataChannel 瞬断不再误报成全局错误
    // ICE end-of-candidates 在发送前即过滤；服务端对空 candidate 返回 noop，且信令错误带 scope 不打断观看
    expect(html).toContain("serializeIceCandidate(e.candidate)");
    expect(html).not.toContain("!e.candidate");
    expect(html).toContain('m.scope === "signaling"');
    expect(html).toContain("sendScreen(\"screen_leave\", { sessionId: sid })");
    expect(html).not.toContain("与观看者的数据通道已断开");
    expect(html).not.toContain("与观看者的数据通道出错");
  });

  it("可配置 STUN 注入页面，非法/非 STUN 值被忽略", () => {
    const html = renderPage(false, normalizeStunUrls("stun:stun.qq.com:3478, turn:evil.example:3478, stun:stun.example.com:3478"));
    expect(html).toContain('var screenIceServers = [{"urls":"stun:stun.qq.com:3478"},{"urls":"stun:stun.example.com:3478"}];');
    expect(html).not.toContain("turn:evil.example");
  });

  it("单共享者限制：第二个人 start 被拒绝，状态不变", async () => {
    const room = "screen-single";
    const a = await openWSCollect(room, "A");
    const b = await openWSCollect(room, "B");
    await ready(a); await ready(b);
    const st = await startShare(a);
    expect(st.host.nick).toBe("A");
    const fromB = b.msgs.length;
    send(b, { type: "screen_start" });
    const err = await waitMsg(b, fromB, "screen_error");
    expect(err.text).toContain("已有成员");
    expect(lastState(b).host.nick).toBe("A");
    a.ws.close(); b.ws.close();
  });

  it("观看者加入/离开、重复 watch、迟到观看者都能同步状态", async () => {
    const room = "screen-viewers";
    const a = await openWSCollect(room, "A");
    const aPeer = await ready(a);
    const st = await startShare(a);
    const sid = st.sessionId;

    const b = await openWSCollect(room, "B");
    const bPeer = await ready(b);
    await waitFor(() => b.msgs.find((m) => m.type === "screen_state" && m.active));
    const fromA = a.msgs.length;
    const fromB = b.msgs.length;
    send(b, { type: "screen_watch", sessionId: sid });
    const joined = await waitMsg(a, fromA, "screen_viewer_joined");
    expect(joined.viewer).toEqual({ peerId: bPeer, nick: "B" });
    const bState = await waitFor(() => b.msgs.slice(fromB).find((m) => m.type === "screen_state" && m.viewerCount === 1));
    expect(bState.viewers[0].peerId).toBe(bPeer);

    // 重复 watch 不重复加入
    const fromA2 = a.msgs.length;
    send(b, { type: "screen_watch", sessionId: sid });
    await sleep(80);
    expect(a.msgs.slice(fromA2).filter((m) => m.type === "screen_viewer_joined").length).toBe(0);
    expect(lastState(b).viewerCount).toBe(1);

    // 迟到观看者连接时直接收到当前共享状态
    const c = await openWSCollect(room, "C");
    const cPeer = await ready(c);
    const late = await waitFor(() => c.msgs.find((m) => m.type === "screen_state" && m.active));
    expect(late.host.peerId).toBe(aPeer);
    expect(late.sessionId).toBe(sid);
    expect(late.viewerCount).toBe(1);

    const fromA3 = a.msgs.length;
    const fromC = c.msgs.length;
    send(c, { type: "screen_watch", sessionId: sid });
    const joinedC = await waitMsg(a, fromA3, "screen_viewer_joined");
    expect(joinedC.viewer.peerId).toBe(cPeer);
    await waitFor(() => c.msgs.slice(fromC).find((m) => m.type === "screen_state" && m.viewerCount === 2));

    const fromA4 = a.msgs.length;
    const fromB2 = b.msgs.length;
    send(b, { type: "screen_leave", sessionId: sid });
    const left = await waitMsg(a, fromA4, "screen_viewer_left");
    expect(left.viewer.peerId).toBe(bPeer);
    const afterLeft = await waitFor(() => b.msgs.slice(fromB2).find((m) => m.type === "screen_state"));
    expect(afterLeft.viewerCount).toBe(1);
    expect(afterLeft.viewers.some((v) => v.peerId === bPeer)).toBe(false);
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("观看者上限 4 人，第 5 人被拒，有人离开后可加入", async () => {
    const room = "screen-cap";
    const a = await openWSCollect(room, "A");
    await ready(a);
    const st = await startShare(a);
    const sid = st.sessionId;
    const viewers = [];
    for (let i = 0; i < 4; i++) {
      const v = await openWSCollect(room, "V" + i);
      await ready(v);
      await watchShare(v, sid);
      viewers.push(v);
    }
    await waitFor(() => lastState(a).viewerCount === 4);

    const extra = await openWSCollect(room, "V5");
    const extraPeer = await ready(extra);
    const from = extra.msgs.length;
    send(extra, { type: "screen_watch", sessionId: sid });
    const err = await waitMsg(extra, from, "screen_error");
    expect(err.text).toContain("4");
    expect(lastState(a).viewerCount).toBe(4);
    expect(lastState(a).viewers.some((v) => v.peerId === extraPeer)).toBe(false);

    send(viewers[1], { type: "screen_leave", sessionId: sid });
    await waitFor(() => lastState(a).viewerCount === 3);
    const from2 = extra.msgs.length;
    send(extra, { type: "screen_watch", sessionId: sid });
    await waitFor(() => extra.msgs.slice(from2).find((m) => m.type === "screen_state" && m.viewerCount === 4));
    expect(lastState(a).viewers.some((v) => v.peerId === extraPeer)).toBe(true);
    a.ws.close();
    viewers.forEach((v) => v.ws.close());
    extra.ws.close();
  });

  it("共享者停止通知所有 viewer 并允许重新开始", async () => {
    const room = "screen-stop";
    const a = await openWSCollect(room, "A");
    const b = await openWSCollect(room, "B");
    const c = await openWSCollect(room, "C");
    await ready(a); await ready(b); await ready(c);
    const st = await startShare(a);
    await watchShare(b, st.sessionId);
    await watchShare(c, st.sessionId);
    await waitFor(() => lastState(a).viewerCount === 2);

    const fromA = a.msgs.length;
    const fromB = b.msgs.length;
    const fromC = c.msgs.length;
    send(a, { type: "screen_stop", sessionId: st.sessionId });
    const endedB = await waitMsg(b, fromB, "screen_ended");
    const endedC = await waitMsg(c, fromC, "screen_ended");
    expect(endedB.reason).toBe("host_stop");
    expect(endedC.reason).toBe("host_stop");
    expect(endedB.sessionId).toBe(st.sessionId);
    await waitFor(() => lastState(a).active === false);
    await waitFor(() => lastState(b).active === false);
    await waitFor(() => lastState(c).active === false);
    expect(a.msgs.slice(fromA).some((m) => m.type === "screen_error")).toBe(false);

    // 会话结束后另一个人可以重新开始，且拿到新的 sessionId
    const st2 = await startShare(b);
    expect(st2.active).toBe(true);
    expect(st2.sessionId).not.toBe(st.sessionId);
    expect(st2.host.nick).toBe("B");
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("分享中 viewer 点击离开/断线只移除该 viewer：host 会话保持 active，新 viewer 仍可加入", async () => {
    const room = "screen-viewer-leave-host";
    const a = await openWSCollect(room, "Host");
    const b = await openWSCollect(room, "Viewer1");
    await ready(a); await ready(b);
    const st = await startShare(a);
    await watchShare(b, st.sessionId);
    await waitFor(() => lastState(a).viewerCount === 1);

    // 模拟前端点击“离开”：先发 screen_leave 再关闭 WebSocket（服务端需要幂等处理两者）
    const fromA = a.msgs.length;
    send(b, { type: "screen_leave", sessionId: st.sessionId });
    b.ws.close();
    await waitFor(() => a.msgs.slice(fromA).some((m) => m.type === "screen_viewer_left" && m.viewer.nick === "Viewer1"));
    await waitFor(() => lastState(a).active === true && lastState(a).viewerCount === 0);
    expect(lastState(a).sessionId).toBe(st.sessionId);
    expect(a.msgs.some((m) => m.type === "screen_ended")).toBe(false);
    expect(a.msgs.some((m) => m.type === "screen_error")).toBe(false);

    // 新 viewer 仍可加入同一个共享会话
    const c = await openWSCollect(room, "Viewer2");
    const cPeer = await ready(c);
    const initialC = await waitFor(() => c.msgs.find((m) => m.type === "screen_state" && m.active));
    expect(initialC.sessionId).toBe(st.sessionId);
    await watchShare(c, st.sessionId);
    const joined = await waitMsg(a, fromA, "screen_viewer_joined");
    expect(joined.viewer.peerId).toBe(cPeer);
    await waitFor(() => lastState(a).viewerCount === 1);
    expect(lastState(a).active).toBe(true);
    expect(lastState(a).sessionId).toBe(st.sessionId);

    // 只有共享者停止共享才结束整个会话
    const fromC = c.msgs.length;
    send(a, { type: "screen_stop", sessionId: st.sessionId });
    const ended = await waitMsg(c, fromC, "screen_ended");
    expect(ended.reason).toBe("host_stop");
    expect(ended.sessionId).toBe(st.sessionId);
    c.ws.close();
  });

  it("共享者断线：结束会话并通知 viewer；viewer 断线只移除自己", async () => {
    const room = "screen-disconnect";
    const a = await openWSCollect(room, "A");
    const b = await openWSCollect(room, "B");
    const c = await openWSCollect(room, "C");
    await ready(a); await ready(b); await ready(c);
    const st = await startShare(a);
    await watchShare(b, st.sessionId);
    const stC = await watchShare(c, st.sessionId);
    expect(stC.viewerCount).toBe(2);

    // viewer 断线 -> 共享者收到 left，会话继续
    const fromA = a.msgs.length;
    b.ws.close();
    const left = await waitMsg(a, fromA, "screen_viewer_left");
    expect(left.viewer.nick).toBe("B");
    await waitFor(() => lastState(a).viewerCount === 1);

    // 共享者断线 -> 剩余 viewer 收到 ended(host_left) 且状态清理
    const fromC = c.msgs.length;
    a.ws.close();
    const ended = await waitMsg(c, fromC, "screen_ended");
    expect(ended.reason).toBe("host_left");
    await waitFor(() => lastState(c).active === false);

    // 房间已清理，可重新开始
    const st2 = await startShare(c);
    expect(st2.host.nick).toBe("C");
    c.ws.close();
  });

  it("offer/answer/ICE 只点对点转发，不广播给其他 viewer，聊天不受影响", async () => {
    const room = "screen-signal";
    const a = await openWSCollect(room, "A");
    const aPeer = await ready(a);
    const b = await openWSCollect(room, "B");
    const bPeer = await ready(b);
    const c = await openWSCollect(room, "C");
    const cPeer = await ready(c);
    const st = await startShare(a);
    await watchShare(b, st.sessionId);
    await watchShare(c, st.sessionId);
    await waitFor(() => lastState(a).viewerCount === 2);

    const fromA = a.msgs.length;
    const fromB = b.msgs.length;
    const fromC = c.msgs.length;
    send(a, {
      type: "screen_offer",
      to: bPeer,
      sessionId: st.sessionId,
      sdp: { type: "offer", sdp: "v=0 offer" },
    });
    const offer = await waitMsg(b, fromB, "screen_offer");
    expect(offer.from).toBe(aPeer);
    expect(offer.sdp).toEqual({ type: "offer", sdp: "v=0 offer" });
    await sleep(80);
    expect(c.msgs.slice(fromC).some((m) => m.type === "screen_offer")).toBe(false);
    expect(a.msgs.slice(fromA).some((m) => m.type === "screen_offer")).toBe(false);

    const fromA2 = a.msgs.length;
    const fromC2 = c.msgs.length;
    send(b, {
      type: "screen_answer",
      to: aPeer,
      sessionId: st.sessionId,
      sdp: { type: "answer", sdp: "v=0 answer" },
    });
    const answer = await waitMsg(a, fromA2, "screen_answer");
    expect(answer.from).toBe(bPeer);
    expect(answer.sdp).toEqual({ type: "answer", sdp: "v=0 answer" });
    expect(c.msgs.slice(fromC2).some((m) => m.type === "screen_answer")).toBe(false);

    const fromA3 = a.msgs.length;
    const fromC3 = c.msgs.length;
    send(b, {
      type: "screen_ice",
      to: aPeer,
      sessionId: st.sessionId,
      candidate: { candidate: "candidate:1 1 udp 1 127.0.0.1 1 typ host", sdpMid: "0", sdpMLineIndex: 0 },
    });
    const iceA = await waitMsg(a, fromA3, "screen_ice");
    expect(iceA.from).toBe(bPeer);
    expect(iceA.candidate.candidate).toContain("127.0.0.1");
    expect(c.msgs.slice(fromC3).some((m) => m.type === "screen_ice")).toBe(false);

    const fromB2 = b.msgs.length;
    const fromC4 = c.msgs.length;
    send(a, {
      type: "screen_ice",
      to: cPeer,
      sessionId: st.sessionId,
      candidate: { candidate: "candidate:2", sdpMid: "0", sdpMLineIndex: 0 },
    });
    const iceC = await waitMsg(c, fromC4, "screen_ice");
    expect(iceC.from).toBe(aPeer);
    await sleep(60);
    expect(b.msgs.slice(fromB2).some((m) => m.type === "screen_ice")).toBe(false);

    // 空/end-of-candidates ICE 不报错、不转发，也不改变会话状态
    const fromA5 = a.msgs.length;
    const fromB3 = b.msgs.length;
    const fromC5 = c.msgs.length;
    const beforeIceState = lastState(a);
    for (const candidate of ["", "   ", { candidate: "" }, { candidate: "", sdpMid: "0", sdpMLineIndex: 0 }, null]) {
      send(b, { type: "screen_ice", to: aPeer, sessionId: st.sessionId, candidate });
      send(a, { type: "screen_ice", to: cPeer, sessionId: st.sessionId, candidate });
    }
    await sleep(80);
    expect(a.msgs.slice(fromA5).some((m) => m.type === "screen_error")).toBe(false);
    expect(b.msgs.slice(fromB3).some((m) => m.type === "screen_error")).toBe(false);
    expect(a.msgs.slice(fromA5).some((m) => m.type === "screen_ice")).toBe(false);
    expect(c.msgs.slice(fromC5).some((m) => m.type === "screen_ice")).toBe(false);
    expect(lastState(a)).toEqual(beforeIceState);

    // 真正畸形/超长的 ICE 仍报错，且只发给操作者、不转发
    const fromA6 = a.msgs.length;
    const fromC6 = c.msgs.length;
    send(a, {
      type: "screen_ice",
      to: cPeer,
      sessionId: st.sessionId,
      candidate: { candidate: "x".repeat(2049) },
    });
    const badIce = await waitMsg(a, fromA6, "screen_error");
    expect(badIce.text).toContain("ICE candidate");
    expect(badIce.scope).toBe("signaling");
    await sleep(60);
    expect(c.msgs.slice(fromC6).some((m) => m.type === "screen_ice")).toBe(false);

    // 普通聊天仍正常；后进者 history 只含聊天，不含屏幕信令/帧
    const fromChat = b.msgs.length;
    send(a, { type: "chat", text: "after-screen-signal" });
    const chat = await waitMsg(b, fromChat, "chat");
    expect(chat.text).toBe("after-screen-signal");
    expect(chat.nick).toBe("A");
    await sleep(60);
    const late = await openWSCollect(room, "Late");
    await ready(late);
    const historyMsg = await waitFor(() => late.msgs.find((m) => m.type === "history"));
    expect(historyMsg.items.map((it) => it.text)).toEqual(["after-screen-signal"]);
    expect(historyMsg.items.every((it) => Object.keys(it).sort().join(",") === "nick,text,ts")).toBe(true);
    late.ws.close();
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("非法/越权消息被拒绝：非参与者、角色越权、过期 session、超大消息、画面帧", async () => {
    const room = "screen-guard";
    const a = await openWSCollect(room, "A");
    const aPeer = await ready(a);
    const b = await openWSCollect(room, "B");
    const bPeer = await ready(b);
    const d = await openWSCollect(room, "D");
    await ready(d);
    const st = await startShare(a);
    const sid = st.sessionId;
    await watchShare(b, sid);
    await waitFor(() => lastState(a).viewerCount === 1);

    // 房间内但不在共享会话里的 D：stop/leave/offer 全部拒绝
    let from = d.msgs.length;
    send(d, { type: "screen_stop", sessionId: sid });
    expect((await waitMsg(d, from, "screen_error")).text).toContain("只有共享者");
    from = d.msgs.length;
    send(d, { type: "screen_leave", sessionId: sid });
    expect((await waitMsg(d, from, "screen_error")).text).toContain("不在观看");
    from = d.msgs.length;
    send(d, { type: "screen_offer", to: bPeer, sessionId: sid, sdp: { type: "offer", sdp: "x" } });
    expect((await waitMsg(d, from, "screen_error")).text).toContain("不在该屏幕共享会话");
    // 状态仍 active
    expect(lastState(a).active).toBe(true);

    // viewer 不能停共享/发 offer；host 不能发 answer
    from = b.msgs.length;
    send(b, { type: "screen_stop", sessionId: sid });
    expect((await waitMsg(b, from, "screen_error")).text).toContain("只有共享者");
    from = b.msgs.length;
    send(b, { type: "screen_offer", to: aPeer, sessionId: sid, sdp: { type: "offer", sdp: "x" } });
    expect((await waitMsg(b, from, "screen_error")).text).toContain("只有共享者");
    from = a.msgs.length;
    send(a, { type: "screen_answer", to: bPeer, sessionId: sid, sdp: { type: "answer", sdp: "x" } });
    expect((await waitMsg(a, from, "screen_error")).text).toContain("只有观看者");

    // stale session / 错误 SDP / SDP 过大 / 原始消息过大 / 画面帧
    from = a.msgs.length;
    send(a, { type: "screen_offer", to: bPeer, sessionId: "old", sdp: { type: "offer", sdp: "x" } });
    expect((await waitMsg(a, from, "screen_error")).text).toContain("已结束");
    from = a.msgs.length;
    send(a, { type: "screen_offer", to: bPeer, sessionId: sid, sdp: { type: "offer", sdp: "x".repeat(17000) } });
    expect((await waitMsg(a, from, "screen_error")).text).toContain("SDP 过大");
    from = a.msgs.length;
    send(a, {
      type: "screen_ice",
      to: bPeer,
      sessionId: sid,
      candidate: { candidate: "x".repeat(40000) },
    });
    expect((await waitMsg(a, from, "screen_error")).text).toContain("消息过大");
    from = a.msgs.length;
    send(a, { type: "screen_frame", sessionId: sid, data: "AAAA" });
    expect((await waitMsg(a, from, "screen_error")).text).toContain("未知");
    from = a.msgs.length;
    send(a, { type: "chat", text: "   " });
    await sleep(60);
    expect(a.msgs.slice(from).some((m) => m.type === "chat")).toBe(false);

    // 非法动作没有导致状态变化或向 B 转发
    expect(lastState(a).active).toBe(true);
    expect(lastState(a).host.peerId).toBe(aPeer);
    expect(b.msgs.some((m) => m.type === "screen_offer")).toBe(false);
    expect(b.msgs.some((m) => m.type === "screen_ice")).toBe(false);

    // 暂停/恢复只允许 host，并同步到 viewer
    from = b.msgs.length;
    send(a, { type: "screen_status", sessionId: sid, paused: true, reason: "源窗口可能已最小化" });
    const paused = await waitFor(() => b.msgs.slice(from).find((m) => m.type === "screen_state" && m.paused));
    expect(paused.pauseReason).toBe("源窗口可能已最小化");
    from = b.msgs.length;
    send(a, { type: "screen_status", sessionId: sid, paused: false, reason: "" });
    await waitFor(() => b.msgs.slice(from).find((m) => m.type === "screen_state" && !m.paused));
    a.ws.close(); b.ws.close(); d.ws.close();
  });

  it("DO 内存会话丢失（hibernation）后从 attachment 恢复状态与断线通知", async () => {
    const room = "screen-hibernate";
    const a = await openWSCollect(room, "A");
    const b = await openWSCollect(room, "B");
    const c = await openWSCollect(room, "C");
    await ready(a); await ready(b); await ready(c);
    const st = await startShare(a);
    await watchShare(b, st.sessionId);
    await waitFor(() => lastState(a).viewerCount === 1);
    const stub = env.CHAT_ROOM.getByName(room);

    // 模拟 DO 休眠后内存丢失：host 的暂停消息仍能恢复会话并广播
    await runInDurableObject(stub, async (instance) => {
      instance.screenShare = new ScreenShareSession();
    });
    const fromB = b.msgs.length;
    send(a, { type: "screen_status", sessionId: st.sessionId, paused: true, reason: "源窗口可能已最小化" });
    const paused = await waitFor(() => b.msgs.slice(fromB).find((m) => m.type === "screen_state" && m.paused));
    expect(paused.sessionId).toBe(st.sessionId);
    expect(paused.viewerCount).toBe(1);

    // 再次丢失内存后 viewer 断线：仍能从 attachment 恢复并通知共享者移除
    await runInDurableObject(stub, async (instance) => {
      instance.screenShare = new ScreenShareSession();
    });
    const fromA = a.msgs.length;
    b.ws.close();
    const left = await waitMsg(a, fromA, "screen_viewer_left");
    expect(left.viewer.nick).toBe("B");
    await waitFor(() => lastState(a).viewerCount === 0);

    // 新 viewer 加入 + 再次丢失内存后共享者断线：viewer 仍收到 screen_ended
    await watchShare(c, st.sessionId);
    await waitFor(() => lastState(a).viewerCount === 1);
    await runInDurableObject(stub, async (instance) => {
      instance.screenShare = new ScreenShareSession();
    });
    const fromC = c.msgs.length;
    a.ws.close();
    const ended = await waitMsg(c, fromC, "screen_ended");
    expect(ended.reason).toBe("host_left");
    await waitFor(() => lastState(c).active === false);
    b.ws.close(); c.ws.close();
  });

  it("停止共享后清掉 attachment，休眠后旧会话不会复活", async () => {
    const room = "screen-noresurrect";
    const a = await openWSCollect(room, "A");
    const b = await openWSCollect(room, "B");
    await ready(a); await ready(b);
    const st = await startShare(a);
    await watchShare(b, st.sessionId);
    await waitFor(() => lastState(a).viewerCount === 1);
    send(a, { type: "screen_stop", sessionId: st.sessionId });
    await waitFor(() => lastState(a).active === false);
    const stub = env.CHAT_ROOM.getByName(room);
    await runInDurableObject(stub, async (instance) => {
      instance.screenShare = new ScreenShareSession();
    });
    const from = b.msgs.length;
    send(b, { type: "screen_watch", sessionId: st.sessionId });
    const err = await waitMsg(b, from, "screen_error");
    expect(err.text).toContain("当前没有屏幕共享");
    a.ws.close(); b.ws.close();
  });

  it("未加入房间/无 peer 的连接操作被拒；频率限制生效", async () => {
    const room = "screen-nonmember";
    const stub = env.CHAT_ROOM.getByName(room);
    await runInDurableObject(stub, async (instance) => {
      const sent = [];
      const fakeWs = {
        deserializeAttachment: () => ({}),
        send: (raw) => sent.push(JSON.parse(raw)),
      };
      await instance.handleScreen(
        fakeWs,
        JSON.stringify({ type: "screen_start" }),
        { type: "screen_start" }
      );
      expect(sent.length).toBe(1);
      expect(sent[0].type).toBe("screen_error");
      expect(sent[0].text).toContain("未加入房间");
      expect(instance.screenShare.active).toBe(false);

      for (let i = 0; i < SCREEN_RATE_MAX; i++) expect(instance.allowScreenRate("peer-x")).toBe(true);
      expect(instance.allowScreenRate("peer-x")).toBe(false);
    });
  });
});
