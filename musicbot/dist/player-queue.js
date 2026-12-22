// Queue/history/resume persistence, fair round-robin insertion, and adaptive quality helpers.
import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./config.js";
import { readJsonSafe, writeJsonAtomic } from "./state-store.js";
import { recordSongPlay } from "./stats.js";

const QUEUE_FILE = join(dataDir, "queue.json");
const RESUME_FILE = join(dataDir, "resume-state.json");
const HISTORY_FILE = join(dataDir, "history.json");
const RECENT_HISTORY_MAX = 200;

export function trackCacheKey(track) {
    if (!track) return "";
    return `${track.id}|${track.name || ""}|${track.artist || ""}`;
}

export function sourceShortLabel(track) {
    const s = track?.resolvedSource || track?.source || (typeof track?.id === "number" ? "netease" : "");
    if (s === "radio" || track?.isLive) return "FM";
    if (s === "musicdl") {
        const sub = String(track?.mdlSource || "").toLowerCase();
        if (sub === "migu") return "咪咕";
        if (sub === "kuwo") return track?.lossless ? "酷我SQ" : "酷我";
        return "无损";
    }
    if (s === "bilibili") return "B站";
    if (s === "youtube") return "YT";
    if (s === "yinyun") return "综合";
    if (s === "navidrome") return "本地";
    if (s === "lazy") {
        const map = { tx: "QQ", kw: "酷我", kg: "酷狗", mg: "咪咕" };
        return map[track?.originSource] || "歌单";
    }
    return "网易";
}

export function loadHistoryFile() {
    const saved = readJsonSafe(HISTORY_FILE, null);
    return Array.isArray(saved) ? saved.slice(0, RECENT_HISTORY_MAX) : [];
}

export function saveHistoryFile(history) {
    try { writeJsonAtomic(HISTORY_FILE, history); } catch {}
}

export function appendHistoryEntry(recentHistory, track) {
    if (!track || track.id === undefined) return recentHistory;
    const head = recentHistory[0];
    if (head && String(head.id) === String(track.id) && Date.now() - (head.playedAt || 0) < 120_000) {
        return recentHistory;
    }
    const entry = {
        id: track.id,
        source: track.resolvedSource || track.source || (typeof track.id === "number" ? "netease" : ""),
        mdlSource: track.mdlSource,
        name: track.name || "未知歌曲",
        artist: track.artist || "未知歌手",
        album: track.album || "",
        durationMs: Number(track.durationMs || 0),
        coverUrl: track.coverUrl || "",
        isLive: Boolean(track.isLive),
        streamUrl: track.streamUrl || undefined,
        freq: track.freq || undefined,
        lossless: track.lossless || undefined,
        requestedBy: track.requestedBy || "",
        playedAt: Date.now(),
    };
    const next = [
        entry,
        ...recentHistory.filter((x) => !(String(x.id) === String(track.id) && Date.now() - (x.playedAt || 0) < 300_000)),
    ].slice(0, RECENT_HISTORY_MAX);
    saveHistoryFile(next);
    recordSongPlay(track);
    return next;
}

export function loadQueueFile() {
    const saved = readJsonSafe(QUEUE_FILE, []);
    return Array.isArray(saved) ? saved : [];
}

export function saveQueueFile(queue) {
    try { writeJsonAtomic(QUEUE_FILE, queue); } catch {}
}

export function hasResumeFile() {
    return existsSync(RESUME_FILE);
}

export function consumeResumeFile() {
    if (!existsSync(RESUME_FILE)) return null;
    const saved = readJsonSafe(RESUME_FILE, null);
    try { unlinkSync(RESUME_FILE); } catch {}
    return saved;
}

export function saveResumeFile(payload) {
    if (!payload) {
        try { if (existsSync(RESUME_FILE)) unlinkSync(RESUME_FILE); } catch {}
        return;
    }
    try { writeJsonAtomic(RESUME_FILE, payload); } catch {}
}

export function insertFairIntoQueue(queue, track, fairQueue) {
    if (!fairQueue || !queue.length) {
        queue.push(track);
        return queue.length - 1;
    }
    const who = String(track.requestedBy || "").trim().toLowerCase() || "__anon__";
    let myCount = 0;
    for (const q of queue) {
        const qWho = String(q.requestedBy || "").trim().toLowerCase() || "__anon__";
        if (qWho === who) myCount++;
    }
    const seenCounts = new Map();
    let insertAt = queue.length;
    for (let i = 0; i < queue.length; i++) {
        const qWho = String(queue[i].requestedBy || "").trim().toLowerCase() || "__anon__";
        const round = seenCounts.get(qWho) || 0;
        seenCounts.set(qWho, round + 1);
        if (round > myCount) {
            insertAt = i;
            break;
        }
    }
    queue.splice(insertAt, 0, track);
    return insertAt;
}

