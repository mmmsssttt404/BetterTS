// Admin Console REST API (strictly admin-only via isAdminRoute() in auth.js).
import { readdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dataDir, saveConfig } from "./config.js";
import { favorites } from "./favorites.js";
import { getRecentLogs } from "./log-buffer.js";
import { DSP_PRESETS, LOUDNESS_MODES } from "./audio-dsp.js";
import {
    getEffectiveLocalTtsEndpoint,
    getEffectivePublicUiUrl,
    getEffectiveScreegoUrl,
    getEffectiveShortUiUrl,
    getSiteSettings,
    isBotNicknameByConfig,
    updateSiteSettings,
} from "./site-settings.js";
import {
    clearEntranceCooldowns,
    getEntrances,
    isSpeakbotEnabled,
    listClips,
    listMembers,
} from "./soundboard.js";
import { readBody, sendJson, getClientIp } from "./ui-http.js";

function clearLyricsCacheFiles() {
    const dir = join(dataDir, "lyrics-cache");
    if (!existsSync(dir)) return 0;
    let removed = 0;
    for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        try {
            rmSync(join(dir, file), { force: true });
            removed++;
        } catch {}
    }
    return removed;
}

export async function handleAdminRoutes({
    req,
    res,
    method,
    pathname,
    parsedUrl,
    config,
    ts,
    player,
    webQuery,
    coverCache,
    authInfo,
    broadcastState,
    checkRate,
}) {
    if (!pathname.startsWith("/api/admin/")) return false;

    if (method === "GET" && pathname === "/api/admin/overview") {
        const mem = process.memoryUsage();
        let wq = { configured: Boolean(webQuery), reachable: false };
        if (webQuery) {
            try {
                const info = await webQuery.serverInfo();
                const row = Array.isArray(info) ? info[0] : info;
                wq = {
                    configured: true,
                    reachable: true,
                    name: row?.virtualserver_name || "",
                    version: row?.virtualserver_version || "",
                    clientsOnline: Number(row?.virtualserver_clientsonline || 0),
                };
            } catch (err) {
                wq = { configured: true, reachable: false, error: err.message };
            }
        }
        const status = player.status();
        const ent = getEntrances();
        const site = getSiteSettings();
        sendJson(res, 200, {
            ok: true,
            data: {
                runtime: {
                    nodeVersion: process.version,
                    platform: process.platform,
                    uptimeSec: Math.floor(process.uptime()),
                    rssMb: Math.round(mem.rss / 1048576),
                    heapUsedMb: Math.round(mem.heapUsed / 1048576),
                    siteTitle: site.siteTitle,
                },
                teamspeak: {
                    connected: Boolean(ts.connected),
                    nickname: config.nickname,
                    channelId: ts.currentChannelId || "",
                    channelName: ts.currentChannelName || "",
                    serverGeneration: ts.serverGeneration || "unknown",
                    serverVersion: ts.serverVersion || "",
                    humanListeners: status.humanListeners || 0,
                    onlineClients: ts.clients ? ts.clients.size : 0,
                    webQuery: wq,
                },
                security: {
                    requireAuth: Boolean(authInfo.requireAuth),
                    hasMemberPass: Boolean(authInfo.hasMemberPass),
                    hasAdminPass: Boolean(authInfo.hasAdminPass),
                    allowUrlPass: Boolean(authInfo.allowUrlPass),
                    publicProxy: req.headers["x-public-proxy"] === "1",
                },
                integrations: {
                    speakbotConfigured: isSpeakbotEnabled(),
                    localTtsConfigured: Boolean(getEffectiveLocalTtsEndpoint()),
                    musicdlConfigured: Boolean(process.env.MUSICDL_URL),
                    navidromeConfigured: Boolean(process.env.NAVIDROME_MUSIC_ROOT),
                    ytProxyConfigured: Boolean(process.env.YT_PROXY),
                    screegoConfigured: Boolean(getEffectiveScreegoUrl()),
                    webQueryConfigured: Boolean(webQuery),
                },
                counts: {
                    queue: status.queue?.length || 0,
                    history: status.historyCount || 0,
                    favorites: favorites.list().length,
                    sfxClips: listClips().length,
                    members: listMembers().length,
                    entranceRules: Object.keys(ent.rules || {}).length,
                    coverCache: coverCache ? coverCache.size : 0,
                },
                audio: {
                    volume: status.volume,
                    sfxVolume: status.sfxVolume,
                    loudnessMode: status.loudnessMode,
                    dspPreset: status.dspPreset,
                    duckingEnabled: status.duckingEnabled,
                    duckLevel: status.duckLevel,
                    idlePauseMinutes: status.idlePauseMinutes,
                    fairQueue: status.fairQueue,
                    autoRadio: status.autoRadio,
                    qualityPref: status.qualityPref,
                    loudnessModes: LOUDNESS_MODES,
                    dspPresets: DSP_PRESETS.map(({ id, label, desc }) => ({ id, label, desc })),
                },
            },
        });
        return true;
    }

    if (method === "GET" && pathname === "/api/admin/settings") {
        sendJson(res, 200, {
            ok: true,
            data: {
                settings: getSiteSettings({ fresh: true }),
                effective: {
                    publicUiUrl: getEffectivePublicUiUrl(),
                    shortUiUrl: getEffectiveShortUiUrl(),
                    screegoUrl: getEffectiveScreegoUrl(),
                    localTtsEndpoint: getEffectiveLocalTtsEndpoint(),
                    botNickname: config.nickname || "",
                },
            },
        });
        return true;
    }

    if (method === "POST" && pathname === "/api/admin/settings") {
        const b = await readBody(req, 256 * 1024);
        const settings = updateSiteSettings(b);
        if (b.botNickname !== undefined) {
            const nick = String(b.botNickname || "").trim().slice(0, 30);
            if (nick && nick !== config.nickname) {
                config.nickname = nick;
                saveConfig(config);
            }
        }
        broadcastState();
        sendJson(res, 200, {
            ok: true,
            data: { settings },
            message: "站点与预设配置已保存（机器人昵称变更将在下次重连生效）",
        });
        return true;
    }

    if (method === "POST" && pathname === "/api/admin/audio-defaults") {
        const b = await readBody(req);
        if (b.volume !== undefined) player.setVolume(b.volume);
        if (b.sfxVolume !== undefined) player.setSfxVolume(b.sfxVolume);
        if (b.loudnessMode !== undefined) await player.setLoudnessMode(b.loudnessMode);
        if (b.dspPreset !== undefined) await player.setDspPreset(b.dspPreset);
        if (b.duckingEnabled !== undefined || b.duckLevel !== undefined) {
            player.setDucking({ enabled: b.duckingEnabled, level: b.duckLevel });
        }
        if (b.idlePauseMinutes !== undefined) player.setIdlePauseMinutes(b.idlePauseMinutes);
        if (b.fairQueue !== undefined) player.setFairQueue(Boolean(b.fairQueue));
        if (b.autoRadio !== undefined) player.setAutoRadio(Boolean(b.autoRadio));
        if (b.qualityPref !== undefined) await player.setQualityPref(String(b.qualityPref));
        broadcastState();
        sendJson(res, 200, {
            ok: true,
            data: {
                volume: player.status().volume,
                sfxVolume: player.sfxVolume,
                loudnessMode: player.loudnessMode,
                dspPreset: player.dspPreset,
                duckingEnabled: player.duckingEnabled,
                duckLevel: player.duckLevel,
                idlePauseMinutes: player.idlePauseMinutes,
                fairQueue: player.fairQueue,
                autoRadio: player.autoRadio,
            },
            message: "默认音频策略已应用并持久化",
        });
        return true;
    }

    if (method === "GET" && pathname === "/api/admin/ts/clients") {
        const channels = await ts.getChannels().catch(() => []);
        const chMap = new Map(channels.map((c) => [String(c.id), c.name]));
        const clients = [];
        if (ts.clients?.values) {
            for (const c of ts.clients.values()) {
                if (!c) continue;
                clients.push({
                    id: c.id,
                    uid: c.uid || "",
                    nickname: c.nickname || "",
                    channelId: String(c.channelId || ""),
                    channelName: chMap.get(String(c.channelId || "")) || "",
                    type: Number(c.type || 0),
                    isBot: isBotNicknameByConfig(c.nickname),
                });
            }
        }
        sendJson(res, 200, {
            ok: true,
            data: {
                connected: Boolean(ts.connected),
                currentChannelId: ts.currentChannelId || "",
                currentChannelName: ts.currentChannelName || "",
                channels,
                clients: clients.sort((a, b) => Number(a.isBot) - Number(b.isBot) || a.nickname.localeCompare(b.nickname)),
                seenMembers: listMembers(),
            },
        });
        return true;
    }

    if (method === "POST" && pathname === "/api/admin/ts/broadcast") {
        const rl = checkRate("admin_broadcast", getClientIp(req) || "unknown", 3, 30_000);
        if (!rl.ok) {
            sendJson(res, 429, { ok: false, error: `发送过快，请 ${rl.retryAfterSec} 秒后再试` });
            return true;
        }
        const b = await readBody(req);
        const text = String(b.text || "").trim().slice(0, 600);
        if (!text) {
            sendJson(res, 400, { ok: false, error: "公告内容不能为空" });
            return true;
        }
        if (!ts.connected) {
            sendJson(res, 503, { ok: false, error: "TeamSpeak 暂未连接" });
            return true;
        }
        await ts.reply({ targetMode: 2, invokerID: 0 }, `[b]📢 频道公告[/b]\n${text}`);
        sendJson(res, 200, { ok: true, message: `已发送公告到「${ts.currentChannelName || "当前频道"}」` });
        return true;
    }

    if (method === "POST" && pathname === "/api/admin/ts/move") {
        const b = await readBody(req);
        const moved = await ts.moveToChannel(b.channelId, b.password || "");
        broadcastState();
        sendJson(res, 200, { ok: true, data: moved, message: `已切换到频道「${moved.channelName || moved.channelId}」` });
        return true;
    }

    if (method === "GET" && pathname === "/api/admin/logs") {
        const limit = Number(parsedUrl.searchParams.get("limit") || 120);
        const level = parsedUrl.searchParams.get("level") || "all";
        sendJson(res, 200, { ok: true, data: { items: getRecentLogs({ limit, level }) } });
        return true;
    }

    if (method === "POST" && pathname === "/api/admin/maintenance") {
        const b = await readBody(req);
        const action = String(b.action || "").trim();
        if (action === "clear_cover_cache") {
            const count = coverCache ? coverCache.size : 0;
            coverCache?.clear();
            sendJson(res, 200, { ok: true, message: `已清理 ${count} 条封面缓存` });
            return true;
        }
        if (action === "clear_lyrics_cache") {
            const count = clearLyricsCacheFiles();
            sendJson(res, 200, { ok: true, message: `已清理 ${count} 个歌词缓存文件` });
            return true;
        }
        if (action === "clear_cooldowns") {
            clearEntranceCooldowns();
            sendJson(res, 200, { ok: true, message: "已重置全部成员进房特效冷却" });
            return true;
        }
        if (action === "clear_queue") {
            const count = player.clearQueue();
            broadcastState();
            sendJson(res, 200, { ok: true, message: `已清空播放队列（${count} 首）` });
            return true;
        }
        if (action === "clear_history") {
            player.clearHistory?.();
            broadcastState();
            sendJson(res, 200, { ok: true, message: "已清空播放历史" });
            return true;
        }
        sendJson(res, 400, { ok: false, error: `未知维护操作：${action}` });
        return true;
    }

    return false;
}
