# Ptnook 阿里云 ECS 部署（Docker + Caddy）

面向**小范围 / 内部使用**的最小可用部署：在同一台阿里云 ECS 上用 Docker Compose 运行仓库现有应用镜像（`wrangler dev` / workerd 单进程自托管），前面用 Caddy 监听 80/443，自动申请并续期 HTTPS 证书，反向代理到应用 `8080` 并保留 WebSocket/WSS 升级。

本目录只提供仓库内可交付配置，不连接或改动任何远端服务器。

## 架构与数据面

```
浏览器 ──HTTPS/WSS(:443)──> Caddy（自动证书、WebSocket Upgrade、长连接）──> chatroom:8080（wrangler dev / workerd）
                                                                              └── /data 持久卷（Durable Object SQLite）
```

- **经过服务器**：聊天文本、房间进出/在线人数、斗地主/德州状态、图片代理（如配置 K-Vault）、屏幕共享的 `screen_*` 信令（状态、offer/answer/ICE、暂停、离开）。
- **不经过服务器**：屏幕共享的 JPEG 画面帧只走共享者 ↔ 观看者的 WebRTC P2P DataChannel，服务端不接收、不转发、不落盘；STUN 只做 NAT 地址发现，**v1 不配置 TURN**，严格 NAT / 企业防火墙下 P2P 可能失败（页面会显示连接失败/超时提示）。
- **必须 HTTPS/WSS**：`navigator.mediaDevices.getDisplayMedia()` 只在安全上下文（`https://` 或 `http://localhost`）可用；直接用 `http://公网IP:8080` 访问时浏览器会拒绝抓屏。
- **不传音频**：屏幕共享只传视频画面（JPEG 分片，默认 1 fps），不传系统音频，不提供远程控制。

## 前置条件

1. **ECS**：1C2G 及以上即可跑小范围使用（compose 默认限制应用 1g 内存 / 1 核，Caddy 256m / 0.5 核，可在 `docker-compose.yml` 调整）。需有公网 IP 并按量或固定带宽计费。
2. **安全组**：
   - 入方向放行 TCP `80`、`443`（`0.0.0.0/0`），用于 HTTP→HTTPS 跳转、ACME 证书签发校验与 HTTPS/WSS。
   - **不要**对公网放行 `8080`；应用端口只在 compose 内部网络暴露。仅调试时可按需临时放行，但只允许自己的 IP，并优先用 SSH 隧道。
3. **域名 DNS**：
   - 准备一个域名，把 A 记录指向本 ECS 公网 IP。示例：`chat.example.com -> 101.200.130.139`（`101.200.130.139` 仅为示例地址，请换成你的 ECS 公网 IP）。
   - 在 `deploy/aliyun/.env` 中填 `PTNOOK_DOMAIN` 和 `PTNOOK_ACME_EMAIL`。
   - 国内地域 ECS 通过 80/443 对外提供网站服务通常需要完成 **ICP 备案**；未备案的域名可能被拦截，导致无法访问或证书签发失败。请提前在阿里云控制台确认。
   - 把 `.env` 中 `PTNOOK_HTTP_PORT` / `PTNOOK_HTTPS_PORT` 保持默认 `80` / `443`；自动签发证书依赖这两个端口从公网可达。
4. **Docker 与 Compose v2**（示例，按系统选择其一）：
   - Ubuntu / Debian：
     ```sh
     sudo apt-get update && sudo apt-get install -y docker.io docker-compose-plugin
     sudo systemctl enable --now docker
     ```
     或按 Docker 官方文档安装（国内网络可配置镜像加速器）。
   - Alibaba Cloud Linux / CentOS：
     ```sh
     sudo dnf install -y docker docker-compose-plugin || sudo yum install -y docker docker-compose-plugin
     sudo systemctl enable --now docker
     ```
   - 验证：`docker version` 与 `docker compose version`（需要 Compose v2，命令为 `docker compose` 而不是旧的 `docker-compose`）。

## 配置

```sh
cd deploy/aliyun
cp .env.example .env
# 编辑 .env，至少填写 PTNOOK_DOMAIN 与 PTNOOK_ACME_EMAIL
```

