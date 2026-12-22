// Soundboard PCM clip library, per-UID entrance rules, seen TS members, and optional SpeakBot TTS bridge.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./config.js";
import {
    DEFAULT_SCREEN_PRESETS,
    DEFAULT_SFX_CATEGORIES,
    DEFAULT_TTS_VOICES,
    getDefaultTtsVoice,
    getEffectiveLocalTtsEndpoint,
    getEffectiveScreegoUrl,
    getScreenPresets,
    getSfxCategories,
    getTtsVoices,
    isBotNicknameByConfig,
} from "./site-settings.js";

const SFX_DIR = join(dataDir, "soundboard");
const ENTRANCE_TTS_DIR = join(SFX_DIR, "entrances_tts");
const CLIPS_FILE = join(SFX_DIR, "clips.json");
const ENTRANCES_FILE = join(dataDir, "entrances.json");
const ENTRANCE_COOLDOWNS_FILE = join(dataDir, "entrance-cooldowns.json");
const SEEN_USERS_FILE = join(dataDir, "seen-users.json");
const SCREEN_ROOMS_FILE = join(dataDir, "screen-rooms.json");
const SCREEN_ROOM_TTL_MS = 3 * 3600 * 1000;

export const SCREEN_PRESETS = DEFAULT_SCREEN_PRESETS;
const FFMPEG_BIN = existsSync("/usr/bin/ffmpeg") ? "/usr/bin/ffmpeg" : "ffmpeg";

const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const BYTES_PER_SEC = SAMPLE_RATE * CHANNELS * 2; // 192000
const MAX_UPLOAD_BYTES = 5 * 1024 * 1024;
const MAX_CLIP_SECONDS = 12;
const MAX_CLIPS = 120;

export const SFX_CATEGORIES = DEFAULT_SFX_CATEGORIES;

export function normalizeCategory(raw, fallback = "custom") {
    const k = String(raw || "").trim();
    if (!k) return fallback;
    const lower = k.toLowerCase();
    const cats = getSfxCategories();
    const byId = cats.find((c) => c.id.toLowerCase() === lower);
    if (byId) return byId.id;
    const byName = cats.find((c) => c.name.toLowerCase() === lower);
    if (byName) return byName.id;
    if (lower === "builtin" || lower === "内置") return cats.some((c) => c.id === "general") ? "general" : fallback;
    return fallback;
}

try { mkdirSync(SFX_DIR, { recursive: true }); } catch {}
try { mkdirSync(ENTRANCE_TTS_DIR, { recursive: true }); } catch {}

export const SPEAKBOT_VOICES = DEFAULT_TTS_VOICES;

export const SCREEGO_PUBLIC_URL = process.env.SCREEGO_PUBLIC_URL || "";
export function getActiveScreenPresets() { return getScreenPresets(); }
export function getActiveSfxCategories() { return getSfxCategories(); }
export function getActiveTtsVoices() { return getTtsVoices(); }
export function getActiveScreegoUrl() { return getEffectiveScreegoUrl(); }

function readJsonSafe(filePath, fallback) {
    try {
        if (!existsSync(filePath)) return fallback;
        return JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
        return fallback;
    }
}

