# Ptnook 阿里云 ECS 部署（Docker + Caddy）

面向**小范围 / 内部使用**的最小可用部署：在同一台阿里云 ECS 上用 Docker Compose 运行仓库现有应用镜像（`wrangler dev` / workerd 单进程自托管），前面用 Caddy 监听 80/443，自动申请并续期 HTTPS 证书，反向代理到应用 `8080` 并保留 WebSocket/WSS 升级。

站点地址既可以是**域名**（普通 ACME 证书），也可以是**只有公网 IP、没有域名**（Let's Encrypt IP 证书，`shortlived` profile，约 6 天有效并自动续期）。入口脚本会根据 `.env` 中的地址自动选择对应的 Caddy 配置，无需手工改 `Caddyfile`。

本目录只提供仓库内可交付配置，不连接或改动任何远端服务器。

> **已知限制 / 勿动旧容器**：宿主机上可能另有一个旧的 `ptnook` 容器（监听 `8089` 端口），它不属于本目录的 Compose 项目（本项目的服务容器由 compose 管理，应用只在内部暴露 `8080`，由 Caddy 监听 80/443）。**不要停止、删除、重建或清理旧的 `8089` 容器及其数据卷，除非所有者明确确认**；同样不要为了让 80/443 通过而误删它。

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
3. **站点地址（域名或公网 IP）**：
   - **域名模式（推荐）**：准备一个域名，把 A/AAAA 记录指向本 ECS 公网 IP。示例：`chat.example.com -> 101.200.130.139`（`101.200.130.139` 仅为示例地址，请换成你的 ECS 公网 IP），在 `deploy/aliyun/.env` 中填 `PTNOOK_SITE_ADDRESS=chat.example.com`（兼容旧变量 `PTNOOK_DOMAIN`）。
   - **只有公网 IP 模式**：无需域名，在 `deploy/aliyun/.env` 中填 `PTNOOK_SITE_ADDRESS=101.200.130.139`（填你的 ECS 公网 IP）。Caddy 会自动改用 Let's Encrypt IP 证书（`shortlived` profile），前提是 80（HTTP-01）或 443（TLS-ALPN-01）至少一个从公网可达，详见下方「只有公网 IP、没有域名」。
   - 两种模式都必须填写 `PTNOOK_ACME_EMAIL`（ACME 账号邮箱，IP 证书同样需要）。
   - 国内地域 ECS 通过 80/443 对外提供网站服务通常需要完成 **ICP 备案**，或受运营商/云厂商合规策略限制；未备案的域名或 IP 的 80/443 可能被拦截，导致无法访问或证书签发失败。请提前在阿里云控制台确认。
   - 把 `.env` 中 `PTNOOK_HTTP_PORT` / `PTNOOK_HTTPS_PORT` 保持默认 `80` / `443`；自动签发证书依赖这两个端口从公网可达（IP 模式下至少一个）。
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
chmod 600 .env
# 编辑 .env，至少填写 PTNOOK_SITE_ADDRESS（域名或公网 IP）与 PTNOOK_ACME_EMAIL
# 可用 git check-ignore deploy/aliyun/.env 确认它被忽略，绝不要把 .env / 密钥提交到仓库
```

`.env` 主要变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `PTNOOK_SITE_ADDRESS` | 是 | 站点地址：域名（如 `chat.example.com`）或本机公网 IP（如 `101.200.130.139`，IPv6 填裸地址）。Caddy 据此申请证书并跳转 HTTPS；填 IP 时自动使用 `shortlived` profile |
| `PTNOOK_DOMAIN` | 否 | 旧变量名，兼容保留：未设置 `PTNOOK_SITE_ADDRESS` 时回退读取；两者都设置时以 `PTNOOK_SITE_ADDRESS` 为准 |
| `PTNOOK_ACME_EMAIL` | 是 | ACME 账号邮箱（Let's Encrypt / ZeroSSL；IP 证书同样必填） |
| `PTNOOK_HTTP_PORT` / `PTNOOK_HTTPS_PORT` | 否 | 宿主机监听端口，默认 `80` / `443`；除本地调试外不要改 |
| `KVAULT_BASE` / `KVAULT_TOKEN` | 否 | 图片功能；两者都填才启用，任一留空则图片关闭，其它功能不受影响 |
| `SCREEN_STUN_URLS` | 否 | STUN 列表，仅 `stun:`/`stuns:`，逗号或空白分隔，最多 6 个；示例已指向国内公共 STUN，可替换为自建 coturn 的 STUN 地址；留空回退 Cloudflare 默认 STUN（国内可能不可达） |

密钥只通过 `.env` 注入容器环境变量，entrypoint 启动时写入容器内 `.dev.vars`（权限 600），**不会写进镜像层**；`.env` 已加入 `.gitignore`，不要提交，并保持宿主机文件权限 `600`（`chmod 600 .env`，仅当前用户可读）。仓库内任何文件都不得写入真实 `KVAULT_TOKEN`、`KVAULT_BASE` 或 ACME 邮箱等部署方信息。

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

日志使用 `json-file` 驱动，单容器最多 3 个 10MB 文件，避免磁盘被写满（`docker compose logs` 查看）。Caddy 健康检查探测 `127.0.0.1:2019/config/`；应用健康检查探测 `http://127.0.0.1:8080/healthz`（compose 与 Dockerfile 都声明了 `/healthz`，返回 `{"ok":true,...}`）。两个服务均设置 `restart: unless-stopped`。

