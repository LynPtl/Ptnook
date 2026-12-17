import { env, SELF, runInDurableObject, fetchMock } from "cloudflare:test";
import { describe, it, expect, beforeEach, afterEach } from "vitest";

function connect(room, nick) {
  const url = `https://example.com/room/${room}?nick=${encodeURIComponent(nick)}`;
  const res = SELF.fetch(url, { headers: { Upgrade: "websocket" } });
  return res;
}

async function openWS(room, nick) {
  const res = await connect(room, nick);
  const ws = res.webSocket;
  ws.accept();
  return ws;
}

async function openWSCollect(room, nick) {
  const url = `https://example.com/room/${room}?nick=${encodeURIComponent(nick)}`;
  const res = await SELF.fetch(url, { headers: { Upgrade: "websocket" } });
  const ws = res.webSocket;
  const msgs = [];
  ws.addEventListener("message", (e) => { msgs.push(JSON.parse(e.data)); });
  ws.accept();
  return { ws, msgs };
}

describe("ChatRoom", () => {
  it("德州全下按钮只填入下注框，不直接发送 all-in 动作", async () => {
    const res = await SELF.fetch("https://example.com/");
    const html = await res.text();
    expect(html).toContain('addBtn("全下"');
    expect(html).toContain("input.value = fmtBB(mySeat.stack + (mySeat.streetBet || 0));");
    expect(html).not.toContain('action: "allin"');
  });

  it("提示音按钮显示当前开关状态且不是蓝色主按钮", async () => {
    const res = await SELF.fetch("https://example.com/");
    const html = await res.text();
    expect(html).toContain('id="soundBtn"');
    expect(html).toContain('class="header-toggle"');
    expect(html).toContain('title="点击切换提示音"');
    expect(html).toContain('soundBtnLabel()');
    expect(html).toContain('soundMuted ? "提示音 关" : "提示音 开"');
    expect(html).not.toContain('title="消息提示音开关">🔔</button>');
  });

  it("Markdown 块级与行内元素有可辨识样式", async () => {
    // 渲染器输出 h1-h6/ul/ol/blockquote/pre/code/del/hr，
    // 页面必须为其提供样式，否则中文环境下删除线、代码块等视觉不可辨。
    const res = await SELF.fetch("https://example.com/");
    const html = await res.text();
    // 删除线：必须显式声明，不能依赖浏览器默认
    expect(html).toMatch(/\.msg \.body del\s*\{[^}]*text-decoration\s*:\s*line-through/);
    // 代码块：等宽 + 背景
    expect(html).toMatch(/\.msg \.body pre\s*\{/);
    expect(html).toMatch(/\.msg \.body pre\s+code\s*\{/);
    // 引用：左侧竖线
    expect(html).toMatch(/\.msg \.body blockquote\s*\{[^}]*border-left/);
    // 标题：不继承 body 的默认字号（避免 h1 过大撞版面）
    expect(html).toMatch(/\.msg \.body h1\s*\{/);
    // 列表：保留缩进
    expect(html).toMatch(/\.msg \.body ul[^{]*\{[^}]*padding-left/);
    // 分割线处于 .body 内部
    expect(html).toMatch(/\.msg \.body hr\s*\{/);
    // 删除线内的链接照常可点击：与 GitHub/CommonMark 一致，删除线只是文字样式，
    // 不应禁用交互（此前的 pointer-events:none 会造成「鼠标点不动、键盘能点」的不一致）。
    expect(html).not.toMatch(/\.msg \.body del a\s*\{[^}]*pointer-events/);
  });

  it("加入广播 system + presence", async () => {
    const a = await openWS("r1", "小明");
    const msgs = [];
    a.addEventListener("message", (e) => { msgs.push(JSON.parse(e.data)); });
    await new Promise((r) => setTimeout(r, 100));
    const sys = msgs.find((m) => m.type === "system");
    const pres = msgs.find((m) => m.type === "presence");
    expect(sys.text).toContain("小明");
    expect(sys.text).toContain("加入");
    expect(pres.count).toBe(1);
    a.close();
  });

  it("聊天消息广播给所有人", async () => {
    const a = await openWS("r2", "A");
    const b = await openWS("r2", "B");
    await new Promise((r) => setTimeout(r, 100));
    const chat = await new Promise((resolve) => {
      b.addEventListener("message", (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "chat") resolve(m);
      });
      a.send(JSON.stringify({ type: "chat", text: "hello2" }));
    });
    expect(chat.nick).toBe("A");
    expect(chat.text).toBe("hello2");
    a.close();
    b.close();
  });

  it("非法消息被忽略不崩溃", async () => {
    const a = await openWS("r3", "A");
    a.send("garbage-not-json");
    a.send(JSON.stringify({ type: "chat", text: "   " }));
    const b = await openWS("r3", "B");
    await new Promise((r) => setTimeout(r, 100));
    const chat = await new Promise((resolve) => {
      b.addEventListener("message", (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "chat") resolve(m);
      });
      a.send(JSON.stringify({ type: "chat", text: "ok" }));
    });
    expect(chat.text).toBe("ok");
    a.close();
    b.close();
  });
});

describe("ChatRoom 历史", () => {
  it("新连接先收到 history 再收到加入 system", async () => {
    const { ws, msgs } = await openWSCollect("hist-order", "A");
    await new Promise((r) => setTimeout(r, 150));
    const historyIdx = msgs.findIndex((m) => m.type === "history");
    const joinIdx = msgs.findIndex((m) => m.type === "system");
    expect(historyIdx).toBeGreaterThanOrEqual(0);
    expect(joinIdx).toBeGreaterThan(historyIdx);
    expect(Array.isArray(msgs[historyIdx].items)).toBe(true);
    ws.close();
  });

  it("后进者能在 history 中看到先前的消息", async () => {
    const a = await openWS("hist-see", "A");
    await new Promise((r) => setTimeout(r, 100));
    a.send(JSON.stringify({ type: "chat", text: "old-msg" }));
    await new Promise((r) => setTimeout(r, 150));
    const { ws: b, msgs } = await openWSCollect("hist-see", "B");
    await new Promise((r) => setTimeout(r, 150));
    const hist = msgs.find((m) => m.type === "history");
    expect(hist).toBeDefined();
    expect(hist.items.some((it) => it.text === "old-msg" && it.nick === "A")).toBe(true);
    a.close();
    b.close();
  });

  it("history 上限 50 条且保留最新", async () => {
    const a = await openWS("hist-cap", "A");
    await new Promise((r) => setTimeout(r, 100));
    for (let i = 0; i < 55; i++) {
      a.send(JSON.stringify({ type: "chat", text: "msg-" + i }));
      await new Promise((r) => setTimeout(r, 15));
    }
    await new Promise((r) => setTimeout(r, 150));
    const { ws: b, msgs } = await openWSCollect("hist-cap", "B");
    await new Promise((r) => setTimeout(r, 200));
    const hist = msgs.find((m) => m.type === "history");
    expect(hist.items.length).toBe(50);
    expect(hist.items[49].text).toBe("msg-54");
    expect(hist.items[0].text).toBe("msg-5");
    a.close();
    b.close();
  });
});

describe("ChatRoom 空房清除", () => {
  it("alarm 在空房时清除历史", async () => {
    const id = env.CHAT_ROOM.idFromName("alarm-empty");
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put("history", [{ nick: "A", text: "x", ts: 1 }]);
      await instance.alarm();
      expect(await state.storage.get("history")).toBeUndefined();
    });
  });

  it("alarm 在有人在线时保留历史", async () => {
    const { ws } = await openWSCollect("alarm-busy", "A");
    await new Promise((r) => setTimeout(r, 120));
    const id = env.CHAT_ROOM.idFromName("alarm-busy");
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put("history", [{ nick: "A", text: "keep", ts: 1 }]);
      await instance.alarm();
      const h = await state.storage.get("history");
      expect(h).toBeDefined();
      expect(h.length).toBe(1);
    });
    ws.close();
  });

  it("空房后设清除闹钟，重新进入则取消", async () => {
    const { ws } = await openWSCollect("alarm-set", "A");
    await new Promise((r) => setTimeout(r, 120));
    ws.close();
    await new Promise((r) => setTimeout(r, 200));
    const id = env.CHAT_ROOM.idFromName("alarm-set");
    const stub = env.CHAT_ROOM.get(id);
    let scheduled;
    await runInDurableObject(stub, async (instance, state) => {
      scheduled = await state.storage.getAlarm();
    });
    expect(scheduled).not.toBeNull();

    const { ws: ws2 } = await openWSCollect("alarm-set", "B");
    await new Promise((r) => setTimeout(r, 120));
    await runInDurableObject(stub, async (instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
    ws2.close();
  });
});

describe("斗地主 发起与加入", () => {
  it("三人加入后进入叫分并各收到手牌", async () => {
    const a = await openWSCollect("ddz1", "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 80));
    const b = await openWSCollect("ddz1", "B");
    b.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 60));
    const c = await openWSCollect("ddz1", "C");
    c.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 120));

    const stateA = a.msgs.filter((m) => m.type === "ddz_state").pop();
    const handA = a.msgs.filter((m) => m.type === "ddz_hand").pop();
    expect(stateA.phase).toBe("bidding");
    expect(stateA.seats.length).toBe(3);
    expect(handA.cards.length).toBe(17);
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("后来进入聊天室的人能看到等待中的斗地主牌局并加入", async () => {
    const a = await openWSCollect("ddz-late-join", "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 80));

    const b = await openWSCollect("ddz-late-join", "B");
    await new Promise((r) => setTimeout(r, 120));
    const lateState = b.msgs.filter((m) => m.type === "ddz_state").pop();
    expect(lateState.phase).toBe("waiting");
    expect(lateState.seats.some((s) => s.nick === "A")).toBe(true);

    b.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 80));
    const joined = b.msgs.filter((m) => m.type === "ddz_state").pop();
    expect(joined.seats.some((s) => s.nick === "B")).toBe(true);
    a.ws.close(); b.ws.close();
  });
});

