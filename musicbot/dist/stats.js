// Weekly & all-time community vibe stats: online voice duration, songs played/requested, and soundboard meme usage.
import { join } from "node:path";
import { dataDir } from "./config.js";
import { readJsonSafe, writeJsonAtomic } from "./state-store.js";
import { isBotNicknameByConfig } from "./site-settings.js";

const STATS_FILE = join(dataDir, "stats.json");
const MAX_WEEKS = 12;

function emptyBucket() {
    return {
        totals: { onlineMs: 0, songs: 0, sfx: 0 },
        online: {},     // uid -> { uid, nickname, ms, lastSeen }
        songs: {},      // key -> { id, name, artist, count }
        requesters: {}, // name -> count
        sfxClips: {},   // id -> { id, name, emoji, category, count }
        sfxUsers: {},   // name -> { name, count, clips: { clipId: { name, emoji, count } } }
    };
}

function getBeijingDate(ts = Date.now()) {
    return new Date(ts + 8 * 3600 * 1000);
}

export function isoWeekKey(ts = Date.now()) {
    const d = getBeijingDate(ts);
    const utc = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    const dayNum = utc.getUTCDay() || 7;
    utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(utc.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((utc - yearStart) / 86400000) + 1) / 7);
    return `${utc.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

function loadStore() {
    const raw = readJsonSafe(STATS_FILE, null);
    if (!raw || typeof raw !== "object") {
        return { autoWeeklyReport: false, lastAutoReportWeek: "", allTime: emptyBucket(), weeks: {} };
    }
    return {
        autoWeeklyReport: Boolean(raw?.autoWeeklyReport),
        lastAutoReportWeek: String(raw?.lastAutoReportWeek || ""),
        allTime: { ...emptyBucket(), ...(raw?.allTime || {}) },
        weeks: raw?.weeks && typeof raw.weeks === "object" ? raw.weeks : {},
    };
}

let store = loadStore();
let dirty = false;
let lastFlushAt = 0;

function pruneWeeks() {
    const keys = Object.keys(store.weeks).sort();
    while (keys.length > MAX_WEEKS) {
        delete store.weeks[keys.shift()];
    }
}

function currentWeekBucket(ts = Date.now()) {
    const key = isoWeekKey(ts);
    if (!store.weeks[key]) {
        store.weeks[key] = emptyBucket();
        pruneWeeks();
    } else {
        store.weeks[key] = { ...emptyBucket(), ...store.weeks[key] };
    }
    return store.weeks[key];
}

export function flushStats(force = false) {
    if (!dirty && !force) return;
    const now = Date.now();
    if (!force && now - lastFlushAt < 15_000) return;
    try {
        writeJsonAtomic(STATS_FILE, store, { pretty: true });
        dirty = false;
        lastFlushAt = now;
    } catch {}
}

export function isBotNickname(nick) {
    return isBotNicknameByConfig(String(nick || "").trim());
}

function applyOnlineToBucket(bucket, client, deltaMs, now) {
    const uid = String(client.uid || "").trim();
    const nick = String(client.nickname || "").trim().slice(0, 32);
    if (!uid || uid === "ServerQuery" || uid === "serveradmin") return;
    if (isBotNickname(nick)) return;
    const cur = bucket.online[uid] || { uid, nickname: nick, ms: 0, lastSeen: now };
    cur.nickname = nick || cur.nickname;
    cur.ms += deltaMs;
    cur.lastSeen = now;
    bucket.online[uid] = cur;
    bucket.totals.onlineMs = (bucket.totals.onlineMs || 0) + deltaMs;
}

export function recordOnlineTick(clientsIterable, deltaMs = 30_000) {
    const now = Date.now();
    const wk = currentWeekBucket(now);
    const seen = new Set();
    for (const c of clientsIterable || []) {
        if (!c || Number(c.type || 0) !== 0) continue;
        const uid = String(c.uid || "").trim();
        if (!uid || seen.has(uid) || isBotNickname(c.nickname)) continue;
        seen.add(uid);
        applyOnlineToBucket(store.allTime, c, deltaMs, now);
        applyOnlineToBucket(wk, c, deltaMs, now);
    }
    if (seen.size > 0) {
        dirty = true;
        flushStats(false);
    }
}

function applySongToBucket(bucket, track) {
    const idStr = String(track.id ?? "");
    const name = String(track.name || "未知曲目").slice(0, 60);
    const artist = String(track.artist || "").slice(0, 40);
    const key = `${track.source || "s"}:${idStr}`;
    const cur = bucket.songs[key] || { id: idStr, name, artist, count: 0 };
    cur.name = name;
    cur.artist = artist;
    cur.count++;
    bucket.songs[key] = cur;
    bucket.totals.songs = (bucket.totals.songs || 0) + 1;

    const req = String(track.requestedBy || "").trim().slice(0, 24);
    if (req && !isBotNickname(req) && !/^(自动|相似续播|电台)/.test(req)) {
        bucket.requesters[req] = (bucket.requesters[req] || 0) + 1;
    }
}

export function recordSongPlay(track) {
    if (!track || track.id === undefined || track.isLive) return;
    const wk = currentWeekBucket();
    applySongToBucket(store.allTime, track);
    applySongToBucket(wk, track);
    dirty = true;
    flushStats(false);
}

function applySfxToBucket(bucket, actor, clip) {
    const cid = String(clip?.id || "");
    if (!cid) return;
    const cname = String(clip.name || cid).slice(0, 32);
    const emoji = String(clip.emoji || "🔊").slice(0, 4);
    const category = String(clip.category || "custom");
    const cur = bucket.sfxClips[cid] || { id: cid, name: cname, emoji, category, count: 0 };
    cur.name = cname;
    cur.emoji = emoji;
    cur.category = category;
    cur.count++;
    bucket.sfxClips[cid] = cur;
    bucket.totals.sfx = (bucket.totals.sfx || 0) + 1;

    const who = String(actor || "").trim().slice(0, 24) || "匿名";
    if (!isBotNickname(who)) {
        const u = bucket.sfxUsers[who] || { name: who, count: 0, clips: {} };
        u.count++;
        const uc = u.clips[cid] || { name: cname, emoji, count: 0 };
        uc.name = cname;
        uc.emoji = emoji;
        uc.count++;
        u.clips[cid] = uc;
        bucket.sfxUsers[who] = u;
    }
}

export function recordSfxPlay({ actor = "", clip }) {
    if (!clip || !clip.id) return;
    const wk = currentWeekBucket();
    applySfxToBucket(store.allTime, actor, clip);
    applySfxToBucket(wk, actor, clip);
    dirty = true;
    flushStats(false);
}

export function setAutoWeeklyReport(enabled) {
    store.autoWeeklyReport = Boolean(enabled);
    dirty = true;
    flushStats(true);
    return { autoWeeklyReport: store.autoWeeklyReport };
}

export function getStatsReport(scope = "week", onlineClientsIterable = []) {
    const curWeek = isoWeekKey();
    const isAll = scope === "all";
    const bucket = isAll
        ? store.allTime
        : (store.weeks[scope] || currentWeekBucket());
    const label = isAll ? "累计总榜" : (store.weeks[scope] ? scope : curWeek);

    const onlineUids = new Set();
    for (const c of onlineClientsIterable || []) {
        if (c && Number(c.type || 0) === 0 && c.uid && !isBotNickname(c.nickname)) {
            onlineUids.add(String(c.uid));
        }
    }

    const onlineLeaders = Object.values(bucket.online || {})
        .sort((a, b) => (b.ms || 0) - (a.ms || 0))
        .slice(0, 15)
        .map((x) => ({
            uid: x.uid,
            nickname: x.nickname || "成员",
            ms: Number(x.ms || 0),
            online: onlineUids.has(x.uid),
        }));

    const topSongs = Object.values(bucket.songs || {})
        .sort((a, b) => (b.count || 0) - (a.count || 0))
        .slice(0, 12);

    const topRequesters = Object.entries(bucket.requesters || {})
        .map(([name, count]) => ({ name, count: Number(count || 0) }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 12);

    const topSfx = Object.values(bucket.sfxClips || {})
        .sort((a, b) => (b.count || 0) - (a.count || 0))
        .slice(0, 12);

    const topSfxUsers = Object.values(bucket.sfxUsers || {})
        .map((u) => {
            const topClip = Object.values(u.clips || {}).sort((a, b) => b.count - a.count)[0];
            return {
                name: u.name,
                count: Number(u.count || 0),
                topClipName: topClip?.name || "",
                topClipEmoji: topClip?.emoji || "",
                topClipCount: Number(topClip?.count || 0),
            };
        })
        .sort((a, b) => b.count - a.count)
        .slice(0, 12);

    return {
        scope: isAll ? "all" : label,
        label,
        currentWeek: curWeek,
        availableWeeks: Object.keys(store.weeks).sort().reverse(),
        autoWeeklyReport: store.autoWeeklyReport,
        totals: {
            onlineMs: Number(bucket.totals?.onlineMs || 0),
            songs: Number(bucket.totals?.songs || 0),
            sfx: Number(bucket.totals?.sfx || 0),
        },
        onlineNowCount: onlineUids.size,
        onlineLeaders,
        topSongs,
        topRequesters,
        topSfx,
        topSfxUsers,
    };
}

function fmtHours(ms) {
    const mins = Math.round(Number(ms || 0) / 60_000);
    if (mins < 60) return `${mins}分钟`;
    return `${(mins / 60).toFixed(1)}小时`;
}

export function formatWeeklyCard(report) {
    const lines = [];
    lines.push(`[b]📊 频道${report.scope === "all" ? "累计总榜" : `周报 · ${report.label}`}[/b]`);
    lines.push(`在线总时长：${fmtHours(report.totals.onlineMs)} | 点歌：${report.totals.songs} 首 | 音效：${report.totals.sfx} 次`);
    if (report.onlineLeaders.length) {
        const s = report.onlineLeaders.slice(0, 3).map((x) => `${x.nickname} ${fmtHours(x.ms)}`).join(" · ");
        lines.push(`🎙 在线榜：${s}`);
    }
    if (report.topRequesters.length) {
        const s = report.topRequesters.slice(0, 3).map((x) => `${x.name} ${x.count}首`).join(" · ");
        lines.push(`🎵 点歌王：${s}`);
    }
    if (report.topSongs.length) {
        const top = report.topSongs[0];
        lines.push(`🔁 循环最多：《${top.name}》(${top.count} 次)`);
    }
    if (report.topSfxUsers.length) {
        const u = report.topSfxUsers[0];
        const fav = u.topClipName ? `（最爱 ${u.topClipEmoji}${u.topClipName} ${u.topClipCount}次）` : "";
        lines.push(`🎭 音效达人：${u.name} ${u.count}次${fav}`);
    }
    if (report.topSfx.length) {
        const s = report.topSfx.slice(0, 3).map((x) => `${x.emoji}${x.name} ${x.count}次`).join(" · ");
        lines.push(`💥 热门音效：${s}`);
    }
    if (lines.length === 2 && !report.totals.songs && !report.totals.sfx && !report.totals.onlineMs) {
        lines.push("暂时还没有记录到数据，听歌和触发音效后会自动累计！");
    }
    return lines.join("\n");
}

export async function maybeAutoPostWeeklyReport(ts) {
    if (!store.autoWeeklyReport || !ts?.connected) return false;
    const bj = getBeijingDate();
    if (bj.getUTCDay() !== 1 || bj.getUTCHours() < 9) return false; // Monday >= 09:00 UTC+8
    const prevWeek = isoWeekKey(Date.now() - 24 * 3600 * 1000);
    if (store.lastAutoReportWeek === prevWeek || !store.weeks[prevWeek]) return false;
    const report = getStatsReport(prevWeek, ts.clients?.values?.() || []);
    const card = formatWeeklyCard(report);
    await ts.reply({ targetMode: 2, invokerID: 0 }, card);
    store.lastAutoReportWeek = prevWeek;
    dirty = true;
    flushStats(true);
    return true;
}
