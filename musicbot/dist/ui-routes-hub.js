// Soundboard, Entrance Greetings, Weekly Stats, SpeakBot & WebRTC Screen Room REST routes.
import {
    deleteClip,
    deleteEntranceRule,
    getActiveScreegoUrl,
    getActiveScreenPresets,
    getActiveSfxCategories,
    getActiveTtsVoices,
    getEntrances,
    getEntranceTtsPcm,
    getSpeakbotStatus,
    isSpeakbotEnabled,
    listClips,
    listMembers,
    listScreenRooms,
    markScreenRoomActive,
    markScreenRoomEnded,
    normalizeRoomSlug,
    precacheEntranceSpeech,
    saveEntranceRule,
    setSpeakbotModel,
    skipSpeakbot,
    speakViaBot,
    updateClip,
    updateEntranceSettings,
    uploadClip,
} from "./soundboard.js";
import { getDefaultTtsVoice, getEffectivePublicUiUrl, getTtsPresets } from "./site-settings.js";
import { getStatsReport, formatWeeklyCard, setAutoWeeklyReport, recordSfxPlay } from "./stats.js";
import { RTC_ICE_SERVERS } from "./rtc-signal.js";
import { getClientIp, readBody, resolveActor, sendJson } from "./ui-http.js";

export async function handleHubRoutes({ req, res, method, pathname, parsedUrl, ts, player, broadcastState, checkRate, rtcHub, uiPort }) {
    const UI_PORT = uiPort;
            // ---- Soundboard (Dual-Track Overlay), Entrances & Channel Hub ----
            if (method === "GET" && pathname === "/api/sfx/list") {
                { sendJson(res, 200, {
                    ok: true,
                    data: {
                        clips: listClips(),
                        categories: getActiveSfxCategories(),
                        sfxVolume: player.sfxVolume,
                        entrances: getEntrances(),
                        members: listMembers(),
                        voices: getActiveTtsVoices(),
                        defaultVoice: getDefaultTtsVoice(),
                        speakbotEnabled: isSpeakbotEnabled(),
                    },
                }, {}, req); return true; }
            }
            if (method === "POST" && pathname === "/api/sfx/play") {
                const b = await readBody(req);
                const played = player.playSfx(String(b.id || ""));
                const actor = resolveActor(req, b) || "匿名";
                recordSfxPlay({ actor, clip: played });
                { sendJson(res, 200, { ok: true, data: played, message: `已播放音效「${played.name}」` }); return true; }
            }
            if (method === "POST" && pathname === "/api/sfx/stop") {
                const n = player.stopAllSfx();
                { sendJson(res, 200, { ok: true, message: n ? `已停止 ${n} 个音效` : "当前无播放音效" }); return true; }
            }
            if (method === "POST" && pathname === "/api/sfx/volume") {
                const b = await readBody(req);
                const vol = player.setSfxVolume(b.value);
                broadcastState();
                { sendJson(res, 200, { ok: true, data: { sfxVolume: vol } }); return true; }
            }
            if (method === "POST" && pathname === "/api/sfx/upload") {
                const rl = checkRate("sfx_upload", getClientIp(req) || "unknown", 10, 60_000);
                if (!rl.ok) { sendJson(res, 429, { ok: false, error: `上传过于频繁，请 ${rl.retryAfterSec} 秒后再试` }); return true; }
                const b = await readBody(req, 8 * 1024 * 1024);
                const entry = await uploadClip(b);
                { sendJson(res, 200, { ok: true, data: entry, message: `已上传音效「${entry.name}」` }); return true; }
            }
            if (method === "POST" && pathname === "/api/sfx/update") {
                const b = await readBody(req);
                const entry = updateClip(b.id, b);
                player.evictSfxCache(b.id);
                { sendJson(res, 200, { ok: true, data: entry, message: `已更新「${entry.name}」` }); return true; }
            }
            if (method === "POST" && pathname === "/api/sfx/delete") {
                const b = await readBody(req);
                const rm = deleteClip(b.id);
                if (!rm) { sendJson(res, 404, { ok: false, error: "音效不存在" }); return true; }
                player.evictSfxCache(b.id);
                { sendJson(res, 200, { ok: true, message: `已删除音效「${rm.name}」` }); return true; }
            }
            if (method === "POST" && pathname === "/api/entrances/settings") {
                const b = await readBody(req);
                const data = updateEntranceSettings(b);
                { sendJson(res, 200, { ok: true, data, message: "进房特效设置已保存" }); return true; }
            }
            if (method === "POST" && pathname === "/api/entrances/rule") {
                const b = await readBody(req);
                const rule = saveEntranceRule(b);
                if (rule.ttsText && (rule.ttsVoice || getDefaultTtsVoice()) === "local") {
                    void precacheEntranceSpeech(rule.uid).catch((err) => {
                        console.warn(`预合成欢迎语失败 [${rule.nickname}]: ${err.message}`);
                    });
                }
                { sendJson(res, 200, { ok: true, data: rule, message: `已保存「${rule.nickname || rule.uid}」进房特效${rule.ttsText && (rule.ttsVoice || getDefaultTtsVoice()) === "local" ? "（后台预合成缓存中）" : ""}` }); return true; }
            }
            if (method === "POST" && pathname === "/api/entrances/precache") {
                const b = await readBody(req);
                if (b.all) {
                    const rules = Object.values(getEntrances().rules || {}).filter((r) => r.ttsText && (r.ttsVoice || getDefaultTtsVoice()) === "local");
                    const results = [];
                    for (const r of rules) {
                        try { results.push(await precacheEntranceSpeech(r.uid)); }
                        catch (err) { results.push({ uid: r.uid, nickname: r.nickname, cached: false, error: err.message }); }
                    }
                    const okCount = results.filter((x) => x.cached).length;
                    { sendJson(res, 200, { ok: true, data: { results }, message: `已完成 ${okCount}/${rules.length} 条本地 TTS 欢迎语预合成` }); return true; }
                }
                const out = await precacheEntranceSpeech(b.uid);
                { sendJson(res, 200, { ok: true, data: out, message: `已预合成「${out.nickname || out.uid}」秒播缓存 (${(out.durationMs / 1000).toFixed(1)}s)` }); return true; }
            }
            if (method === "POST" && pathname === "/api/entrances/delete") {
                const b = await readBody(req);
                deleteEntranceRule(b.uid);
                { sendJson(res, 200, { ok: true, message: "已移除该成员进房特效" }); return true; }
            }
            if (method === "POST" && pathname === "/api/entrances/test") {
                const b = await readBody(req);
                const sfxId = String(b.sfxId || "").trim();
                const ttsText = String(b.ttsText || "").trim();
                const ttsVoice = String(b.ttsVoice || getDefaultTtsVoice()).trim();
                const nick = String(b.nickname || "测试").trim();
                const uid = String(b.uid || "").trim();
                if (sfxId) player.playSfx(sfxId);
                let mode = "live";
                if (ttsText) {
                    const cached = uid ? getEntranceTtsPcm({ uid, nickname: nick, ttsText, ttsVoice }, nick) : null;
                    const spoken = ttsText.replace(/\{name\}/g, nick.replace(/_/g, " "));
                    mode = cached ? "cached" : "live";
                    setTimeout(() => {
                        if (cached) {
                            player.playPcmBuffer(cached, { id: `ent_test_${uid}`, name: `试听 ${nick}` });
                        } else {
                            void speakViaBot({ text: spoken, speaker: "试听", voice: ttsVoice, raw: true }).catch(() => {});
                        }
                    }, sfxId ? 900 : 0).unref?.();
                }
                { sendJson(res, 200, { ok: true, message: ttsText && mode === "cached" ? "已秒播预缓存欢迎语" : "已触发进房特效试听" }); return true; }
            }
            if (method === "GET" && pathname === "/api/stats") {
                const scope = parsedUrl.searchParams.get("scope") || "week";
                const data = getStatsReport(scope, ts.clients?.values?.() || []);
                { sendJson(res, 200, { ok: true, data }, {}, req); return true; }
            }
            if (method === "POST" && pathname === "/api/stats/settings") {
                const b = await readBody(req);
                const data = setAutoWeeklyReport(Boolean(b.autoWeeklyReport));
                { sendJson(res, 200, { ok: true, data, message: data.autoWeeklyReport ? "已开启每周一 9:00 自动发周报" : "已关闭自动周报推送" }); return true; }
            }
            if (method === "POST" && pathname === "/api/stats/post") {
                const rl = checkRate("stats_post", getClientIp(req) || "unknown", 1, 30_000);
                if (!rl.ok) { sendJson(res, 429, { ok: false, error: `周报刚刚发过了，请 ${rl.retryAfterSec} 秒后再发` }); return true; }
                const b = await readBody(req);
                const report = getStatsReport(b.scope || "week", ts.clients?.values?.() || []);
                const card = formatWeeklyCard(report);
                if (!ts.connected) { sendJson(res, 503, { ok: false, error: "TeamSpeak 暂未连接" }); return true; }
                await ts.reply({ targetMode: 2, invokerID: 0 }, card);
                { sendJson(res, 200, { ok: true, data: { card }, message: `已将${report.label}发送到 TS「${ts.currentChannelName || "当前"}」频道` }); return true; }
            }
            if (method === "GET" && pathname === "/api/hub/info") {
                const speakbot = await getSpeakbotStatus();
                { sendJson(res, 200, {
                    ok: true,
                    data: {
                        screegoUrl: getActiveScreegoUrl(),
                        screenPresets: getActiveScreenPresets(),
                        screenRooms: listScreenRooms(),
                        rtcRooms: rtcHub ? rtcHub.listRooms() : [],
                        iceServers: RTC_ICE_SERVERS,
                        voices: getActiveTtsVoices(),
                        ttsPresets: getTtsPresets(),
                        defaultVoice: getDefaultTtsVoice(),
                        speakbot,
                    },
                }); return true; }
            }
            if (method === "GET" && pathname === "/api/hub/speakbot/status") {
                { sendJson(res, 200, { ok: true, data: await getSpeakbotStatus() }); return true; }
            }
            if (method === "POST" && pathname === "/api/hub/speak") {
                const ip = getClientIp(req) || "unknown";
                const cd = checkRate("tts_cd", ip, 1, 3000);
                if (!cd.ok) { sendJson(res, 429, { ok: false, error: `发送太快了，请 ${cd.retryAfterSec} 秒后再试` }); return true; }
                const lim = checkRate("tts_min", ip, 10, 60_000);
                if (!lim.ok) { sendJson(res, 429, { ok: false, error: `每分钟最多发送 10 条朗读，请 ${lim.retryAfterSec} 秒后再试` }); return true; }
                const b = await readBody(req);
                const speaker = resolveActor(req, b) || "网页";
                const data = await speakViaBot({
                    text: b.text,
                    speaker,
                    voice: b.voice || "",
                    raw: Boolean(b.raw),
                });
                { sendJson(res, 200, { ok: true, data, message: `已交由朗读助手播放（排队第 ${data.position} 位）` }); return true; }
            }
            if (method === "POST" && pathname === "/api/hub/speakbot/model") {
                const b = await readBody(req);
                const data = await setSpeakbotModel(String(b.model || ""));
                { sendJson(res, 200, { ok: true, data, message: `朗读默认音色已切换为 ${data.model}` }); return true; }
            }
            if (method === "POST" && pathname === "/api/hub/speakbot/skip") {
                const data = await skipSpeakbot();
                { sendJson(res, 200, { ok: true, data, message: "已跳过当前朗读" }); return true; }
            }
            if (method === "GET" && pathname === "/api/hub/screen/rooms") {
                { sendJson(res, 200, { ok: true, data: { presets: getActiveScreenPresets(), rooms: listScreenRooms(), rtcRooms: rtcHub ? rtcHub.listRooms() : [], iceServers: RTC_ICE_SERVERS } }); return true; }
            }
            if (method === "POST" && pathname === "/api/hub/screen/announce") {
                const b = await readBody(req);
                const slug = normalizeRoomSlug(b.room);
                if (!slug) { sendJson(res, 400, { ok: false, error: "请输入有效房间号" }); return true; }
                const ip = getClientIp(req) || "unknown";
                if (b.notifyTs !== false) {
                    const roomCd = checkRate("screen_ann_room", slug, 1, 15_000);
                    if (!roomCd.ok) { sendJson(res, 429, { ok: false, error: `该房间刚刚通知过 TS，请 ${roomCd.retryAfterSec} 秒后再发` }); return true; }
                    const ipLim = checkRate("screen_ann_ip", ip, 6, 60_000);
                    if (!ipLim.ok) { sendJson(res, 429, { ok: false, error: `发送公告过快，请 ${ipLim.retryAfterSec} 秒后再试` }); return true; }
                }
                const actor = resolveActor(req, b) || "成员";
                const entry = markScreenRoomActive({ room: slug, label: b.label, host: actor });
                const screegoUrl = getActiveScreegoUrl();
                const base = screegoUrl ? screegoUrl.replace(/\/+$/, "/") : "";
                const shareUrl = base ? `${base}?room=${encodeURIComponent(slug)}` : "";
                const pubUrl = getEffectivePublicUiUrl();
                const uiLink = pubUrl ? `${pubUrl}/` : `http://${process.env.MUSIC_UI_HOST || "127.0.0.1"}:${UI_PORT}/`;
                const curChName = String(ts.currentChannelName || "").trim();
                const mismatch = Boolean(curChName && entry.label && entry.label !== curChName);
                if (b.notifyTs !== false && ts.connected) {
                    const backup = shareUrl ? ` | [url=${shareUrl}]备用 Screego[/url]` : "";
                    const msg = mismatch
                        ? `📺 [b]${actor}[/b] 开启了直连屏幕共享（前往「${entry.label}」房）：[url=${uiLink}]点歌台内直接看[/url]${backup}`
                        : `📺 [b]${actor}[/b] 开启了直连屏幕共享（${entry.label}）：[url=${uiLink}]点歌台内直接看[/url]${backup}`;
                    void ts.reply({ targetMode: 2, invokerID: 0 }, msg).catch(() => {});
                }
                player.recordAction(actor, `开启了屏幕共享「${entry.label}」`);
                broadcastState();
                const uiMsg = b.notifyTs === false
                    ? `已标记「${entry.label}」共享中`
                    : mismatch
                        ? `已发到机器人所在「${curChName}」频道（已标注前往「${entry.label}」房）`
                        : `已发到 TS「${curChName || entry.label}」频道`;
                { sendJson(res, 200, {
                    ok: true,
                    data: { room: entry, url: shareUrl, rooms: listScreenRooms(), channelName: curChName, mismatch },
                    message: uiMsg,
                }); return true; }
            }
            if (method === "POST" && pathname === "/api/hub/screen/end") {
                const b = await readBody(req);
                const slug = normalizeRoomSlug(b.room);
                if (slug) markScreenRoomEnded(slug);
                broadcastState();
                { sendJson(res, 200, { ok: true, data: { rooms: listScreenRooms() }, message: "已结束共享房间状态" }); return true; }
            }

    return false;
}