describe("斗地主 出牌校验", () => {
  it("未轮到你出牌被拒", async () => {
    const a = await openWSCollect("ddz2", "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 60));
    const b = await openWSCollect("ddz2", "B");
    b.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 50));
    const c = await openWSCollect("ddz2", "C");
    c.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 100));
    // 叫分：A 叫 3 直接当地主
    a.ws.send(JSON.stringify({ type: "ddz_bid", value: 3 }));
    await new Promise((r) => setTimeout(r, 100));
    // 现在地主是 A，轮到 A 出牌；B 试图出牌应被拒
    b.msgs.length = 0;
    b.ws.send(JSON.stringify({ type: "ddz_play", cards: ["3"] }));
    await new Promise((r) => setTimeout(r, 80));
    expect(b.msgs.some((m) => m.type === "ddz_error")).toBe(true);
    a.ws.close(); b.ws.close(); c.ws.close();
  });
});

describe("斗地主 散桌与再来一局", () => {
  async function toSettle(room) {
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 40));
    const c = await openWSCollect(room, "C");
    c.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 90));
    return { a, b, c };
  }
  it("散桌后再发起是全新牌局", async () => {
    const { a, b, c } = await toSettle("ddz3");
    a.ws.send(JSON.stringify({ type: "ddz_disband" }));
    await new Promise((r) => setTimeout(r, 80));
    a.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 80));
    const st = a.msgs.filter((m) => m.type === "ddz_state").pop();
    expect(st.phase).toBe("waiting");
    expect(st.seats.length).toBe(1);
    a.ws.close(); b.ws.close(); c.ws.close();
  });
});

