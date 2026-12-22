// Instant lazy-resolving online & LX playlist loader (imports 100-500 tracks in ~1s instead of 60-120s!).
import {
    searchPlaylists as searchNeteasePlaylists,
    playlist as loadNeteasePlaylist,
} from "./netease.js";
import { createLxProviders } from "./lx-online-providers.js";
import { createMiguProvider } from "./lx-migu-provider.js";

export const SOURCE_NAMES = Object.freeze({
    tx: "QQ音乐", kw: "酷我", kg: "酷狗", mg: "咪咕", wy: "网易云",
});
const MAX_TRACKS = 500;

function safeText(value, maxChars = 160) {
    return Array.from(String(value ?? "")
        .replace(/<[^>]*>/g, "")
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\[/g, "［").replace(/\]/g, "］")
        .trim()).slice(0, maxChars).join("");
}

function safeCount(value) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function safeCandidate(item, source) {
    const id = String(item?.id ?? "");
    if (!/^\d{1,20}$/.test(id) || /^0+$/.test(id)) return null;
    return {
        source, id,
        name: safeText(item.name) || "未命名歌单",
        creator: safeText(item.creator) || "未知创建者",
        trackCount: safeCount(item.trackCount),
        playCount: safeCount(item.playCount),
    };
}

function intervalToMs(interval) {
    if (typeof interval === "number" && Number.isFinite(interval)) return Math.max(0, interval);
    const text = String(interval ?? "").trim();
    if (!/^\d+(?::\d{1,2}){1,2}$/.test(text)) return 0;
    const parts = text.split(":").map(Number);
    if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
    return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
}

/**
 * Convert raw cross-platform track metadata directly into playable/lazy tracks WITHOUT blocking on 100 serial searches!
 * NetEase tracks keep native numeric IDs; QQ/Kuwo/Migu/Kugou tracks become lazy tracks resolved on-demand + prefetched.
 */
function toLazyOrNativeTracks(rawTracks, fallbackSource) {
    const tracks = [];
    let skippedCount = 0;
    for (let i = 0; i < rawTracks.length; i++) {
        const raw = rawTracks[i];
        if (!raw || typeof raw !== "object") { skippedCount++; continue; }
        const src = String(raw.source || fallbackSource || "other").toLowerCase();
        const name = safeText(raw.name || raw.title);
        const artist = safeText(raw.singer || raw.artist || "未知");
        if (!name || src === "local") { skippedCount++; continue; }
        const durationMs = Number(raw.durationMs) > 0 ? Number(raw.durationMs) : intervalToMs(raw.interval);
        const album = safeText(raw.meta?.albumName || raw.album || "");
        const songId = raw.meta?.songId ?? raw.id;

        if (src === "wy" && /^\d+$/.test(String(songId ?? ""))) {
            tracks.push({
                id: Number(songId),
                source: "netease",
                name,
                artist,
                album,
                durationMs,
            });
        } else {
            const safeOrig = String(songId || i).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || String(i);
            tracks.push({
                id: `lazy:${src}:${safeOrig}_${i}`,
                source: "lazy",
                originSource: src,
                name,
                artist,
                album,
                durationMs,
            });
        }
    }
    return { tracks, skippedCount };
}

