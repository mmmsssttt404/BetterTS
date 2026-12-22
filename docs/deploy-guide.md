# 部署与公网反代指南

## 1. 本地 / VPS 快速部署（推荐 Docker Compose）

```bash
chmod +x install.sh
./install.sh --ts6      # 同时启动官方 TeamSpeak 6 Beta + BetterTS 点歌机
```

可选启动参数（支持组合）：
- `./install.sh --minimal`：只启动点歌机（请先编辑 `.env` 中的 `TS_SERVER_HOST` 指向已有 TS3/TS6 服务器）。
- `./install.sh --ts3`：启动官方 TeamSpeak 3 + 点歌机。
- `./install.sh --ts6 --tailscale`：适配宿主机 Tailscale 组网，配合 `tailscale serve` 开启内网 HTTPS（详见 [docs/tailscale-guide.md](tailscale-guide.md)）。
- `./install.sh --ts6 --proxy`：内置 Caddy 自动 HTTPS 反代（需在 `.env` 填入 `BETTERTS_DOMAIN`）。
- `./install.sh --full`：启动 TS6 + 点歌机 + AI 助手 + 朗读助手（`speakbot` 默认 `edge-tts` 开箱即用；`aibot` 未配置 `DEEPSEEK_API_KEY` 时会自动进入待命状态，不会崩溃重启）。

### 放行防火墙端口
- `9987/udp`：TeamSpeak 语音端口（必须开放）
- `443/tcp`（及可选 `80/tcp`）：给 Caddy / Nginx 做 HTTPS 反代
- **不要**把 `3311`、`10011`、`10022`、`10080` 直接暴露到公网。

## 2. 公网 HTTPS 反代配置（必看）

BetterTS 同时使用：
- **SSE 实时状态流**（`GET /events`，必须关闭缓冲）
- **WebSocket 屏幕共享信令**（`GET /ws/rtc`，必须传递 `Upgrade` / `Connection`）
- **公网鉴权标记**（`X-Public-Proxy: 1`，告诉后端强制检查登录 Cookie）

请直接套用：
- Caddy（自动 HTTPS，最省心）：[deploy/reverse-proxy/Caddyfile.example](../deploy/reverse-proxy/Caddyfile.example)
- Nginx：[deploy/reverse-proxy/nginx.conf.example](../deploy/reverse-proxy/nginx.conf.example)

## 3. 首次进入 `/admin` 管理后台

1. 打开 `https://你的域名/admin`。
2. 输入 `.env` 中的 **`MUSIC_UI_ADMIN_PASS`**。
3. 在「站点与预设」中自定义标题、机器人昵称、屏幕共享预设房间、音效分类、TTS 音色槽位与快捷语录。
4. 在「音频与策略」中设置默认响度模式（推荐 `R128`）、人声闪避与无人自动暂停时长。

## 4. 安全检查清单

- 确认 `.env` 中 `MUSIC_UI_REQUIRE_AUTH=1` 且 `MUSIC_UI_ALLOW_URL_PASS=0`。
- 若接入现有 TS3.13+ / TS6 WebQuery，仅在 `.env` 配置本机回环地址 `TS_WEBQUERY_URL=http://127.0.0.1:10080` 与 `TS_WEBQUERY_API_KEY`。
- 如从旧版 `root` 一键脚本迁移，请先阅读 [deploy/migration-guide.md](../deploy/migration-guide.md)。