describe("斗地主 修复项", () => {
  async function fill(room) {
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 40));
    const c = await openWSCollect(room, "C");
    c.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 100));
    return { a, b, c };
  }

  it("再来一局首叫按座位轮换（注入状态直接验证）", async () => {
    const room = "fix-rotate2";
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 40));
    const c = await openWSCollect(room, "C");
    c.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 100));

    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("ddz");
      const players = g.players; // 座位顺序
      // 首局：firstBidIndex 应为 0 → 首叫为 players[0]
      g.firstBidIndex = 0;
      instance.startBidding(g);
      expect(g.bidTurn).toBe(players[0]);
      // 模拟一次“再来一局”的轮换：firstBidIndex 前进后再发牌
      g.firstBidIndex = (g.firstBidIndex + 1) % 3;
      instance.startBidding(g);
      expect(g.bidTurn).toBe(players[1]);
      // 再轮换一次 → players[2]
      g.firstBidIndex = (g.firstBidIndex + 1) % 3;
      instance.startBidding(g);
      expect(g.bidTurn).toBe(players[2]);
      // 再一次回到 players[0]
      g.firstBidIndex = (g.firstBidIndex + 1) % 3;
      instance.startBidding(g);
      expect(g.bidTurn).toBe(players[0]);
    });
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("散桌无战绩不发榜、有战绩发榜（通过状态构造）", async () => {
    const { a, b, c } = await fill("fix-board");
    a.msgs.length = 0;
    // 尚未结算任何一局 → scores 全 0/空 → 散桌不应出现“本桌战绩”
    a.ws.send(JSON.stringify({ type: "ddz_disband" }));
    await new Promise((r) => setTimeout(r, 80));
    const chats = a.msgs.filter((m) => m.type === "system").map((m) => m.text).join("\n");
    expect(chats).not.toContain("本桌战绩");
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("有非零战绩时散桌广播排行榜（注入 scores）", async () => {
    const room = "fix-board2";
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 40));
    const c = await openWSCollect(room, "C");
    c.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 100));

    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("ddz");
      g.scores = { A: 6, B: -6, C: 0 };
      await state.storage.put("ddz", g);
    });
    a.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "ddz_disband" }));
    await new Promise((r) => setTimeout(r, 80));
    const chats = a.msgs.filter((m) => m.type === "system").map((m) => m.text).join("\n");
    expect(chats).toContain("本桌战绩");
    expect(chats).toContain("A");
    a.ws.close(); b.ws.close(); c.ws.close();
  });
});

describe("斗地主 提示", () => {
  async function fill(room) {
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 40));
    const c = await openWSCollect(room, "C");
    c.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 100));
    return { a, b, c };
  }

  it("轮到自己时提示返回一手能压过的牌", async () => {
    const room = "hint-ok";
    const { a, b, c } = await fill(room);
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("ddz");
      g.phase = "playing";
      g.current = "A";
      g.hands["A"] = ["3", "6", "6", "9"];
      g.lastPlay = { nick: "B", cards: ["5"], type: "single" };
      await state.storage.put("ddz", g);
    });
    a.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "ddz_hint" }));
    await new Promise((r) => setTimeout(r, 80));
    const hint = a.msgs.filter((m) => m.type === "ddz_hint").pop();
    expect(hint).toBeDefined();
    // 新度量：跟单5时优先不拆 66 对，出孤张 9（保留成型对） → ["9"]
    expect(hint.cards).toEqual(["9"]);
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("要不起时提示只能过", async () => {
    const room = "hint-none";
    const { a, b, c } = await fill(room);
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("ddz");
      g.phase = "playing";
      g.current = "A";
      g.hands["A"] = ["3", "4"];
      g.lastPlay = { nick: "B", cards: ["2"], type: "single" };
      await state.storage.put("ddz", g);
    });
    a.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "ddz_hint" }));
    await new Promise((r) => setTimeout(r, 80));
    const err = a.msgs.filter((m) => m.type === "ddz_error").pop();
    expect(err).toBeDefined();
    expect(err.text).toContain("没有能压过的牌");
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("提示：自由出时建议最小孤张", async () => {
    const room = "hint-lead";
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 40));
    const c = await openWSCollect(room, "C");
    c.ws.send(JSON.stringify({ type: "ddz_join" }));
    await new Promise((r) => setTimeout(r, 100));
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("ddz");
      g.phase = "playing"; g.current = "A";
      g.hands["A"] = ["3", "8", "8", "9", "9", "9"];
      g.lastPlay = null; // 自由出
      await state.storage.put("ddz", g);
    });
    a.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "ddz_hint" }));
    await new Promise((r) => setTimeout(r, 80));
    const hint = a.msgs.filter((m) => m.type === "ddz_hint").pop();
    expect(hint.cards).toEqual(["3"]);
    a.ws.close(); b.ws.close(); c.ws.close();
  });
});

describe("德州扑克 发起与加入", () => {
  it("发起后 waiting，两人加入各得 2 张底牌并进入 preflop", async () => {
    const a = await openWSCollect("poker1", "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 60));
    const b = await openWSCollect("poker1", "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 80));
    a.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "poker_next" }));
    await new Promise((r) => setTimeout(r, 100));
    const st = a.msgs.filter((m) => m.type === "poker_state").pop();
    const hole = a.msgs.filter((m) => m.type === "poker_hole").pop();
    expect(st.phase).toBe("preflop");
    expect(hole.cards.length).toBe(2);
    // 盲注入池：SB 0.5 + BB 1 = 1.5
    expect(st.pot).toBe(1.5);
    a.ws.close(); b.ws.close();
  });

  it("后来进入聊天室的人能看到等待中的德州牌局并加入", async () => {
    const a = await openWSCollect("poker-late-join", "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 80));

    const b = await openWSCollect("poker-late-join", "B");
    await new Promise((r) => setTimeout(r, 120));
    const lateState = b.msgs.filter((m) => m.type === "poker_state").pop();
    expect(lateState.phase).toBe("waiting");
    expect(lateState.seats.some((s) => s && s.nick === "A")).toBe(true);

    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 80));
    const joined = b.msgs.filter((m) => m.type === "poker_state").pop();
    expect(joined.seats.some((s) => s && s.nick === "B")).toBe(true);
    a.ws.close(); b.ws.close();
  });
});