**更新（标准流程）**

```sh
cd deploy/aliyun
git log -1 --oneline                 # 记录更新前版本，便于回滚
./healthcheck.sh                     # 更新前先确认基线健康（首次使用确保 chmod +x healthcheck.sh）
docker compose config                # 校验 .env 与 compose 语法
# 先备份数据卷（强烈建议；见下方「备份与恢复」）
mkdir -p /var/backups/ptnook
docker run --rm -v ptnook_data:/data -v /var/backups/ptnook:/backup alpine \
  tar czf /backup/ptnook-data-$(date +%F-%H%M).tar.gz -C /data .
# 在服务器上拉取新代码后（不要在有未提交改动时覆盖）
git pull --ff-only
docker compose up -d --build
./healthcheck.sh
```

也可以只重建应用：`docker compose build --pull chatroom && docker compose up -d`。

容器重建后命名卷 `ptnook_data` 保留，房间历史/桌游/图片账本不丢；Caddy 证书卷保留，无需重新申请。更新会短暂中断连接（单进程、无优雅关机）。

**部署后检查清单**

1. `docker compose ps`：`chatroom` 与 `caddy` 都是 `Up` 且 health 为 `healthy`（刚启动 30 秒内可能显示 `starting`）。
2. `./healthcheck.sh`：退出码 0；或手动 `curl -fsS https://<站点>/healthz` 返回 `{"ok":true,...}`。
3. `docker compose logs --tail=100 chatroom` / `caddy`：无反复重启、ACME 续期失败或 DNS/连接错误。
4. 浏览器打开 `https://<站点>`：登录、发一条文本消息、确认 WebSocket 101；如启用图片，粘贴一张图确认后台队列显示进度并最终发送一次；如使用屏幕共享，验证共享与观看。
5. 查看磁盘：`./healthcheck.sh` 中磁盘使用率无 WARN/FAIL；日志已由 `json-file` 轮转限制为 3×10MB/容器。

**回滚**

```sh
cd deploy/aliyun
git log --oneline -5                  # 找到上一个正常版本
git checkout <上一个正常的 commit 或 tag>
docker compose config
docker compose up -d --build
./healthcheck.sh
```

- 代码回滚不会自动回滚数据卷；本应用数据为兼容性较好的 JSON/SQLite 状态，但跨版本回滚前若不确定，应先停应用并按「备份与恢复」用更新前的备份恢复 `ptnook_data`。
- 回滚后确认 `docker compose ps`、`./healthcheck.sh` 和浏览器实测；不要把 `docker compose down -v` 当作回滚手段（会删数据卷与证书卷）。

**停止 / 重启**

```sh
docker compose restart chatroom
docker compose stop
docker compose down          # 停止并删除容器，保留数据卷与证书卷
# 警告：docker compose down -v 会删除 ptnook_data / caddy_data，不可恢复
```

## 运维健康检查（healthcheck.sh / cron / systemd）

