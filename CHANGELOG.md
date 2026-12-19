# 版本记录

本项目无既有 CHANGELOG，自本次起按版本记录功能变更。

## 2026-12-19 — 屏幕共享弹幕（直播互动）聊天区

### 新增
- `src/danmaku.js`：弹幕板纯逻辑（最新 30 条、200 字上限、文本清洗与代理对保护、参与者判定、消息构造、从 attachment 恢复时的逐条校验）；`src/worker.js` 的 `ChatRoom` 接入 `danmaku_send` / `danmaku_msg` / `danmaku_history` / `danmaku_error`：只发给本场共享的共享者与观看者，不进聊天历史、不写 storage，入座补发最近 30 条，随会话结束或空房清空，每成员 10 秒 30 条限流，休眠后随屏幕会话一起恢复。
- `public/danmaku.js`：面板几何纯逻辑（各模式默认位置、边界与最小尺寸收敛、边缘/角拖拽、锚点记录、条数裁剪）；页面经动态 `import("/danmaku.js")` 加载，失败时仅禁用弹幕。
- 页面：共享者与观看者状态条、观看区右上角、画中画与页面内悬浮窗标题栏均新增【弹幕】按钮（默认关闭）。面板含标题栏（右上角 ✕ 关闭）、消息列表（共享者带「主播」标签）与输入框，鼠标拖边缘/角调整大小，没有透明度控件。观众页面内停靠画面右侧（关闭后画面恢复原样），全屏与悬浮窗内浮在右侧；主播弹出独立悬浮框（优先 Document PiP，失败回退为页面内可拖拽、可调整大小的悬浮框）。
- `test/danmaku.test.js`：25 个用例，覆盖弹幕板、通道集成（互发、非参与者拒绝、30 条历史上限、散场清空、限流）、页面断言与面板几何。
- 页面内悬浮窗标题栏样式加固：状态文字可收缩、按钮不再被挤成竖排（新增【弹幕】后标题栏多一个按钮）。

## 2026-12-17 — 屏幕共享 ICE end-of-candidates 误报修复

### 修复
- 共享端/观看端 `onicecandidate` 先经 `serializeIceCandidate` 过滤空字符串/缺少有效 `candidate` 字符串的 end-of-candidates 事件，不再发送 `screen_ice`，正常 candidate 字段（`candidate`/`sdpMid`/`sdpMLineIndex`/`usernameFragment`）保持转发。
- 服务端 `normalizeCandidate` 将空 candidate（`null`、空字符串、`{candidate:""}` 等）识别为安全 no-op，`route` 返回 `{ ok, noop }` 后 `worker.js` 直接忽略、不发送 `screen_error`；超长、畸形、越权与过期 session 的 candidate 仍按原规则拒绝，会话状态不变。
- 前端 `onScreenError` 对 `scope: "signaling"` 的信令错误不再覆盖正在进行的共享/观看状态（改为非红色提示），真正结束/失败仍由 `screen_state`/`screen_ended` 及启动/加入阶段错误处理。
- `test/screen.test.js` 新增/补充回归：空 candidate 序列化与 route no-op、正常 candidate 转发、超长/畸形/越权/过期 session 拒绝、集成 WS 不报错不转发且会话不变、页面过滤与错误处理断言。


## 2026-12-17 — 屏幕共享清晰度切换