describe("德州扑克 单街下注流转", () => {
  it("单挑 preflop：SB(D) 跟注、BB 过牌 → 本街结束", async () => {
    const a = await openWSCollect("poker2", "A"); // seat0 = 按钮/SB（首手不转按钮）
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect("poker2", "B"); // seat1 = BB
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 60));
    a.ws.send(JSON.stringify({ type: "poker_next" }));
    await new Promise((r) => setTimeout(r, 100));
    // A(SB/D) 先动：跟注补到 1
    a.ws.send(JSON.stringify({ type: "poker_action", action: "call" }));
    await new Promise((r) => setTimeout(r, 60));
    // B(BB) 过牌 → 本街结束（Task3 桩：进入 settled）
    b.msgs.length = 0;
    b.ws.send(JSON.stringify({ type: "poker_action", action: "check" }));
    await new Promise((r) => setTimeout(r, 80));
    const st = b.msgs.filter((m) => m.type === "poker_state").pop();
    expect(st.pot).toBe(2); // 两人各投入 1
    a.ws.close(); b.ws.close();
  });

  it("行动广播包含下一位操作者，便于只看广播复盘", async () => {
    const a = await openWSCollect("poker-action-broadcast", "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect("poker-action-broadcast", "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 60));
    a.ws.send(JSON.stringify({ type: "poker_next" }));
    await new Promise((r) => setTimeout(r, 100));

    b.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "poker_action", action: "call" }));
    await new Promise((r) => setTimeout(r, 80));
    const text = b.msgs.filter((m) => m.type === "system").map((m) => m.text).join("\n");
    expect(text).toContain("A 跟注到 1bb");
    expect(text).toContain("轮到 B 行动");
    expect(text).toContain("底池 2bb");
    a.ws.close(); b.ws.close();
  });

  it("非法动作与未轮到被拒", async () => {
    const a = await openWSCollect("poker3", "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect("poker3", "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 60));
    a.ws.send(JSON.stringify({ type: "poker_next" }));
    await new Promise((r) => setTimeout(r, 100));
    // A(SB) 面对 BB 下注不能 check
    a.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "poker_action", action: "check" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(a.msgs.some((m) => m.type === "poker_error")).toBe(true);
    // 未轮到 B（现在轮 A）出手被拒
    b.msgs.length = 0;
    b.ws.send(JSON.stringify({ type: "poker_action", action: "call" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(b.msgs.some((m) => m.type === "poker_error")).toBe(true);
    a.ws.close(); b.ws.close();
  });

  it("仅剩一人未弃：直接收池不亮牌", async () => {
    const a = await openWSCollect("poker4", "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect("poker4", "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 60));
    a.ws.send(JSON.stringify({ type: "poker_next" }));
    await new Promise((r) => setTimeout(r, 100));
    // A(SB/D) 弃牌 → B 赢
    a.ws.send(JSON.stringify({ type: "poker_action", action: "fold" }));
    await new Promise((r) => setTimeout(r, 80));
    const id = env.CHAT_ROOM.idFromName("poker4");
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      expect(g.phase).toBe("settled");
      expect(g.lastResult.reveal).toBe(false);
      // B 座位赢下 SB0.5+BB1 = 1.5，回到 50-1+1.5=50.5
      const bSeat = g.seats.find((s) => s && s.nick === "B");
      expect(bSeat.stack).toBe(50.5);
    });
    a.ws.close(); b.ws.close();
  });
});