`deploy/aliyun/healthcheck.sh` 是 POSIX `sh` 脚本，不依赖 Python/jq/websocat，可在 ECS 上手动执行或由 cron/systemd timer 定时调用。它只读检查，不会修改容器或卷（需要自动重启时由下方 cron/systemd 示例包裹）。

```sh
cd deploy/aliyun
sh healthcheck.sh            # 不需要可执行位；输出 PASS/FAIL/WARN 行，全部通过退出 0
sh healthcheck.sh --quiet    # 只输出 WARN/FAIL 与汇总（适合 cron 日志）
sh healthcheck.sh --ws       # 额外做一次 WebSocket Upgrade 握手检查（默认检查 /healthz）
# 也可以 chmod +x healthcheck.sh 后直接 ./healthcheck.sh
```

检查项与判定：

- 容器：`chatroom`、`caddy` 必须处于 running；配置了 healthcheck 时要求 `healthy`（`starting` 记 WARN，`unhealthy`/退出记 FAIL）。
- HTTPS：`https://<PTNOOK_SITE_ADDRESS>[:PORT]/` 返回 HTTP 200。
- 应用健康端点：`https://<站点>/healthz` 返回包含 `"ok":true` 的 JSON（加 `--ws` 时再验证 `/room/...` 的 `101 Switching Protocols`）。
- 证书：通过 `openssl` 检查站点证书；已过期记 FAIL；不足 5 天记 WARN（退出码仍为 0，提醒检查 Caddy 自动续期）。
- 磁盘：默认检查 `/` 使用率；≥ `DISK_WARN_PCT`（默认 85）记 WARN，≥ `DISK_FAIL_PCT`（默认 95）记 FAIL；可用 `HEALTHCHECK_PATH=/data` 换路径。
- `.env`：若存在且组/其他用户可读，记 WARN 提醒 `chmod 600 .env`。

退出码：`0` 无 FAIL（可含 WARN），`1` 有 FAIL，`2` 参数错误。需要的基础工具：`docker`（Compose v2）、`curl`、`openssl`、`df`、`awk`、`sed`。

**cron 示例**（每 5 分钟检查；失败时记录并尝试重启应用容器，保留数据卷）：

```sh
sudo mkdir -p /var/log
# crontab -e 加入（按实际仓库路径修改 /opt/ptnook）
*/5 * * * * cd /opt/ptnook/deploy/aliyun && sh healthcheck.sh --quiet >> /var/log/ptnook-health.log 2>&1 || { echo "$(date -Is) healthcheck failed; restarting chatroom" >> /var/log/ptnook-health.log; cd /opt/ptnook/deploy/aliyun && docker compose restart chatroom >> /var/log/ptnook-health.log 2>&1; }
```

- 日志位置：`/var/log/ptnook-health.log`（只含 WARN/FAIL 与汇总；建议配置 `logrotate` 或定期归档，避免长期增长）。容器日志仍用 `docker compose logs chatroom` / `caddy` 查看。
- 若不想配置 cron 写文件，可把 `./healthcheck.sh --quiet` 的输出改用 `logger -t ptnook-health` 写入 syslog。

**systemd timer 示例**（仓库内提供 `systemd/ptnook-health.service` 与 `systemd/ptnook-health.timer`，示例路径假设仓库在 `/opt/ptnook`）：

```sh
cd deploy/aliyun
# 如仓库不在 /opt/ptnook，先修改 systemd/ptnook-health.service 里的路径
sudo cp systemd/ptnook-health.service /etc/systemd/system/
sudo cp systemd/ptnook-health.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now ptnook-health.timer
systemctl list-timers ptnook-health.timer
journalctl -u ptnook-health.service -n 50 --no-pager   # 日志位置：systemd journal
```

## 备份与恢复

数据在命名卷 `ptnook_data`（固定卷名，不随 compose 项目名变化）；证书在 `ptnook_caddy_data`（可自动重新签发，通常无需备份）。

**备份**（在服务器上执行；建议先创建备份目录，每次更新/改配置前都备份）：

```sh
mkdir -p /var/backups/ptnook
docker run --rm -v ptnook_data:/data -v /var/backups/ptnook:/backup alpine \
  tar czf /backup/ptnook-data-$(date +%F-%H%M).tar.gz -C /data .
ls -lh /var/backups/ptnook/   # 确认备份文件非空
```

