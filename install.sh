#!/usr/bin/env bash
# BetterTS one-step initializer & launcher (safe: never overwrites existing .env or data files).
set -euo pipefail

MODE="init"
TS_PROFILE=""
ENABLE_BOTS=0
ENABLE_PROXY=0
ENABLE_TAILSCALE=0
TAILSCALE_SIDECAR=0

if [ "$#" -eq 0 ]; then
  MODE="init"
fi

while [ "$#" -gt 0 ]; do
  case "$1" in
    --init-only) MODE="init" ;;
    --minimal) MODE="run"; TS_PROFILE="" ;;
    --ts6) MODE="run"; TS_PROFILE="ts6" ;;
    --ts3) MODE="run"; TS_PROFILE="ts3" ;;
    --full) MODE="run"; TS_PROFILE="${TS_PROFILE:-ts6}"; ENABLE_BOTS=1 ;;
    --bots) ENABLE_BOTS=1 ;;
    --proxy) ENABLE_PROXY=1 ;;
    --tailscale) ENABLE_TAILSCALE=1 ;;
    --tailscale-sidecar) TAILSCALE_SIDECAR=1 ;;
    -h|--help)
      cat <<'EOF'
Usage: ./install.sh [options]

Options (flags can be combined, e.g. ./install.sh --ts6 --tailscale):
  --init-only          Generate .env (random strong passwords) and data/ templates only (default)
  --minimal            Start musicbot only (connect to existing TeamSpeak server)
  --ts6                Start official TeamSpeak 6 Beta server + musicbot
  --ts3                Start official TeamSpeak 3 server + musicbot
  --full               Start TS6 (or --ts3) + musicbot + aibot + speakbot
  --bots               Add aibot + speakbot (aibot stays in standby until DEEPSEEK_API_KEY is set)
  --proxy              Add Caddy reverse proxy (set BETTERTS_DOMAIN in .env for auto-HTTPS)
  --tailscale          Bind to host Tailscale IPv4 & print MagicDNS HTTPS serve command
  --tailscale-sidecar  Include optional Docker Tailscale sidecar (requires TS_AUTHKEY in .env)
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1 (try --help)" >&2
      exit 1
      ;;
  esac
  shift
done

rand_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  elif command -v python3 >/dev/null 2>&1; then
    python3 -c 'import secrets; print(secrets.token_hex(16))'
  else
    head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

mkdir -p data/musicbot data/aibot/state data/speakbot/state
if [ ! -f data/aibot/config.json ]; then cp aibot/config.example.json data/aibot/config.json; fi
if [ ! -f data/aibot/credentials.json ]; then cp aibot/credentials.example.json data/aibot/credentials.json; fi
if [ ! -f data/speakbot/config.json ]; then cp speakbot/config.example.json data/speakbot/config.json; fi

TS_IPV4=""
TS_DNS=""
if [ "$ENABLE_TAILSCALE" -eq 1 ]; then
  if command -v tailscale >/dev/null 2>&1; then
    TS_IPV4=$(tailscale ip -4 2>/dev/null | head -n 1 || true)
    TS_DNS=$(tailscale status --json 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("Self",{}).get("DNSName","") or "").rstrip("."))' 2>/dev/null || true)
  fi
  if [ -z "$TS_IPV4" ]; then
    echo "[WARN] Host tailscale CLI/IPv4 not detected. See docs/tailscale-guide.md for setup."
  fi
fi

if [ ! -f .env ]; then
  MEMBER_PASS="$(rand_secret)"
  ADMIN_PASS="$(rand_secret)"
  SPEAK_TOKEN="$(rand_secret)"
  DEFAULT_TS_HOST="127.0.0.1"
  if [ "$TS_PROFILE" = "ts6" ]; then DEFAULT_TS_HOST="ts6server"; fi
  if [ "$TS_PROFILE" = "ts3" ]; then DEFAULT_TS_HOST="ts3server"; fi
  BIND_UI="${TS_IPV4:-127.0.0.1}"
  BIND_TS="${TS_IPV4:-0.0.0.0}"
  PUBLIC_URL="https://music.example.com"
  if [ -n "$TS_DNS" ]; then PUBLIC_URL="https://${TS_DNS}"; fi
  SPEAK_URL=""
  if [ "$ENABLE_BOTS" -eq 1 ]; then SPEAK_URL="http://speakbot:3320"; fi

  cp .env.example .env
  python3 - <<PY