describe("德州扑克 摊牌与边池", () => {
  async function seat3(room) {
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 40));
    const c = await openWSCollect(room, "C");
    c.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 80));
    return { a, b, c };
  }

  it("河牌单池摊牌：最大牌型赢全池并亮牌", async () => {
    const room = "pk-show";
    const { a, b, c } = await seat3(room);
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      // 造 river 局面：三人各投入 10，A 一对 A、B 一对 K、C 一对 Q
      g.phase = "river";
      g.board = ["Ad", "Kd", "Qs", "7h", "2c"];
      g.buttonSeat = 0;
      g.handSeats = [0, 1, 2];
      g.positions = { button: 0, sb: 1, bb: 2, preflopOrder: [0, 1, 2], postflopOrder: [1, 2, 0] };
      const set = (i, nick, hole) => { g.seats[i] = { nick, stack: 40, inHand: true, hasFolded: false, isAllIn: false, holeCards: hole, streetBet: 0, totalBet: 10 }; };
      set(0, "A", ["As", "3c"]);
      set(1, "B", ["Ks", "4c"]);
      set(2, "C", ["Qh", "5c"]);
      g.currentBet = 0; g.minRaise = 1; g.needToAct = [1, 2, 0]; g.toAct = 1;
      await state.storage.put("holdem", g);
      // B 过 → C 过 → A 过：本街结束进入摊牌
      await instance.handlePokerAction(instance.wsByNick("B") || {}, { type: "poker_action", action: "check" }, await state.storage.get("holdem"), 1);
    });
    // 直接调用 showdown 更稳妥：重取状态并让所有人过牌
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      // 若上一步已推进则跳过；否则强制 showdown
      if (g.phase !== "settled") { await instance.showdown(g); }
      const done = await state.storage.get("holdem");
      expect(done.phase).toBe("settled");
      expect(done.lastResult.reveal).toBe(true);
      const seatA = done.seats.find((s) => s && s.nick === "A");
      // A 一对 A 最大，赢全池 30 → 40+30=70
      expect(seatA.stack).toBe(70);
    });
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("边池：短 all-in 者只能赢主池", async () => {
    const room = "pk-side";
    const { a, b, c } = await seat3(room);
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      g.phase = "river";
      g.board = ["2d", "7d", "9s", "Jh", "3c"];
      g.buttonSeat = 0;
      g.handSeats = [0, 1, 2];
      g.positions = { button: 0, sb: 1, bb: 2, preflopOrder: [0, 1, 2], postflopOrder: [1, 2, 0] };
      // A 全下仅 10（最强，一对 J），B/C 各投入 30（B 一对 9、C 一对 7）
      g.seats[0] = { nick: "A", stack: 0, inHand: true, hasFolded: false, isAllIn: true, holeCards: ["Js", "Jc"], streetBet: 0, totalBet: 10 };
      g.seats[1] = { nick: "B", stack: 20, inHand: true, hasFolded: false, isAllIn: false, holeCards: ["9h", "9c"], streetBet: 0, totalBet: 30 };
      g.seats[2] = { nick: "C", stack: 20, inHand: true, hasFolded: false, isAllIn: false, holeCards: ["7h", "7c"], streetBet: 0, totalBet: 30 };
      await state.storage.put("holdem", g);
      await instance.showdown(g);
      const done = await state.storage.get("holdem");
      const A = done.seats.find((s) => s.nick === "A");
      const B = done.seats.find((s) => s.nick === "B");
      // 主池 30（三人）A 一对 J 最大 → A 得 30；边池 40（B/C）B 一对 9 > C 一对 7 → B 得 40
      expect(A.stack).toBe(30);
      expect(B.stack).toBe(20 + 40);
    });
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("平分零头：多出的 0.5bb 给庄家左手第一个赢家", async () => {
    const room = "pk-split-rem";
    const { a, b, c } = await seat3(room);
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      g.phase = "river";
      g.board = ["As", "Kd", "Qh", "8c", "3s"];
      g.buttonSeat = 1;
      g.handSeats = [0, 1, 2];
      g.positions = { button: 1, sb: 2, bb: 0, preflopOrder: [1, 2, 0], postflopOrder: [2, 0, 1] };
      // A/B 都用公共牌打同一手高牌，C 弃牌但投入 0.5；A/B 等额投入，底池 2.5bb = 5 个 0.5 单位。
      // 庄家为 B(seat1)，赢家 A(seat0)/B(seat1) 中，庄家左手第一个赢家是 A(seat0)，应多拿 0.5。
      g.seats[0] = { nick: "A", stack: 49, inHand: true, hasFolded: false, isAllIn: false, holeCards: ["2d", "4c"], streetBet: 0, totalBet: 1 };
      g.seats[1] = { nick: "B", stack: 49, inHand: true, hasFolded: false, isAllIn: false, holeCards: ["2h", "4d"], streetBet: 0, totalBet: 1 };
      g.seats[2] = { nick: "C", stack: 49.5, inHand: false, hasFolded: true, isAllIn: false, holeCards: ["2c", "5d"], streetBet: 0, totalBet: 0.5 };
      await state.storage.put("holdem", g);
      await instance.showdown(g);
      const done = await state.storage.get("holdem");
      expect(done.seats[0].stack).toBe(50.5);
      expect(done.seats[1].stack).toBe(50);
      const total = done.seats.reduce((sum, s) => sum + (s ? s.stack : 0), 0);
      expect(total).toBe(150);
    });
    a.ws.close(); b.ws.close(); c.ws.close();
  });
});

describe("德州扑克 手间流转", () => {
  it("buy-in：手间给 0 筹码座位补 50", async () => {
    const room = "pk-buyin";
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 60));
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      g.phase = "settled";
      g.seats[0].stack = 0;
      await state.storage.put("holdem", g);
    });
    a.ws.send(JSON.stringify({ type: "poker_buyin" }));
    await new Promise((r) => setTimeout(r, 60));
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      expect(g.seats[0].stack).toBe(50);
    });
    a.ws.close(); b.ws.close();
  });

  it("动态人数：仅 2 人有筹码时开局是单挑", async () => {
    const room = "pk-dyn";
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 40));
    const c = await openWSCollect(room, "C");
    c.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 80));
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      g.seats[2].stack = 0; // C 无筹码
      instance.startHand(g);
      expect(g.handSeats.length).toBe(2);
      expect(g.seats[2].inHand).toBe(false);
    });
    a.ws.close(); b.ws.close(); c.ws.close();
  });

  it("庄家 preflop 弃牌后，postflop 从庄家左手第一个在手玩家行动", async () => {
    const room = "pk-button-fold-order";
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 40));
    const c = await openWSCollect(room, "C");
    c.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 80));
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      g.phase = "preflop";
      g.buttonSeat = 1;
      g.handSeats = [0, 1, 2];
      g.board = [];
      g.deck = ["2s", "3s", "4s", "5s", "6s"];
      g.positions = { button: 1, sb: 2, bb: 0, preflopOrder: [1, 2, 0], postflopOrder: [2, 0, 1] };
      g.seats[0] = { nick: "A", stack: 49, inHand: true, hasFolded: false, isAllIn: false, holeCards: ["As", "Ad"], streetBet: 1, totalBet: 1 };
      g.seats[1] = { nick: "B", stack: 50, inHand: false, hasFolded: true, isAllIn: false, holeCards: ["Ks", "Kd"], streetBet: 0, totalBet: 0 };
      g.seats[2] = { nick: "C", stack: 49, inHand: true, hasFolded: false, isAllIn: false, holeCards: ["Qs", "Qd"], streetBet: 1, totalBet: 1 };
      g.currentBet = 1;
      g.minRaise = 1;
      g.needToAct = [];
      g.toAct = null;
      await instance.advanceStreet(g);
      const done = await state.storage.get("holdem");
      expect(done.phase).toBe("flop");
      expect(done.board).toEqual(["2s", "3s", "4s"]);
      expect(done.needToAct).toEqual([2, 0]);
      expect(done.toAct).toBe(2);
    });
    a.ws.close(); b.ws.close(); c.ws.close();
  });
});