**恢复**（会覆盖当前数据，先停应用）：

```sh
docker compose stop chatroom
docker run --rm -v ptnook_data:/data -v /var/backups/ptnook:/backup alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/ptnook-data-YYYY-MM-DD-HHMM.tar.gz -C /data && chown -R 1000:1000 /data'
docker compose start chatroom
./healthcheck.sh
```

恢复后检查房间历史/图片是否可读，并把备份文件下载到本地或其他机器保存，避免只留在同一台 ECS。备份文件可能包含聊天记录与图片账本，权限应按敏感数据保护（`chmod 600`）。

## 验证 HTTPS、WSS 与屏幕共享

1. **HTTPS 与自动证书**（`SITE` 替换为你的域名或公网 IP，如 `chat.example.com` / `101.200.130.139`）：
   ```sh
   SITE=101.200.130.139
   curl -I http://$SITE                    # 应返回 308 跳转到 https://
   curl -I https://$SITE                   # 应返回 HTTP/2 200，证书有效
   # 查看当前证书主题/签发者/有效期：IP 模式应为 Let's Encrypt 且约 6 天有效
   openssl s_client -connect $SITE:443 -servername $SITE </dev/null 2>/dev/null \
     | openssl x509 -noout -subject -issuer -dates
   # 注意：curl 直接访问 https://<裸IP> 不会发送 SNI，上面的 curl -I 已覆盖该场景（配置内含 default_sni）
   docker compose logs caddy | grep -i -E "certificate|acme|tls"   # 查看签发/续期日志
   ```
2. **WebSocket/WSS 信令**：浏览器打开 `https://$SITE`（域名或公网 IP 模式均适用），确认地址栏为安全连接；DevTools → Network → WS，输入房间名 + 昵称进入房间后应看到 `wss://$SITE/room/<房间>?nick=...` 状态 `101 Switching Protocols`。也可以用 `websocat` 或 `npx wscat -c "wss://$SITE/room/test?nick=test"` 简单验证握手与接收消息。
3. **屏幕共享（需要两个独立会话）**：
   - 准备两个互不共享登录态的 Chrome profile（普通窗口 + 无痕窗口，或两个不同浏览器/profile），分别打开 `https://$SITE`，进入同一个房间、用不同昵称。
   - 窗口 A 点【共享屏幕】，选择屏幕/窗口/标签页；`getDisplayMedia` 在 HTTPS 下应正常弹出选择器。
   - 窗口 B 应出现「A 正在共享屏幕」和【观看】按钮，点击后出现画面；窗口 A 显示观看人数。
   - 依次验证：暂停/恢复、观看端拖拽调整大小、【全屏】、【悬浮窗】（Document PiP 或页面内悬浮窗）、停止观看/停止共享/关闭页面的清理。
   - 在窗口 B 右上角点【离开】，共享端应继续共享且观看人数减一，新观看者可继续点【观看】。
   - DevTools → Network → WS 中确认只有 `screen_*` 信令文本消息，没有大块 JPEG/二进制帧（画面走 WebRTC DataChannel，不经过服务器）。
4. **无 TURN 的预期**：同一局域网/同一运营商通常可直连；跨运营商或严格对称 NAT 可能失败并显示连接失败/超时，这是 v1 不支持 TURN 的预期限制。

## 常见故障排查

