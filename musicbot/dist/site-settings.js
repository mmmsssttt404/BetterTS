// Dynamic, non-secret site configuration & community presets stored in data/site-settings.json.
// Allows operators to customize branding, bot filters, room presets, soundboard categories, and TTS slots via the Admin Console.
import { join } from "node:path";
import { dataDir } from "./config.js";
import { readJsonSafe, writeJsonAtomic } from "./state-store.js";

const SETTINGS_FILE = join(dataDir, "site-settings.json");

export const DEFAULT_BOT_NAME_PATTERN = "^(MusicBot|AIBot|TTSBot|SpeakBot|TSBot|点歌台|AI助手|朗读助手)";

export const DEFAULT_SCREEN_PRESETS = Object.freeze([
    { room: "lobby", label: "大厅", emoji: "🛋️" },
    { room: "game-1", label: "游戏 1 房", emoji: "🎮" },
    { room: "game-2", label: "游戏 2 房", emoji: "🎧" },
    { room: "watch", label: "观影 / 直播", emoji: "🍿" },
]);

export const DEFAULT_SFX_CATEGORIES = Object.freeze([
    { id: "general", name: "通用" },
    { id: "funny", name: "搞笑" },
    { id: "gaming", name: "游戏" },
    { id: "music", name: "音乐" },
    { id: "custom", name: "自定义" },
]);

export const DEFAULT_TTS_VOICES = Object.freeze([
    { id: "edge", name: "Edge 语音", desc: "微软神经语音，开箱即用" },
    { id: "local", name: "本地 GPT-SoVITS", desc: "需配置 LOCAL_TTS_ENDPOINT" },
    { id: "fish", name: "Fish Audio", desc: "需配置 Fish API 密钥与音色 ID" },
]);

export const DEFAULT_TTS_PRESETS = Object.freeze([
    "欢迎来到语音频道！",
    "准备好了就开始吧",
    "来一首轻松点的音乐",
    "稍等我五分钟，马上到",
]);

export const DEFAULT_SITE_SETTINGS = Object.freeze({
    siteTitle: "BetterTS · TeamSpeak 音乐盒",
    botNickname: "",
    botNamePattern: "",
    publicUiUrl: "",
    shortUiUrl: "",
    screegoUrl: "",
    localTtsEndpoint: "",
    defaultTtsVoice: "edge",
    screenPresets: DEFAULT_SCREEN_PRESETS,
    sfxCategories: DEFAULT_SFX_CATEGORIES,
    ttsVoices: DEFAULT_TTS_VOICES,
    ttsPresets: DEFAULT_TTS_PRESETS,
});

function sanitizeHttpUrl(raw, fieldName) {
    const val = String(raw ?? "").trim();
    if (!val) return "";
    let parsed;
    try {
        parsed = new URL(val);
    } catch {
        throw new Error(`${fieldName} 不是有效的 HTTP(S) 地址`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error(`${fieldName} 仅支持 http:// 或 https://`);
    }
    return val.replace(/\/+$/, "");
}

function sanitizeId(raw) {
    return String(raw ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 24);
}

function sanitizeRoomSlug(raw) {
    return String(raw ?? "").trim().replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
}

export function validateScreenPresets(raw) {
    if (!Array.isArray(raw)) throw new Error("screenPresets 必须是数组");
    if (raw.length > 20) throw new Error("屏幕共享预设最多 20 个");
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const room = sanitizeRoomSlug(item?.room);
        const label = String(item?.label || "").trim().slice(0, 24);
        const emoji = String(item?.emoji || "📺").trim().slice(0, 4) || "📺";
        if (!room || !label) continue;
        if (seen.has(room)) throw new Error(`屏幕共享房间号重复：${room}`);
        seen.add(room);
        out.push({ room, label, emoji });
    }
    return out;
}

