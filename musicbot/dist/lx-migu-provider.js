import axios from "axios";
import { createHash } from "node:crypto";

// Independently implemented public-metadata adapter, using request/field contracts
// documented in LX Music Desktop (lyswhut and contributors, Apache-2.0):
// https://github.com/lyswhut/lx-music-desktop/blob/master/src/renderer/utils/musicSdk/mg/songList.js
// https://github.com/lyswhut/lx-music-desktop/blob/master/src/renderer/utils/musicSdk/mg/musicSearch.js
// https://github.com/lyswhut/lx-music-desktop/blob/master/src/renderer/utils/musicSdk/mg/musicInfo.js
// Upstream license: https://github.com/lyswhut/lx-music-desktop/blob/master/LICENSE
// The signature constants below are public upstream protocol constants, not user credentials.
// This adapter never requests audio URLs or evaluates upstream code.
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const SEARCH_ENDPOINT = "https://jadeite.migu.cn/music_search/v3/search/searchAll";
const SONGS_ENDPOINT = "https://app.c.nf.migu.cn/MIGUM3.0/resource/playlist/song/v2.0";
const INFO_ENDPOINT = "https://c.musicapp.migu.cn/MIGUM3.0/resource/playlist/v2.0";
const ALLOWED_ENDPOINTS = new Set([SEARCH_ENDPOINT, SONGS_ENDPOINT, INFO_ENDPOINT]);
const DETAIL_HEADERS = {
    "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 13_2_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.0.3 Mobile/15E148 Safari/604.1",
    Referer: "https://m.music.migu.cn/",
};

async function defaultRequestJson(url, options) {
    const response = await axios.get(url, options);
    return response.data;
}

function checkAbort(signal) {
    if (!signal?.aborted) return;
    const error = new Error("歌单请求已取消");
    error.name = "AbortError";
    throw error;
}

function identifier(value) {
    if (typeof value === "number" && !Number.isSafeInteger(value)) throw new Error("歌单ID无效");
    const id = String(value ?? "");
    if (!/^[1-9]\d{0,19}$/.test(id)) throw new Error("歌单ID无效");
    return id;
}

function text(value, fallback = "") {
    const raw = typeof value === "string" || typeof value === "number" ? String(value) : fallback;
    const clean = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
    let result = "";
    let bytes = 0;
    for (const char of clean) {
        bytes += Buffer.byteLength(char);
        if (bytes > 512) break;
        result += char;
    }
    return result;
}

function count(value, fallback = 0) {
    const number = Number(value);
    return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
}

function totalCount(value) {
    if (value == null || value === "") throw new Error("歌单响应格式无效");
    const number = count(value, -1);
    if (number < 0) throw new Error("歌单响应格式无效");
    return number;
}