| 现象 | 排查方向 |
| --- | --- |
| 站点打不开 / `curl` 超时 | 域名模式：检查 DNS A/AAAA 记录是否生效（`dig +short $PTNOOK_SITE_ADDRESS` 或 `nslookup`）及备案状态；IP 模式：确认 `PTNOOK_SITE_ADDRESS` 是 ECS 公网 IP（非私网 IP）；两种模式都检查 ECS 安全组、服务器防火墙（`ufw`/`firewalld`/`iptables`）是否放行 TCP 80/443。 |
| 证书申请失败 / 浏览器证书错误 | `docker compose logs caddy` 查看 ACME 报错；确认 80/443 从公网可达、域名解析到本机（IP 模式确认填的是 ECS 公网 IP）、没有其他进程占用 80/443（`ss -lntp`）；确认 `PTNOOK_ACME_EMAIL` 有效；等待 DNS TTL 生效后 `docker compose restart caddy`。 |
| IP 证书签发失败（只有公网 IP 模式） | 先确认日志显示「使用公网 IP 模式」且使用的是 `caddy:2.11.9-alpine`（旧版 Caddy 不支持 Let's Encrypt IP 证书/挑战）；确认 `PTNOOK_SITE_ADDRESS` 与 ECS 公网 IP 一致（不要填私网 IP 或带 `http://`、端口）；从公网测试 80 与 443 至少一个可达（`curl -I http://<IP>` / `curl -I https://<IP>`、云厂商安全组与系统防火墙）；确认系统时间准确；查看 ACME 错误是连接被重置/被拦截（合规/备案/防火墙）还是 CA 拒绝。排查时可临时改用 Let's Encrypt staging（`acme_ca`），不要通过删掉 `default_sni` 或降级 Caddy 绕过。 |
| ACME 80/443 被拦截 / 未备案 | 国内地域 ECS 可能拦截未备案的 80/443；确认阿里云安全组与 ICP/合规策略，必要时改用已备案域名或 DNS-01（需要自建带 DNS provider 插件的 Caddy 镜像），或临时用 SSH 隧道到 `localhost` 测试。注意 DNS-01 只解决签发，不绕过 80/443 访问拦截。 |
| IP 证书续期失败 / 约 6 天后过期 | `shortlived` 证书有效期约 160 小时，Caddy 会自动续期；检查 `docker compose logs caddy` 中的 `renew`/`acme` 日志，确认 Caddy 容器长期运行、`caddy_data` 卷可写、80/443 持续可达、系统时间准确。不要手动删除 `ptnook_caddy_data` 或把 Caddy 停到证书过期；如已过期，重启 Caddy 会重新申请。 |
| 用公网 IP 访问出现 TLS 握手失败 / `internal error` | 浏览器访问裸 IP 通常不带 SNI；确认 `Caddyfile.ip` 保留了 `default_sni {$PTNOOK_SITE_ADDRESS}`，且没有把旧的域名证书/配置混用（切换模式后 `docker compose restart caddy`），并确认安全组放行 443。 |
| 日志没有任何「使用公网 IP 模式 / 使用域名模式」输出或容器立即退出 | compose 将 `PTNOOK_SITE_ADDRESS` 与旧变量 `PTNOOK_DOMAIN` 都传给了 Caddy 入口脚本；确认 `.env` 至少设置了一个，且值不带 `http://`、`https://` 或端口，然后 `docker compose ps` / `docker compose logs caddy` 查看报错。 |
| 页面能打开但聊天/屏幕共享信令一直断开 | 检查 Caddy 日志与浏览器 Network → WS 是否 101；确认 `PTNOOK_SITE_ADDRESS` 与实际访问的域名/IP 一致（跨域/错误地址会导致 WSS 失败）；检查反代是否保留 Upgrade（本仓库 Caddyfile 已原生支持）；查看 `docker compose logs chatroom`。 |
| 应用容器一直 `unhealthy` / Caddy 不起 | `docker compose logs chatroom`；确认镜像构建成功、卷权限正常（entrypoint 以 `node` 用户写 `/data`）；首次启动 workerd 冷启动需数秒，Dockerfile 已给 30s `start_period`。 |
| 屏幕共享按钮提示不支持/无法抓屏 | 必须用受信任的 `https://域名`、`https://公网IP`（Let's Encrypt IP 证书）或 `http://localhost` 访问，不能用 `http://IP:8080`；证书不受信任也会导致页面不是安全上下文；检查是否使用了带自签证书/被中间页替换的访问方式。 |
| 屏幕共享建立连接失败/超时 | 先确认 `SCREEN_STUN_URLS` 配置的 STUN 在当前网络可达（国内公共 STUN 可能波动，建议自建 coturn 的 STUN）；v1 无 TURN，对称 NAT/企业防火墙下 P2P 失败属已知限制；确认双方不是同一 Chrome profile 互相抢占会话（同一房间只允许 1 个共享者）。 |
| 图片上传失败或图片功能不可用 | 确认 `KVAULT_BASE` 与 `KVAULT_TOKEN` 都已填写且凭据有效；只填一个时图片功能会整体关闭；检查应用日志与 K-Vault 可达性。 |
| 磁盘/内存占用增长 | 查看 `docker compose logs` 与 `docker stats`；日志已限制 10MB×3；小范围场景可调低 `mem_limit`/`cpus`；长期大流量请按下方迁移说明重写。 |