from pathlib import Path
p = Path(".env")
text = p.read_text(encoding="utf-8")
repls = [
    ("TS_SERVER_HOST=127.0.0.1", "TS_SERVER_HOST=${DEFAULT_TS_HOST}"),
    ("TS_BIND_ADDR=0.0.0.0", "TS_BIND_ADDR=${BIND_TS}"),
    ("MUSIC_UI_BIND_ADDR=127.0.0.1", "MUSIC_UI_BIND_ADDR=${BIND_UI}"),
    ("MUSIC_UI_PUBLIC_URL=https://music.example.com", "MUSIC_UI_PUBLIC_URL=${PUBLIC_URL}"),
    ("MUSIC_UI_PASS=CHANGE_ME_MEMBER_PASSWORD", "MUSIC_UI_PASS=${MEMBER_PASS}"),
    ("MUSIC_UI_ADMIN_PASS=CHANGE_ME_ADMIN_PASSWORD", "MUSIC_UI_ADMIN_PASS=${ADMIN_PASS}"),
    ("SPEAKBOT_URL=", "SPEAKBOT_URL=${SPEAK_URL}"),
    ("SPEAKBOT_TOKEN=", "SPEAKBOT_TOKEN=${SPEAK_TOKEN}"),
]
for old, new in repls:
    text = text.replace(old, new, 1)
p.write_text(text, encoding="utf-8")
PY
  chmod 600 .env
  echo "[OK] Generated .env with strong random passwords (mode 0600)."
  echo "     Member passcode : ${MEMBER_PASS}"
  echo "     Admin passcode  : ${ADMIN_PASS}"
  if [ -n "$TS_IPV4" ]; then echo "     Tailscale IPv4  : ${TS_IPV4}"; fi
  if [ -n "$TS_DNS" ]; then echo "     Tailscale DNS   : ${TS_DNS}"; fi
else
  echo "[OK] Existing .env preserved."
fi

# Ensure data/ state directories are writable by container node user (uid 1000) when running as root
if [ "$(id -u)" -eq 0 ]; then
  chown -R 1000:1000 data/musicbot data/aibot/state data/speakbot/state 2>/dev/null || true
fi

if [ "$MODE" = "init" ]; then
  cat <<'EOF'

Next steps:
  1. Edit .env (set TS_SERVER_HOST, or BETTERTS_DOMAIN if using --proxy, or DEEPSEEK_API_KEY if using --full).
  2. Start:
       ./install.sh --ts6                 # Official TS6 + musicbot
       ./install.sh --ts6 --tailscale     # Official TS6 + musicbot for Tailscale mesh
       ./install.sh --ts6 --proxy         # Official TS6 + musicbot + Caddy auto-HTTPS
       ./install.sh --full                # TS6 + musicbot + aibot + speakbot
  3. Open Web UI / Admin Panel:
       http://127.0.0.1:3311/  |  http://127.0.0.1:3311/admin
EOF
  exit 0
fi

command -v docker >/dev/null 2>&1 || {
  echo "Docker is not installed. On Linux run: curl -fsSL https://get.docker.com | sh" >&2
  exit 1
}

PROFILES=()
if [ -n "$TS_PROFILE" ]; then PROFILES+=(--profile "$TS_PROFILE"); fi
if [ "$ENABLE_BOTS" -eq 1 ]; then PROFILES+=(--profile bots); fi
if [ "$ENABLE_PROXY" -eq 1 ]; then PROFILES+=(--profile proxy); fi
if [ "$TAILSCALE_SIDECAR" -eq 1 ]; then PROFILES+=(--profile tailscale); fi

docker compose "${PROFILES[@]}" up -d --build

PORT=$(grep -E '^MUSIC_UI_PORT=' .env | cut -d= -f2- || echo "3311")
PORT="${PORT:-3311}"
BIND=$(grep -E '^MUSIC_UI_BIND_ADDR=' .env | cut -d= -f2- || echo "127.0.0.1")
BIND="${BIND:-127.0.0.1}"

echo ""
echo "[OK] BetterTS is starting."
echo "     Web UI      : http://${BIND}:${PORT}/"
echo "     Admin Panel : http://${BIND}:${PORT}/admin"
echo "     Logs        : docker compose logs -f musicbot"
if [ "$ENABLE_TAILSCALE" -eq 1 ]; then
  echo ""
  echo "[Tailscale] For HTTPS WebRTC screen sharing inside your Tailnet (no public ports!):"
  echo "     sudo tailscale serve --bg --https=443 http://${BIND}:${PORT}"
  if [ -n "$TS_DNS" ]; then
    echo "     Then open: https://${TS_DNS}/  and  https://${TS_DNS}/admin"
    echo "     TS Server: ${TS_DNS} (or ${TS_IPV4})"
  fi
fi
if [ "$ENABLE_PROXY" -eq 1 ]; then
  echo ""
  echo "[Caddy] Set BETTERTS_DOMAIN=your-domain.com in .env for automatic HTTPS certificates."
fi
if [ "$ENABLE_BOTS" -eq 1 ]; then
  echo ""
  echo "[Bots] speakbot (edge-tts) is active on the internal Compose network."
  echo "       aibot stays in standby until DEEPSEEK_API_KEY is set in .env or data/aibot/credentials.json."
fi