describe("德州扑克 散桌/互斥/清理", () => {
  it("散桌清空状态并回到无牌局", async () => {
    const room = "pk-disband";
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 60));
    a.ws.send(JSON.stringify({ type: "poker_disband" }));
    await new Promise((r) => setTimeout(r, 80));
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      expect(await state.storage.get("holdem")).toBeUndefined();
    });
    a.ws.close(); b.ws.close();
  });

  it("散桌时广播本桌筹码排名", async () => {
    const room = "pk-disband-board";
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 50));
    const b = await openWSCollect(room, "B");
    b.ws.send(JSON.stringify({ type: "poker_join" }));
    await new Promise((r) => setTimeout(r, 60));
    const id = env.CHAT_ROOM.idFromName(room);
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      const g = await state.storage.get("holdem");
      g.seats[0].stack = 62.5;
      g.seats[1].stack = 37.5;
      await state.storage.put("holdem", g);
    });

    a.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "poker_disband" }));
    await new Promise((r) => setTimeout(r, 80));
    const text = a.msgs.filter((m) => m.type === "system").map((m) => m.text).join("\n");
    expect(text).toContain("本桌战绩");
    expect(text).toContain("A +12.5bb");
    expect(text).toContain("B -12.5bb");
    a.ws.close(); b.ws.close();
  });

  it("已有斗地主局时发起德州被拒；反之亦然", async () => {
    const room = "pk-mutex";
    const a = await openWSCollect(room, "A");
    a.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 60));
    a.msgs.length = 0;
    a.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(a.msgs.some((m) => m.type === "poker_error")).toBe(true);
    a.ws.close();

    const room2 = "pk-mutex2";
    const b = await openWSCollect(room2, "B");
    b.ws.send(JSON.stringify({ type: "poker_start" }));
    await new Promise((r) => setTimeout(r, 60));
    b.msgs.length = 0;
    b.ws.send(JSON.stringify({ type: "ddz_start" }));
    await new Promise((r) => setTimeout(r, 60));
    expect(b.msgs.some((m) => m.type === "ddz_error")).toBe(true);
    b.ws.close();
  });

  it("alarm 空房清除 holdem", async () => {
    const id = env.CHAT_ROOM.idFromName("pk-alarm");
    const stub = env.CHAT_ROOM.get(id);
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.put("holdem", { phase: "waiting" });
      await instance.alarm();
      expect(await state.storage.get("holdem")).toBeUndefined();
    });
  });
});