## 只有公网 IP、没有域名（Let's Encrypt IP 证书）

Let's Encrypt 自 2026-01-15 起支持为公网 IPv4/IPv6 地址签发证书。本目录已支持该模式：把 `.env` 中的 `PTNOOK_SITE_ADDRESS` 填成 ECS 公网 IP（例如 `101.200.130.139`），启动后由 `deploy/aliyun/caddy-entrypoint.sh` 自动选择 `Caddyfile.ip`，Caddy 使用 Let's Encrypt 的 `shortlived` profile 签发并自动续期，访问 `https://101.200.130.139` 即可获得安全上下文，浏览器 `getDisplayMedia()` 可正常抓屏，WSS 信令同样走 `wss://101.200.130.139`。

**如何启用**

```sh
cd deploy/aliyun
cp .env.example .env
# 编辑 .env：
#   PTNOOK_SITE_ADDRESS=101.200.130.139   # 换成你的 ECS 公网 IP（IPv6 填裸地址，不带方括号）
#   PTNOOK_ACME_EMAIL=you@example.com     # 仍必填：Let's Encrypt 账号邮箱
chmod 600 .env
docker compose config
docker compose up -d --build
docker compose logs -f --tail=100 caddy   # 看到使用公网 IP 模式 / certificate obtained successfully
curl -I https://101.200.130.139
./healthcheck.sh                          # 检查容器、HTTPS、/healthz、证书有效期与磁盘
```

**前提与限制**

- 证书类型：IP 地址证书只能通过 ACME `shortlived` profile 签发，有效期约 **160 小时（约 6 天多）**；不能使用普通 90 天 classic 证书。Caddy 会在到期前自动续期，因此需要长期保持 Caddy 运行且验证端口可达。
- 域名验证方式：Let's Encrypt 对 IP 只支持 **HTTP-01（公网 TCP 80）** 或 **TLS-ALPN-01（公网 TCP 443）**，不支持 DNS-01。`Caddyfile.ip` 两个挑战都保持启用，Caddy 会自动尝试/回退；也就是说只需安全组放行 80 或 443 中至少一个（同时放行最稳妥，443 还要承载 HTTPS/WSS）。部分旧教程要求 `disable_tlsalpn_challenge` 只走 HTTP-01，那是为规避旧版 Caddy/CertMagic 对 IP 的 TLS-ALPN 支持缺陷；本项目固定使用 `caddy:2.11.9-alpine`（certmagic v0.25.6 / acmez v3.1.7），其代码已包含 IP 的 TLS-ALPN-01 支持，因此不关闭它，保留它才能在 80 被拦时回退到 443 验证。
- 无需域名、无需 ICP 备案域名即可申请证书；但**国内地域 ECS 的 80/443 可能因备案/合规策略被运营商或云厂商拦截**，导致 ACME 验证失败或站点无法访问。若 80/443 被拦截，见下方备选方案。
- 浏览器访问裸 IP 时通常不发送 SNI；ECS 公网 IP 通过 NAT 映射到实例/容器私网网卡。配置中已用 `default_sni` 固定为你的公网 IP，避免 Caddy 按私网地址找证书导致 TLS 握手失败；若自行修改 `Caddyfile.ip` 请保留该设置。
- 客户端必须信任 Let's Encrypt 证书链（主流浏览器正常；老旧/定制信任库环境需确认）。证书本身与域名证书一样是公开受信任 CA 签发，不需要也不应该手动点「继续访问」。
- IPv6 地址同样受支持（`PTNOOK_SITE_ADDRESS` 填裸 IPv6，如 `2001:db8::1`，入口脚本会处理方括号），但需确认 ECS 已分配公网 IPv6、安全组放行 80/443。IPv6 下 HTTP-01 对 Host/SNI 细节更敏感，优先保证 443 可达以使用 TLS-ALPN-01。
- Caddy 镜像固定为 `caddy:2.11.9-alpine`：IP 证书支持与 IP 挑战修复依赖 2.11.x 的较新版本，不建议降级到旧版 Caddy。

