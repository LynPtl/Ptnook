import { describe, it, expect } from "vitest";
import {
  DEFAULT_IMAGE_UPLOAD_CONFIG,
  computeTargetSize,
  createUploadQueue,
  isAllowedImageType,
  normalizeUploadConfig,
  shouldPreserveOriginal,
} from "../public/image-upload.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(fn, timeout = 1500) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error("waitFor timeout");
}

const fakeFile = (name, type = "image/png", size = 8) => ({ name, type, size });

describe("图片预处理纯逻辑", () => {
  it("只缩不放：大图按最长边缩放，小图原尺寸", () => {
    expect(computeTargetSize(3200, 1800, 1600)).toEqual({ width: 1600, height: 900, scaled: true });
    expect(computeTargetSize(1800, 3200, 1600)).toEqual({ width: 900, height: 1600, scaled: true });
    expect(computeTargetSize(800, 600, 1600)).toEqual({ width: 800, height: 600, scaled: false });
    expect(DEFAULT_IMAGE_UPLOAD_CONFIG.maxEdge).toBeGreaterThanOrEqual(1600);
    expect(DEFAULT_IMAGE_UPLOAD_CONFIG.maxEdge).toBeLessThanOrEqual(1920);
  });

  it("配置可覆盖并夹到安全范围", () => {
    const cfg = normalizeUploadConfig({ maxEdge: 1920, jpegQuality: 0.75, maxConcurrent: 3 });
    expect(cfg.maxEdge).toBe(1920);
    expect(cfg.jpegQuality).toBe(0.75);
    expect(cfg.maxConcurrent).toBe(3);
    expect(normalizeUploadConfig({ maxEdge: 1 }).maxEdge).toBe(DEFAULT_IMAGE_UPLOAD_CONFIG.maxEdge);
    expect(normalizeUploadConfig({ maxConcurrent: 0 }).maxConcurrent).toBe(1);
  });

  it("小图原样保留，大图/GIF/SVG 判定正确", () => {
    expect(isAllowedImageType("image/png")).toBe(true);
    expect(isAllowedImageType("image/svg+xml")).toBe(false);
    expect(shouldPreserveOriginal({ type: "image/png", size: 1024 }, { width: 800, height: 600 })).toBe(true);
    expect(shouldPreserveOriginal({ type: "image/png", size: 1024 }, { width: 4000, height: 600 })).toBe(false);
    expect(shouldPreserveOriginal({ type: "image/jpeg", size: 3 * 1024 * 1024 }, { width: 800, height: 600 })).toBe(false);
    expect(shouldPreserveOriginal({ type: "image/gif", size: 1024 }, { width: 4000, height: 600 })).toBe(true);
    expect(shouldPreserveOriginal({ type: "image/svg+xml", size: 10 }, { width: 10, height: 10 })).toBe(false);
  });
});