### 新增
- 分享端状态条新增「清晰度」下拉（共享前或共享中可见、可切换）：省流 最长边 640 / JPEG 0.40、标准 1280 / JPEG 0.65、高清 1920 / JPEG 0.75（默认，1920×1080 级，明显优于旧版 1280×720 / JPEG 0.55）、超清 2560 / JPEG 0.80（源分辨率足够时 2560×1440 级，不放大源画面）；注明清晰度越高越耗本机 CPU 与上传带宽，不做强制限制。选择写入 `localStorage`（`ptnook:screen:quality`，失败时忽略）。
- `public/screen.js` 新增纯逻辑 `SCREEN_QUALITY_PRESETS`、`getScreenQualityPreset`（未知值回退高清）、`computeScreenFrameSize`（保持宽高比、不放大、按最长边上限缩放、源尺寸缺失回退上限尺寸）；`SCREEN_CONFIG` 默认改为 `maxEdge: 1920 / JPEG 0.75`，`maxFrameBytes` 提升至 6MB 以容纳高画质帧，新增 `qualityStorageKey` / `defaultQuality`。
- 共享中切换清晰度立即作用于下一帧及后续帧：重置去重状态并强制重编码一帧，不重建 PeerConnection、不影响观看端全屏/悬浮窗；新加入的观看者使用当前选中清晰度。帧头与信令协议不变，canvas 缩放使用 `imageSmoothingQuality = "high"`；观看端默认展示区放大到最大 1600px × 75vh，按图像自然比例渲染（`object-fit: contain`、`image-rendering: auto`），不拉伸、不强行缩到旧尺寸。
- `test/screen.test.js` 新增清晰度预设、质量选择回退与缩放计算单测，并扩展页面集成断言；README 更新功能说明与双 profile 手动验证步骤。
- 实测（本机 headless Chrome 合成画面，`canvas.toBlob` 中位数）：默认高清 1920×1080 / 0.75 在文字/网页类画面约 377KB、21ms/帧（1fps 约 3Mbps 上传），纯噪声最坏约 1.1MB、37ms/帧；超清 2560×1440 / 0.80 文字约 628KB、25ms/帧，纯噪声约 2.3MB、67ms/帧。默认保留 1920×1080 / 0.75，未下调。

## 2026-12-17 — 阿里云部署支持仅公网 IP 的 HTTPS/WSS（Let's Encrypt shortlived）

### 部署
- `deploy/aliyun` 站点地址支持域名或公网 IP（`PTNOOK_SITE_ADDRESS`，兼容旧变量 `PTNOOK_DOMAIN`）：域名模式继续使用普通 ACME（classic/default）；公网 IP 模式由 `caddy-entrypoint.sh` 自动切换到 `Caddyfile.ip`，使用 Let's Encrypt IP 证书（`shortlived` profile，约 160 小时/6 天多，Caddy 自动续期）。
- `Caddyfile.ip` 设置 `default_sni` 为公网 IP，避免浏览器裸 IP 访问不带 SNI、ECS 公网 IP 经 NAT 映射到私网网卡时 Caddy 找不到证书导致 TLS 握手失败。
- Caddy 镜像固定为 `caddy:2.11.9-alpine`：该版本支持 Let's Encrypt IP 证书与 IP 挑战（HTTP-01 / TLS-ALPN-01 均保持启用，80 或 443 任一可达即可验证）。
- `.env.example` 与 `deploy/aliyun/README.md` 增加「只有公网 IP、没有域名」配置、前提与限制、IPv6 注意事项、80/443 被拦截/未备案的备选方案（域名 DNS-01/HTTP-01、SSH 隧道、Tailscale 等）以及 IP 证书签发/续期/SNI 故障排查。

## 2026-12-17 — 屏幕共享修复、观看体验与 STUN 配置

### 修复
- 观看者点击右上角【离开】或停止观看不再中断共享：前端离开前主动发送 `screen_leave`（共享者才发 `screen_stop`），服务端幂等处理该消息与随后 WS 断开，只移除对应 viewer 并通知共享者关闭其 `RTCPeerConnection`；共享端 DataChannel 的正常关闭不再误报为全局错误提示。
- 新增服务端回归测试：viewer 发 `screen_leave` 后立即断开，host 会话仍 active、sessionId 不变、新 viewer 可加入；只有 host 停止/断线才结束会话。

### 观看体验
- 观看区域支持右下角拖拽调整大小（默认 960px 宽 / 50vh 高，最大 100% × 75vh）。
- 新增【全屏】按钮（`#screenview` 全屏显示且控制栏保留，再次点击退出）；`fullscreenchange` 同步按钮文案与状态。
- 新增【悬浮窗】按钮：优先使用 Document Picture-in-Picture API（`window.documentPictureInPicture.requestWindow`），不支持或打开失败时回退为页面内可拖拽、可调整大小的 CSS 悬浮窗（带全屏/还原/关闭按钮）。
- 停止共享、停止观看、离开房间、共享者断线时统一关闭画中画/悬浮窗、退出全屏并释放画面 URL。