export function validateSfxCategories(raw) {
    if (!Array.isArray(raw)) throw new Error("sfxCategories 必须是数组");
    if (raw.length > 20) throw new Error("音效分类最多 20 个");
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const id = sanitizeId(item?.id);
        const name = String(item?.name || "").trim().slice(0, 24);
        if (!id || !name) continue;
        if (seen.has(id)) throw new Error(`音效分类 ID 重复：${id}`);
        seen.add(id);
        out.push({ id, name });
    }
    if (!out.some((c) => c.id === "custom")) {
        out.push({ id: "custom", name: "自定义" });
    }
    return out;
}

export function validateTtsVoices(raw) {
    if (!Array.isArray(raw)) throw new Error("ttsVoices 必须是数组");
    if (raw.length > 12) throw new Error("朗读音色最多 12 个");
    const seen = new Set();
    const out = [];
    for (const item of raw) {
        const id = sanitizeId(item?.id);
        const name = String(item?.name || "").trim().slice(0, 24);
        const desc = String(item?.desc || "").trim().slice(0, 60);
        if (!id || !name) continue;
        if (seen.has(id)) throw new Error(`音色 ID 重复：${id}`);
        seen.add(id);
        out.push({ id, name, desc });
    }
    if (!out.length) throw new Error("至少保留 1 个朗读音色");
    return out;
}

export function validateTtsPresets(raw) {
    if (!Array.isArray(raw)) throw new Error("ttsPresets 必须是数组");
    return raw
        .map((s) => String(s ?? "").trim().slice(0, 100))
        .filter(Boolean)
        .slice(0, 20);
}

export function validateBotNamePattern(raw) {
    const val = String(raw ?? "").trim().slice(0, 200);
    if (!val) return "";
    try {
        // Validate regex compilation without crashing runtime loops
        new RegExp(val, "i");
    } catch {
        throw new Error("botNamePattern 不是有效的正则表达式");
    }
    return val;
}

function normalizeLoaded(raw) {
    const src = raw && typeof raw === "object" ? raw : {};
    const safeList = (fn, value, fallback) => {
        try {
            return Array.isArray(value) ? fn(value) : [...fallback];
        } catch {
            return [...fallback];
        }
    };
    const voices = safeList(validateTtsVoices, src.ttsVoices, DEFAULT_TTS_VOICES);
    const defaultVoice = voices.some((v) => v.id === src.defaultTtsVoice) ? src.defaultTtsVoice : voices[0].id;
    let botNamePattern = "";
    try {
        botNamePattern = validateBotNamePattern(src.botNamePattern || "");
    } catch {
        botNamePattern = "";
    }
    return {
        siteTitle: String(src.siteTitle || DEFAULT_SITE_SETTINGS.siteTitle).trim().slice(0, 48) || DEFAULT_SITE_SETTINGS.siteTitle,
        botNickname: String(src.botNickname || "").trim().slice(0, 30),
        botNamePattern,
        publicUiUrl: String(src.publicUiUrl || "").trim().replace(/\/+$/, ""),
        shortUiUrl: String(src.shortUiUrl || "").trim().replace(/\/+$/, ""),
        screegoUrl: String(src.screegoUrl || "").trim().replace(/\/+$/, ""),
        localTtsEndpoint: String(src.localTtsEndpoint || "").trim(),
        defaultTtsVoice: defaultVoice,
        screenPresets: safeList(validateScreenPresets, src.screenPresets, DEFAULT_SCREEN_PRESETS),
        sfxCategories: safeList(validateSfxCategories, src.sfxCategories, DEFAULT_SFX_CATEGORIES),
        ttsVoices: voices,
        ttsPresets: safeList(validateTtsPresets, src.ttsPresets, DEFAULT_TTS_PRESETS),
    };
}

let cached = null;
let cachedAt = 0;

export function getSiteSettings({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && cached && now - cachedAt < 1000) return cached;
    cached = normalizeLoaded(readJsonSafe(SETTINGS_FILE, {}));
    cachedAt = now;
    return cached;
}

