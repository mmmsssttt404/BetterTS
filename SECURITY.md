# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities (authentication bypass, CSRF, command injection, path traversal, or exposed credentials).

Instead, use **GitHub Private Vulnerability Reporting** (`Security` tab → `Report a vulnerability`) on the repository, including reproduction steps and affected commit/version.

## Production Security Checklist

1. Set strong, distinct random values for `MUSIC_UI_PASS` and `MUSIC_UI_ADMIN_PASS` (generated automatically by `./install.sh`).
2. Keep `MUSIC_UI_REQUIRE_AUTH=1` and `MUSIC_UI_ALLOW_URL_PASS=0` when exposed through a reverse proxy.
3. Keep `MUSIC_UI_BIND_ADDR=127.0.0.1` and put HTTPS termination (Caddy or Nginx) in front, always forwarding `X-Public-Proxy: 1`.
4. Bind TeamSpeak Query ports (`10022`, `10080`) strictly to `127.0.0.1` and disable plaintext raw Query (`10011`).
5. Never commit `.env`, `data/`, `credentials.json`, API keys, cookies, or personal media files.