export function computeEffectiveQuality({ qualityPref, bandwidthKbps, channelCodec, channelName }) {
    const chCodec = channelCodec || { codec: 5, codecQuality: 10, codecName: "Opus Music 立体声", isMusicCodec: true };
    if (qualityPref !== "auto") {
        const labels = {
            lossless: "手动锁定 · 无损 FLAC",
            exhigh: "手动锁定 · 极高 320k",
            standard: "手动锁定 · 标准 192k",
        };
        return { level: qualityPref, label: labels[qualityPref] || qualityPref, reason: labels[qualityPref] || "" };
    }
    if (!chCodec.isMusicCodec) {
        return {
            level: "exhigh",
            label: "智能 320k",
            reason: `当前频道「${channelName || "语音频道"}」为 ${chCodec.codecName}，自动选 320k 兼顾秒开与音质`,
        };
    }
    if (bandwidthKbps < 750) {
        return {
            level: "standard",
            label: "智能标准",
            reason: `检测到上游带宽偏低 (~${bandwidthKbps} kbps)，自动切换标准音质防卡顿`,
        };
    }
    if (bandwidthKbps < 1600) {
        return {
            level: "exhigh",
            label: "智能 320k",
            reason: `当前带宽 (~${bandwidthKbps} kbps) 最适配 320k 极高音质`,
        };
    }
    return {
        level: "lossless",
        label: "智能无损",
        reason: `宽带充裕 (~${bandwidthKbps} kbps) + Opus Music 立体声，自动优先无损 FLAC`,
    };
}

export function reorderQueueItems(queue, fromIdx, toIdx) {
    const from = Number(fromIdx);
    const to = Number(toIdx);
    if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
    if (from < 0 || from >= queue.length || to < 0 || to >= queue.length || from === to) return null;
    const [item] = queue.splice(from, 1);
    queue.splice(to, 0, item);
    return item;
}

export function moveQueueItemToTop(queue, index) {
    if (index < 0 || index >= queue.length) return null;
    const [item] = queue.splice(index, 1);
    queue.unshift(item);
    return item;
}

export function removeQueueItem(queue, index, id) {
    if (index < 0 || index >= queue.length) return null;
    if (id !== undefined && String(queue[index].id) !== String(id)) {
        const found = queue.findIndex((t) => String(t.id) === String(id));
        if (found < 0) return null;
        return queue.splice(found, 1)[0];
    }
    return queue.splice(index, 1)[0];
}

export function removeQueueRange(queue, startIdx, endIdx) {
    const from = Math.max(0, Math.min(startIdx, endIdx));
    const to = Math.min(queue.length - 1, Math.max(startIdx, endIdx));
    if (from > to || from >= queue.length) return [];
    return queue.splice(from, to - from + 1);
}

export function shuffleQueueItems(queue) {
    for (let i = queue.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [queue[i], queue[j]] = [queue[j], queue[i]];
    }
}

export function computeEnqueueMany(queue, tracks, maxQueue = Number.POSITIVE_INFINITY, idle = false) {
    const items = Array.isArray(tracks) ? tracks : [];
    const limit = Number.isFinite(maxQueue) ? Math.max(0, Math.floor(maxQueue)) : Number.POSITIVE_INFINITY;
    const available = Math.max(0, limit - queue.length);
    if (available <= 0 && items.length > 0) return { accepted: false, available: 0 };
    const toAdd = items.slice(0, available);
    const droppedCount = Math.max(0, items.length - toAdd.length);
    const startsImmediately = idle && queue.length === 0;
    const startPosition = queue.length + 1;
    queue.push(...toAdd);
    return { accepted: true, addedCount: toAdd.length, droppedCount, available, startsImmediately, startPosition };
}

export function buildPlayerStatus(player, { DSP_PRESETS, LOUDNESS_MODES, DUCK_HOLD_MS }) {
        const active = player.current ?? player.seekingTrack;
        const channelCodec = player.ts.getCurrentChannelCodec?.() || { codec: 5, codecQuality: 10, codecName: "Opus Music 立体声", isMusicCodec: true };
        return {
            playing: active !== null,
            paused: player.paused,
            hasPrevious: player.history.length > 0,
            positionMs: player.current ? player.currentPositionMs() : player.seekOffsetMs,
            current: active,
            queue: [...player.queue],
            historyCount: player.recentHistory.length,
            recentHistory: player.recentHistory.slice(0, 60),
            volume: player.volume,
            sfxVolume: player._sfxVolume,
            speed: player.speed,
            pitchSemitones: player.pitchSemitones,
            pitchFollowsSpeed: player.pitchFollowsSpeed,
            loopMode: player.loopMode,
            loudnessNorm: player.loudnessNorm,
            loudnessMode: player.loudnessMode,
            loudnessModes: LOUDNESS_MODES,
            dspPreset: player.dspPreset,
            dspPresets: DSP_PRESETS.map(({ id, label, desc }) => ({ id, label, desc })),
            duckingEnabled: player.duckingEnabled,
            duckLevel: player.duckLevel,
            duckingActive: player.duckingEnabled && (Date.now() - player.lastTalkAt < DUCK_HOLD_MS),
            idlePauseMinutes: player.idlePauseMinutes,
            autoPausedByIdle: player.autoPausedByIdle,
            humanListeners: player.ts.getHumanListenerCount?.() ?? 0,
            serverGeneration: player.ts.serverGeneration || "unknown",
            qualityPref: player.qualityPref,
            effectiveQuality: player.resolveEffectiveQuality(),
            bandwidthKbps: player.bandwidthKbps,
            channelCodec,
            fairQueue: player.fairQueue,
            autoRadio: player.autoRadio,
            lastAction: player.lastAction,
            notice: player.notice,
            prefetchReady: Boolean(player.prefetchState?.filePath && player.queue[0] && player.prefetchState.key === trackCacheKey(player.queue[0])),
        };
    }