describe("后台上传队列", () => {
  it("enqueue 立即返回；按顺序上传/上报进度，成功后发送一次", async () => {
    const calls = [];
    const d1 = deferred();
    const d2 = deferred();
    const sent = [];
    const updates = [];
    const q = createUploadQueue({
      prepare: async (file) => ({ blob: file, type: file.type }),
      upload: async (blob, opts) => {
        calls.push({ blob, opts });
        const d = blob.name === "a" ? d1 : d2;
        return d.promise;
      },
      send: (item) => {
        sent.push(item);
        return true;
      },
    });
    q.subscribe((items) => updates.push(items.map((i) => i.status)));

    const id1 = q.enqueue(fakeFile("a"), { previewUrl: "blob:a" });
    const id2 = q.enqueue(fakeFile("b"), { previewUrl: "blob:b" });
    // 同步返回 id，不等待上传
    expect(id1).toBeTruthy();
    expect(id2).toBeTruthy();
    await waitFor(() => calls.length === 1);
    expect(q.getItems().map((i) => i.status)).toEqual(["uploading", "queued"]);
    expect(q.getItems()[0].previewUrl).toBe("blob:a");

    calls[0].opts.onProgress(0.4);
    expect(q.getItem(id1).progress).toBe(0.4);
    expect(q.getItem(id1).status).toBe("uploading");
    expect(updates.some((u) => u[0] === "uploading")).toBe(true);

    d1.resolve({ url: "/img/a" });
    await waitFor(() => sent.length === 1);
    expect(sent[0].text).toBe("![](/img/a)");
    expect(q.getItem(id1).status).toBe("sent");

    await waitFor(() => calls.length === 2);
    expect(q.getItem(id2).status).toBe("uploading");
    d2.resolve("/img/b");
    await waitFor(() => q.getItem(id2).status === "sent");
    expect(sent.map((x) => x.url)).toEqual(["/img/a", "/img/b"]);
  });

  it("上传失败保留失败项与错误信息；重试复用同一 blob 且只发送一次", async () => {
    let prepareCalls = 0;
    const preparedBlob = { name: "prepared", type: "image/jpeg", size: 123 };
    const uploaded = [];
    const sent = [];
    const q = createUploadQueue({
      prepare: async () => {
        prepareCalls += 1;
        return { blob: preparedBlob };
      },
      upload: async (blob) => {
        uploaded.push(blob);
        if (uploaded.length === 1) throw new Error("图床暂时不可用");
        return { url: "/img/retry-ok" };
      },
      send: (item) => {
        sent.push(item);
        return true;
      },
    });
    const id = q.enqueue(fakeFile("photo.png"));
    await waitFor(() => q.getItem(id).status === "failed");
    expect(q.getItem(id).error).toBe("图床暂时不可用");
    expect(q.getItems()).toHaveLength(1);

    expect(q.retry(id)).toBe(true);
    await waitFor(() => q.getItem(id).status === "sent");
    expect(prepareCalls).toBe(1);
    expect(uploaded).toHaveLength(2);
    expect(uploaded[1]).toBe(preparedBlob);
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("/img/retry-ok");
    // 已发送后再次 flush/retry 不会重复发消息
    q.flush();
    q.retry(id);
    expect(sent).toHaveLength(1);
  });

  it("失败/上传中可取消移除；进行中的上传会被 abort 且迟到结果被忽略", async () => {
    let signal = null;
    const q = createUploadQueue({
      upload: async (blob, opts) => {
        signal = opts.signal;
        return new Promise((_, reject) => {
          if (opts.signal) {
            opts.signal.addEventListener("abort", () => {
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            });
          }
        });
      },
      send: () => true,
    });
    const id = q.enqueue(fakeFile("slow.png"));
    await waitFor(() => signal !== null);
    expect(q.remove(id)).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(q.getItems()).toEqual([]);
    await new Promise((r) => setTimeout(r, 10));
    expect(q.getItems()).toEqual([]);
  });

  it("上传完成时断线：停在 waiting，重连 flush 只发送一次", async () => {
    let connected = false;
    let sendAttempts = 0;
    let progressSeen = null;
    const q = createUploadQueue({
      upload: async (blob, opts) => {
        opts.onProgress(0.5);
        return { url: "/img/offline" };
      },
      send: (item) => {
        sendAttempts += 1;
        expect(item.text).toBe("![](/img/offline)");
        return connected;
      },
    });
    const id = q.enqueue(fakeFile("offline.png"));
    q.subscribe((items) => {
      const it = items.find((x) => x.id === id);
      if (it && typeof it.progress === "number") progressSeen = it.progress;
    });
    await waitFor(() => q.getItem(id).status === "waiting");
    expect(q.getItem(id).url).toBe("/img/offline");
    expect(progressSeen).toBe(1); // 上传完成后进度置 1
    expect(q.getItem(id).status).toBe("waiting");
    q.flush();
    expect(q.getItem(id).status).toBe("waiting");

    connected = true;
    const before = sendAttempts;
    q.flush();
    await waitFor(() => q.getItem(id).status === "sent");
    expect(sendAttempts).toBe(before + 1);
    q.flush();
    q.flush();
    expect(sendAttempts).toBe(before + 1);
  });

  it("并发上传时仍按入队顺序发送", async () => {
    const resolvers = {};
    const started = [];
    const sent = [];
    const q = createUploadQueue({
      config: { maxConcurrent: 2 },
      prepare: async (file) => ({ blob: file }),
      upload: (blob) =>
        new Promise((resolve) => {
          started.push(blob.name);
          resolvers[blob.name] = resolve;
        }),
      send: (item) => {
        sent.push(item.url);
        return true;
      },
    });
    q.enqueue(fakeFile("a"));
    q.enqueue(fakeFile("b"));
    await waitFor(() => started.length === 2);
    // 后入队的 b 先完成，也不能越过仍在传的 a
    resolvers.b({ url: "/img/b" });
    await waitFor(() => q.getItems()[1].status === "waiting");
    expect(sent).toEqual([]);
    resolvers.a({ url: "/img/a" });
    await waitFor(() => sent.length === 2);
    expect(sent).toEqual(["/img/a", "/img/b"]);
  });
});
