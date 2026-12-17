#!/bin/sh
# Ptnook 阿里云 ECS 运维健康检查（POSIX sh；不依赖 jq/python）。
# 依赖基础工具：docker（Compose v2）、curl、openssl、df、awk、sed。
#
# 用法：在 deploy/aliyun 目录下执行 ./healthcheck.sh [--quiet] [--ws]
#   --quiet  只输出 WARN/FAIL 与最终汇总（适合 cron）
#   --ws     额外检查 WebSocket Upgrade（默认检查 /healthz 应用健康端点）
#
# 退出码：0 = 没有 FAIL（可有 WARN）；1 = 至少一项 FAIL；2 = 参数/环境错误。
# 可覆盖环境变量：HEALTHCHECK_PATH（默认 /）、DISK_WARN_PCT（85）、DISK_FAIL_PCT（95）。
# 不修改任何容器/卷；重启策略由 cron/systemd 示例包裹，见 README.md。
set -u

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd) || exit 2
cd "$SCRIPT_DIR" || exit 2

QUIET=0
WS_CHECK=0
for arg in "$@"; do
  case "$arg" in
    --quiet) QUIET=1 ;;
    --ws) WS_CHECK=1 ;;
    -h|--help)
      printf '%s\n' "用法: $0 [--quiet] [--ws]"
      printf '%s\n' "  --quiet  只输出 WARN/FAIL 和最终汇总（适合 cron）"
      printf '%s\n' "  --ws     额外检查 WebSocket Upgrade（默认检查 /healthz）"
      exit 0
      ;;
    *)
      printf 'healthcheck: 未知参数: %s\n' "$arg" >&2
      exit 2
      ;;
  esac
done

FAILS=0
WARNS=0
ok() { [ "$QUIET" -eq 1 ] || printf 'PASS %s\n' "$*"; }
warn() { WARNS=$((WARNS + 1)); printf 'WARN %s\n' "$*"; }
fail() { FAILS=$((FAILS + 1)); printf 'FAIL %s\n' "$*"; }

# 读取配置：已导出的环境变量优先（与 compose 一致），否则读同目录 .env。
# 不 source .env，避免执行其中的任意命令；只按 KEY=value 行提取。
get_var() {
  key=$1
  val=$(env | sed -n "s/^${key}=//p" | head -n 1)
  if [ -n "$val" ]; then
    printf '%s' "$val"
    return 0
  fi
  [ -f .env ] || return 0
  val=$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" .env | tail -n 1 | tr -d '\r')
  val=$(printf '%s' "$val" | sed 's/[[:space:]]*$//')
  case "$val" in
    \"*\") val=${val#\"}; val=${val%\"} ;;
    \'*\') val=${val#\'}; val=${val%\'} ;;
  esac
  printf '%s' "$val"
}

if [ -f .env ]; then
  mode=$(stat -c '%a' .env 2>/dev/null || true)
  if [ -n "$mode" ]; then
    other=$(printf '%s' "$mode" | sed 's/.*\(..\)$/\1/')
    if [ "$other" != "00" ]; then
      warn ".env 权限为 $mode，建议 chmod 600 .env（当前组/其他用户可能可读）"
    fi
  fi
fi

site=$(get_var PTNOOK_SITE_ADDRESS)
[ -n "$site" ] || site=$(get_var PTNOOK_DOMAIN)
https_port=$(get_var PTNOOK_HTTPS_PORT)
[ -n "$https_port" ] || https_port=443
case "$https_port" in
  ''|*[!0-9]*)
    fail "PTNOOK_HTTPS_PORT 非法：$https_port（应为 1-65535 的数字）"
    https_port=443
    ;;
esac

is_ip=0
case "$site" in
  http://*|https://*)
    fail "PTNOOK_SITE_ADDRESS 只填域名或 IP，不要带 http:// 或 https://：$site"
    site=""
    ;;
  \[*\])
    site=${site#\[}
    site=${site%\]}
    is_ip=1
    ;;
  *:*)
    is_ip=1
    ;;
  '') ;;
  *)
    if printf '%s\n' "$site" | awk -F. 'NF == 4 { for (i = 1; i <= 4; i++) if ($i !~ /^[0-9]+$/ || $i + 0 > 255) exit 1; exit 0 } { exit 1 }'; then
      is_ip=1
    fi
    ;;
esac

host_for_url=$site
connect_host=$site:$https_port
if [ "$is_ip" -eq 1 ]; then
  case "$site" in
    *:*)
      host_for_url="[$site]"
      connect_host="[$site]:$https_port"
      ;;
  esac
fi
if [ "$https_port" = "443" ]; then
  authority=$host_for_url
else
  authority=$host_for_url:$https_port
fi
https_base="https://$authority"

if [ -z "$site" ]; then
  fail "未配置 PTNOOK_SITE_ADDRESS / PTNOOK_DOMAIN（无法检查 HTTPS 与证书）"
fi

# 1) 容器运行状态与健康检查
if ! command -v docker >/dev/null 2>&1; then
  fail "docker 未安装或不在 PATH 中"
elif ! docker info >/dev/null 2>&1; then
  fail "Docker daemon 不可达（检查 docker 服务是否启动、当前用户权限）"