function normalizeTrack(item) {
    const songId = identifier(item?.songId);
    const name = text(item?.songName);
    if (!name) throw new Error("歌曲信息不完整");
    const duration = Number(item.duration);
    const seconds = Number.isFinite(duration) && duration > 0 ? Math.floor(duration) : null;
    return {
        id: `mg_${songId}`,
        name,
        singer: text(Array.isArray(item.singerList)
            ? item.singerList.slice(0, 50).map((singer) => text(singer?.name)).filter(Boolean).join("、")
            : ""),
        source: "mg",
        interval: seconds == null ? null : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`,
        meta: { songId, albumName: text(item.album) },
    };
}

export function createMiguProvider({ requestJson = defaultRequestJson } = {}) {
    async function request(endpoint, params, headers, signal) {
        checkAbort(signal);
        if (!ALLOWED_ENDPOINTS.has(endpoint)) throw new Error("歌单请求地址无效");
        const url = new URL(endpoint);
        for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
        const raw = await requestJson(url.toString(), {
            headers,
            signal,
            proxy: false,
            timeout: 8000,
            maxRedirects: 0,
            maxContentLength: MAX_RESPONSE_BYTES,
            responseType: "text",
            transformResponse: [(body) => body],
            validateStatus: (status) => status === 200,
        });
        checkAbort(signal);
        if (typeof raw === "string" && Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) throw new Error("歌单响应过大");
        const body = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (body?.code !== "000000") throw new Error("歌单响应格式无效");
        return body;
    }

    async function safely(operation, signal) {
        try {
            checkAbort(signal);
            return await operation();
        } catch {
            checkAbort(signal);
            // Never propagate Axios errors: their config includes the request signature.
            throw new Error("咪咕歌单服务暂时不可用，请稍后重试");
        }
    }

    return {
        async search(keyword, page = 1, limit = 5, { signal } = {}) {
            if (typeof keyword !== "string" || !keyword.trim() || [...keyword].length > 200) throw new Error("歌单关键词须为1到200个字符");
            keyword = keyword.trim();
            page = Math.min(100, Math.max(1, count(page, 1)));
            limit = Math.min(50, Math.max(1, count(limit, 5)));
            return safely(async () => {
                const timestamp = String(Date.now());
                const deviceId = "963B7AA0D21511ED807EE5846EC87D20";
                const sign = createHash("md5")
                    .update(`${keyword}6cdc72a439cef99a3418d2a78aa28c73yyapp2d16148780a1dcc7408e06336b98cfd50${deviceId}${timestamp}`)
                    .digest("hex");
                const body = await request(SEARCH_ENDPOINT, {
                    isCorrect: 1, isCopyright: 1,
                    searchSwitch: JSON.stringify({ song: 0, album: 0, singer: 0, tagSong: 0, mvSong: 0, bestShow: 0, songlist: 1, lyricSong: 0 }),
                    pageSize: limit, text: keyword, pageNo: page, sort: 0, sid: "USS",
                }, {
                    uiVersion: "A_music_3.6.1", deviceId, timestamp, sign, channel: "0146921",
                    "User-Agent": "Mozilla/5.0 (Linux; U; Android 11.0.0; zh-cn; MI 11 Build/OPR1.170623.032) AppleWebKit/534.30 (KHTML, like Gecko) Version/4.0 Mobile Safari/534.30",
                }, signal);
                const result = (body.data ?? body).songListResultData;
                if (!Array.isArray(result?.result)) throw new Error("歌单响应格式无效");
                const playlists = result.result.slice(0, limit).map((item) => ({
                    id: identifier(item?.id), source: "mg", name: text(item?.name),
                    creator: text(item?.userName, "未知创建者"),
                    trackCount: count(item?.musicNum), playCount: count(item?.playNum),
                }));
                const total = totalCount(result.totalCount);
                return { playlists, total, hasMore: page * limit < total };
            }, signal);
        },

        async details(value, { signal, maxTracks = 500 } = {}) {
            const id = identifier(value);
            if (!Number.isInteger(maxTracks) || maxTracks < 1 || maxTracks > 500) throw new Error("歌单读取数量必须为1到500");
            return safely(async () => {
                // Keep a fixed page size so offsets do not shift on the final partial page.
                const pageSize = Math.min(50, maxTracks);
                const [infoBody, firstBody] = await Promise.all([
                    request(INFO_ENDPOINT, { playlistId: id }, DETAIL_HEADERS, signal),
                    request(SONGS_ENDPOINT, { pageNo: 1, pageSize, playlistId: id }, DETAIL_HEADERS, signal),
                ]);
                const name = text(infoBody.data?.title);
                if (!name || !Array.isArray(firstBody.data?.songList)) throw new Error("歌单响应格式无效");
                const total = totalCount(firstBody.data.totalCount);
                const expected = Math.min(total, maxTracks);
                const tracks = [];
                let pageBody = firstBody;
                for (let page = 1; tracks.length < expected; page++) {
                    if (page > Math.ceil(maxTracks / pageSize)) throw new Error("歌单分页数据不完整");
                    if (page > 1) pageBody = await request(SONGS_ENDPOINT, { pageNo: page, pageSize, playlistId: id }, DETAIL_HEADERS, signal);
                    const songs = pageBody.data?.songList;
                    if (!Array.isArray(songs) || totalCount(pageBody.data.totalCount) !== total) throw new Error("歌单分页数据发生变化");
                    const required = Math.min(pageSize, expected - tracks.length);
                    if (songs.length < required) throw new Error("歌单分页数据不完整");
                    tracks.push(...songs.slice(0, required).map(normalizeTrack));
                }
                return { id, source: "mg", name, tracks, total, truncated: tracks.length < total };
            }, signal);
        },
    };
}