### 配置与文档
- `SCREEN_STUN_URLS` 环境变量可配置 STUN（逗号/空白分隔，最多 6 个，仅接受 `stun:`/`stuns:`；非法值忽略并回退默认 Cloudflare STUN）；`src/screen.js` 新增 `normalizeStunUrls`，页面注入 `screenIceServers`，共享端与观看端统一使用。
- `docker-compose.yml` / `docker/entrypoint.sh` 透传并写入 `SCREEN_STUN_URLS`。
- README 新增 STUN 配置说明（国内公共 STUN / 自建 coturn 示例）与「部署架构确认与迁移评估（阿里云自托管）」；更新手动验证步骤。

## 2026-12-17 — P2P 截屏推送式屏幕共享

### 新增
- `src/screen.js`：房间内屏幕共享状态机（单共享者、最多 4 观看者、暂停状态、过期 session 校验）与点对点信令路由；只接受 `screen_*` 白名单消息，校验 SDP/ICE 大小，拒绝画面帧。
- `src/worker.js`：`ChatRoom` 内存会话与连接级唯一 `peerId`；`webSocketMessage`/`webSocketClose` 接入屏幕信令、断线清理、观众加入/离开通知；页面新增共享状态条、观看区域、开始/观看/停止/暂停/恢复按钮及浏览器逻辑。
- `public/screen.js`：浏览器端纯逻辑（16KB 二进制分片与 8 字节头重组、只保留最新帧、64×36 采样指纹与黑帧检测）；页面经动态 `import("/screen.js")` 加载，失败不影响聊天。
- `test/screen.test.js`：23 个用例覆盖状态机、分片重组、黑帧检测、单共享者、观众上限、迟到观看者、停止/断线清理、点对点信令不广播、越权/非法消息/超大消息/画面帧拒绝、无 peer 连接与频率限制，以及 hibernation attachment 恢复。
- 共享端 `getDisplayMedia({video:true})` → canvas（最长边 1280×720）→ JPEG 0.55 / 1 fps → 每 viewer 独立 `RTCPeerConnection` + DataChannel；`bufferedAmount` 过高只跳过该 viewer 当前帧；无变化/黑帧/静音/轨道结束自动暂停，观看端保留最后一帧并显示暂停/错误状态。
- STUN 使用 `stun:stun.cloudflare.com:3478`；v1 不配置 TURN，P2P 失败/超时给观看端明确提示。
- README 新增「屏幕共享（P2P，可选）」：本地双窗口手动验证步骤、信令协议、HTTPS 要求与已知限制。

### 说明
- 服务端不接收/不转发/不保存任何画面帧；会话只放 Durable Object 内存，并临时镜像在共享者 WebSocket attachment 中以跨 hibernation 恢复（不写 storage、不落盘），服务重启/连接全部断开/空房 alarm 后清空。聊天/牌桌/图片协议保持兼容。
- 浏览器抓屏要求安全上下文：`localhost` 可直接测试，局域网/公网需要 HTTPS/WSS。

## 2026-11-17 — Docker 自托管（可选）

### 新增
- `Dockerfile`：`node:22-bookworm-slim` + `wrangler dev` 承载同一份 Worker 代码（workerd 是 glibc 构建，不能用 alpine）。
- `docker/entrypoint.sh`：把 `KVAULT_BASE`/`KVAULT_TOKEN` 环境变量写成 `.dev.vars`（600），
  再 `exec wrangler dev --ip 0.0.0.0 --persist-to /data`；缺变量时自动关闭图片功能。
- `docker-compose.yml`：端口 8080、命名卷 `chat_data`、`restart: unless-stopped`。
- `.dockerignore`：排除 `node_modules`/`.git`/`.dev.vars`/`docs`/`test` 等。
- README 新增「Docker 自托管（可选）」。

### 说明
- 与 Workers 部署共用同一份 `src/` + `public/`，无代码分叉。
- 镜像内跑的是 Cloudflare 的本地开发服务器：无 TLS、单进程、无优雅关机，
  定位为内网/自己人使用；不宣告为生产级替代方案。

## 2026-11-17 — 图片消息（粘贴上传 + 房间级自动删除）