function writeJsonAtomic(filePath, data) {
    const tmp = `${filePath}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    renameSync(tmp, filePath);
}

// ---- Clips Store ----
function loadClips() {
    const raw = readJsonSafe(CLIPS_FILE, []);
    return Array.isArray(raw) ? raw : [];
}

function saveClips(clips) {
    writeJsonAtomic(CLIPS_FILE, clips);
}

export function listClips() {
    return loadClips().map((c) => ({
        id: c.id,
        name: c.name,
        emoji: c.emoji || "🔊",
        category: normalizeCategory(c.category, c.builtin ? "general" : "custom"),
        hotkey: c.hotkey || "",
        volume: Number.isFinite(Number(c.volume)) ? Number(c.volume) : 100,
        durationMs: Number(c.durationMs || 0),
        builtin: Boolean(c.builtin),
        createdAt: Number(c.createdAt || 0),
    }));
}

export function getClipMeta(id) {
    return loadClips().find((c) => c.id === String(id || "")) || null;
}

export function getClipPcm(id) {
    const meta = getClipMeta(id);
    if (!meta || !meta.file) return null;
    if (!/^[a-zA-Z0-9._-]+\.pcm$/.test(meta.file)) return null;
    const fp = join(SFX_DIR, meta.file);
    if (!existsSync(fp)) return null;
    return { meta, pcm: readFileSync(fp) };
}

function transcodeBufferToPcm(inputBuf, extHint = "") {
    return new Promise((resolve, reject) => {
        const tmpIn = join(SFX_DIR, `_up_${Date.now()}_${randomBytes(4).toString("hex")}${extHint}`);
        try {
            writeFileSync(tmpIn, inputBuf);
        } catch (err) {
            reject(err);
            return;
        }
        const args = [
            "-hide_banner", "-loglevel", "error",
            "-i", tmpIn,
            "-t", String(MAX_CLIP_SECONDS),
            "-vn",
            "-af", "dynaudnorm=f=150:g=11:p=0.88:m=6,alimiter=limit=0.92",
            "-f", "s16le",
            "-ar", String(SAMPLE_RATE),
            "-ac", String(CHANNELS),
            "pipe:1",
        ];
        const ff = spawn(FFMPEG_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
        const chunks = [];
        let errText = "";
        let total = 0;
        const maxPcm = BYTES_PER_SEC * MAX_CLIP_SECONDS;
        const timer = setTimeout(() => { try { ff.kill("SIGKILL"); } catch {} }, 15_000);
        ff.stdout.on("data", (d) => {
            if (total < maxPcm) {
                const remain = maxPcm - total;
                const slice = d.length > remain ? d.subarray(0, remain) : d;
                chunks.push(slice);
                total += slice.length;
            }
        });
        ff.stderr.on("data", (d) => { if (errText.length < 400) errText += d.toString("utf8"); });
        ff.on("close", (code) => {
            clearTimeout(timer);
            try { unlinkSync(tmpIn); } catch {}
            if (code !== 0 || total < 3840) {
                reject(new Error(errText.trim() || "音频转码失败或时长过短"));
                return;
            }
            const aligned = total - (total % 4);
            resolve(Buffer.concat(chunks, total).subarray(0, aligned));
        });
        ff.on("error", (err) => {
            clearTimeout(timer);
            try { unlinkSync(tmpIn); } catch {}
            reject(err);
        });
    });
}

export async function uploadClip({ name, emoji = "🔊", category = "custom", hotkey = "", dataBase64, filename = "" }) {
    const clips = loadClips();
    if (clips.length >= MAX_CLIPS) throw new Error(`音效数量已达上限 (${MAX_CLIPS})`);
    const cleanName = String(name || filename.replace(/\.[^.]+$/, "") || "自定义音效").trim().slice(0, 24);
    if (!dataBase64 || typeof dataBase64 !== "string") throw new Error("缺少音频数据");
    const stripped = dataBase64.replace(/^data:[^;]+;base64,/, "");
    const rawBuf = Buffer.from(stripped, "base64");
    if (!rawBuf.length) throw new Error("音频内容为空");
    if (rawBuf.length > MAX_UPLOAD_BYTES) throw new Error("单个音效不能超过 5 MB");
    const extMatch = String(filename || "").toLowerCase().match(/\.(mp3|wav|ogg|m4a|aac|flac|webm|opus)$/);
    const extHint = extMatch ? extMatch[0] : ".bin";
    const pcm = await transcodeBufferToPcm(rawBuf, extHint);
    const id = `c_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
    const pcmFile = `${id}.pcm`;
    writeFileSync(join(SFX_DIR, pcmFile), pcm);
    const entry = {
        id,
        name: cleanName,
        emoji: String(emoji || "🔊").trim().slice(0, 4) || "🔊",
        category: normalizeCategory(category, "custom"),
        hotkey: normalizeHotkey(hotkey),
        volume: 100,
        durationMs: Math.round((pcm.length / BYTES_PER_SEC) * 1000),
        builtin: false,
        file: pcmFile,
        createdAt: Date.now(),
    };
    if (entry.hotkey) {
        for (const c of clips) if (c.hotkey === entry.hotkey) c.hotkey = "";
    }
    clips.push(entry);
    saveClips(clips);
    return entry;
}

function normalizeHotkey(raw) {
    const k = String(raw || "").trim().toLowerCase();
    if (!k) return "";
    if (/^[a-z0-9]$/.test(k)) return k;
    return k.slice(0, 8);
}

