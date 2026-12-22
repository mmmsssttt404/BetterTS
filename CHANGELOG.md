# Changelog

## v0.1.0 (Initial Public Release)

### Features
- **Music & Audio Engine**: 48 kHz stereo HARD-CBR Opus with SoXR resampling, EBU R128 / `dynaudnorm` / `off` loudness modes, 10 DSP presets (including `8D` and `swap_lr`), voice ducking (`clientId`-aligned), and idle auto-pause.
- **Standalone Admin Console (`/admin`)**: Overview & WebQuery health check, dynamic site/preset editor (`data/site-settings.json`), global audio defaults, channel move & announcement, online/seen clients, secret-masked live log ring buffer, and maintenance actions.
- **Dual-Role Auth & Hardening**: `member` / `admin` RBAC, constant-time passcode checks, HMAC-SHA256 cookies, CSRF `Origin` validation, logout endpoint, and `MUSIC_UI_ALLOW_URL_PASS=0` toggle.
- **Soundboard, TTS & Native WebRTC Screen Sharing**: Dual-track PCM overlay soundboard, entrance announcements, multi-voice TTS bridge (`edge` / optional `local` / optional `fish`), and direct browser-to-browser WebRTC mesh rooms.
- **Deployment & Tooling**: `install.sh` initializer with strong random passcode generation, `TS_SERVER_HOST` / `TS_SERVER_PORT` / `BOT_NICKNAME` container env overrides, Caddy & Nginx reverse-proxy templates, Docker Compose profiles (`ts6`, `ts3`, `bots`), non-root systemd units, and migration guide.
- **Codebase Modularity**: All active JavaScript modules split to `<= 1000` lines with automated CI syntax, line-count gate, unit tests, and Compose verification.
