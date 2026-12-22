// Persistent saved channel playlists / favorites (stored in bot dataDir/saved-playlists.json).
import { join } from "node:path";
import { dataDir } from "./config.js";
import { readJsonSafe, writeJsonAtomic } from "./state-store.js";

const FILE = join(dataDir, "saved-playlists.json");
const MAX_PLAYLISTS = 50;
const MAX_TRACKS_PER_PLAYLIST = 500;
export const DEFAULT_FAV_NAME = "默认收藏";

function loadStore() {
    const parsed = readJsonSafe(FILE, {});
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

function saveStore(store) {
    writeJsonAtomic(FILE, store, { pretty: true });
}

function cleanName(raw) {
    const name = String(raw ?? "").trim().replace(/[\r\n\t]+/g, " ").slice(0, 32);
    return name || DEFAULT_FAV_NAME;
}

function slimTrack(t) {
    const out = {
        id: t.id,
        name: String(t.name || "未知歌曲"),
        artist: String(t.artist || "未知歌手"),
        durationMs: Number.isFinite(Number(t.durationMs)) ? Number(t.durationMs) : 0,
    };
    if (t.source) out.source = t.source;
    if (t.album) out.album = t.album;
    if (t.coverUrl) out.coverUrl = t.coverUrl;
    if (t.originSource) out.originSource = t.originSource;
    if (t.wyId) out.wyId = t.wyId;
    if (t.mdlSource) out.mdlSource = t.mdlSource;
    if (t.lossless) out.lossless = true;
    if (t.ext) out.ext = t.ext;
    return out;
}

export const favorites = {
    list() {
        const store = loadStore();
        return Object.entries(store).map(([name, item]) => ({
            name,
            count: Array.isArray(item?.tracks) ? item.tracks.length : 0,
            updatedAt: item?.updatedAt || 0,
        })).sort((a, b) => b.updatedAt - a.updatedAt);
    },

    get(rawName) {
        const name = cleanName(rawName);
        const store = loadStore();
        if (store[name]) return { name, tracks: store[name].tracks || [] };
        // Case-insensitive / substring fallback
        const lower = name.toLowerCase();
        const foundKey = Object.keys(store).find((k) => k.toLowerCase() === lower)
            || Object.keys(store).find((k) => k.toLowerCase().includes(lower));
        if (!foundKey) return null;
        return { name: foundKey, tracks: store[foundKey].tracks || [] };
    },

    addTrack(rawName, track) {
        const name = cleanName(rawName);
        const store = loadStore();
        if (!store[name]) {
            if (Object.keys(store).length >= MAX_PLAYLISTS) {
                throw new Error(`最多保存 ${MAX_PLAYLISTS} 个自建歌单`);
            }
            store[name] = { tracks: [], updatedAt: Date.now() };
        }
        const list = store[name].tracks;
        const exists = list.some((t) => String(t.id) === String(track.id));
        if (exists) return { name, added: false, count: list.length };
        if (list.length >= MAX_TRACKS_PER_PLAYLIST) {
            throw new Error(`歌单「${name}」已达 ${MAX_TRACKS_PER_PLAYLIST} 首上限`);
        }
        list.push(slimTrack(track));
        store[name].updatedAt = Date.now();
        saveStore(store);
        return { name, added: true, count: list.length };
    },

    saveList(rawName, tracks) {
        const name = cleanName(rawName);
        const store = loadStore();
        if (!store[name] && Object.keys(store).length >= MAX_PLAYLISTS) {
            throw new Error(`最多保存 ${MAX_PLAYLISTS} 个自建歌单`);
        }
        const cleaned = (Array.isArray(tracks) ? tracks : []).slice(0, MAX_TRACKS_PER_PLAYLIST).map(slimTrack);
        if (!cleaned.length) throw new Error("没有可保存的歌曲");
        store[name] = { tracks: cleaned, updatedAt: Date.now() };
        saveStore(store);
        return { name, count: cleaned.length };
    },

    removeTrack(rawName, index) {
        const name = cleanName(rawName);
        const store = loadStore();
        const key = store[name] ? name : Object.keys(store).find((k) => k.toLowerCase() === name.toLowerCase());
        if (!key || !Array.isArray(store[key]?.tracks)) return null;
        const idx = Number(index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= store[key].tracks.length) return null;
        const [removed] = store[key].tracks.splice(idx, 1);
        store[key].updatedAt = Date.now();
        saveStore(store);
        return { name: key, removed, count: store[key].tracks.length };
    },

    removeList(rawName) {
        const name = cleanName(rawName);
        const store = loadStore();
        const key = store[name] ? name : Object.keys(store).find((k) => k.toLowerCase() === name.toLowerCase());
        if (!key) return null;
        const count = store[key]?.tracks?.length || 0;
        delete store[key];
        saveStore(store);
        return { name: key, count };
    },
};
