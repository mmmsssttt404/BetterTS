# 从旧版 / 第三方 TS3 部署迁移至官方底座指南

## 为什么要迁走旧版一键包或第三方 `root` 面板？

1. **权限过大**：部分第三方一键部署会以 `root` 运行 `ts3server` 和管理面板。
2. **端口暴露面过宽**：如果未显式限制监听地址，`10011`（明文 ServerQuery）、`10022`（SSH Query）、`10080`（WebQuery）和 `30033`（FileTransfer）默认会绑定 `0.0.0.0` / `[::]`。
3. **BetterTS 不依赖第三方管理面板**：`musicbot`、`aibot`、`speakbot` 通过 TeamSpeak 客户端协议连接服务器，并自带 **BetterTS `/admin` 管理后台**（及可选的 TS3.13+ / TS6 原生 HTTP(S) WebQuery 适配）。

---

## 路线选择：官方 TS3 最新版 vs 官方 TS6 Server Beta

| 选项 | 适用场景 | 优点 | 限制与注意点 |
| :--- | :--- | :--- | :--- |
| **路线 A：官方 TS3 最新版（`teamspeak:latest` / 非 root systemd）** | **最稳、零丢数据** | 兼容既有 `ts3server.sqlitedb`（频道、权限、图标、历史全部保留） | 不支持 TS6 原生服务端屏幕共享（可继续使用 BetterTS 内置 WebRTC / 可选 Screego） |
| **路线 B：官方 TS6 Server Beta（`teamspeaksystems/teamspeak6-server:latest`）** | **全新建服 / 体验 TS6** | 官方 Docker 镜像、原生 WebQuery API Key、UTF-8 友好、动态线程池 | TS3 SQLite 数据库与 TS6 不兼容，需重建频道树；免费 Beta 许可限 32 槽且需随版本更新 |

---

## 路线 A：平滑升级到官方 TS3 最新版（保留频道与权限）

1. **备份旧数据（仅保留数据库与文件目录）**：
   ```bash
   sudo systemctl stop ts3server
   sudo tar -czf ~/ts3-backup-$(date +%F).tar.gz \
     /path/to/ts3server/ts3server.sqlitedb \
     /path/to/ts3server/files
   ```
2. **创建专用非 root 用户并部署官方 TS3**：
   ```bash
   sudo useradd -r -m -d /opt/ts3server -s /usr/sbin/nologin ts3server
   # 解压官方 teamspeak3-server_linux_amd64 至 /opt/ts3server
   # 拷回 ts3server.sqlitedb 与 files/
   sudo chown -R ts3server:ts3server /opt/ts3server
   ```
3. **使用加固版 systemd unit（关闭明文 `10011`，SSH/HTTP Query 仅绑 `127.0.0.1`）**：
   - 从 `root` 切换为非 `root` 时，**先删除 `/dev/shm/7gbhujb54g8z9hu43jre8`**，否则可能报 `failed to register local accounting service` 并退出。
   - **`query_ip=127.0.0.1` 仅约束旧明文 raw Query**，务必同时设置 `query_ssh_ip=127.0.0.1` 和 `query_http_ip=127.0.0.1`。
   ```bash
   sudo rm -f /dev/shm/7gbhujb54g8z9hu43jre8
   sudo cp deploy/systemd/ts3server.service /etc/systemd/system/ts3server.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now ts3server
   ```
4. **验收**：`ss -tulpn` 确认 `10011` 未开放、`10022/10080` 仅绑 `127.0.0.1`、`30033` 仅绑受信任地址。

---

## 路线 B：官方 TeamSpeak 6 Server Beta（Docker 并行验证）

1. 复制 `.env.example` 为 `.env`，设置强随机 `MUSIC_UI_PASS`、`MUSIC_UI_ADMIN_PASS` 与 `MUSIC_UI_REQUIRE_AUTH=1`。
2. 启动官方 TS6 容器：
   ```bash
   docker compose --profile ts6 up -d ts6server
   docker compose logs -f ts6server   # 记录首次生成的特权密钥与 WebQuery Key
   ```
3. 将各机器人的 `serverHost` / `serverPort` 指向新实例，确认 BetterTS `/admin` 显示服务端代际为 `TS6`。
4. 如需在 `/admin` 启用原生 WebQuery 体检，在 `.env` 中配置 `TS_WEBQUERY_URL=http://127.0.0.1:10080` 与 `TS_WEBQUERY_API_KEY=...`（仅本机回环访问，禁止暴露公网）。