// 前端脚本的健壮性：页面只有一个 <script type="module">，它一旦不执行，
// 登录框、WebSocket、全部 UI 都会失效且没有任何提示。这里锁定三条不变量。
describe("前端脚本加载降级与交互策略", () => {
  async function pageHtml() {
    const res = await SELF.fetch("https://example.com/");
    return res.text();
  }

  it("不得用静态 import 引入 markdown.js", async () => {
    // 静态 import 失败 → 整个 module 体不执行 → 整页聊天功能死掉。
    // 实测：asset 未命中时请求回落到 Worker，返回 200 text/html，
    // 浏览器报 MIME 错误，脚本完全不执行。故必须走动态 import。
    const html = await pageHtml();
    expect(html).not.toContain('from "/markdown.js"');
  });

  it("动态 import 必须包在 try/catch 里", async () => {
    const html = await pageHtml();
    const importAt = html.indexOf('await import("/markdown.js")');
    expect(importAt).toBeGreaterThan(-1);
    expect(html.lastIndexOf("try", importAt)).toBeGreaterThan(-1);
    expect(html.indexOf("catch", importAt)).toBeGreaterThan(importAt);
  });

  it("渲染器缺失时退化为纯文本，不留下未加保护的 innerHTML", async () => {
    const html = await pageHtml();
    expect(html).toMatch(
      /if \(renderMd\) \{\s*b\.innerHTML = renderMd\(t\);\s*\} else \{\s*b\.textContent = t;/
    );
  });

  it("主页面支持 /?room=&nick= 预填与自动加入，并复用加入按钮的 joinRoom 流程", async () => {
    const res = await SELF.fetch("https://example.com/?room=pt&nick=alice");
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const html = await res.text();
    // 查询参数由浏览器端 URLSearchParams 解析（已安全解码），并通过 .value 回填输入框。
    expect(html).toContain("new URLSearchParams(location.search)");
    expect(html).toContain('params.has("room")');
    expect(html).toContain('params.has("nick")');
    expect(html).toMatch(/\$\("room"\)\.value = qRoom\.slice\(0, ROOM_MAX\);/);
    expect(html).toMatch(/\$\("nick"\)\.value = qNick\.slice\(0, NICK_MAX\);/);
    expect(html).not.toMatch(/\$\("(?:room|nick)"\)\.innerHTML/);
    // 手动按钮和 URL 自动加入调用同一 joinRoom，避免复制连接逻辑。
    expect(html).toContain('$("enter").onclick = function () { joinRoom(); };');
    expect(html).toContain("function applyJoinQuery()");
    expect(html).toContain("applyJoinQuery();");
    expect(html).toMatch(
      /function joinRoom\(\) \{[\s\S]*?\$\("join"\)\.style\.display = "none";[\s\S]*?\$\("chat"\)\.style\.display = "flex";[\s\S]*?\bconnect\(\);/
    );
    // 关键 UI 仍存在，正常首页未退化。
    expect(html).toContain('id="join"');
    expect(html).toContain('id="chat"');
    expect(html).toContain('id="enter"');
  });

  it("无 room 或参数超长时不自动加入，仅保留预填后的加入表单", async () => {
    const plain = await (await SELF.fetch("https://example.com/")).text();
    expect(plain).toContain("if (!hasRoom && !hasNick) return;");
    expect(plain).toContain("if (!qRoom || roomInvalid || nickInvalid) return;");
    expect(plain).toContain("var ROOM_MAX = 32;");
    expect(plain).toContain("var NICK_MAX = 32;");
    expect(plain).toContain("var roomInvalid = qRoom.length > ROOM_MAX;");
    expect(plain).toContain("var nickInvalid = qNick.length > NICK_MAX;");
    // 自动加入只发生在前置校验通过之后，且依赖 joinRoom 内部对空 room 的兜底。
    const autoIdx = plain.indexOf("if (!qRoom || roomInvalid || nickInvalid) return;");
    const joinCallIdx = plain.indexOf("joinRoom();", autoIdx);
    expect(autoIdx).toBeGreaterThan(-1);
    expect(joinCallIdx).toBeGreaterThan(autoIdx);
    const joinFnIdx = plain.indexOf("function joinRoom()");
    expect(plain.indexOf('if (!room) { $("room").focus(); return false; }', joinFnIdx)).toBeGreaterThan(-1);
  });

  it("特殊字符与 emoji 仅由前端 URLSearchParams 解码，不内联进 HTML", async () => {
    const res = await SELF.fetch(
      "https://example.com/?room=%E6%B5%8B%E8%AF%95%20%F0%9F%8E%AE&nick=%3Cimg%20src%3Dx%3E"
    );
    expect(res.status).toBe(200);
    const html = await res.text();
    // 服务端不读取/回显查询参数：原样 HTML 里不出现解码后的值，由浏览器端安全赋值给 .value。
    expect(html).not.toContain("测试 🎮");
    expect(html).not.toContain("<img src=x>");
    // 未知参数被 URLSearchParams 忽略（只读取 room / nick）。
    expect(html).not.toContain("params.get(\"foo\")");
  });
});

describe("聊天室图片账本", () => {
  it("trackImage 记账，并在 60 秒窗口内限流", async () => {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("img-ledger"));
    await runInDurableObject(stub, async (instance, state) => {
      expect(await instance.trackImage("img:1")).toEqual({ ok: true });
      expect(await state.storage.get("img:img:1")).toBeTypeOf("number");
      for (let i = 2; i <= 20; i++) expect((await instance.trackImage("img:" + i)).ok).toBe(true);
      expect(await instance.trackImage("img:21")).toEqual({ ok: false, reason: "rate" });
    });
  });

  it("账本满 200 张后拒绝新图", async () => {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("img-cap"));
    await runInDurableObject(stub, async (instance, state) => {
      const bulk = {};
      for (let i = 0; i < 200; i++) bulk["img:seed-" + i] = 1;
      await state.storage.put(bulk);
      expect(await instance.trackImage("img:new")).toEqual({ ok: false, reason: "full" });
    });
  });

  it("alarm 删除账本内的图；失败保留并重试，成功后清账", async () => {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("img-purge"));
    await runInDurableObject(stub, async (instance, state) => {
      const removed = [];
      instance.imageClient = { remove: async (id) => { removed.push(id); return id !== "img:bad"; } };
      await instance.trackImage("img:ok");
      await instance.trackImage("img:bad");

      await instance.alarm();
      // storage.list 按 key 字典序返回，顺序不是契约，只断言集合与结果
      expect(removed.slice().sort()).toEqual(["img:bad", "img:ok"]);
      expect(await state.storage.get("img:img:ok")).toBeUndefined();
      expect(await state.storage.get("img:img:bad")).toBeTypeOf("number");
      expect(await state.storage.getAlarm()).not.toBeNull();

      instance.imageClient = { remove: async (id) => { removed.push(id); return true; } };
      await instance.alarm();
      expect(await state.storage.get("img:img:bad")).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("淘汰消息时只删本房间账本里的图，伪造 id 不删", async () => {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("img-prune"));
    await runInDurableObject(stub, async (instance, state) => {
      const removed = [];
      instance.imageClient = { remove: async (id) => { removed.push(id); return true; } };
      await instance.trackImage("img:mine");
      await instance.pruneDroppedImages([
        { text: "![](/img/img%3Amine)" },
        { text: "![](/img/img%3Aforged)" },
        { text: "普通文本" },
      ]);
      expect(removed).toEqual(["img:mine"]);
      expect(await state.storage.get("img:img:mine")).toBeUndefined();
      expect(await state.storage.get("img:img:forged")).toBeUndefined();
    });
  });
});

describe("图片上传与读取路由", () => {
  beforeEach(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
  });
  afterEach(() => {
    fetchMock.assertNoPendingInterceptors();
  });

  const post = (url, headers, body) => SELF.fetch(url, { method: "POST", headers, body });

  it("非同源 403、非图片 415、超 2 MiB 413", async () => {
    const base = "https://example.com/upload?room=img-guard";
    expect((await post(base, { "Content-Type": "image/webp" }, new Uint8Array([1]))).status).toBe(403);
    expect(
      (await post(base, { Origin: "https://evil.com", "Content-Type": "image/webp" }, new Uint8Array([1]))).status
    ).toBe(403);
    expect(
      (await post(base, { Origin: "https://example.com", "Content-Type": "text/plain" }, "hi")).status
    ).toBe(415);
    expect(
      (await post(base, { Origin: "https://example.com", "Content-Type": "image/webp" }, new Uint8Array(2 * 1024 * 1024 + 1))).status
    ).toBe(413);
  });

  it("图床上传失败映射为 502", async () => {
    fetchMock
      .get("https://kvault.test")
      .intercept({ path: "/api/v1/upload", method: "POST" })
      .reply(500, "boom");
    const res = await post(
      "https://example.com/upload?room=img-502",
      { Origin: "https://example.com", "Content-Type": "image/webp" },
      new Uint8Array([1])
    );
    expect(res.status).toBe(502);
  });

  it("上传成功返回 /img/ 地址并记账", async () => {
    fetchMock
      .get("https://kvault.test")
      .intercept({ path: "/api/v1/upload", method: "POST" })
      .reply(200, JSON.stringify({ success: true, file: { id: "img:abc" } }), {
        headers: { "Content-Type": "application/json" },
      });
    const res = await post(
      "https://example.com/upload?room=img-route",
      { Origin: "https://example.com", "Content-Type": "image/webp" },
      new Uint8Array([1, 2, 3])
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "/img/img%3Aabc" });

    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("img-route"));
    await runInDurableObject(stub, async (instance, state) => {
      expect(await state.storage.get("img:img:abc")).toBeTypeOf("number");
    });
  });

  it("房间名超 32 字符时记账落在截断后的房间 DO", async () => {
    fetchMock
      .get("https://kvault.test")
      .intercept({ path: "/api/v1/upload", method: "POST" })
      .reply(200, JSON.stringify({ success: true, file: { id: "img:long" } }), {
        headers: { "Content-Type": "application/json" },
      });
    const long = "r".repeat(40);
    const res = await post(
      "https://example.com/upload?room=" + long,
      { Origin: "https://example.com", "Content-Type": "image/webp" },
      new Uint8Array([1])
    );
    expect(res.status).toBe(200);
    const stub = env.CHAT_ROOM.getByName(long.slice(0, 32));
    await runInDurableObject(stub, async (instance, state) => {
      expect(await state.storage.get("img:img:long")).toBeTypeOf("number");
    });
  });

  it("读取代理透传 image/* 并加缓存头，非图片 404", async () => {
    const upstream = fetchMock.get("https://kvault.test");
    upstream
      .intercept({ path: "/file/img%3Aabc", method: "GET" })
      .reply(200, "BYTES", { headers: { "Content-Type": "image/webp" } });
    const ok = await SELF.fetch("https://example.com/img/img%3Aabc");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Content-Type")).toBe("image/webp");
    expect(ok.headers.get("Cache-Control")).toContain("max-age=1800");
    expect(await ok.text()).toBe("BYTES");

    fetchMock
      .get("https://kvault.test")
      .intercept({ path: "/file/img%3Ahtml", method: "GET" })
      .reply(200, "<html>", { headers: { "Content-Type": "text/html" } });
    expect((await SELF.fetch("https://example.com/img/img%3Ahtml")).status).toBe(404);
  });
});

