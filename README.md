<div align="center">

<img src="docs/assets/banner.svg" alt="BetterTS — TeamSpeak 3 & 6 All-in-One Voice Hub" width="100%" />

<h1>BetterTS</h1>

<p><strong>把 TeamSpeak 3 / 6 变成一站式开黑语音频道中心</strong></p>

<p>
  多源点歌机 · EBU R128 自动响度与 10 档 DSP · 队友开麦人声闪避 · 双轨混音音效台<br/>
  原生 P2P WebRTC 多路屏幕共享 · 独立 <code>/admin</code> 管理后台 · AI 电子宠物 · 多音色 TTS · Tailscale 组网
</p>

<p>
  <a href="https://github.com/mmmsssttt404/BetterTS/actions/workflows/ci.yml"><img src="https://github.com/mmmsssttt404/BetterTS/actions/workflows/ci.yml/badge.svg" alt="CI Status"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-GPL--3.0-blue.svg" alt="GPL-3.0 License"/></a>
  <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/Release-v0.1.0-ed3049.svg" alt="Release v0.1.0"/></a>
  <img src="https://img.shields.io/badge/Node.js-%3E%3D20.19-339933?logo=node.js&logoColor=white" alt="Node.js"/>
  <img src="https://img.shields.io/badge/Docker-Compose%20Ready-2496ED?logo=docker&logoColor=white" alt="Docker"/>
  <img src="https://img.shields.io/badge/TeamSpeak-TS3%20%26%20TS6-2580C3" alt="TeamSpeak 3 & 6"/>
  <img src="https://img.shields.io/badge/Tailscale-Supported-705cec" alt="Tailscale"/>
</p>

<p>
  <strong>简体中文</strong> · <a href="README.en.md">English</a>
</p>

<p>
  <a href="#-核心亮点">核心亮点</a> ·
  <a href="#-架构总览">架构总览</a> ·
  <a href="#-与传统方案对比">对比</a> ·
  <a href="#-一条命令快速部署">快速部署</a> ·
  <a href="#-安全加固与合规">安全与合规</a> ·
  <a href="#-常见问题">FAQ</a>
</p>

</div>

---

> **纯净开源声明**：本仓库不包含任何个人账号、密钥、Cookie、私有头像、音频切片、克隆音色权重或特定群组预设。所有站点标题、机器人昵称、屏幕共享预设房间、音效分类、TTS 音色槽位与快捷语录均可在 **`/admin` 管理后台** 中动态自定义。