export function updateClip(id, patch = {}) {
    const clips = loadClips();
    const target = clips.find((c) => c.id === String(id || ""));
    if (!target) throw new Error("音效不存在");
    if (patch.name !== undefined) {
        const n = String(patch.name).trim().slice(0, 24);
        if (n) target.name = n;
    }
    if (patch.emoji !== undefined) {
        target.emoji = String(patch.emoji).trim().slice(0, 4) || "🔊";
    }
    if (patch.category !== undefined) {
        target.category = normalizeCategory(patch.category, target.builtin ? "general" : "custom");
    }
    if (patch.volume !== undefined) {
        const v = Math.max(10, Math.min(150, Math.round(Number(patch.volume) || 100)));
        target.volume = v;
    }
    if (patch.hotkey !== undefined) {
        const hk = normalizeHotkey(patch.hotkey);
        if (hk) {
            for (const c of clips) if (c.id !== target.id && c.hotkey === hk) c.hotkey = "";
        }
        target.hotkey = hk;
    }
    saveClips(clips);
    return target;
}

export function deleteClip(id) {
    const clips = loadClips();
    const idx = clips.findIndex((c) => c.id === String(id || ""));
    if (idx < 0) return null;
    const [removed] = clips.splice(idx, 1);
    saveClips(clips);
    if (removed.file && /^[a-zA-Z0-9._-]+\.pcm$/.test(removed.file)) {
        try { unlinkSync(join(SFX_DIR, removed.file)); } catch {}
    }
    return removed;
}

// ---- Seen Members Store (no root credentials needed!) ----
export function recordSeenUser({ uid, nickname }) {
    const cleanUid = String(uid || "").trim();
    if (!cleanUid) return;
    const users = readJsonSafe(SEEN_USERS_FILE, {});
    const prev = users[cleanUid] || {};
    users[cleanUid] = {
        uid: cleanUid,
        nickname: String(nickname || prev.nickname || "").trim().slice(0, 32),
        lastSeen: Date.now(),
        isBot: isBotNicknameByConfig(nickname || prev.nickname || ""),
    };
    writeJsonAtomic(SEEN_USERS_FILE, users);
}

export function listMembers() {
    const users = readJsonSafe(SEEN_USERS_FILE, {});
    return Object.values(users)
        .filter((u) => u && u.uid && !u.isBot && u.uid !== "ServerQuery" && u.uid !== "serveradmin")
        .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
}

// ---- Per-UID Entrance Rules (with disk-persisted cooldowns) ----
const COOLDOWN_RETENTION_MS = 24 * 3600 * 1000;
function loadEntranceCooldowns() {
    const raw = readJsonSafe(ENTRANCE_COOLDOWNS_FILE, {});
    const map = new Map();
    if (!raw || typeof raw !== "object") return map;
    const now = Date.now();
    for (const [k, ts] of Object.entries(raw)) {
        const n = Number(ts);
        if (Number.isFinite(n) && now - n < COOLDOWN_RETENTION_MS) map.set(k, n);
    }
    return map;
}
function saveEntranceCooldowns(map) {
    const now = Date.now();
    const obj = {};
    for (const [k, ts] of map.entries()) {
        if (now - ts < COOLDOWN_RETENTION_MS) obj[k] = ts;
    }
    try { writeJsonAtomic(ENTRANCE_COOLDOWNS_FILE, obj); } catch {}
}
const lastEntranceAt = loadEntranceCooldowns();

function entranceSpokenText(rule, fallbackName = "朋友") {
    const rawName = String(rule?.nickname || fallbackName || "朋友").replace(/_/g, " ").trim();
    return String(rule?.ttsText || "").replace(/\{name\}/g, rawName).trim();
}

function entranceCacheFile(uid, voice, spokenText) {
    const key = createHash("sha1").update(`${uid}|${voice}|${spokenText}`).digest("hex").slice(0, 16);
    return `et_${key}.pcm`;
}

function detectTtsLang(text) {
    if (/[\u3040-\u30ff]/.test(text) && !/[\u4e00-\u9fff]/.test(text)) return "ja";
    if (/[\uac00-\ud7af]/.test(text) && !/[\u4e00-\u9fff]/.test(text)) return "ko";
    if (/[a-zA-Z]/.test(text) && !/[\u4e00-\u9fff]/.test(text)) return "en";
    return "zh";
}