export function updateSiteSettings(patch = {}) {
    if (!patch || typeof patch !== "object") throw new Error("配置内容无效");
    const cur = getSiteSettings({ fresh: true });
    const next = { ...cur };

    if (patch.siteTitle !== undefined) {
        const title = String(patch.siteTitle).trim().slice(0, 48);
        next.siteTitle = title || DEFAULT_SITE_SETTINGS.siteTitle;
    }
    if (patch.botNickname !== undefined) {
        next.botNickname = String(patch.botNickname).trim().slice(0, 30);
    }
    if (patch.botNamePattern !== undefined) {
        next.botNamePattern = validateBotNamePattern(patch.botNamePattern);
    }
    if (patch.publicUiUrl !== undefined) {
        next.publicUiUrl = sanitizeHttpUrl(patch.publicUiUrl, "公网访问地址");
    }
    if (patch.shortUiUrl !== undefined) {
        next.shortUiUrl = sanitizeHttpUrl(patch.shortUiUrl, "内网短链地址");
    }
    if (patch.screegoUrl !== undefined) {
        next.screegoUrl = sanitizeHttpUrl(patch.screegoUrl, "Screego 备用地址");
    }
    if (patch.localTtsEndpoint !== undefined) {
        next.localTtsEndpoint = sanitizeHttpUrl(patch.localTtsEndpoint, "本地 TTS 端点");
    }
    if (patch.screenPresets !== undefined) {
        next.screenPresets = validateScreenPresets(patch.screenPresets);
    }
    if (patch.sfxCategories !== undefined) {
        next.sfxCategories = validateSfxCategories(patch.sfxCategories);
    }
    if (patch.ttsVoices !== undefined) {
        next.ttsVoices = validateTtsVoices(patch.ttsVoices);
    }
    if (patch.ttsPresets !== undefined) {
        next.ttsPresets = validateTtsPresets(patch.ttsPresets);
    }
    if (patch.defaultTtsVoice !== undefined) {
        const v = sanitizeId(patch.defaultTtsVoice);
        if (!next.ttsVoices.some((item) => item.id === v)) {
            throw new Error(`默认音色不存在：${v}`);
        }
        next.defaultTtsVoice = v;
    } else if (!next.ttsVoices.some((item) => item.id === next.defaultTtsVoice)) {
        next.defaultTtsVoice = next.ttsVoices[0].id;
    }

    writeJsonAtomic(SETTINGS_FILE, next, { pretty: true });
    cached = next;
    cachedAt = Date.now();
    return next;
}

export function getScreenPresets() {
    return getSiteSettings().screenPresets;
}

export function getSfxCategories() {
    return getSiteSettings().sfxCategories;
}

export function getTtsVoices() {
    return getSiteSettings().ttsVoices;
}

export function getTtsPresets() {
    return getSiteSettings().ttsPresets;
}

export function getDefaultTtsVoice() {
    return getSiteSettings().defaultTtsVoice;
}

export function getEffectivePublicUiUrl() {
    return getSiteSettings().publicUiUrl || (process.env.MUSIC_UI_PUBLIC_URL || "").replace(/\/+$/, "");
}

export function getEffectiveShortUiUrl() {
    return getSiteSettings().shortUiUrl || (process.env.MUSIC_UI_SHORT_URL || "").replace(/\/+$/, "");
}

export function getEffectiveScreegoUrl() {
    return getSiteSettings().screegoUrl || (process.env.SCREEGO_PUBLIC_URL || "").replace(/\/+$/, "");
}

export function getEffectiveLocalTtsEndpoint() {
    return getSiteSettings().localTtsEndpoint || process.env.LOCAL_TTS_ENDPOINT || "";
}

export function getBotNickRegex() {
    const pattern = getSiteSettings().botNamePattern || process.env.BOT_NAME_PATTERN || DEFAULT_BOT_NAME_PATTERN;
    try {
        return new RegExp(pattern, "i");
    } catch {
        return new RegExp(DEFAULT_BOT_NAME_PATTERN, "i");
    }
}

export function isBotNicknameByConfig(nickname) {
    return getBotNickRegex().test(String(nickname || ""));
}