## ✨ 核心亮点

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🎵 高保真音频引擎</h3>
      <ul>
        <li><code>48kHz</code> 立体声 HARD-CBR Opus（184kbps + FEC）+ SoXR 重采样</li>
        <li><strong>EBU R128</strong> / <code>dynaudnorm</code> / <code>off</code> 三档响度均衡，切歌音量不跳变</li>
        <li><strong>10 档 DSP 预设</strong>（低音增强、人声突出、Slowed+Reverb、蒸汽波、<strong>8D 环绕</strong>、<strong>左右互换</strong>等）</li>
        <li><strong>人声闪避（Ducking）</strong>：队友开麦自动压低音乐，界面实时显示「闪避中」</li>
        <li><strong>无人自动暂停</strong>与公平轮排、相似续播、同步歌词与调频 FM</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🎛️ 独立 <code>/admin</code> 管理后台</h3>
      <ul>
        <li><strong>系统总览</strong>：TS3/TS6 代际、运行内存/时长、WebQuery 连通体检、安全态势与集成矩阵</li>
        <li><strong>动态站点与预设</strong>：网页直接增删屏幕共享房间、音效分类、TTS 音色与快捷语录（零改源码）</li>
        <li><strong>音频默认策略</strong>：统一调整响度、DSP、闪避比例、无人暂停与默认音量</li>
        <li><strong>频道与成员</strong>：切换频道、发送公告、查看在线/历史成员</li>
        <li><strong>脱敏实时日志与维护</strong>：自动遮蔽 Token / API Key，一键清缓存、冷却、队列或历史</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🎭 双轨音效台 &amp; 进房欢迎</h3>
      <ul>
        <li>独立混音轨将音效直接叠加在背景音乐之上，<strong>无需额外多开机器人</strong></li>
        <li>支持拖拽上传转码（自动截断与响度均衡）、单条增益与全局单键快捷键</li>
        <li>按成员 UID 定制专属进房音效与 TTS 欢迎语，支持冷却防刷屏</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>📺 原生 WebRTC 多路屏幕共享</h3>
      <ul>
        <li>内置零依赖 RFC 6455 WebSocket 信令，<strong>浏览器之间 P2P 直连</strong></li>
        <li>支持 IPv6 / 局域网 / <strong>Tailscale</strong> 直连，多路同屏 + 悬浮画中画</li>
        <li>观战时可一键联动音效台，并可选配 Screego 作为备用通道</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>🤖 AI 助手 &amp; 多音色 TTS（可选）</h3>
      <ul>
        <li><code>aibot/</code>：兼容 OpenAI Chat Completions 接口，自带可配置名称/食物/头像的电子宠物系统</li>
        <li>未填 API Key 时自动进入<strong>优雅待命模式</strong>，不会崩溃重启</li>
        <li><code>speakbot/</code>：默认 <code>edge-tts</code> 开箱即用，可选本地 GPT-SoVITS 与 Fish Audio</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🔒 加固底座 &amp; 双网络形态</h3>
      <ul>
        <li>双角色 RBAC（<code>member</code> / <code>admin</code>）、HMAC-SHA256 Cookie、CSRF <code>Origin</code> 校验与限流</li>
        <li>默认启用 <code>MUSIC_UI_REQUIRE_AUTH=1</code>、<code>MUSIC_UI_ALLOW_URL_PASS=0</code>、非 root 容器运行</li>
        <li>内置 <strong>Caddy 自动 HTTPS</strong> 与 <strong>Tailscale 私网组网</strong>双模式</li>
      </ul>
    </td>
  </tr>
</table>

---

## 🏗️ 架构总览

```mermaid
flowchart LR
    U["用户浏览器\n(点歌台 / /admin / 屏享)"] -->|"HTTPS + SSE + WS"| P["Caddy 自动 HTTPS\n或 Tailscale Serve"]
    U <-.->|"WebRTC P2P 直连\n(IPv6 / LAN / WireGuard)"| U
    P -->|"X-Public-Proxy: 1"| M["musicbot\n(:3311 / 非 root)"]
    M -->|"Opus 语音流"| TS["TeamSpeak 3 / 6\n服务端 (:9987/udp)"]
    M -.->|"可选 WebQuery\n(127.0.0.1:10080)"| TS
    M -.->|"Bearer Token\nDocker 内网"| S["speakbot TTS\n(:3320 / 无公网端口)"]
    A["aibot AI/宠物\n(无 Key 自动待命)"] -.->|"Bearer Token"| S
    S --> TS
    A --> TS
```

---

## ⚖️ 与传统方案对比

| 能力维度 | 传统 TS3 一键脚本 | 基础单功能点歌机 | **BetterTS** |
| :--- | :---: | :---: | :---: |
| 官方非 root TS3 & TS6 双代际兼容 | ❌ 多为旧版 `root` | ⚠️ 部分支持 | ✅ |
| EBU R128 自动响度 + 10 档 DSP（含 8D） | ❌ | ⚠️ 少数支持 | ✅ |
| 队友开麦自动压低音乐（人声闪避） | ❌ | ❌ | ✅ |
| 双轨混音音效台 + 进房欢迎语音 | ❌ | ❌ | ✅ |
| 内置 WebRTC 多路 P2P 屏幕共享 | ❌ | ❌ | ✅ |
| 独立 `/admin` 管理后台 + 动态预设 | ⚠️ 依赖第三方 `root` 面板 | ⚠️ 基础设置 | ✅ |
| 双角色 RBAC + CSRF + 脱敏日志 | ❌ | ⚠️ 单口令常见 | ✅ |
| Tailscale 零公网端口 / Caddy 自动 HTTPS | ❌ | ❌ | ✅ |

