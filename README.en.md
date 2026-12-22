<div align="center">

<img src="docs/assets/banner.svg" alt="BetterTS — TeamSpeak 3 & 6 All-in-One Voice Hub" width="100%" />

<h1>BetterTS</h1>

<p><strong>Turn TeamSpeak 3 / 6 into an All-in-One Self-Hosted Voice Hub</strong></p>

<p>
  Multi-Source Music Bot · EBU R128 &amp; 10 DSP Presets · Automatic Voice Ducking · Dual-Track Soundboard<br/>
  Native P2P WebRTC Screen Sharing · Standalone <code>/admin</code> Console · AI Pet · Multi-Voice TTS · Tailscale Ready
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
  <a href="README.md">简体中文</a> · <strong>English</strong>
</p>

</div>

---

> **Clean Open-Source Defaults**: Ships with zero personal credentials, cookies, private avatars, copyrighted audio clips, cloned voice weights, or group-specific presets. Branding, bot nicknames, screen-share room presets, soundboard categories, TTS slots, and quick phrases are configured dynamically in **`/admin`**.

## Highlights

- **Audio Engine (`musicbot/`)**: 48 kHz stereo HARD-CBR Opus (184 kbps + FEC) with SoXR resampling, **EBU R128 / `dynaudnorm` / `off`**, **10 DSP presets** (incl. `8D` & `swap L/R`), **automatic voice ducking**, idle auto-pause, local library (`NAVIDROME_MUSIC_ROOT`), and FM radio.
- **Standalone `/admin` Console**: System overview & WebQuery health probe, dynamic site/preset editor (`data/site-settings.json`), global audio defaults, channel move & announcements, online/seen clients, secret-masked live logs, and maintenance actions.
- **Dual-Track Soundboard & Entrance Audio**: Mixes clips over live music with hotkeys, upload transcoding, and cooldown-guarded per-UID entrance announcements.
- **Native P2P WebRTC Screen Sharing**: Direct browser-to-browser multi-stream rooms over IPv6 / LAN / **Tailscale** with floating PiP (optional Screego fallback).
- **Optional Companion Bots**: OpenAI-compatible AI & configurable virtual pet (`aibot/`, graceful standby when no key is set), plus multi-voice TTS (`speakbot/`, defaulting to `edge-tts`).
- **Hardened Security**: Dual-role RBAC (`member` / `admin`), HMAC-SHA256 cookies, CSRF `Origin` checks, rate limiting, `MUSIC_UI_REQUIRE_AUTH=1`, `MUSIC_UI_ALLOW_URL_PASS=0`, and non-root containers.

## Architecture

```mermaid
flowchart LR
    U["Browser\n(Player / /admin / Screen Share)"] -->|"HTTPS + SSE + WS"| P["Caddy Auto-HTTPS\nor Tailscale Serve"]
    U <-.->|"WebRTC P2P\n(IPv6 / LAN / WireGuard)"| U
    P -->|"X-Public-Proxy: 1"| M["musicbot\n(:3311 / non-root)"]
    M -->|"Opus Audio"| TS["TeamSpeak 3 / 6\nServer (:9987/udp)"]
    M -.->|"Optional WebQuery\n(127.0.0.1:10080)"| TS
    M -.->|"Bearer Token\nInternal Network"| S["speakbot TTS\n(:3320 / private)"]
    A["aibot AI / Pet\n(Standby without key)"] -.->|"Bearer Token"| S
    S --> TS
    A --> TS
```

## Quickstart

```bash
git clone https://github.com/mmmsssttt404/BetterTS.git && cd BetterTS
chmod +x install.sh

./install.sh --ts6                 # Official TS6 Beta + musicbot + /admin
./install.sh --ts6 --tailscale     # Bind to host Tailscale mesh (zero public ports)
./install.sh --ts6 --proxy         # Add Caddy auto-HTTPS (set BETTERTS_DOMAIN in .env)
./install.sh --full                # TS6 + musicbot + aibot + speakbot
./install.sh --ts3                 # Official TS3 + musicbot
./install.sh --minimal             # musicbot only (point TS_SERVER_HOST to existing TS)
```

Open `http://127.0.0.1:3311/` (Player UI) and `http://127.0.0.1:3311/admin` (sign in with `MUSIC_UI_ADMIN_PASS` from `.env`).

## Documentation

- [Deployment & Reverse Proxy Guide](docs/deploy-guide.md) ([Caddyfile.example](deploy/reverse-proxy/Caddyfile.example) · [Caddyfile.docker](deploy/reverse-proxy/Caddyfile.docker) · [nginx.conf.example](deploy/reverse-proxy/nginx.conf.example))
- [Tailscale Mesh & Serve HTTPS Guide](docs/tailscale-guide.md)
- [Legacy TS3 Migration Guide](deploy/migration-guide.md)
- [Security Policy](SECURITY.md) · [Changelog](CHANGELOG.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md)

## License & Disclaimer

- Original code is licensed under the [GNU GPL-3.0 License](LICENSE).
- **Disclaimer**: BetterTS is provided for educational purposes and authorized/self-owned media playback only. Users are solely responsible for complying with local copyright laws and third-party terms of service.