function transcodeFileOrBufToPcm(inputBuf, extHint = ".wav") {
    return new Promise((resolve, reject) => {
        const tmpIn = join(ENTRANCE_TTS_DIR, `_tts_${Date.now()}_${randomBytes(3).toString("hex")}${extHint}`);
        try { writeFileSync(tmpIn, inputBuf); } catch (err) { reject(err); return; }
        const args = [
            "-hide_banner", "-loglevel", "error",
            "-i", tmpIn,
            "-t", "10", "-vn",
            "-af", "dynaudnorm=f=150:g=11:p=0.9:m=5,alimiter=limit=0.92",
            "-f", "s16le", "-ar", String(SAMPLE_RATE), "-ac", String(CHANNELS),
            "pipe:1",
        ];
        const ff = spawn(FFMPEG_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
        const chunks = [];
        let errText = "";
        let total = 0;
        const maxPcm = BYTES_PER_SEC * 10;
        const timer = setTimeout(() => { try { ff.kill("SIGKILL"); } catch {} }, 15_000);
        ff.stdout.on("data", (d) => {
            if (total < maxPcm) {
                const remain = maxPcm - total;
                chunks.push(d.length > remain ? d.subarray(0, remain) : d);
                total += Math.min(d.length, remain);
            }
        });
        ff.stderr.on("data", (d) => { if (errText.length < 300) errText += d.toString("utf8"); });
        ff.on("close", (code) => {
            clearTimeout(timer);
            try { unlinkSync(tmpIn); } catch {}
            if (code !== 0 || total < 3840) {
                reject(new Error(errText.trim() || "欢迎语音转码失败"));
                return;
            }
            const aligned = total - (total % 4);
            resolve(Buffer.concat(chunks, total).subarray(0, aligned));
        });
        ff.on("error", (err) => {
            clearTimeout(timer);
            try { unlinkSync(tmpIn); } catch {}
            reject(err);
        });
    });
}

export function getEntranceTtsPcm(rule, nickname = "") {
    if (!rule || !rule.ttsText) return null;
    const spoken = entranceSpokenText({ ...rule, nickname: nickname || rule.nickname });
    const voice = rule.ttsVoice || getDefaultTtsVoice();
    const expected = entranceCacheFile(rule.uid, voice, spoken);
    const fname = (rule.ttsCacheFile && /^[a-zA-Z0-9._-]+\.pcm$/.test(rule.ttsCacheFile) && rule.ttsCacheFile === expected)
        ? rule.ttsCacheFile
        : expected;
    const fp = join(ENTRANCE_TTS_DIR, fname);
    if (!existsSync(fp)) return null;
    return readFileSync(fp);
}

export async function precacheEntranceSpeech(uid) {
    const cur = getEntrances();
    const rule = cur.rules[String(uid || "").trim()];
    if (!rule || !rule.ttsText) return { cached: false, reason: "no_text" };
    if (isBotNicknameByConfig(rule.nickname || "")) return { cached: false, reason: "is_bot" };
    const voice = rule.ttsVoice || getDefaultTtsVoice();
    if (voice !== "local") return { cached: false, reason: "non_local" };
    const endpoint = getEffectiveLocalTtsEndpoint();
    if (!endpoint) return { cached: false, reason: "unconfigured" };
    const spoken = entranceSpokenText(rule);
    if (!spoken) return { cached: false, reason: "empty_text" };
    const fname = entranceCacheFile(rule.uid, voice, spoken);
    const outPath = join(ENTRANCE_TTS_DIR, fname);

    let wavBuf = null;
    let ext = ".wav";
    const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: spoken, text_language: detectTtsLang(spoken) }),
        signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) {
        const detail = (await res.text().catch(() => "")).slice(0, 180);
        throw new Error(`本地 TTS 预合成失败 HTTP ${res.status}${detail ? `：${detail}` : ""}`);
    }
    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    if (!ctype.startsWith("audio/")) throw new Error("本地 TTS 接口返回非音频数据");
    wavBuf = Buffer.from(await res.arrayBuffer());

    const pcm = await transcodeFileOrBufToPcm(wavBuf, ext);
    const prevFile = rule.ttsCacheFile;
    writeFileSync(outPath, pcm);
    if (prevFile && prevFile !== fname && /^[a-zA-Z0-9._-]+\.pcm$/.test(prevFile)) {
        try { unlinkSync(join(ENTRANCE_TTS_DIR, prevFile)); } catch {}
    }
    const durMs = Math.round((pcm.length / BYTES_PER_SEC) * 1000);
    const latest = getEntrances();
    if (latest.rules[rule.uid]) {
        latest.rules[rule.uid].ttsCacheFile = fname;
        latest.rules[rule.uid].ttsCachedMs = durMs;
        latest.rules[rule.uid].ttsCachedAt = Date.now();
        writeJsonAtomic(ENTRANCES_FILE, latest);
    }
    return { uid: rule.uid, nickname: rule.nickname, spoken, cached: true, file: fname, durationMs: durMs };
}