**80/443 被拦截或未备案时的备选方案**

1. **用免费/便宜域名指向该 IP（推荐替代）**：用 DuckDNS、nip.io/sslip.io（仅测试）或自有便宜域名把 A/AAAA 记录指向 ECS 公网 IP，然后改回域名模式（`PTNOOK_SITE_ADDRESS=你的域名`）。如果 80 可达，可直接用 Caddy 默认 HTTP-01/TLS-ALPN-01；如果 80/443 都不对公网开放但可改 DNS，则需要在 Caddy 中配置 DNS-01（官方 `caddy:2.11.9-alpine` 镜像不自带第三方 DNS provider 插件，需要用 `xcaddy` 构建包含 `caddy-dns/duckdns` 等插件的镜像，或使用其他 ACME 客户端）。注意国内 ECS 未备案域名走 80/443 仍可能被拦截，DNS-01 只解决签发，不解决 80/443 访问被拦的问题。
2. **临时测试：SSH 隧道到 localhost**：`ssh -L 8080:127.0.0.1:8080 user@ECS_IP`，本机访问 `http://localhost:8080`（`localhost` 属安全上下文，可临时验证抓屏）。需要让应用仅监听远端本地回环（不要对公网放行 8080），测试完立即停止临时映射。
3. **Chrome flag / 自签证书（不推荐给普通用户）**：`--unsafely-treat-insecure-origin-as-secure=http://ECS_IP:8080 --user-data-dir=...` 只适合开发者本机临时测试，每个用户都要手动加参数且降低安全性；自签证书手工导入信任库同样不推荐。
4. **Tailscale 等内网方案（私域替代）**：小范围内部使用可把 ECS 和用户加入同一 Tailscale tailnet，通过 `https://<machine>.<tailnet>.ts.net` 访问（需要 Caddy 容器能访问宿主机 `tailscaled` 以获取 `.ts.net` 证书）或内网地址访问；适合私域，不适合面向公众。

## 当前方案定位与迁移说明

本方案是**最小可用、小范围/内部部署**：

- 应用内部仍是 Cloudflare 的本地开发服务器 `wrangler dev`（miniflare + workerd），靠 `wrangler` Docker 镜像中的单进程运行同一份 Worker/Durable Object 代码，**不是生产级服务器**。
- 已知限制：单进程、无优雅关机、无多副本/高可用、无法水平扩容；镜像包含 devDependencies 偏大；Durable Object 状态依赖单机 `/data` 卷；无 TURN；v1 无监控/限流。适合内部或小团队，不建议直接承载公网大流量。
- 宿主机上旧的 `ptnook` 容器（端口 `8089`）与本 compose 项目相互独立：**不要删除/停止该旧容器，除非所有者确认**；本项目的运维脚本与重启命令只操作 compose 中的 `chatroom` / `caddy`。
- 完整架构确认、Cloudflare 专有 API 清单（`cloudflare:workers`、`DurableObject`、`WebSocketPair`、`ctx.acceptWebSocket`、`ctx.storage`、alarm、`CHAT_ROOM` binding）、数据面确认、迁移分层与成本/风险对比见仓库根 `README.md` 的「部署架构确认与迁移评估（阿里云自托管）」一节（保留并以此为准）。
- 后续正式 Node.js/Go 重写范围（本次不包含）：
  1. 用 Node.js（Fastify/ws）或 Go 服务替换 `cloudflare:workers`/`DurableObject`/`WebSocketPair`/`ctx.acceptWebSocket`/`ctx.storage`/alarm；
  2. 用 Redis 保存房间状态、pub/sub、TTL、分布式锁（可选 Postgres 持久化），实现每房间 WebSocket fan-out、50 条历史窗口、桌游状态、图片账本与清理定时任务、屏幕共享会话/断线清理等价状态机；
  3. 前端只调整配置注入/WSS 地址，WebRTC 屏幕共享逻辑基本不变；
  4. 补齐 Node/Go 环境集成测试、断线重连/多观看者压测、灰度与回滚方案；
  5. 若公网严格 NAT 场景需要中继，再单独部署 coturn 的 TURN 并评估带宽成本（当前 v1 明确不做 TURN）。
