# 即时聊天室

免登录、房间名即口令的即时纯文字聊天室。纯即时不存历史。部署在 Cloudflare Workers + Durable Objects。

## 本地运行

    npm install
    npm run dev

浏览器打开 wrangler 提示的本地地址，填房间名 + 昵称即可聊天。开多个窗口用同一房间名测试。

## 测试

    npm test

## 部署（免费）

1. 安装并登录：`npx wrangler login`
2. 一键部署：`npm run deploy`
3. 部署完成后得到 `https://chatroom.<你的子域>.workers.dev`，把地址发给朋友即可。

Workers 与 Durable Objects 的免费额度足够自己人小范围使用。

## 图片消息（可选）

需要自建一个 [K-Vault](https://github.com/katelya77/K-Vault) 图床（Telegram / R2 / S3 等后端均可）。
不配置时图片功能整体关闭，聊天与桌游不受影响。

1. 在 K-Vault 后台创建一个 API Token：勾选 `upload` + `delete`，
   可选策略 `folderPrefix = chat`、`maxFileSize = 2MB`。
2. 把地址与 Token 作为 secret 注入（**不要**写进 `wrangler.toml`，仓库是开源的）：

       npx wrangler secret put KVAULT_BASE    # 例如 https://your-kvault.pages.dev
       npx wrangler secret put KVAULT_TOKEN   # kvault_<id>_<secret>

3. 本地开发写 `.dev.vars`（已 gitignore）：

       KVAULT_BASE=https://your-kvault.pages.dev
       KVAULT_TOKEN=kvault_dev_token

上传限制：单张 ≤2 MB、每房间每分钟 20 次、账本最多 200 张。房间无人 30 分钟后，
历史与图片一起删除（调用 K-Vault 的 `DELETE /api/v1/file/:id`）；消息被 50 条窗口淘汰时也会立刻删图。
删除是 best-effort：图床不可用时最多重试 2 轮后放弃。

> 已知限制：K-Vault 对相同内容做 SHA-256 去重并返回同一个 file id，
> 两个房间发同一张图时，先散场的房间会把另一房间的图一起删掉。

## Docker 自托管（可选）

不想用 Cloudflare 账号时，可以在任意有 Docker 的机器（NAS / 内网 / VPS）上跑同一份代码。
阿里云 ECS + Docker + Caddy 自动 HTTPS/WSS 的完整步骤、备份与排障见 [`deploy/aliyun/README.md`](deploy/aliyun/README.md)。站点地址既可以是域名，也可以是只有公网 IP、没有域名（Let's Encrypt IP 证书 `shortlived` profile）。

    KVAULT_BASE=https://your-kvault.pages.dev KVAULT_TOKEN=kvault_xxx docker compose up -d

- 监听 `8080`，房间数据存在命名卷 `chat_data`（容器重建不丢历史）。
- `KVAULT_*` 也可以不传：图片功能自动关闭，聊天与桌游不受影响。
- 镜像内部运行的是 `wrangler dev`（miniflare + workerd），**这是 Cloudflare 的本地开发服务器**，
  不是生产级 Web 服务器：没有 TLS、单进程、没有优雅关机、没有多副本。
  适合内网或自己人小范围使用；要暴露到公网，请在前面套 Caddy/Nginx 做 TLS，并自行评估风险。
- 直接用 Dockerfile 手动起：

      docker build -t chatroom:local .
      docker run -d --name chatroom -p 8080:8080 \
        -e KVAULT_BASE=https://your-kvault.pages.dev -e KVAULT_TOKEN=kvault_xxx \
        -v chat_data:/data chatroom:local

## 用法

- 房间名就是口令：知道房间名的人填入即可进入同一房间。
- 昵称留空会显示为「访客」。
- 关闭页面即离开，其他人会看到离开提示与实时在线人数。
- 进房会看到该房间最近 50 条消息（每个房间独立，纯即时滚动，不做永久历史）。
- 消息显示发送时间（时:分）。
- 输入框支持多行：Enter 发送，Shift+Enter 换行。
- 消息支持轻量 Markdown：`**粗体**`、`*斜体*`、`` `行内代码` ``、`~~删除线~~`、以及 `http(s)://` 自动成链接；块级支持 `#` 标题、`-` / `1.` 列表、`>` 引用、`---` 分割线和 ` ``` ` 代码块（内部不解析、原样显示）。
  链接语法 `[文字](url)`、表格、嵌套列表不做（原样显示为文字）；只用系统自带字体与样式，不引第三方依赖、不加载外部图片（避免泄露 IP）。
- 图片：配置图床后，在输入框粘贴图片即可上传（压缩到最长边 1600px / WebP，≤2 MB），
  消息里插入 `![](/img/<id>)`，图片由本 Worker 代理显示（页面只与本域通信）。
  只有本域 `/img/` 的图片会渲染，外部图片链接仍按文字显示。图片随聊天生命周期一起删除：
  消息被 50 条窗口淘汰或房间无人 30 分钟时，服务端会调用图床接口删掉文件。
- 房间在无人 30 分钟后自动清除这 50 条缓存，避免同名房间被后来者看到旧消息。
- 切走窗口再切回（或重新进房）时，会在第一条未读消息前显示「以下是新消息」分隔线并自动定位（记录在本浏览器本地，按房间区分）。
- 斗地主：在聊天框输入 `/ddz` 发起，另外两人点【加入牌桌】，满 3 人开局。抢地主、出牌、结算与累计分都在聊天流里显示，自己的手牌显示在输入框上方，点牌选中后点【出牌】或【过】。散桌/退出会清零累计分，「再来一局」则保留累计分继续算账。
- 德州扑克：在聊天框输入 `/poker` 发起牌桌，另外 1~2 人点【加入牌桌】（2~3 人），点【下一手】开局。小盲 0.5bb、大盲 1bb，每人初始 50bb，No-Limit 玩法（过牌/跟注/下注/加注/弃牌/全下），完整主池+边池结算，摊牌 7 选 5 比大小。筹码输光可在手间点【buy-in】领 50bb 复活。自己的底牌只在自己视角显示，牌桌状态与进展全桌可见。一个房间同一时刻只跑一种桌游（斗地主或德州）。

## 屏幕共享（P2P，可选）

房间内成员可以共享自己的屏幕/窗口/标签页，其他成员按需观看。

- 同一房间同一时间最多 1 个共享者，最多同时 4 个观看者；超限会收到明确错误。
- 画面走 WebRTC P2P DataChannel，**不经过 Ptnook 服务器转发**：服务端 WebSocket 只负责房间内会话状态与 SDP/ICE 点对点信令，不接收、不存储、不写入聊天历史的任何 JPEG 帧。
- 共享端用 `navigator.mediaDevices.getDisplayMedia({video:true})` 抓屏，不建立视频轨道；每秒把当前画面画到 canvas，按当前清晰度预设缩放到最长边上限内（保持源宽高比、不放大，`imageSmoothingQuality = "high"`），压成 JPEG（默认 1 fps），按 16KB 分片（8 字节头：frameId/chunkIndex/chunkCount）通过 DataChannel 发给每个观看者；每个观看者独立的 `RTCPeerConnection`，拥塞时只跳过该观看者当前帧。
- 清晰度预设（分享端状态条「清晰度」下拉，共享前或共享中均可切换，本浏览器选择记在 `localStorage`，失败时忽略）：省流 最长边 640 / JPEG 0.40、标准 1280 / JPEG 0.65、高清 1920 / JPEG 0.75（默认，1920×1080 级，明显优于旧版 1280×720 / 0.55）、超清 2560 / JPEG 0.80（源分辨率足够时 2560×1440 级；1080p 源不放大，仍为 1920×1080）。高清晰度会增加本机 CPU 与上传带宽占用，不做强制限制。共享中切换立即作用于下一帧及后续帧（强制编码一帧），不重建 PeerConnection、不改变观看端全屏/悬浮窗状态；新加入的观看者也使用当前选中的清晰度。帧头元数据与信令协议不变；默认帧缓冲上限提升到 6MB（512 分片 × 16KB = 8MB 内）以容纳高画质帧。
- 观看端只在点击【观看】后才创建 PeerConnection，只保留最新帧；支持在页面内拖动画面右下角调整大小（默认展示区最大 1600px × 75vh）、全屏观看、悬浮窗观看（优先使用 Document Picture-in-Picture API，不支持或打开失败时回退为页面内可拖拽、可调整大小的悬浮窗）；全屏/悬浮窗/停止观看均有明确按钮，停止共享或离开房间时一并清理播放窗口与全屏状态。分辨率变化时仍按当前 JPEG 的自然宽高比等比显示（`object-fit: contain`，`image-rendering: auto`，不拉伸、不强制缩小到旧尺寸）。
- STUN 默认使用 Cloudflare（`stun:stun.cloudflare.com:3478`），可通过 `SCREEN_STUN_URLS` 替换为国内/自建 STUN；**v1 不配置 TURN 中继**：严格 NAT/防火墙下可能连不上，观看端会显示连接失败/超时提示，而不是静默卡死。
- 画面无变化时跳过发送；共享端检测到 `track.muted`、`readyState` 异常、连续黑帧或长时间无变化时自动暂停并提示「源窗口可能已最小化」，观看端保留最后一帧并显示暂停状态。支持手动暂停/恢复。
- 默认高清（1920×1080 / JPEG 0.75）帧大小与耗时参考（本机 headless Chrome 合成画面，canvas `toBlob` 中位数）：文字/网页类画面约 377KB / 21ms（1 fps 约 3 Mbps 上传），纯噪声最坏情况约 1.1MB / 37ms；超清（2560×1440 / 0.80）文字约 628KB / 25ms、纯噪声约 2.3MB / 67ms。默认 6MB 帧上限（512 分片）可容纳；1 fps 下编码耗时很低，低配机器可手动降档。
- **安全上下文要求**：浏览器抓屏只在 `https://` 或 `http://localhost` 下可用；局域网/公网访问必须通过 HTTPS/WSS 部署，否则【共享屏幕】会提示不支持/无法抓屏。

### 弹幕（直播互动）

屏幕共享期间有一个独立的聊天区，与聊天室主体不互通：不进聊天历史、不广播给房间全体，只发给本场共享的共享者与观看者；服务端只保留最新 30 条，新入座的观看者会收到这 30 条，共享结束即清空。

- 入口：共享者与观看者的状态条都有【弹幕】按钮；观看区右上角（全屏 / 悬浮窗 / 弹幕 / 停止观看）与悬浮窗标题栏（画中画：弹幕 / 退出悬浮 / 停止观看；页面内悬浮窗：全屏 / 还原 / 弹幕 / 关闭）也各有一个。默认关闭，点一下打开、再点一下关闭；停止观看、停止共享、离开房间或共享结束时自动关闭并清空。
- 观众：页面内观看时面板停靠在画面右侧（画面区域随之收窄，关闭后恢复原样）；全屏时浮在画面右侧、不挤压画面；画中画 / 页面内悬浮窗时在窗口右下角。
- 主播：点【弹幕】弹出一个独立悬浮框（优先 Document Picture-in-Picture，不支持或打开失败时回退为页面内可拖拽、可调整大小的悬浮框），共享内容时也能在网页外看弹幕。
- 面板：右上角 ✕ 关闭；鼠标放在面板边缘或角上拖动即可调整大小（页面内停靠时为左缘与上下缘，右下角留给展示区自己的缩放角）；没有透明度调节。
- 限制：纯文字，单条 200 字，每个成员 10 秒最多 30 条。

### 本地手动验证

1. `npm install && npm run dev`，用 `http://localhost:8787`（或 wrangler 提示的地址）。
2. 开两个独立浏览器窗口（普通窗口 + 无痕窗口，或两个不同浏览器 profile），进入同一个房间、用不同昵称。
3. 窗口 A 点【共享屏幕】并选择屏幕/窗口/标签页；窗口 B 应看到「A 正在共享屏幕」和【观看】按钮，点击后出现画面；窗口 A 显示「1 人观看」。
4. 在窗口 B 点【停止观看】，或窗口 A 点【停止共享】/关闭页面，另一端状态与观看人数应立即清理；窗口 A 还可暂停/恢复并观察窗口 B 的暂停提示。
5. 观看端试试画面右下角拖拽调整大小、【全屏】、【悬浮窗】（画中画窗口可拖拽/调大小，或页面内悬浮窗可拖拽/调整大小/关闭）；再点【停止观看】或悬浮窗【关闭】，确认播放窗口和全屏状态都清理。
6. 观看端点击右上角【离开】房间：共享端应继续共享且观看人数减一，不应结束会话或显示错误提示；新观看者仍可进入并点击【观看】。
7. 共享中在窗口 A 的「清晰度」下拉依次切到【省流】和【超清】：窗口 B 画面应在 1–2 秒内变糊/变清晰（不中断、不重连；处于全屏或悬浮窗时保持原状态）；刷新窗口 A 后应记住上次选择；新打开窗口 C 观看时也使用当前清晰度。切换前后观察 DevTools WS 仍无帧数据。默认【高清】（1920×1080 级 / JPEG 0.75）下观看端网页文字应明显比旧版 1280×720 / 0.55 清晰；如本机较卡可手动切到标准或省流。
8. 打开浏览器 DevTools → Network → WS，确认只出现 `screen_*` 信令（`screen_start/watch/offer/answer/ice/state/stop/...`），没有大块 JPEG/二进制帧。
9. 弹幕：窗口 A（共享者）点状态条【弹幕】弹出悬浮框；窗口 B 点【观看】后再点【弹幕】，面板停靠在画面右侧，关闭后画面恢复原样。任一侧发送，另一侧应实时收到（共享者带「主播」标签），主聊天区不会出现这些消息；把面板边缘拖一下可调整大小；窗口 B 停止观看或窗口 A 停止共享后，弹幕面板自动关闭，新一场共享默认不打开。

### 信令协议（WebSocket，均为 JSON）

客户端 → 服务端：`screen_start`、`screen_stop`、`screen_watch`、`screen_leave`、`screen_status`（暂停/恢复，仅共享者）、`screen_offer`、`screen_answer`、`screen_ice`（后三者携带 `to`/`sessionId`，由服务端只转发给指定 peer）。
服务端 → 客户端：`screen_hello`（连接级 peerId）、`screen_state`（广播当前共享状态/观看人数/暂停状态）、`screen_viewer_joined`/`screen_viewer_left`（只通知共享者）、`screen_ended`（通知观看者共享结束）、`screen_error`（仅发给操作者；信令阶段错误带 `scope: "signaling"`，不打断已建立的共享/观看）。
- 浏览器 ICE 收集结束时的空 candidate（end-of-candidates，`""` 或缺少有效 `candidate` 字符串）在发送前即过滤，服务端也安全忽略，不显示为错误；正常 candidate 仍点对点转发，超长/畸形/越权/过期会话仍拒绝。

弹幕协议（WebSocket，均为 JSON）：客户端 → 服务端 `danmaku_send`（`sessionId` + `text`）；服务端 → 客户端 `danmaku_history`（入座时补发最近 30 条）、`danmaku_msg`（`sessionId/from/nick/role/text/ts`，只发给共享者与本场观看者）、`danmaku_error`（仅发给操作者）。弹幕板与屏幕会话一样只存在 Durable Object 内存中（并临时镜像在共享者 WebSocket attachment 里以跨 hibernation 恢复，不写入 storage），会话结束、连接全部断开或空房 alarm 后清空。
服务端不接受 `screen_frame`，不转发任何画面数据；会话只存在 Durable Object 内存中（并临时镜像在共享者 WebSocket attachment 里以跨 hibernation 恢复，不写入 storage），服务重启/连接断开/房间清空后状态自然清空。

### 已知限制

- 无 TURN：对称 NAT/严格企业防火墙下 P2P 可能失败，此时显示错误提示。
- 被共享的单个窗口最小化时，部分浏览器只会给出黑帧或冻结帧，共享端会暂停发送并提示；观看端保留最后一帧。
- 抓屏需要 HTTPS（`localhost` 除外）；本仓库只提供应用代码，不负责部署 TLS。
- 只传视频画面，不传系统音频；不提供远程控制。

### STUN 配置（国内 / 自托管）

默认使用 `stun:stun.cloudflare.com:3478`。可用环境变量 `SCREEN_STUN_URLS` 覆盖（逗号或空白分隔，最多 6 个，仅接受 `stun:` / `stuns:`；非法值忽略，全部无效时回退默认）：

    # 国内可访问的公共 STUN（示例，可用性与延迟请自行实测）
    SCREEN_STUN_URLS=stun:stun.qq.com:3478,stun:stun.miwifi.com:3478
    # 或自建 coturn 的 STUN 端口
    SCREEN_STUN_URLS=stun:stun.example.com:3478

- 本地开发：写入 `.dev.vars`（已 gitignore）或启动进程时传入环境变量。
- Cloudflare 部署：`npx wrangler secret put SCREEN_STUN_URLS`（或写进 `wrangler.toml` 的 `[vars]`）。
- Docker 自托管：`docker run -e SCREEN_STUN_URLS=...`，`docker-compose.yml` 已透传该变量。
- 服务端在渲染页面时把配置校验后注入 `screenIceServers`，共享端和观看端创建 `RTCPeerConnection` 都使用它；前端 `public/screen.js` 里的 Cloudflare 配置仅作兜底。
- 本配置**只配置 STUN**；v1 不配置 TURN 中继，P2P 失败时显示明确错误，不静默走服务器转发。

## 部署架构确认与迁移评估（阿里云自托管）

当前实现强依赖 Cloudflare 运行时，**不能只复制 `public/` 到普通静态服务器**：

- Cloudflare 专有部分：`src/worker.js` 的 `cloudflare:workers` / `DurableObject` 基类、`WebSocketPair`、`ctx.acceptWebSocket()` + `webSocketMessage/Close/Error`（WebSocket hibernation）、`ctx.storage`（房间历史、桌游状态、图片账本、清理 alarm）与 `env.CHAT_ROOM.getByName()`；`wrangler.toml` 的 DO binding/migration、`wrangler dev/deploy`，以及测试用的 `@cloudflare/vitest-pool-workers` / miniflare。屏幕共享会话只存内存 + 共享者 WebSocket attachment（跨 hibernation，不写 storage）。
- 非 Cloudflare 专有：浏览器端 WebRTC `RTCPeerConnection` / DataChannel / `getDisplayMedia` / 全屏 / Document PiP 都是标准 Web API；`src/messages.js`、`src/ddz.js`、`src/holdem.js`、`src/images.js` 为纯逻辑模块。

数据面确认：

- **经过 Cloudflare**：聊天文本、在线人数/进离房广播、斗地主/德州状态与操作、图片上传代理与图片读取（如配置 K-Vault）、屏幕共享的 `screen_*` 信令（状态/offer/answer/ICE/暂停/离开）。这些由 Worker/DO 的 HTTP 与 WebSocket 处理。
- **不经过 Cloudflare**：屏幕帧 JPEG 分片只通过 host↔viewer 的 WebRTC DataChannel 点对点传输；服务端不接收、不转发、不保存任何帧，也不写入聊天历史。STUN 只用于 NAT 地址发现；v1 未配置 TURN，P2P 打不通时不会回退到云服务器中继，而是显示错误提示。

后续迁移到阿里云自托管的分层与粗略成本/风险：

1. **最小可用（内网/小范围）**：在 ECS 上直接运行仓库 Docker 镜像（workerd / wrangler dev），前面套 Caddy/Nginx 做 TLS 与 WSS，配置 `SCREEN_STUN_URLS`。改动集中在部署层，约 0.5–1 天。风险：wrangler dev 为单进程开发服务器，无优雅关机/多副本 HA，镜像含 devDependencies 偏大；适合内部或小团队，不建议直接承载公网大流量。
2. **正式自托管（公网/中等规模）**：将 Worker + DO 改写为 Node.js（Fastify/ws）或 Go 服务，配合 Redis（房间状态、pub/sub、TTL、分布式锁；可选 Postgres 持久化）替换 `cloudflare:workers`/`DurableObject`/`WebSocketPair`/`ctx.acceptWebSocket`/`ctx.storage`/`alarm`；实现每房间 WebSocket fan-out、50 条历史窗口、桌游状态、图片账本与清理定时任务、屏幕共享会话/断线清理等价状态机；前端只需改配置注入/WSS 地址，WebRTC 逻辑基本不变。预计 1–2 人周（含测试、部署与灰度）；测试从 workers pool 换成 Node 测试 + 模拟 WS/Redis 或集成测试。
3. **成本量级（国内节点，按量为例）**：2C2G ECS + 公网带宽/TLS 约 ¥100–300/月量级，Redis/数据库另计；若公网严格 NAT 场景需要 TURN，需另行部署 coturn 并承担中继带宽成本（v1 未包含 TURN）。当前 Cloudflare Workers/DO 主要消耗平台免费或低价额度。
4. **主要风险/验收点**：多房间并发与房间内状态一致性、WS 断线重连与 hibernation 等价恢复、TLS/WSS（`getDisplayMedia` 需安全上下文）与国内域名/证书备案、自建 STUN/TURN 可用性与隐私、迁移后补充 Node 环境集成测试与多 viewer 压测。