describe("前端粘贴图片", () => {
  it("页面注入 imagesEnabled 开关、后台队列与粘贴/选择上传入口", async () => {
    const html = await (await SELF.fetch("https://example.com/")).text();
    expect(html).toContain("var imagesEnabled = true;");
    expect(html).toContain('addEventListener("paste"');
    expect(html).toContain("图片上传中…");
    expect(html).toContain('await import("/image-upload.js")');
    expect(html).toContain("createUploadQueue");
    expect(html).toContain("pending-msg");
    expect(html).toContain("重试");
    expect(html).not.toContain("if (uploadingImage) return;");
    expect(html).toMatch(/\.msg \.body img\s*\{/);
  });

  it("/healthz 返回应用健康状态", async () => {
    const res = await SELF.fetch("https://example.com/healthz");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, images: true });
  });

  it("WebSocket /room/<room> 路由不受首页查询参数影响", async () => {
    const res = await SELF.fetch("https://example.com/room/param-room?nick=alice", {
      headers: { Upgrade: "websocket" },
    });
    expect(res.status).toBe(101);
    expect(res.webSocket).toBeTruthy();
    res.webSocket.accept();
    res.webSocket.close();
  });
});

describe("评审修复：删除保证", () => {
  it("淘汰删图失败时保留账本，交给 alarm 重试", async () => {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("img-prune-fail"));
    await runInDurableObject(stub, async (instance, state) => {
      instance.imageClient = { remove: async () => false };
      await instance.trackImage("img:keep");
      await instance.pruneDroppedImages([{ text: "![](/img/img%3Akeep)" }], []);
      expect(await state.storage.get("img:img:keep")).toBeTypeOf("number");
    });
  });

  it("同 id 仍被窗口内消息引用时不删文件，账本保留", async () => {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("img-dup"));
    await runInDurableObject(stub, async (instance, state) => {
      const removed = [];
      instance.imageClient = { remove: async (id) => { removed.push(id); return true; } };
      await instance.trackImage("img:dup");
      await instance.pruneDroppedImages(
        [{ text: "![](/img/img%3Adup)" }],
        [{ nick: "B", text: "看 ![](/img/img%3Adup)", ts: 2 }]
      );
      expect(removed).toEqual([]);
      expect(await state.storage.get("img:img:dup")).toBeTypeOf("number");
    });
  });

  it("alarm 每轮最多删 40 张，剩下的排下一轮而不是记失败", async () => {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("img-batch"));
    await runInDurableObject(stub, async (instance, state) => {
      const bulk = {};
      for (let i = 0; i < 60; i++) bulk["img:seed-" + i] = 1;
      await state.storage.put(bulk);
      const removed = [];
      instance.imageClient = { remove: async (id) => { removed.push(id); return true; } };
      await instance.alarm();
      expect(removed.length).toBe(40);
      expect((await state.storage.list({ prefix: "img:" })).size).toBe(20);
      expect(await state.storage.getAlarm()).not.toBeNull();
      expect(await state.storage.get("imgAttempts")).toBeUndefined();
    });
  });

  it("trackImage 在没有闹钟时兜底排一个，保证上传后一定会被清理", async () => {
    const stub = env.CHAT_ROOM.get(env.CHAT_ROOM.idFromName("img-alarm-arm"));
    await runInDurableObject(stub, async (instance, state) => {
      await state.storage.deleteAlarm();
      await instance.trackImage("img:a");
      expect(await state.storage.getAlarm()).not.toBeNull();
    });
  });
});

describe("评审修复：路由边界", () => {
  beforeEach(() => {
    fetchMock.activate();
    fetchMock.disableNetConnect();
  });
  afterEach(() => {
    fetchMock.assertNoPendingInterceptors();
  });

  it("读取代理拒绝 image/svg+xml（与上传白名单一致）", async () => {
    fetchMock
      .get("https://kvault.test")
      .intercept({ path: "/file/img%3Asvg", method: "GET" })
      .reply(200, "<svg/>", { headers: { "Content-Type": "image/svg+xml" } });
    expect((await SELF.fetch("https://example.com/img/img%3Asvg")).status).toBe(404);
  });

  it("缺少 Content-Length 的上传直接 411，不先缓冲整个 body", async () => {
    const res = await SELF.fetch("https://example.com/upload?room=img-len", {
      method: "POST",
      headers: { Origin: "https://example.com", "Content-Type": "image/webp" },
      body: new Uint8Array(0),
    });
    expect(res.status).toBe(411);
  });
});