### 新增
- `src/images.js`：K-Vault 图床客户端（上传 / 删除 / 读取代理），`fetch` 可注入；
  地址与 Token 只从 `KVAULT_BASE` / `KVAULT_TOKEN` 读，仓库零个人信息。
- `POST /upload`：同源校验 + 类型白名单 + ≤2 MiB + 每房间 20 次/分钟 + 账本 200 张。
- `GET /img/<id>`：代理图床文件，只放行 `image/*`，加 `Cache-Control: max-age=1800`。
- 前端：输入框 `paste` 上传，canvas 压到最长边 1600px / WebP；插入 `![](/img/<id>)` 到光标处。
- `ChatRoom` 图片账本：一图一键 `img:<id>`；消息被 50 条窗口淘汰时精确删图，
  `alarm()` 房间空闲 30 分钟兜底删除，失败最多重试 2 轮。
- `test/images.test.js`；`test/room.test.js` 增补账本、路由、前端接线用例。

### 变更
- `public/markdown.js`：新增本域 `![](/img/<id>)` → `<img>` 规则；外部图片仍按文字显示，
  维持"不加载外部图片"的隐私边界。
- `vitest.config.js`：测试用 miniflare 注入假图床绑定。
- `README.md`：新增"图片消息（可选）"配置说明。
- `.gitignore`：忽略 `.superpowers/`（本地实施工作区）。

### 已知限制
- K-Vault 对相同内容做 SHA-256 去重并返回同一 file id，跨房间同图会一起被删。
- 图床删除失败时只删 KV，Telegram 侧可能残留；重试 2 轮后放弃。

## 2026-11-06 — 聊天消息支持 Markdown 渲染（块级 + 行内）

### 新增
- `public/markdown.js`：Markdown 渲染器（唯一源），导出 `escapeHtml` 与 `renderMd`。
  零依赖、零构建，经 `[assets]` 以 `/markdown.js` 静态资源提供。
- 块级语法：`h1`～`h6`、`ul`/`ol`/`li`、`blockquote`、`hr`、`pre`/`code`（围栏）、`p`。
  围栏内部**只转义、不解析**任何行内语法。
- 行内语法：`**粗体**`、`*斜体*`、`` `行内代码` ``、`~~删除线~~`、`http(s)://` 自动链接。
- `test/markdown.test.js`：74 个用例，含 XSS 反例、块级语法、链接 href 边界回归。
- `docs/superpowers/specs/2026-11-06-markdown-render-design.md`：设计文档。
- `docs/superpowers/plans/2026-11-06-markdown-render.md`：实现计划。

### 变更
- `wrangler.toml`：新增 `[assets]`，`directory = "./public"`。
  （不声明 `binding`：asset 命中时请求不进入 Worker，`env.ASSETS` 无用途，
  声明了反而会让读者以为 worker 里有读取逻辑。）
- `src/worker.js`：内嵌脚本改为 `<script type="module">`，以**动态 import**
  `await import("/markdown.js")`（包在 try/catch 里）引入；删除原 `renderMd.toString()` 注入。
  服务端不再 import 渲染器。
- `src/markdown.js` 已删除（迁移为 `public/markdown.js`）。
- `addChat` 以 `innerHTML = renderMd(t)` 承载渲染结果，仍为全项目唯一允许 HTML
  承载服务端文本之处；渲染器缺席时退化为 `textContent = t`（见下）。

### 修复
- **渲染元素缺少 CSS 样式**：页面只定义了布局样式，未给 `h1-h6`/`p`/`ul`/`ol`/`li`/
 `blockquote`/`pre`/`code`/`del`/`hr`/`a` 任何规则。后果：`~~文字~~` 虽正确输出
 `<del>`，但中文环境默认删除线几乎不可辨；代码块无背景边框；引用无左侧竖线。
 现补齐全套样式，并新增 `test/room.test.js` 断言锁定（防止后续重构误删）。
 这是本地人工测试截图暴露的第二个真实缺陷。