---

## 🚀 一条命令快速部署

### 前置要求
- 一台 Linux 服务器（或本地主机）并已安装 [Docker Engine](https://docs.docker.com/engine/install/) 与 Compose v2。

### 1. 克隆并启动（`install.sh` 自动生成 `0600` 强随机口令与 `.env`）

```bash
git clone https://github.com/mmmsssttt404/BetterTS.git && cd BetterTS
chmod +x install.sh

# 选择一种模式即可：
./install.sh --ts6                 # 官方 TeamSpeak 6 Beta + 点歌机 + /admin
./install.sh --ts6 --tailscale     # 绑定宿主机 Tailscale 组网（零公网端口，强烈推荐小队开黑）
./install.sh --ts6 --proxy         # 含 Caddy 自动 HTTPS（需在 .env 填 BETTERTS_DOMAIN）
./install.sh --full                # TS6 + 点歌机 + AI 助手（无 Key 待命）+ 朗读助手
./install.sh --ts3                 # 官方 TeamSpeak 3 + 点歌机
./install.sh --minimal             # 仅启动点歌机（对接已有 TS3/TS6，先在 .env 改 TS_SERVER_HOST）
```

### 2. 打开界面

- **点歌台**：`http://127.0.0.1:3311/`（或你的域名 / Tailscale MagicDNS 地址）
- **管理后台**：`http://127.0.0.1:3311/admin`（使用 `.env` 中自动生成的 **`MUSIC_UI_ADMIN_PASS`** 登录）
- 首次进入 `/admin` → **站点与预设**，即可直接自定义标题、机器人昵称、共享房间、音效分类、TTS 音色与快捷语录。

<details>
<summary><strong>📘 展开查看 Tailscale 零公网端口开启 HTTPS 屏幕共享步骤</strong></summary>

1. 运行 `./install.sh --ts6 --tailscale` 后，脚本会自动检测本机 `100.x.y.z` 并写入 `.env` 的 `TS_BIND_ADDR` 与 `MUSIC_UI_BIND_ADDR`。
2. 开启 Tailscale 内置 HTTPS（浏览器调用屏幕共享要求 HTTPS）：
   ```bash
   sudo tailscale serve --bg --https=443 http://<你的100.x.y.z>:3311
   ```
3. 队友直接访问 `https://<node>.<tailnet>.ts.net/` 和 `/admin`，TS 客户端连接 `<node>.<tailnet>.ts.net`，公网无需放行任何端口。

完整说明（含纯 Docker 侧车 `--profile tailscale`）：**[docs/tailscale-guide.md](docs/tailscale-guide.md)**。
</details>

<details>
<summary><strong>🔌 展开查看端口与防火墙建议</strong></summary>

| 端口 | 协议 | 用途 | 是否开放公网 |
| :--- | :--- | :--- | :--- |
| `9987` | UDP | TeamSpeak 语音通话 | 公网部署开；Tailscale 模式**不开** |
| `443` / `80` | TCP/UDP | Caddy 自动 HTTPS 反代 | 使用 `--proxy` 时开 |
| `3311` | TCP | 点歌台与 `/admin` | **不要直接开公网**（仅绑 `127.0.0.1` 或 Tailscale IP） |
| `10022` / `10080` | TCP | TS SSH / HTTP WebQuery | **严禁开公网**（已锁死 `127.0.0.1`） |
| `3320` | TCP | `speakbot` TTS 内网接口 | **严禁开公网**（仅 Compose 内网可见） |

</details>

---

## 🖼️ 演示截图位置

> 如需替换为你的实拍演示，请将脱敏后的 GIF / PNG 放入 `docs/assets/` 并在此插入：
> - 点歌台与人声闪避调音面板：`docs/assets/player-ducking.gif`
> - `/admin` 管理后台总览：`docs/assets/admin-overview.png`
> - WebRTC 多路屏幕共享：`docs/assets/webrtc-screen.png`

---

## 📚 完整文档

| 文档 | 内容 |
| :--- | :--- |
| [docs/deploy-guide.md](docs/deploy-guide.md) | 完整部署与反代配置（[Caddyfile.example](deploy/reverse-proxy/Caddyfile.example) · [Caddyfile.docker](deploy/reverse-proxy/Caddyfile.docker) · [nginx.conf.example](deploy/reverse-proxy/nginx.conf.example)） |
| [docs/tailscale-guide.md](docs/tailscale-guide.md) | Tailscale 宿主机 `serve` HTTPS 与容器侧车组网 |
| [deploy/migration-guide.md](deploy/migration-guide.md) | 从旧版 / 第三方 `root` TS3 部署安全迁移至官方底座 |
| [docs/competitive-gap-analysis.md](docs/competitive-gap-analysis.md) | 当前已实现能力与后续产品演进路线图 |
| [SECURITY.md](SECURITY.md) | 安全策略、漏洞私密反馈与生产加固清单 |
| [CHANGELOG.md](CHANGELOG.md) | 版本更新日志 |

---

## ❓ 常见问题

<details>
<summary><strong>为什么默认不把 3311 端口直接暴露到公网？</strong></summary>
<p>现代浏览器仅在 <code>https://</code> 或 <code>localhost</code> 下允许屏幕共享（<code>getDisplayMedia</code>），且口令 Cookie 在 HTTPS 下才能启用 <code>Secure</code> 属性。建议配合内置 Caddy（<code>--proxy</code>）或 <code>tailscale serve</code> 使用。</p>
</details>

<details>
<summary><strong><code>--full</code> 模式下没填 <code>DEEPSEEK_API_KEY</code> 会怎样？</strong></summary>
<p><code>aibot</code> 会打印提示并安静进入待命状态，不会崩溃重启；<code>speakbot</code> 默认使用 <code>edge-tts</code> 无需密钥即可工作。填入 Key 后执行 <code>docker compose restart aibot</code> 即可激活。</p>
</details>

<details>
<summary><strong>切换 DSP 预设或响度模式会有短暂卡顿吗？</strong></summary>
<p>当前版本切换 DSP 或响度模式会重建 FFmpeg 管道（约 <code>0.5–1s</code> 重连缓冲），后续路线图计划下沉到纯 Node PCM 管线实现无感实时切换。</p>
</details>

---

## 🧪 本地校验与测试

```bash
cd musicbot && npm run check && npm test
cd ../speakbot && npm test
```

所有 JS 源码均受 CI 自动门禁约束：语法检查、单文件 `<= 1000` 行、`musicbot` / `speakbot` 单元测试与 Docker Compose 校验。

---

## 🛡️ 安全加固与合规

- **许可协议**：自有代码采用 [GNU GPL-3.0 License](LICENSE)；第三方组件与上游许可说明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)；可选在线歌单元数据适配说明见 [musicbot/LX-ONLINE-NOTICE.md](musicbot/LX-ONLINE-NOTICE.md)。
- **免责声明**：BetterTS 仅作为语音房播放器、混音台、音效台与频道管理的技术框架，仅供学习交流与合法授权的本地/自有音源使用。使用者须自行遵守所在地区著作权法规及第三方平台服务条款，严禁用于侵权分发或无授权商业托管。

<div align="center">
  <br/>
  <sub>如果 BetterTS 对你的 TeamSpeak 频道有帮助，欢迎点一个 <strong>Star</strong> ⭐ 支持持续维护。</sub>
</div>