function abortable(promise, signal) {
    return new Promise((resolve, reject) => {
        const onAbort = () => reject(new Error("歌单请求已取消或超时"));
        if (signal.aborted) {
            Promise.resolve(promise).catch(() => {});
            onAbort();
            return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        Promise.resolve(promise).then(resolve, reject).finally(() => {
            signal.removeEventListener("abort", onAbort);
        });
    });
}

export function createOnlinePlaylists({
    providers = { ...createLxProviders(), mg: createMiguProvider() },
    searchNetease = searchNeteasePlaylists,
    loadNetease = loadNeteasePlaylist,
    searchTimeoutMs = 9_000,
    loadTimeoutMs = 20_000,
} = {}) {
    let activeSearches = 0;
    let activeLoads = 0;

    async function searchPlaylists(keyword, page = 1, limit = 8, source = "all", options = {}) {
        const text = String(keyword ?? "").trim();
        if (!text || Buffer.byteLength(text, "utf8") > 512) {
            throw new Error("请输入歌单关键词，长度不超过512字节");
        }
        const sources = source === "all" ? [...Object.keys(providers), "wy"] : [source];
        if (sources.some((s) => s !== "wy" && !providers[s])) {
            throw new Error(`${SOURCE_NAMES[source] || "该"}歌单来源暂未接通，请使用QQ、酷我、咪咕或网易`);
        }
        if (activeSearches >= 4) throw new Error("在线歌单搜索繁忙，请稍后重试");
        activeSearches += 1;
        const signal = AbortSignal.any([
            AbortSignal.timeout(searchTimeoutMs),
            ...(options.signal ? [options.signal] : []),
        ]);
        try {
            const results = await Promise.allSettled(sources.map((s) => (s === "wy"
                ? abortable(searchNetease(text, page, limit), signal)
                : abortable(providers[s].search(text, page, limit, { signal }), signal))));
            const failedSources = [];
            const groups = results.map((result, index) => {
                if (result.status !== "fulfilled") {
                    failedSources.push(sources[index]);
                    return [];
                }
                const seen = new Set();
                return (Array.isArray(result.value?.playlists) ? result.value.playlists : [])
                    .slice(0, limit)
                    .map((item) => safeCandidate(item, sources[index]))
                    .filter((item) => {
                        if (!item || seen.has(item.id)) return false;
                        seen.add(item.id);
                        return true;
                    });
            });
            if (failedSources.length === sources.length) {
                throw new Error("在线歌单搜索暂时不可用，请稍后重试");
            }
            const playlists = [];
            for (let i = 0; i < limit && playlists.length < limit; i++) {
                for (const group of groups) {
                    if (group[i] && playlists.length < limit) playlists.push(group[i]);
                }
            }
            return { playlists, failedSources };
        } finally {
            activeSearches -= 1;
        }
    }

    async function loadPlaylist(input, source = "wy", options = {}) {
        if (source !== "wy" && source !== "lx-file" && !providers[source]) throw new Error("该歌单来源暂未接通");
        if (activeLoads >= 3) throw new Error("已有歌单正在导入，请稍后重试");
        const controller = new AbortController();
        const signal = AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(loadTimeoutMs),
            ...(options.signal ? [options.signal] : []),
        ]);
        activeLoads += 1;
        try {
            if (source === "wy") {
                const details = await abortable(loadNetease(input), signal);
                return { ...details, source, skippedCount: 0, truncatedCount: 0 };
            }
            const id = source === "lx-file" ? String(input?.id ?? "") : String(input ?? "");
            if (source !== "lx-file" && (!/^\d{1,20}$/.test(id) || /^0+$/.test(id))) {
                throw new Error("无法识别该平台歌单ID");
            }
            const details = source === "lx-file"
                ? input
                : await abortable(providers[source].details(id, { signal, maxTracks: MAX_TRACKS }), signal);
            const rawTracks = Array.isArray(details?.tracks) ? details.tracks : [];
            if (!rawTracks.length) throw new Error("歌单为空或暂时无法读取");
            const sliced = rawTracks.slice(0, MAX_TRACKS);
            const { tracks, skippedCount } = toLazyOrNativeTracks(sliced, source === "lx-file" ? "other" : source);
            if (!tracks.length) throw new Error("歌单中没有可播放曲目");
            const total = Math.max(rawTracks.length, safeCount(details.total));
            return {
                source,
                id,
                name: safeText(details.name) || "未命名歌单",
                tracks,
                trackCount: sliced.length,
                skippedCount,
                truncatedCount: Math.max(0, total - sliced.length),
            };
        } finally {
            activeLoads -= 1;
            controller.abort();
        }
    }

    const resolveImportedPlaylist = (list, options = {}) => loadPlaylist(list, "lx-file", options);
    return { searchPlaylists, loadPlaylist, resolveImportedPlaylist };
}

const online = createOnlinePlaylists();
export const searchPlaylists = online.searchPlaylists;
export const loadPlaylist = online.loadPlaylist;
export const resolveImportedPlaylist = online.resolveImportedPlaylist;