else
  for svc in chatroom caddy; do
    ids=$(docker compose ps -q "$svc" 2>/dev/null | tr '\n' ' ')
    if [ -z "$ids" ]; then
      fail "容器 $svc：未运行（docker compose ps -q $svc 无输出）"
      continue
    fi
    for id in $ids; do
      state=$(docker inspect -f '{{.State.Status}}' "$id" 2>/dev/null || true)
      health=$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$id" 2>/dev/null || true)
      if [ "$state" != "running" ]; then
        fail "容器 $svc：状态 ${state:-unknown}"
        continue
      fi
      case "$health" in
        healthy|none)
          ok "容器 $svc：running (health=$health)"
          ;;
        starting)
          warn "容器 $svc：running (health=starting)"
          ;;
        unhealthy)
          fail "容器 $svc：unhealthy"
          ;;
        *)
          warn "容器 $svc：running (health=${health:-unknown})"
          ;;
      esac
    done
  done
fi

# 2) HTTPS 可达 + 应用健康端点（可选额外做 WebSocket Upgrade 握手）
if [ -n "$site" ]; then
  if ! command -v curl >/dev/null 2>&1; then
    fail "curl 未安装，无法检查 HTTPS/应用健康端点"
  else
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 10 "$https_base/" 2>/dev/null || true)
    if [ "$code" = "200" ]; then
      ok "HTTPS $https_base/ -> 200"
    else
      fail "HTTPS $https_base/ -> ${code:-000}（预期 200）"
    fi

    health_body=$(curl -fsS --max-time 10 "$https_base/healthz" 2>/dev/null || true)
    if printf '%s' "$health_body" | grep -q '"ok":true'; then
      ok "应用健康端点 $https_base/healthz -> ok"
    else
      fail "应用健康端点 $https_base/healthz 异常：${health_body:-无响应}"
    fi

    if [ "$WS_CHECK" -eq 1 ]; then
      ws_out=$(curl --http1.1 -sS -i --max-time 3 \
        -H "Connection: Upgrade" \
        -H "Upgrade: websocket" \
        -H "Sec-WebSocket-Version: 13" \
        -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" \
        "$https_base/room/ops-health?nick=ops-health" 2>/dev/null || true)
      if printf '%s' "$ws_out" | grep -q " 101"; then
        ok "WebSocket Upgrade $https_base/room/... -> 101"
      else
        fail "WebSocket Upgrade $https_base/room/... 未返回 101"
      fi
    fi
  fi

  # 3) 证书有效期：< 5 天 WARN，已过期 FAIL
  if ! command -v openssl >/dev/null 2>&1; then
    warn "openssl 未安装，跳过证书有效期检查"
  else
    if [ "$is_ip" -eq 1 ]; then
      # IP 模式不带 SNI，由 Caddy 的 default_sni 选证书。
      cert=$(openssl s_client -connect "$connect_host" </dev/null 2>/dev/null | openssl x509 2>/dev/null || true)
    else
      cert=$(openssl s_client -connect "$connect_host" -servername "$site" </dev/null 2>/dev/null | openssl x509 2>/dev/null || true)
    fi
    if [ -z "$cert" ]; then
      fail "证书检查：无法从 $connect_host 获取证书"
    else
      end=$(printf '%s\n' "$cert" | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2- || true)
      if printf '%s\n' "$cert" | openssl x509 -noout -checkend 0 >/dev/null 2>&1; then
        if printf '%s\n' "$cert" | openssl x509 -noout -checkend 432000 >/dev/null 2>&1; then
          ok "证书有效（到期：${end:-unknown}）"
        else
          warn "证书将在 5 天内到期（到期：${end:-unknown}），检查 Caddy 自动续期日志"
        fi
      else
        fail "证书已过期（到期：${end:-unknown}）"
      fi
    fi
  fi
fi

# 4) 磁盘使用率
disk_path=${HEALTHCHECK_PATH:-/}
warn_pct=${DISK_WARN_PCT:-85}
fail_pct=${DISK_FAIL_PCT:-95}
case "$warn_pct" in ''|*[!0-9]*) warn_pct=85 ;; esac
case "$fail_pct" in ''|*[!0-9]*) fail_pct=95 ;; esac
pct=$(df -P "$disk_path" 2>/dev/null | awk 'NR==2 { gsub(/%/, "", $5); print $5 }')
if [ -z "$pct" ]; then
  fail "磁盘检查：df 无法读取 $disk_path"
elif [ "$pct" -ge "$fail_pct" ]; then
  fail "磁盘 $disk_path 使用率 ${pct}%（>= ${fail_pct}%）"
elif [ "$pct" -ge "$warn_pct" ]; then
  warn "磁盘 $disk_path 使用率 ${pct}%（>= ${warn_pct}%）"
else
  ok "磁盘 $disk_path 使用率 ${pct}%"
fi

if [ "$FAILS" -gt 0 ]; then
  printf '健康检查失败：%s 项失败，%s 项警告\n' "$FAILS" "$WARNS"
  exit 1
fi
printf '健康检查通过：0 项失败，%s 项警告\n' "$WARNS"
exit 0