`.env` 主要变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `PTNOOK_DOMAIN` | 是 | 指向本机公网 IP 的域名，Caddy 据此申请证书并跳转 HTTPS |
| `PTNOOK_ACME_EMAIL` | 是 | ACME 账号邮箱（Let's Encrypt / ZeroSSL） |
| `PTNOOK_HTTP_PORT` / `PTNOOK_HTTPS_PORT` | 否 | 宿主机监听端口，默认 `80` / `443`；除本地调试外不要改 |
| `KVAULT_BASE` / `KVAULT_TOKEN` | 否 | 图片功能；两者都填才启用，任一留空则图片关闭，其它功能不受影响 |
| `SCREEN_STUN_URLS` | 否 | STUN 列表，仅 `stun:`/`stuns:`，逗号或空白分隔，最多 6 个；示例已指向国内公共 STUN，可替换为自建 coturn 的 STUN 地址；留空回退 Cloudflare 默认 STUN（国内可能不可达） |

密钥只通过 `.env` 注入容器环境变量，entrypoint 启动时写入容器内 `.dev.vars`（权限 600），**不会写进镜像层**；`.env` 已加入 `.gitignore`，不要提交。

### STUN 说明（国内网络）

- 示例 `.env.example` 使用 `stun:stun.qq.com:3478,stun:stun.miwifi.com:3478` 作为可替换示例；公共 STUN 的可用性和延迟请实测。
- 更可控的做法：在同一台或另一台机器自建 [coturn](https://github.com/coturn/coturn)，只开放其 STUN 功能（不配置 TURN/中继），然后设置 `SCREEN_STUN_URLS=stun:<你的域名或IP>:3478`。
- 配置只接受 STUN，不允许 TURN；本部署不硬编码或依赖 Cloudflare 服务，留空时回退默认值仅为兼容应用逻辑。

## 启动 / 更新 / 停止

以下命令都在 `deploy/aliyun` 目录执行（`.env` 与 `Caddyfile` 都在该目录，compose 会自动读取 `.env`）。

**首次启动 / 构建并启动**

```sh
docker compose config          # 先校验变量与 compose 语法
docker compose up -d --build
docker compose ps
```

**查看状态与日志**

```sh
docker compose ps
docker compose logs -f --tail=100 caddy
docker compose logs -f --tail=100 chatroom
```

日志使用 `json-file` 驱动，单容器最多 3 个 10MB 文件，避免磁盘被写满。Caddy 会通过健康检查接口 `127.0.0.1:2019/config/`，应用健康检查复用 Dockerfile 中的 `fetch('http://127.0.0.1:8080/')`。

**更新**

```sh
# 在服务器上拉取新代码后（不要在有未提交改动时覆盖）
docker compose up -d --build
# 或者：docker compose build --pull chatroom && docker compose up -d
```

容器重建后命名卷 `ptnook_data` 保留，房间历史/桌游/图片账本不丢；Caddy 证书卷保留，无需重新申请。更新会短暂中断连接（单进程、无优雅关机）。

**停止 / 重启**

```sh
docker compose restart chatroom
docker compose stop
docker compose down          # 停止并删除容器，保留数据卷与证书卷
# 警告：docker compose down -v 会删除 ptnook_data / caddy_data，不可恢复
```

## 备份与恢复

数据在命名卷 `ptnook_data`（固定卷名，不随 compose 项目名变化）；证书在 `ptnook_caddy_data`（可自动重新签发，通常无需备份）。

**备份**（在服务器上执行，备份文件放在当前目录）：

```sh
docker run --rm -v ptnook_data:/data -v "$PWD":/backup alpine \
  tar czf /backup/ptnook-data-$(date +%F).tar.gz -C /data .
```

**恢复**（会覆盖当前数据，先停应用）：

```sh
docker compose stop chatroom
docker run --rm -v ptnook_data:/data -v "$PWD":/backup alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/ptnook-data-YYYY-MM-DD.tar.gz -C /data && chown -R 1000:1000 /data'
docker compose start chatroom
```

恢复后建议把备份文件下载到本地或其他机器保存，避免只留在同一台 ECS。

## 验证 HTTPS、WSS 与屏幕共享

1. **HTTPS 与自动证书**：
   ```sh
   curl -I http://$PTNOOK_DOMAIN        # 应返回 308 跳转到 https://
   curl -I https://$PTNOOK_DOMAIN       # 应返回 HTTP/2 200，证书有效
   docker compose logs caddy | grep -i -E "certificate|acme|tls"   # 查看签发/续期日志
   ```
2. **WebSocket/WSS 信令**：浏览器打开 `https://$PTNOOK_DOMAIN`，确认地址栏为安全连接；DevTools → Network → WS，输入房间名 + 昵称进入房间后应看到 `wss://$PTNOOK_DOMAIN/room/<房间>?nick=...` 状态 `101 Switching Protocols`。也可以用 `websocat` 或 `npx wscat -c "wss://$PTNOOK_DOMAIN/room/test?nick=test"` 简单验证握手与接收消息。
3. **屏幕共享（需要两个独立会话）**：
   - 准备两个互不共享登录态的 Chrome profile（普通窗口 + 无痕窗口，或两个不同浏览器/profile），分别打开 `https://$PTNOOK_DOMAIN`，进入同一个房间、用不同昵称。
   - 窗口 A 点【共享屏幕】，选择屏幕/窗口/标签页；`getDisplayMedia` 在 HTTPS 下应正常弹出选择器。
   - 窗口 B 应出现「A 正在共享屏幕」和【观看】按钮，点击后出现画面；窗口 A 显示观看人数。
   - 依次验证：暂停/恢复、观看端拖拽调整大小、【全屏】、【悬浮窗】（Document PiP 或页面内悬浮窗）、停止观看/停止共享/关闭页面的清理。
   - 在窗口 B 右上角点【离开】，共享端应继续共享且观看人数减一，新观看者可继续点【观看】。
   - DevTools → Network → WS 中确认只有 `screen_*` 信令文本消息，没有大块 JPEG/二进制帧（画面走 WebRTC DataChannel，不经过服务器）。
4. **无 TURN 的预期**：同一局域网/同一运营商通常可直连；跨运营商或严格对称 NAT 可能失败并显示连接失败/超时，这是 v1 不支持 TURN 的预期限制。

## 常见故障排查

| 现象 | 排查方向 |
| --- | --- |
| 域名打不开 / `curl` 超时 | 检查 DNS A 记录是否已生效（`dig +short $PTNOOK_DOMAIN` 或 `nslookup`）；检查 ECS 安全组是否放行 TCP 80/443；检查服务器防火墙（`ufw`/`firewalld`/`iptables`）是否放行；国内地域确认域名备案状态。 |
| 证书申请失败 / 浏览器证书错误 | `docker compose logs caddy` 查看 ACME 报错；确认 80/443 从公网可达、域名解析到本机、没有其他进程占用 80/443（`ss -lntp`）；确认 `PTNOOK_ACME_EMAIL` 有效；等待 DNS TTL 生效后 `docker compose restart caddy`。 |
| 页面能打开但聊天/屏幕共享信令一直断开 | 检查 Caddy 日志与浏览器 Network → WS 是否 101；确认 `PTNOOK_DOMAIN` 与实际访问域名一致（跨域/错误域名会导致 WSS 失败）；检查反代是否保留 Upgrade（本仓库 Caddyfile 已原生支持）；查看 `docker compose logs chatroom`。 |
| 应用容器一直 `unhealthy` / Caddy 不起 | `docker compose logs chatroom`；确认镜像构建成功、卷权限正常（entrypoint 以 `node` 用户写 `/data`）；首次启动 workerd 冷启动需数秒，Dockerfile 已给 30s `start_period`。 |
| 屏幕共享按钮提示不支持/无法抓屏 | 必须用 `https://域名` 或 `http://localhost` 访问，不能用 `http://IP:8080`；本地证书不受信任也会导致页面不是安全上下文；检查是否使用了带自签证书/被中间页替换的访问方式。 |
| 屏幕共享建立连接失败/超时 | 先确认 `SCREEN_STUN_URLS` 配置的 STUN 在当前网络可达（国内公共 STUN 可能波动，建议自建 coturn 的 STUN）；v1 无 TURN，对称 NAT/企业防火墙下 P2P 失败属已知限制；确认双方不是同一 Chrome profile 互相抢占会话（同一房间只允许 1 个共享者）。 |
| 图片上传失败或图片功能不可用 | 确认 `KVAULT_BASE` 与 `KVAULT_TOKEN` 都已填写且凭据有效；只填一个时图片功能会整体关闭；检查应用日志与 K-Vault 可达性。 |
| 磁盘/内存占用增长 | 查看 `docker compose logs` 与 `docker stats`；日志已限制 10MB×3；小范围场景可调低 `mem_limit`/`cpus`；长期大流量请按下方迁移说明重写。 |

## “只有公网 IP、暂无域名”怎么处理

**不能**用 `http://101.200.130.139:8080` 或 `https://<公网IP>` 直接给普通用户抓屏：

- `getDisplayMedia()` 要求安全上下文：仅 `https://` 且证书受信任，或 `http://localhost` 可用。公网 IP 的 HTTP 不是安全上下文；给 IP 签发自签证书浏览器不信任，仍会被视为不安全。
- **推荐**：绑定一个域名，把 A 记录指向 ECS 公网 IP（示例 `101.200.130.139`），按本文用 Caddy 自动签发证书。这是唯一稳定、对普通用户可用的方式（国内需注意备案）。
- **仅内网/临时测试的替代**（不要让普通用户使用，也不要做成默认配置）：
  - 用 SSH 端口转发把远端应用映射到本机：`ssh -L 8080:127.0.0.1:8080 user@ECS_IP`，本机访问 `http://localhost:8080`（属于安全上下文，可临时验证抓屏）。这需要临时让应用监听本地回环，或临时用仓库根目录 `docker-compose.yml` 启动（它会对外发布 8080，测试完请立即停止并确保安全组未对公网开放 8080）。
  - Chrome 启动参数 `--unsafely-treat-insecure-origin-as-secure=http://ECS_IP:8080 --user-data-dir=...` 只适合开发者本机临时测试，每个用户都要手动加参数且存在安全风险，**不推荐**。
  - 自签证书并手动导入系统/浏览器信任库同样不推荐给普通用户。

## 当前方案定位与迁移说明

本方案是**最小可用、小范围/内部部署**：

- 应用内部仍是 Cloudflare 的本地开发服务器 `wrangler dev`（miniflare + workerd），靠 `wrangler` Docker 镜像中的单进程运行同一份 Worker/Durable Object 代码，**不是生产级服务器**。
- 已知限制：单进程、无优雅关机、无多副本/高可用、无法水平扩容；镜像包含 devDependencies 偏大；Durable Object 状态依赖单机 `/data` 卷；无 TURN；v1 无监控/限流。适合内部或小团队，不建议直接承载公网大流量。
- 完整架构确认、Cloudflare 专有 API 清单（`cloudflare:workers`、`DurableObject`、`WebSocketPair`、`ctx.acceptWebSocket`、`ctx.storage`、alarm、`CHAT_ROOM` binding）、数据面确认、迁移分层与成本/风险对比见仓库根 `README.md` 的「部署架构确认与迁移评估（阿里云自托管）」一节（保留并以此为准）。
- 后续正式 Node.js/Go 重写范围（本次不包含）：
  1. 用 Node.js（Fastify/ws）或 Go 服务替换 `cloudflare:workers`/`DurableObject`/`WebSocketPair`/`ctx.acceptWebSocket`/`ctx.storage`/alarm；
  2. 用 Redis 保存房间状态、pub/sub、TTL、分布式锁（可选 Postgres 持久化），实现每房间 WebSocket fan-out、50 条历史窗口、桌游状态、图片账本与清理定时任务、屏幕共享会话/断线清理等价状态机；
  3. 前端只调整配置注入/WSS 地址，WebRTC 屏幕共享逻辑基本不变；
  4. 补齐 Node/Go 环境集成测试、断线重连/多观看者压测、灰度与回滚方案；
  5. 若公网严格 NAT 场景需要中继，再单独部署 coturn 的 TURN 并评估带宽成本（当前 v1 明确不做 TURN）。
