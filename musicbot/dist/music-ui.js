// Music-only real-time Web UI & SSE backend (dual-role RBAC, CSRF Origin guard, modular REST routers).
import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { searchMulti } from "./song-search.js";
import { detectDirectInput, resolveDirectMedia, isYtId } from "./ytdlp-source.js";
import { songDetail as neteaseSongDetail } from "./netease.js";
import { searchPlaylists as searchOnlinePlaylists, loadPlaylist as loadOnlinePlaylist } from "./online-playlists.js";
import { navidrome } from "./navidrome-library.js";
import { musicSources } from "./music-sources.js";
import { resolveLyrics, searchLyricsCandidates, selectLyricsChoice } from "./lyrics-service.js";
import { favorites } from "./favorites.js";
import { radioFavorites } from "./radio-source.js";
import { getDiscoverHome, getDiscoverPlaylist } from "./discover.js";
import { listScreenRooms } from "./soundboard.js";
import { installLogCapture } from "./log-buffer.js";
import { getEffectivePublicUiUrl, getEffectiveScreegoUrl, getSiteSettings } from "./site-settings.js";
import { handleAdminRoutes } from "./ui-routes-admin.js";
import { createRtcSignalHub } from "./rtc-signal.js";
import { createWebQueryClient } from "./ts-compat.js";
import { SPEED_MIN, SPEED_MAX, PITCH_MIN, PITCH_MAX } from "./player.js";
import {
    buildAuthCookieHeader,
    clearAuthCookieHeader,
    createRateLimiter,
    isAdminRoute,
    resolvePasscodeRole,
    resolveRequestRole,
    verifyCsrfOrigin,
} from "./auth.js";
import { DSP_PRESETS, LOUDNESS_MODES } from "./audio-dsp.js";
import {
    collectFavoriteTracks,
    fetchCoverProxy,
    getClientIp,
    getUserHint,
    readBody,
    refreshTailscalePeers,
    resolveActor,
    saveUserNameForIp,
    sendJson,
    sendStaticFile,
} from "./ui-http.js";
import { handleMediaRoutes } from "./ui-routes-media.js";
import { handleHubRoutes } from "./ui-routes-hub.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_DIR = join(HERE, "ui");
const HTML_FILE = join(HERE, "music-ui.html");
const ICON_192_FILE = join(HERE, "icon-192.png");
const ICON_512_FILE = join(HERE, "icon-512.png");
const QUEUE_MAX = 500;
const UI_PORT = Number(process.env.MUSIC_UI_PORT || 3311);
const PUBLIC_PASS = process.env.MUSIC_UI_PASS || "";
const ADMIN_PASS = process.env.MUSIC_UI_ADMIN_PASS || "";
const REQUIRE_AUTH = process.env.MUSIC_UI_REQUIRE_AUTH === "1";
const ALLOW_URL_PASS = process.env.MUSIC_UI_ALLOW_URL_PASS !== "0";
const PASS_CFG = { memberPass: PUBLIC_PASS, adminPass: ADMIN_PASS };
const webQuery = process.env.TS_WEBQUERY_URL
    ? createWebQueryClient({
        baseUrl: process.env.TS_WEBQUERY_URL,
        apiKey: process.env.TS_WEBQUERY_API_KEY || "",
        virtualServerId: Number(process.env.TS_WEBQUERY_VSID || 1),
    })
    : null;

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#ff4d5a"/><stop offset="100%" stop-color="#c91d2b"/></linearGradient></defs><rect width="512" height="512" rx="116" fill="url(#g)"/><path d="M352 128v196.5c0 39.5-32 71.5-71.5 71.5S209 364 209 324.5s32-71.5 71.5-71.5c14.2 0 27.4 4.1 38.5 11.2V188l-116 28v132.5c0 39.5-32 71.5-71.5 71.5S60 388 60 348.5 92 277 131.5 277c14.2 0 27.4 4.1 38.5 11.2V162c0-14 9.6-26.2 23.2-29.5l124-30c18.8-4.5 34.8 9.7 34.8 25.5z" fill="#fff"/></svg>`;
const MANIFEST_JSON = JSON.stringify({
    id: "/", name: "BetterTS · TeamSpeak 音乐盒", short_name: "BetterTS",
    description: "TeamSpeak 多源点歌台与频道管理后台", start_url: "/", scope: "/",
    display: "standalone", launch_handler: { client_mode: "focus-existing" },
    background_color: "#ffffff", theme_color: "#ec4141",
    icons: [
        { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    ],
});
const SW_JS = `self.addEventListener("install",()=>self.skipWaiting());self.addEventListener("activate",e=>e.waitUntil(self.clients.claim()));`;

const rateLimiter = createRateLimiter();
const checkRate = (bucket, key, limit, windowMs) => rateLimiter.check(bucket, key, limit, windowMs);
const clearRate = (bucket, key) => rateLimiter.clear(bucket, key);
const isRateLimitedLogin = (ip, limit = 8, windowMs = 5 * 60_000) => rateLimiter.peekLimited("login_fail", ip, limit, windowMs);
const recordLoginFail = (ip, windowMs = 5 * 60_000) => rateLimiter.record("login_fail", ip, windowMs);
const getRole = (req, secret) => resolveRequestRole(req, secret, { ...PASS_CFG, requireAuth: REQUIRE_AUTH });
const isAuthed = (req, secret) => getRole(req, secret) !== null;

export function startMusicUI(config, ts, player) {
    installLogCapture();
    refreshTailscalePeers();
    const secret = String(config?.apiToken || "ts-music-ui-secret");
    const sseClients = new Set();
    const coverCache = new Map(); // simple bounded LRU-ish cover cache (max 80 images)

    let broadcastTimer = null;
    let rtcHub = null;
    function snapshot() {
        const site = getSiteSettings();
        return {
            connected: ts.connected,
            nickname: config.nickname,
            siteTitle: site.siteTitle,
            channelId: ts.currentChannelId || "",
            channelName: ts.currentChannelName || "",
            ...player.status(),
            favorites: favorites.list(),
            radioFavorites: radioFavorites.list(),
            screenRooms: listScreenRooms(),
            rtcRooms: rtcHub ? rtcHub.listRooms() : [],
            serverTime: Date.now(),
        };
    }

    function broadcastState() {
        if (sseClients.size === 0) return;
        if (broadcastTimer) return;
        broadcastTimer = setTimeout(() => {
            broadcastTimer = null;
            const payload = `event: state\ndata: ${JSON.stringify(snapshot())}\n\n`;
            for (const client of sseClients) {
                try { client.write(payload); } catch { sseClients.delete(client); }
            }
        }, 60);
    }

    // Hook into player mutations for instant real-time sync (<100ms)
    const origPersist = player.persistQueue.bind(player);
    player.persistQueue = () => { origPersist(); broadcastState(); };
    const origDesc = player.scheduleDescriptionUpdate.bind(player);
    player.scheduleDescriptionUpdate = (imm = false) => { origDesc(imm); broadcastState(); };
    const origCh = ts.onChannelChanged;
    ts.onChannelChanged = () => { origCh?.(); broadcastState(); };

    // Keepalive heartbeat for SSE every 20s
    const hb = setInterval(() => {
        for (const client of sseClients) {
            try { client.write(": ping\n\n"); } catch { sseClients.delete(client); }
        }
    }, 20_000);
    hb.unref?.();

    const server = createServer(async (req, res) => {
        try {
            const parsedUrl = new URL(req.url || "/", "http://127.0.0.1");
            const pathname = parsedUrl.pathname;
            const method = req.method || "GET";

            // Static PWA shell assets & one-click auto-login magic link (/?pass=... or /go?pass=...)
            if (method === "GET" && (pathname === "/" || pathname === "/index.html" || pathname === "/admin" || pathname === "/go")) {
                const passParam = ALLOW_URL_PASS ? parsedUrl.searchParams.get("pass") : null;
                const paramRole = passParam !== null ? resolvePasscodeRole(passParam, PASS_CFG) : null;
                if (paramRole) {
                    res.writeHead(302, {
                        Location: pathname === "/admin" ? "/admin" : "/",
                        "Set-Cookie": buildAuthCookieHeader(req, secret, paramRole, PASS_CFG),
                        "Cache-Control": "no-store",
                    });
                    res.end();
                    return;
                }
                if (pathname === "/go") {
                    res.writeHead(302, { Location: "/", "Cache-Control": "no-store" });
                    res.end();
                    return;
                }
                sendStaticFile(req, res, HTML_FILE, "text/html; charset=utf-8", "no-cache", true);
                return;
            }
            if (method === "GET" && pathname === "/manifest.webmanifest") {
                res.writeHead(200, { "Content-Type": "application/manifest+json; charset=utf-8", "Cache-Control": "public, max-age=3600" });
                res.end(MANIFEST_JSON);
                return;
            }
            if (method === "GET" && pathname === "/icon.svg") {
                res.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=86400" });
                res.end(ICON_SVG);
                return;
            }
            if (method === "GET" && (pathname === "/icon-192.png" || pathname === "/icon-512.png")) {
                const buf = readFileSync(pathname === "/icon-192.png" ? ICON_192_FILE : ICON_512_FILE);
                res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "public, max-age=86400" });
                res.end(buf);
                return;
            }
            // Static modular UI assets (/ui/*.js, /ui/*.css)
            if (method === "GET" && pathname.startsWith("/ui/")) {
                const fname = pathname.slice(4);
                if (!/^[a-zA-Z0-9._-]+\.(?:js|css)$/.test(fname)) {
                    res.writeHead(404);
                    res.end();
                    return;
                }
                const fp = join(UI_DIR, fname);
                if (!existsSync(fp)) {
                    res.writeHead(404);
                    res.end();
                    return;
                }
                const ctype = fname.endsWith(".css") ? "text/css; charset=utf-8" : "application/javascript; charset=utf-8";
                sendStaticFile(req, res, fp, ctype, "no-cache", true);
                return;
            }
            if (method === "GET" && pathname === "/sw.js") {
                res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8", "Cache-Control": "no-cache" });
                res.end(SW_JS);
                return;
            }

            // Auth status & login (dual-role: member / admin)
            if (method === "GET" && pathname === "/api/auth") {
                const publicProxy = req.headers["x-public-proxy"] === "1";
                const role = getRole(req, secret);
                return sendJson(res, 200, {
                    ok: true,
                    authed: role !== null,
                    role,
                    requireAuth: REQUIRE_AUTH,
                    hasAdminPass: Boolean(ADMIN_PASS),
                    publicProxy,
                    siteTitle: getSiteSettings().siteTitle,
                    publicUiUrl: getEffectivePublicUiUrl(),
                    screegoUrl: getEffectiveScreegoUrl(),
                    serverGeneration: ts.serverGeneration || "unknown",
                    userHint: getUserHint(req),
                });
            }
            if (method === "POST" && pathname === "/api/auth/logout") {
                return sendJson(res, 200, { ok: true }, { "Set-Cookie": clearAuthCookieHeader(req) });
            }
            if (method === "POST" && pathname === "/api/auth/login") {
                const ip = getClientIp(req) || "unknown";
                const guard = isRateLimitedLogin(ip);
                if (guard.limited) {
                    return sendJson(res, 429, { ok: false, error: `尝试次数过多，请 ${guard.retryAfterSec} 秒后再试` });
                }
                const b = await readBody(req);
                const role = resolvePasscodeRole(b?.pass ?? "", PASS_CFG);
                if (!role) {
                    recordLoginFail(ip);
                    return sendJson(res, 401, { ok: false, error: "口令不对" });
                }
                clearRate("login_fail", ip);
                const nick = String(b?.nickname || "").trim().slice(0, 20);
                if (nick) saveUserNameForIp(ip, nick);
                return sendJson(res, 200, { ok: true, role, nickname: nick }, {
                    "Set-Cookie": buildAuthCookieHeader(req, secret, role, PASS_CFG),
                });
            }

            // Require auth for all music APIs & SSE
            const reqRole = getRole(req, secret);
            if (!reqRole) {
                return sendJson(res, 401, { ok: false, error: "请先输入房间口令" });
            }
            if (method === "POST" && !verifyCsrfOrigin(req)) {
                return sendJson(res, 403, { ok: false, error: "跨站请求已被拦截（Origin 不匹配）" });
            }
            if (isAdminRoute(method, pathname) && reqRole !== "admin") {
                return sendJson(res, 403, { ok: false, error: "该操作需要管理员口令（MUSIC_UI_ADMIN_PASS）" });
            }
            if (method === "GET" && pathname === "/api/webquery/health") {
                if (!webQuery) return sendJson(res, 200, { ok: true, data: { configured: false } });
                const info = await webQuery.serverInfo();
                const row = Array.isArray(info) ? info[0] : info;
                return sendJson(res, 200, {
                    ok: true,
                    data: {
                        configured: true,
                        name: row?.virtualserver_name || "",
                        version: row?.virtualserver_version || "",
                        clientsOnline: Number(row?.virtualserver_clientsonline || 0),
                    },
                });
            }

            if (method === "GET" && pathname === "/api/capabilities") {
                return sendJson(res, 200, {
                    ok: true,
                    data: {
                        role: reqRole,
                        requireAuth: REQUIRE_AUTH,
                        serverGeneration: ts.serverGeneration || "unknown",
                        serverVersion: ts.serverVersion || "",
                        webQueryConfigured: Boolean(process.env.TS_WEBQUERY_URL),
                        loudnessModes: LOUDNESS_MODES,
                        dspPresets: DSP_PRESETS.map(({ id, label, desc }) => ({ id, label, desc })),
                    },
                });
            }

            // Real-time SSE stream
            if (method === "GET" && pathname === "/events") {
                res.writeHead(200, {
                    "Content-Type": "text/event-stream; charset=utf-8",
                    "Cache-Control": "no-cache, no-transform",
                    Connection: "keep-alive",
                    "X-Accel-Buffering": "no",
                });
                res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
                sseClients.add(res);
                req.on("close", () => sseClients.delete(res));
                return;
            }

            // Cover proxy (avoids Bilibili Referer 403 & YouTube proxy issues in viewers' browsers)
            if (method === "GET" && pathname === "/api/cover") {
                const rawUrl = parsedUrl.searchParams.get("url") || "";
                const idParam = parsedUrl.searchParams.get("id") || "";
                const cacheKey = rawUrl || `id:${idParam}`;
                if (coverCache.has(cacheKey)) {
                    const hit = coverCache.get(cacheKey);
                    res.writeHead(200, { "Content-Type": hit.type, "Cache-Control": "public, max-age=3600" });
                    res.end(hit.buf);
                    return;
                }
                let result = null;
                if (rawUrl) {
                    result = await fetchCoverProxy(rawUrl).catch(() => null);
                } else if (idParam) {
                    const id = /^\d+$/.test(idParam) ? Number(idParam) : idParam;
                    const buf = await musicSources.cover({ id }).catch(() => null);
                    if (buf) result = { buf, type: "image/jpeg" };
                }
                if (!result) {
                    res.writeHead(404);
                    res.end();
                    return;
                }
                if (coverCache.size >= 80) coverCache.delete(coverCache.keys().next().value);
                coverCache.set(cacheKey, result);
                res.writeHead(200, { "Content-Type": result.type, "Cache-Control": "public, max-age=3600" });
                res.end(result.buf);
                return;
            }

            if (method === "GET" && pathname === "/api/status") {
                return sendJson(res, 200, { ok: true, data: snapshot() }, {}, req);
            }
            if (method === "GET" && pathname === "/api/channels") {
                const channels = await ts.getChannels();
                return sendJson(res, 200, { ok: true, data: { channels } });
            }
            if (method === "POST" && pathname === "/api/channel/move") {
                const b = await readBody(req);
                const moved = await ts.moveToChannel(b.channelId, b.password || "");
                broadcastState();
                return sendJson(res, 200, { ok: true, data: moved, message: `已切换并记住频道「${moved.channelName || moved.channelId}」` });
            }

            if (method === "GET" && pathname === "/api/me") {
                return sendJson(res, 200, { ok: true, data: getUserHint(req) });
            }
            if (method === "POST" && pathname === "/api/me") {
                const b = await readBody(req);
                const nick = String(b?.nickname || "").trim().slice(0, 20);
                if (!nick) return sendJson(res, 400, { ok: false, error: "请输入有效昵称" });
                saveUserNameForIp(getClientIp(req), nick);
                return sendJson(res, 200, { ok: true, data: { nickname: nick }, message: `已标注你的身份：${nick}` });
            }

            if (method === "GET" && pathname === "/api/lyrics") {
                const rawId = parsedUrl.searchParams.get("id") || "";
                const force = parsedUrl.searchParams.get("force") === "1";
                const cur = player.status().current;
                let track = null;
                if (cur && (!rawId || String(cur.id) === String(rawId))) {
                    track = { ...cur };
                } else {
                    track = {
                        id: /^\d+$/.test(rawId) ? Number(rawId) : rawId,
                        name: parsedUrl.searchParams.get("name") || "",
                        artist: parsedUrl.searchParams.get("artist") || "",
                        durationMs: Number(parsedUrl.searchParams.get("durationMs") || 0),
                        liveTitle: parsedUrl.searchParams.get("liveTitle") || "",
                        isLive: parsedUrl.searchParams.get("isLive") === "1",
                    };
                }
                const liveOverride = parsedUrl.searchParams.get("liveTitle");
                if (liveOverride) track.liveTitle = liveOverride;
                const data = await resolveLyrics(track, { force }).catch(() => ({ lrc: "", tlyric: "", romalrc: "", yrc: "", plain: "", source: "", hasSync: false, hasTranslation: false, hasWordSync: false }));
                return sendJson(res, 200, { ok: true, data });
            }
            if (method === "GET" && pathname === "/api/lyrics/search") {
                const q = (parsedUrl.searchParams.get("q") || "").trim();
                const items = await searchLyricsCandidates(q);
                return sendJson(res, 200, { ok: true, data: { items } });
            }
            if (method === "POST" && pathname === "/api/lyrics/select") {
                const b = await readBody(req);
                const targetTrack = b.track || player.status().current;
                const data = await selectLyricsChoice(targetTrack, { provider: b.provider, id: b.id });
                return sendJson(res, 200, { ok: true, data, message: `已切换歌词源：${data.source}` });
            }

            if (method === "GET" && pathname === "/api/sources/alternatives") {
                const q = (parsedUrl.searchParams.get("q") || "").trim();
                const cur = player.status().current;
                const track = q ? { name: q, artist: "" } : cur;
                if (!track) return sendJson(res, 400, { ok: false, error: "当前没有播放歌曲" });
                const data = await musicSources.searchAlternatives(track);
                return sendJson(res, 200, { ok: true, data: { ...data, currentId: cur?.id ?? null } });
            }
            if (method === "POST" && pathname === "/api/sources/switch") {
                const b = await readBody(req);
                const actor = resolveActor(req, b);
                const switched = await player.switchCurrentSource(b.track, { keepPosition: b.keepPosition !== false });
                player.recordAction(actor, `切换了音源「${switched.name}」`);
                broadcastState();
                return sendJson(res, 200, { ok: true, data: switched, message: `已切换音源至「${switched.name}」` });
            }
            if (method === "POST" && pathname === "/api/quality") {
                const b = await readBody(req);
                const actor = resolveActor(req, b);
                const data = await player.setQualityPref(b.value);
                player.recordAction(actor, `调整音质策略：${data.effectiveQuality.label}`);
                broadcastState();
                return sendJson(res, 200, { ok: true, data, message: data.effectiveQuality.reason || `音质已设为 ${data.qualityPref}` });
            }
            if (method === "POST" && pathname === "/api/queue/fair") {
                const b = await readBody(req);
                const enabled = player.setFairQueue(Boolean(b.enabled));
                broadcastState();
                return sendJson(res, 200, { ok: true, data: { fairQueue: enabled }, message: enabled ? "已开启多人公平轮排" : "已切回顺序排队" });
            }
            if (method === "POST" && pathname === "/api/queue/reorder") {
                const b = await readBody(req);
                const item = player.reorderQueue(b.from, b.to);
                if (!item) return sendJson(res, 400, { ok: false, error: "排序参数无效" });
                broadcastState();
                return sendJson(res, 200, { ok: true, message: `已移动「${item.name}」` });
            }
            if (method === "POST" && pathname === "/api/autoradio") {
                const b = await readBody(req);
                const enabled = player.setAutoRadio(Boolean(b.enabled));
                broadcastState();
                return sendJson(res, 200, { ok: true, data: { autoRadio: enabled }, message: enabled ? "已开启相似曲目自动续播" : "已关闭自动续播" });
            }

            if (method === "GET" && pathname === "/api/discover") {
                const refresh = parsedUrl.searchParams.get("refresh") === "1";
                const data = await getDiscoverHome({
                    forceRefresh: refresh,
                    history: player.recentHistory || [],
                    favTracks: collectFavoriteTracks(),
                });
                return sendJson(res, 200, { ok: true, data }, {}, req);
            }
            if (method === "GET" && pathname === "/api/discover/playlist") {
                const id = parsedUrl.searchParams.get("id") || "";
                const data = await getDiscoverPlaylist(id);
                return sendJson(res, 200, { ok: true, data }, {}, req);
            }
            if (method === "GET" && pathname === "/api/history") {
                return sendJson(res, 200, { ok: true, data: { items: player.recentHistory || [] } }, {}, req);
            }
            if (method === "POST" && pathname === "/api/history/clear") {
                const rl = checkRate("hist_clear", getClientIp(req) || "unknown", 1, 5000);
                if (!rl.ok) return sendJson(res, 429, { ok: false, error: `操作过快，请 ${rl.retryAfterSec} 秒后再试` });
                const n = player.clearHistory();
                broadcastState();
                return sendJson(res, 200, { ok: true, message: `已清空 ${n} 条播放历史` });
            }

            if (method === "GET" && pathname === "/api/search") {
                const q = (parsedUrl.searchParams.get("q") || "").trim();
                const source = parsedUrl.searchParams.get("source") || "auto";
                const page = Math.max(1, Number(parsedUrl.searchParams.get("page") || 1));
                const limit = Math.min(30, Math.max(8, Number(parsedUrl.searchParams.get("limit") || 20)));
                if (!q && source !== "local") return sendJson(res, 200, { ok: true, data: { tracks: [], hasMore: false } });

                // Direct URL/BV preview right in the search box!
                const direct = detectDirectInput(q);
                if (direct && source !== "playlist") {
                    if (direct.kind === "netease-song") {
                        const track = await neteaseSongDetail(direct.songId);
                        return sendJson(res, 200, { ok: true, data: { tracks: [track], hasMore: false, directKind: "netease-song" } });
                    }
                    const resolved = await resolveDirectMedia(direct);
                    return sendJson(res, 200, {
                        ok: true,
                        data: {
                            tracks: resolved?.tracks || [],
                            hasMore: false,
                            playlistName: resolved?.playlistName || null,
                            directKind: direct.kind,
                        },
                    });
                }

                if (source === "playlist") {
                    const plRes = await searchOnlinePlaylists(q, page, 12, "all");
                    return sendJson(res, 200, { ok: true, data: { playlists: plRes.playlists || [], hasMore: Boolean(plRes.hasMore) } });
                }
                if (source === "local") {
                    const localRes = await navidrome.searchSongs(q, page, limit);
                    return sendJson(res, 200, { ok: true, data: localRes });
                }
                const resSearch = await searchMulti(q, { page, limit, source });
                return sendJson(res, 200, { ok: true, data: resSearch }, {}, req);
            }

            // ---- Playback & Queue Actions ----
            if (method === "POST" && pathname === "/api/play") {
                const b = await readBody(req);
                const mode = b.mode || "queue"; // "now" | "next" | "queue"
                const requester = resolveActor(req, b);
                let tracks = [];
                if (Array.isArray(b.tracks) && b.tracks.length) {
                    tracks = b.tracks.map((t) => ({ ...t, requestedBy: requester || t.requestedBy || "" }));
                } else if (b.track && b.track.id !== undefined) {
                    tracks = [{ ...b.track, requestedBy: requester }];
                } else if (typeof b.input === "string" && b.input.trim()) {
                    const direct = detectDirectInput(b.input.trim());
                    if (direct) {
                        if (direct.kind === "netease-song") {
                            tracks = [{ ...(await neteaseSongDetail(direct.songId)), requestedBy: requester }];
                        } else {
                            const r = await resolveDirectMedia(direct);
                            tracks = (r?.tracks || []).map((t) => ({ ...t, requestedBy: requester }));
                        }
                    }
                }
                if (!tracks.length) return sendJson(res, 400, { ok: false, error: "缺少歌曲信息" });

                if (tracks.length > 1) {
                    const r = player.enqueueManyIfFits(tracks, QUEUE_MAX);
                    if (!r.accepted) return sendJson(res, 409, { ok: false, error: "队列已满" });
                    if (r.startPromise) void r.startPromise.catch(() => {});
                    broadcastState();
                    return sendJson(res, 200, { ok: true, message: `已加入 ${r.addedCount} 首歌曲` });
                }

                const track = tracks[0];
                if (mode === "now") {
                    player.queue.unshift(track);
                    player.persistQueue();
                    player.recordAction(requester, `切播了《${track.name}》`);
                    void player.skip().catch(() => {});
                    broadcastState();
                    return sendJson(res, 200, { ok: true, message: `正在切换「${track.name}」` });
                }
                if (mode === "next") {
                    const wasIdle = !player.status().playing && !player.switchPending;
                    player.recordAction(requester, `插播了《${track.name}》`);
                    void player.insertNext(track).catch(() => {});
                    broadcastState();
                    return sendJson(res, 200, { ok: true, message: wasIdle ? `正在播放「${track.name}」` : `已插队「${track.name}」` });
                }
                const wasIdle = !player.status().playing && !player.switchPending;
                player.recordAction(requester, `点了《${track.name}》`);
                void player.enqueue(track).catch(() => {});
                broadcastState();
                return sendJson(res, 200, { ok: true, message: wasIdle ? `正在播放「${track.name}」` : `已加入队列「${track.name}」` });
            }

            if (method === "POST" && pathname === "/api/skip") {
                const actor = resolveActor(req);
                player.recordAction(actor, "切到了下一首");
                void player.skip().catch(() => {});
                broadcastState();
                return sendJson(res, 200, { ok: true });
            }
            if (method === "POST" && pathname === "/api/prev") {
                const actor = resolveActor(req);
                player.recordAction(actor, "回到了上一首");
                void player.previous().catch(() => {});
                broadcastState();
                return sendJson(res, 200, { ok: true });
            }
            if (method === "POST" && pathname === "/api/pause") {
                player.pause();
                broadcastState();
                return sendJson(res, 200, { ok: true });
            }
            if (method === "POST" && pathname === "/api/resume") {
                player.resume();
                broadcastState();
                return sendJson(res, 200, { ok: true });
            }
            if (method === "POST" && pathname === "/api/seek") {
                const b = await readBody(req);
                const ms = Number(b.positionMs);
                if (!Number.isFinite(ms) || ms < 0) return sendJson(res, 400, { ok: false, error: "无效进度" });
                await player.seek(ms);
                broadcastState();
                return sendJson(res, 200, { ok: true });
            }
            if (method === "POST" && pathname === "/api/jump") {
                const b = await readBody(req);
                const idx = Number(b.index);
                void player.jumpTo(idx).catch(() => {});
                broadcastState();
                return sendJson(res, 200, { ok: true });
            }
            if (method === "POST" && pathname === "/api/move") {
                const b = await readBody(req);
                const moved = player.moveToTop(Number(b.index));
                if (!moved) return sendJson(res, 404, { ok: false, error: "歌曲不存在" });
                broadcastState();
                return sendJson(res, 200, { ok: true, message: `已置顶「${moved.name}」` });
            }
            if (method === "POST" && pathname === "/api/remove") {
                const b = await readBody(req);
                const rm = player.remove(Number(b.index), b.id);
                if (!rm) return sendJson(res, 404, { ok: false, error: "歌曲不在队列中" });
                broadcastState();
                return sendJson(res, 200, { ok: true, message: `已移除「${rm.name}」` });
            }
            if (method === "POST" && pathname === "/api/clear") {
                const rl = checkRate("queue_clear", getClientIp(req) || "unknown", 1, 5000);
                if (!rl.ok) return sendJson(res, 429, { ok: false, error: `操作过快，请 ${rl.retryAfterSec} 秒后再试` });
                const actor = resolveActor(req);
                const n = player.clearQueue();
                player.recordAction(actor, `清空了队列 (${n}首)`);
                broadcastState();
                return sendJson(res, 200, { ok: true, message: `已清空 ${n} 首` });
            }
            if (method === "POST" && pathname === "/api/shuffle") {
                player.shuffle();
                broadcastState();
                return sendJson(res, 200, { ok: true, message: "已打乱队列" });
            }
            if (method === "POST" && pathname === "/api/loop") {
                const b = await readBody(req);
                const mode = player.setLoopMode(String(b.mode || "off"));
                broadcastState();
                return sendJson(res, 200, { ok: true, data: { loopMode: mode } });
            }
            if (method === "POST" && pathname === "/api/volume") {
                const b = await readBody(req);
                const vol = player.setVolume(b.value);
                broadcastState();
                return sendJson(res, 200, { ok: true, data: { volume: vol } });
            }
            if (method === "POST" && pathname === "/api/speed") {
                const b = await readBody(req);
                const spd = Number(b.value);
                if (!Number.isFinite(spd) || spd < SPEED_MIN || spd > SPEED_MAX) {
                    return sendJson(res, 400, { ok: false, error: "倍速超出范围" });
                }
                await player.setSpeed(spd);
                broadcastState();
                return sendJson(res, 200, { ok: true });
            }
            if (method === "POST" && pathname === "/api/pitch") {
                const b = await readBody(req);
                if (b.followSpeed) await player.setPitchMode(true);
                else {
                    const semi = Number(b.value);
                    if (!Number.isFinite(semi) || semi < PITCH_MIN || semi > PITCH_MAX) {
                        return sendJson(res, 400, { ok: false, error: "半音超出范围" });
                    }
                    await player.setPitchMode(false, semi);
                }
                broadcastState();
                return sendJson(res, 200, { ok: true });
            }
            if (method === "POST" && pathname === "/api/norm") {
                const b = await readBody(req);
                await player.setLoudnessNorm(Boolean(b.enabled));
                broadcastState();
                return sendJson(res, 200, { ok: true, data: { loudnessMode: player.loudnessMode } });
            }
            if (method === "POST" && pathname === "/api/loudness") {
                const b = await readBody(req);
                const mode = await player.setLoudnessMode(b.mode);
                broadcastState();
                return sendJson(res, 200, { ok: true, data: { loudnessMode: mode } });
            }
            if (method === "POST" && pathname === "/api/dsp") {
                const b = await readBody(req);
                const preset = await player.setDspPreset(b.preset);
                broadcastState();
                return sendJson(res, 200, { ok: true, data: { dspPreset: preset } });
            }
            if (method === "POST" && pathname === "/api/ducking") {
                const b = await readBody(req);
                const data = player.setDucking({ enabled: b.enabled, level: b.level });
                broadcastState();
                return sendJson(res, 200, { ok: true, data });
            }
            if (method === "POST" && pathname === "/api/idle-pause") {
                const b = await readBody(req);
                const minutes = player.setIdlePauseMinutes(b.minutes);
                broadcastState();
                return sendJson(res, 200, { ok: true, data: { idlePauseMinutes: minutes } });
            }
            if (method === "POST" && pathname === "/api/playlist/import") {
                const b = await readBody(req);
                const requester = resolveActor(req, b);
                const shuffle = Boolean(b.shuffle);
                const input = String(b.input || b.id || "").trim();
                const source = String(b.source || "wy");
                if (!input) return sendJson(res, 400, { ok: false, error: "请输入歌单链接或ID" });

                let details;
                const ytPl = detectDirectInput(input);
                if (ytPl && ytPl.kind === "youtube-playlist") {
                    const r = await resolveDirectMedia(ytPl);
                    details = { name: r.playlistName || "YouTube歌单", tracks: r.tracks || [] };
                } else {
                    details = await loadOnlinePlaylist(input, source);
                }
                let tracks = (details.tracks || []).map((t) => ({ ...t, requestedBy: requester }));
                if (shuffle) {
                    for (let i = tracks.length - 1; i > 0; i--) {
                        const j = Math.floor(Math.random() * (i + 1));
                        [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
                    }
                }
                const committed = player.enqueueManyIfFits(tracks, QUEUE_MAX);
                if (!committed.accepted) return sendJson(res, 409, { ok: false, error: "队列已满" });
                if (committed.startPromise) void committed.startPromise.catch(() => {});
                broadcastState();
                return sendJson(res, 200, {
                    ok: true,
                    message: `已导入「${details.name}」共 ${committed.addedCount} 首${shuffle ? "（乱序）" : ""}`,
                });
            }

            if (await handleMediaRoutes({ req, res, method, pathname, parsedUrl, player, broadcastState })) return;
            if (await handleHubRoutes({ req, res, method, pathname, parsedUrl, ts, player, broadcastState, checkRate, rtcHub, uiPort: UI_PORT })) return;
            if (await handleAdminRoutes({
                req, res, method, pathname, parsedUrl, config, ts, player, webQuery, coverCache,
                authInfo: {
                    requireAuth: REQUIRE_AUTH,
                    hasMemberPass: Boolean(PUBLIC_PASS),
                    hasAdminPass: Boolean(ADMIN_PASS),
                    allowUrlPass: ALLOW_URL_PASS,
                },
                broadcastState, checkRate,
            })) return;

            return sendJson(res, 404, { ok: false, error: "Not Found" });
        } catch (err) {
            return sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : "请求失败" });
        }
    });

    // Match Nginx upstream keepalive_timeout (60s) with headroom to eliminate per-request 85ms TCP handshakes & 502 races.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;

    // Native WebRTC mesh signaling hub (zero media bytes touch Node when IPv6 / LAN direct!).
    rtcHub = createRtcSignalHub({
        isAllowed: (req) => isAuthed(req, secret),
        onRoomsChange: () => broadcastState(),
    });
    rtcHub.attach(server);

    // Bind to Tailscale / LAN IP via MUSIC_UI_HOST (defaults to loopback for safety).
    const bindHost = process.env.MUSIC_UI_HOST || "127.0.0.1";
    server.listen(UI_PORT, bindHost, () => {
        console.log(`点歌小窗 UI: http://${bindHost}:${UI_PORT}`);
    });

    // Optional portless shortcut: http://<bindHost> -> 302 http://<bindHost>:3311/ (works around TS6 URL auto-linker breaking on `:port`!)
    if (process.env.MUSIC_UI_ENABLE_PORT80 !== "0") {
        const redir = createServer((req, res) => {
            const target = `http://${bindHost}:${UI_PORT}${req.url || "/"}`;
            res.writeHead(302, { Location: target, "Cache-Control": "no-store" });
            res.end();
        });
        redir.on("error", (err) => {
            console.warn(`Tailscale :80 跳转监听跳过: ${err.message}`);
        });
        redir.listen(80, bindHost, () => {
            console.log(`Tailscale 免端口入口: http://${bindHost} -> :${UI_PORT}`);
        });
    }
    return server;
}