export function getEntrances() {
    const raw = readJsonSafe(ENTRANCES_FILE, { enabled: true, cooldownSec: 600, rules: {} });
    const rules = raw.rules && typeof raw.rules === "object" ? raw.rules : {};
    for (const r of Object.values(rules)) {
        if (!r || !r.ttsText) {
            if (r) r.ttsCached = false;
            continue;
        }
        const spoken = entranceSpokenText(r);
        const fname = entranceCacheFile(r.uid, r.ttsVoice || getDefaultTtsVoice(), spoken);
        const fp = join(ENTRANCE_TTS_DIR, fname);
        r.ttsCached = existsSync(fp);
        if (r.ttsCached && !r.ttsCachedMs) {
            try {
                const sz = readFileSync(fp).length;
                r.ttsCachedMs = Math.round((sz / BYTES_PER_SEC) * 1000);
            } catch {}
        }
    }
    return {
        enabled: raw.enabled !== false,
        cooldownSec: Math.max(0, Math.min(86400, Number(raw.cooldownSec ?? 600))),
        rules,
    };
}

export function updateEntranceSettings({ enabled, cooldownSec }) {
    const cur = getEntrances();
    if (enabled !== undefined) cur.enabled = Boolean(enabled);
    if (cooldownSec !== undefined) cur.cooldownSec = Math.max(0, Math.min(86400, Math.round(Number(cooldownSec) || 0)));
    writeJsonAtomic(ENTRANCES_FILE, cur);
    return cur;
}

export function saveEntranceRule({ uid, nickname = "", sfxId = "", ttsText = "", ttsVoice = "", enabled = true }) {
    const cleanUid = String(uid || "").trim();
    if (!cleanUid) throw new Error("请选择或填写用户 UID");
    const cleanNick = String(nickname || "").trim().slice(0, 30);
    if (isBotNicknameByConfig(cleanNick)) throw new Error("机器人不需要配置进房欢迎语");
    const cur = getEntrances();
    const prev = cur.rules[cleanUid];
    const voices = getTtsVoices();
    const fallbackVoice = getDefaultTtsVoice();
    const validVoice = voices.some((v) => v.id === ttsVoice) ? ttsVoice : fallbackVoice;
    const cleanText = String(ttsText || "").trim().slice(0, 80);
    const sameText = prev && prev.ttsText === cleanText && prev.ttsVoice === validVoice && prev.nickname === cleanNick;
    cur.rules[cleanUid] = {
        uid: cleanUid,
        nickname: cleanNick,
        sfxId: String(sfxId || "").trim(),
        ttsText: cleanText,
        ttsVoice: validVoice,
        enabled: enabled !== false,
        ...(sameText && prev.ttsCacheFile ? { ttsCacheFile: prev.ttsCacheFile, ttsCachedMs: prev.ttsCachedMs, ttsCachedAt: prev.ttsCachedAt } : {}),
        updatedAt: Date.now(),
    };
    writeJsonAtomic(ENTRANCES_FILE, cur);
    return cur.rules[cleanUid];
}

export function deleteEntranceRule(uid) {
    const cleanUid = String(uid || "").trim();
    const cur = getEntrances();
    const prev = cur.rules[cleanUid];
    if (!prev) return false;
    if (prev.ttsCacheFile && /^[a-zA-Z0-9._-]+\.pcm$/.test(prev.ttsCacheFile)) {
        try { unlinkSync(join(ENTRANCE_TTS_DIR, prev.ttsCacheFile)); } catch {}
    }
    delete cur.rules[cleanUid];
    writeJsonAtomic(ENTRANCES_FILE, cur);
    return true;
}

export function matchEntranceRule(uid) {
    const cfg = getEntrances();
    if (!cfg.enabled) return null;
    const rule = cfg.rules[String(uid || "")];
    if (!rule || rule.enabled === false) return null;
    if (!rule.sfxId && !rule.ttsText) return null;
    const now = Date.now();
    const last = lastEntranceAt.get(uid) || 0;
    if (cfg.cooldownSec > 0 && now - last < cfg.cooldownSec * 1000) return null;
    lastEntranceAt.set(uid, now);
    saveEntranceCooldowns(lastEntranceAt);
    return rule;
}

