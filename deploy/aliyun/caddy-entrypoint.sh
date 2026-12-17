#!/bin/sh
# 根据 PTNOOK_SITE_ADDRESS（兼容旧变量 PTNOOK_DOMAIN）自动选择 Caddy 配置：
# - 域名：Caddyfile（普通 ACME，classic profile）
# - 公网 IP（IPv4/IPv6）：Caddyfile.ip（Let's Encrypt shortlived profile，约 160 小时证书）
set -eu

addr="${PTNOOK_SITE_ADDRESS:-${PTNOOK_DOMAIN:-}}"
if [ -z "$addr" ]; then
	echo "caddy: 未设置 PTNOOK_SITE_ADDRESS 或 PTNOOK_DOMAIN（请在 deploy/aliyun/.env 中填写域名或公网 IP）" >&2
	exit 1
fi

case "$addr" in
	http://*|https://*)
		echo "caddy: PTNOOK_SITE_ADDRESS 只填域名或 IP，不要带 http:// 或 https://：$addr" >&2
		exit 1
		;;
esac

is_ip=0
case "$addr" in
	\[*\])
		# 统一去掉 IPv6 方括号：Caddy 站点地址与 default_sni 都接受裸 IPv6。
		addr="${addr#\[}"
		addr="${addr%\]}"
		is_ip=1
		;;
	*:*)
		is_ip=1
		;;
	*)
		if printf '%s\n' "$addr" | awk -F. 'NF == 4 { for (i = 1; i <= 4; i++) if ($i !~ /^[0-9]+$/ || $i + 0 > 255) exit 1; exit 0 } { exit 1 }'; then
			is_ip=1
		fi
		;;
esac

export PTNOOK_SITE_ADDRESS="$addr"

if [ "$is_ip" -eq 1 ]; then
	echo "caddy: 使用公网 IP 模式（Let's Encrypt shortlived）：$addr" >&2
	exec caddy run --config /etc/caddy/Caddyfile.ip --adapter caddyfile
fi

echo "caddy: 使用域名模式（普通 ACME）：$addr" >&2
exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