- **强调解析重写（嵌套 + 乘号误配）**：
  - 旧实现用两条独立正则（`**` 后 `*`），无法处理交叉与嵌套。
  - 新实现采用**对称优先、由内到外**：反复寻找最内层「两侧标记数对称」的配对
    （`**x**` / `*x*` / `***x***`），替换为占位符并登记，直至无可配对。
  - 引入 **CommonMark 左右分隔符判定**：开标记右侧不能是空白、闭标记左侧不能是空白。
    这使 `5 * 3 * 2 = 30`、`a * b * c` 不再被误配为斜体。
  - 强调**可以**跨段落内的软换行（`*a\nb*` → `<em>`），与 CommonMark 一致：
    软换行不打断强调，且分隔符判定要求标记紧邻非空白字符，故 `5 * 3\n2 * 4` 不受影响。
    （早期注释与本文档曾错误声称「不跨换行」，已按实测修正。）
  - 结果：`**a *b* c**` → `<strong>a <em>b</em> c</strong>`；
    `*a**b**c*` → `<em>a<strong>b</strong>c</em>`；`***a***` → `<em><strong>a</strong></em>`。
- **Windows 换行（CRLF）导致块级语法全部失效**：浏览器/粘贴内容带 `\r` 时，
  标题、列表、引用全部退化成普通段落（`\r` 使块级正则尾部匹配失败）。
  现入口处统一 `\r\n` / `\r` → `\n`。这是本地人工测试截图暴露的真实缺陷。
- **块级标记不允许行首缩进**：` - 项`（前置空格，移动端输入法/粘贴常见）
  无法识别为列表。现按 CommonMark 允许最多 3 个行首空格，
  4 个及以上仍保持为普通段落。
- **分割线漏识别带空格的写法**：`- - -` / `* * *` / `_ _ _` 只认连续字符，
  会被误当成列表项（`<ul><li>- -</li></ul>`）。现按 CommonMark §4.1
  允许标记之间带空格，且「分割线优先于列表项」。
- **自动链接 href 被闭合标签污染**：`[^\s]+` 会把上一步生成的 `</strong>`/`</em>`/`</del>`
  吞进 href，产出 `href="https://example.com</strong>"`（点击为无效地址）。
  现排除 `<` `>` `` ` `` `"`，四种包裹形式的 href 均严格等于 URL。
- 链接后紧跟中文标点时，全角逗号后的文字被吞进 URL。现将全角标点作为匹配终止符。
- 块级识别必须在转义**之前**：先转义会令 `>` 变 `&gt;`，引用永远无法识别。

### 安全
- 采用「先按行识别块级结构 → 行内容整体转义 → 仅对白名单标记套标签」策略，
  不引入通用 sanitizer。
- 占位符防伪造：`\u0000` / `\u0001` / `\u0002` 均在入口处从原文剔除。
  修正了本次开发中发现的一个真实问题：强调嵌套占位符 `\u0001/\u0002` 未剔除时，
  用户输入 `**a**\u00010\u0002` 可命中 slots[0] 复制已渲染内容。
- 输出标签白名单：`h1..h6` `p` `ul` `ol` `li` `blockquote` `pre` `code` `hr`
  `strong` `em` `del` `a`。属性仍只有一个常量拼接的 `href`（加固定 `target`/`rel`）。
- 安全模型不降级：用户文本只出现在标签内容位置，从不进入属性位置。
- 自动链接仅接受 `http`/`https`，`javascript:` 等伪协议不转链接；
  链接带 `rel="noopener noreferrer"`。
- 服务端协议、存储、广播零改动；历史缓存仍存原文，不留 HTML。

### 测试
- 全量 **225** 个用例通过（原 147 + Markdown 74 + 样式断言 1 + 加载降级断言 3），既有测试无回归。

### 评审后加固（code review follow-up）
- **静态资源取不到时整页死掉**（真实故障模式）：`<script type="module">` 原先用
  静态 `import { renderMd } from "/markdown.js"`。若 asset 未上传 / 被拦截 / 路由改动，
  该 import 失败会让**整个 module 体不执行**，而它是页面唯一的脚本 ——
  登录框、WebSocket、全部 UI 失效且无任何提示。实测：asset 未命中时请求回落到
  Worker 返回 `200 text/html`，浏览器报 MIME 错误。现改为 try/catch 包裹的
  **动态 import**，失败时 `renderMd` 为 `null`，`addChat` 退化为 `textContent`，
  聊天核心功能不再依赖静态资源。由 `test/room.test.js` 三条断言锁定。