// ---- SpeakBot (TTS) Bridge ----
export function clearEntranceCooldowns() {
    lastEntranceAt.clear();
    saveEntranceCooldowns(lastEntranceAt);
}
function speakbotConfig() {
    const url = (process.env.SPEAKBOT_URL || "http://127.0.0.1:3320").replace(/\/+$/, "");
    const token = process.env.SPEAKBOT_TOKEN || "";
    return { url, token, enabled: Boolean(token) };
}

export function isSpeakbotEnabled() {
    return speakbotConfig().enabled;
}

export async function getSpeakbotStatus() {
    const { url, token, enabled } = speakbotConfig();
    if (!enabled) return { enabled: false, connected: false, model: getDefaultTtsVoice(), models: getTtsVoices().map((v) => v.id) };
    try {
        const res = await fetch(`${url}/status`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(3000),
        });
        if (!res.ok) return { enabled: true, connected: false, error: `HTTP ${res.status}` };
        const data = await res.json();
        return { enabled: true, ...data };
    } catch (err) {
        return { enabled: true, connected: false, error: err.message };
    }
}

export async function speakViaBot({ text, speaker = "网页", voice = "", raw = false }) {
    const { url, token, enabled } = speakbotConfig();
    if (!enabled) throw new Error("TTS 服务接口未配置");
    const cleanText = String(text || "").trim();
    if (!cleanText) throw new Error("朗读内容不能为空");
    const res = await fetch(`${url}/speak`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            text: cleanText,
            speaker: String(speaker || "网页").trim().slice(0, 24) || "网页",
            ...(voice ? { voice } : {}),
            ...(raw ? { raw: true } : {}),
        }),
        signal: AbortSignal.timeout(5000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `TTS 服务异常(HTTP ${res.status})`);
    return body;
}

export async function setSpeakbotModel(model) {
    const { url, token, enabled } = speakbotConfig();
    if (!enabled) throw new Error("TTS 服务接口未配置");
    const res = await fetch(`${url}/model`, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({ model }),
        signal: AbortSignal.timeout(4000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `切换音色失败(HTTP ${res.status})`);
    return body;
}

export async function skipSpeakbot() {
    const { url, token, enabled } = speakbotConfig();
    if (!enabled) throw new Error("TTS 服务接口未配置");
    const res = await fetch(`${url}/skip`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(4000),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body?.error || `跳过失败(HTTP ${res.status})`);
    return body;
}

// ---- Shared Screen Rooms State ----
export function normalizeRoomSlug(raw) {
    return String(raw || "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
}

export function listScreenRooms() {
    const raw = readJsonSafe(SCREEN_ROOMS_FILE, {});
    if (!raw || typeof raw !== "object") return [];
    const now = Date.now();
    const out = [];
    for (const [room, entry] of Object.entries(raw)) {
        if (!entry || now - Number(entry.updatedAt || 0) > SCREEN_ROOM_TTL_MS) continue;
        out.push({
            room,
            label: String(entry.label || room).slice(0, 24),
            host: String(entry.host || "").slice(0, 24),
            updatedAt: Number(entry.updatedAt || 0),
        });
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function markScreenRoomActive({ room, label = "", host = "" }) {
    const slug = normalizeRoomSlug(room);
    if (!slug) throw new Error("房间号无效");
    const raw = readJsonSafe(SCREEN_ROOMS_FILE, {});
    const now = Date.now();
    for (const k of Object.keys(raw)) {
        if (!raw[k] || now - Number(raw[k].updatedAt || 0) > SCREEN_ROOM_TTL_MS) delete raw[k];
    }
    const preset = getScreenPresets().find((p) => p.room === slug);
    raw[slug] = {
        room: slug,
        label: String(label || preset?.label || slug).trim().slice(0, 24),
        host: String(host || "").trim().slice(0, 24),
        updatedAt: now,
    };
    writeJsonAtomic(SCREEN_ROOMS_FILE, raw);
    return raw[slug];
}

export function markScreenRoomEnded(room) {
    const slug = normalizeRoomSlug(room);
    if (!slug) return false;
    const raw = readJsonSafe(SCREEN_ROOMS_FILE, {});
    if (!raw[slug]) return false;
    delete raw[slug];
    writeJsonAtomic(SCREEN_ROOMS_FILE, raw);
    return true;
}
