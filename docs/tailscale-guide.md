# Tailscale 组网适配指南

BetterTS 原生适配 **Tailscale** 私网组网，适合只给固定朋友/小队开黑使用、不想在公网暴露任何端口的场景。

## 方案 A：宿主机安装 Tailscale（推荐，最稳、零额外端口）

1. 在服务器上安装并登录 Tailscale（获得 `100.x.y.z` 与 `<node>.<tailnet>.ts.net`）：
   ```bash
   curl -fsSL https://tailscale.com/install.sh | sh
   sudo tailscale up
   ```
2. 在 BetterTS 目录运行一键初始化并启动（自动识别本机 Tailscale IPv4 和 MagicDNS 域名，将 `TS_BIND_ADDR` 和 `MUSIC_UI_BIND_ADDR` 仅绑在 `100.x.y.z` 上）：
   ```bash
   chmod +x install.sh
   ./install.sh --ts6 --tailscale
   # 如需同时启动 AI 助手与朗读助手：
   # ./install.sh --full --tailscale
   ```
3. **开启 Tailscale 内置 HTTPS（让浏览器 WebRTC 屏幕共享直接可用，零公网端口）**：
   ```bash
   sudo tailscale serve --bg --https=443 http://<你的100.x.y.z>:3311
   ```
   - 开启后，Tailnet 内的朋友直接打开 `https://<node>.<tailnet>.ts.net/`（点歌台）或 `/admin`（管理后台）。
   - TeamSpeak 客户端直接连接 `<node>.<tailnet>.ts.net`（或 `100.x.y.z`）即可，公网防火墙无需放行 `9987/udp`、`443/tcp` 或 `3311/tcp`。
   - BetterTS 自动识别 `Tailscale-User-Name` / `Tailscale-User-Login` 与 Tailnet 节点名作为点歌昵称提示；默认仍保持 `MUSIC_UI_REQUIRE_AUTH=1` 口令保护。

### 屏幕共享画质优势
通过 Tailscale 组网时，浏览器 WebRTC 可直接走 WireGuard P2P 点对点直连（`host` 候选），视频与游戏声音**不经过任何中心服务器中转**。

---

## 方案 B：纯 Docker 容器侧车模式（`--profile tailscale`）

如果宿主机不便安装 `tailscaled`，可以在 `.env` 中填入：
```env
TS_NODE_HOSTNAME=betterts
TS_AUTHKEY=tskey-auth-xxxxxxxx
```
然后启动：
```bash
docker compose --profile ts6 --profile tailscale up -d --build
```
侧车容器会把节点加入你的 Tailnet，并将状态持久化在 `tailscale-state` 卷中。若需要 `musicbot` 与 `ts6server` 全部走该侧车节点，可按需为它们添加 `network_mode: service:tailscale`（并在侧车内用 `tailscale serve` 暴露 Web UI）。