- **删除线内链接交互不一致**：原 `del a { pointer-events: none }` 使鼠标不可点、
  键盘却能激活。现去掉该规则，与 GitHub/CommonMark 行为一致（删除线只是文字样式，
  不剥夺交互能力）。相应断言已改为「不得出现 pointer-events」。
- **一个假绿测试**：旧用例 `嵌套不跨越手动换行` 用的是不平衡样本 `**a\n*b*`，
  两种实现都会绿，实际没有锁住任何东西。已换成平衡样本并新增「不配对标记保持原文」用例。
- **`wrangler.toml` 去掉未使用的 `binding = "ASSETS"`**。
- **补文档缺口**：README 用法清单增加 Markdown 条；本文件补「已知差异」表；
  设计文档增加「与 CommonMark 的差异」一节；新增最小 CI（`npm ci && npm test`）。

### 部署注意
- 新增 `[assets]` 配置，首次部署需确认线上 `/` 仍返回 Worker 页面、
  `/markdown.js` 返回 `text/javascript`（本地 wrangler 4.116 已实测通过）。
- 静态资源默认 `Cache-Control: public, max-age=0, must-revalidate`，升级后无旧版粘滞。

### 已知局限
- ~~成对的孤立 `*` 可能被误配为斜体~~ **已修复**：引入分隔符判定后，
  `5 * 3 * 2 = 30` 不再被当成斜体。
- ~~`**a *b* c**` 的粗体未生效~~ **已修复**：改为「对称优先、由内到外」后，
  `**a *b* c**` → `<strong>a <em>b</em> c</strong>`，`*a**b**c*` 也能正确嵌套。
- 嵌套强调**可以**跨段落内的软换行（与 CommonMark 一致）：`*a\nb*` → `<em>a\nb</em>`。
  早期注释曾写「每个 `\n` 独立」——那是意图而非实现（`[^*]*?` 会吞 `\n`），
  现已按实测修正注释，并用平衡样本（`*a\nb*`，而非假绿的 `**a\nb*`… ）在
  `test/markdown.test.js` 中锁定。
- 不支持嵌套列表、表格、图片 `![]()`、链接语法 `[文字](url)`。
- 浏览器内视觉效果已由人工冒烟确认。

### 与 CommonMark 的已知差异
| 输入 | CommonMark | 本实现 | 是否为缺陷 |
|---|---|---|---|
| `> ---` / `> # h` | 引用内嵌套块级（分隔线/标题） | 引用内只做行内，标记退化为文字 | 已知局限（不做嵌套块级） |
| `- a` + 空行 + `- b` | 松散列表，仍是一个 `<ul>` | 两个独立 `<ul>` | 已知局限 |
| `# 标题 #` | 剥掉尾部 `#` | 原样保留 | 已知局限 |
| `[x](https://a.cn)` | 生成链接 | 括号留字，URL 被自动链接成 `<a>` | 已知局限（不做链接语法） |
| `   - 子项` | 嵌套列表 | 拍平成同级 `li`；4 空格缩进则退化为段落 | 已知局限（不做嵌套列表） |
| `~x~` / `_x_` / `__x__` | 单波浪为下标、下划线为强调 | 均原样显示 | 已知局限（白名单只留 `~~`） |
| `*a\nb*` | 成 `<em>` | 成 `<em>` | **一致**，早期注释错写为不一致 |
| `www.example.com` / `a.cn` | 不自动链接 | 不自动链接 | 一致 |

### 已被否决的方案（避免反复讨论）
- 图片 `![]()`：不解析。外链图片进房即请求第三方主机，泄露 IP/UA/在线时长，
  可被用做精确已读追踪；且会把用户文本首次放入属性位置，推翻现有「零 sanitizer」安全论证。
  如以后要做，优先「占位符 + 点击外开」而非自动 `<img src>`。
- 表格、嵌套列表、完整 Markdown、渲染开关：均按 YAGNI 排除。

### 非目标
- 不解析图片 `![]()` 与链接语法 `[文字](url)`，均按纯文本显示。
- 不提供渲染开关；不引入第三方依赖与构建步骤。
