import axios from "axios";

// Request/field compatibility reference: LX Music Desktop's Apache-2.0 sources.
// https://github.com/lyswhut/lx-music-desktop/blob/master/src/renderer/utils/musicSdk/tx/songList.js
// https://github.com/lyswhut/lx-music-desktop/blob/master/src/renderer/utils/musicSdk/kw/songList.js
// This adapter only reads public playlist metadata. It never requests audio URLs.
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const LABELS = { tx: "QQ音乐", kw: "酷我" };

async function defaultRequestJson(url, { headers, signal } = {}) {
    const response = await axios.get(url, {
        headers,
        signal,
        proxy: false,
        timeout: 8000,
        maxRedirects: 0,
        maxContentLength: MAX_RESPONSE_BYTES,
        responseType: "text",
        transformResponse: [(body) => body],
    });
    return response.data;
}

function parseBody(body, allowSingleQuotes = false) {
    if (typeof body !== "string") return body;
    if (Buffer.byteLength(body) > MAX_RESPONSE_BYTES) throw new Error("响应过大");
    try { return JSON.parse(body); } catch { /* Kuwo also returns single-quoted strings. */ }
    if (!allowSingleQuotes) throw new Error("响应格式无效");
    // Convert string delimiters only, then use JSON.parse. No code evaluation or JSONP.
    let output = "";
    let quote = null;
    for (let index = 0; index < body.length; index++) {
        const char = body[index];
        if (!quote) {
            if (char === "'" || char === '"') {
                quote = char;
                output += '"';
            } else output += char;
            continue;
        }
        if (char === "\\") {
            const next = body[++index];
            if (next === undefined) throw new Error("响应格式无效");
            output += quote === "'" && next === "'" ? "'" : `\\${next}`;
        } else if (char === quote && (quote === '"' || /^\s*[:,}\]]/.test(body.slice(index + 1)) || index === body.length - 1)) {
            quote = null;
            output += '"';
        } else {
            output += char === '"' ? '\\"' : char;
        }
    }
    if (quote) throw new Error("响应格式无效");
    return JSON.parse(output);
}

function text(value, fallback = "") {
    const entities = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };
    return String(value ?? fallback)
        .replace(/<\/?(?:em|span|b|strong)(?:\s[^>]*)?>/gi, "")
        .replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|nbsp);/gi, (match, entity) => {
            if (entity[0] !== "#") return entities[entity.toLowerCase()] ?? match;
            const code = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
            return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
        })
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .trim().slice(0, 512);
}

function count(value, fallback = 0) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

function playlistId(value) {
    const id = String(value ?? "");
    if (!/^[1-9]\d{0,19}$/.test(id)) throw new Error("歌单ID无效");
    return id;
}

function pageOptions(page, limit) {
    return { page: Math.min(100, Math.max(1, count(page, 1))), limit: Math.min(50, Math.max(1, count(limit, 5))) };
}

function trackLimit(value) {
    if (!Number.isInteger(value) || value < 1 || value > 500) throw new Error("歌单读取数量必须为1到500");
    return value;
}

function interval(seconds) {
    const value = count(seconds);
    return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
}

function makeUrl(base, params) {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value));
    return url.toString();
}

function normalizeTrack(source, item) {
    const tx = source === "tx";
    const id = String(tx ? item.mid ?? item.id : item.id ?? "");
    const name = text(tx ? item.title ?? item.name : item.name);
    if (!id || !name) throw new Error("歌曲信息不完整");
    return {
        id: `${source}_${id}`,
        source,
        name,
        singer: text(tx ? (Array.isArray(item.singer) ? item.singer.map((singer) => text(singer.name)).join("、") : "") : item.artist).replace(source === "kw" ? /&/g : /$^/g, "、"),
        interval: interval(tx ? item.interval : item.duration),
        meta: { songId: id, albumName: text(tx ? item.album?.name : item.album) },
    };
}

export function createLxProviders({ requestJson = defaultRequestJson } = {}) {
    async function request(source, url, options) {
        try {
            return parseBody(await requestJson(url, options), source === "kw");
        } catch {
            if (options?.signal?.aborted) {
                const error = new Error("歌单请求已取消");
                error.name = "AbortError";
                throw error;
            }
            throw new Error(`${LABELS[source]}歌单服务暂时不可用，请稍后重试`);
        }
    }
    function provider(source, implementation) {
        return Object.fromEntries(Object.entries(implementation).map(([name, fn]) => [name, async (...args) => {
            try { return await fn(...args); }
            catch (error) {
                if (error?.name === "AbortError") throw error;
                throw new Error(`${LABELS[source]}歌单服务暂时不可用，请稍后重试`);
            }
        }]));
    }
    return {
        tx: provider("tx", {
            async search(keyword, page = 1, limit = 5, { signal } = {}) {
                ({ page, limit } = pageOptions(page, limit));
                const body = await request("tx", makeUrl("https://c.y.qq.com/soso/fcgi-bin/client_music_search_songlist", {
                    page_no: page - 1, num_per_page: limit, format: "json", query: keyword,
                    remoteplace: "txt.yqq.playlist", inCharset: "utf8", outCharset: "utf-8",
                }), { signal, headers: { "User-Agent": "Mozilla/5.0", Referer: "https://y.qq.com/portal/search.html" } });
                if (body?.code !== 0 || !Array.isArray(body.data?.list)) throw new Error("响应格式无效");
                const playlists = body.data.list.slice(0, limit).map((item) => ({
                    id: playlistId(item.dissid), source: "tx", name: text(item.dissname),
                    creator: text(item.creator?.name, "未知创建者"), trackCount: count(item.song_count), playCount: count(item.listennum),
                }));
                const total = count(body.data.sum, playlists.length);
                return { playlists, total, hasMore: page * limit < total };
            },
            async details(value, { signal, maxTracks = 500 } = {}) {
                const id = playlistId(value);
                trackLimit(maxTracks);
                const body = await request("tx", makeUrl("https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg", {
                    type: 1, json: 1, utf8: 1, onlysong: 0, new_format: 1, disstid: id,
                    loginUin: 0, hostUin: 0, format: "json", inCharset: "utf8", outCharset: "utf-8",
                    notice: 0, platform: "yqq.json", needNewCode: 0, song_begin: 0, song_num: maxTracks,
                }), { signal, headers: { Origin: "https://y.qq.com", Referer: `https://y.qq.com/n/yqq/playsquare/${id}.html` } });
                const detail = body?.cdlist?.[0];
                if (body?.code !== 0 || !Array.isArray(detail?.songlist)) throw new Error("响应格式无效");
                const tracks = detail.songlist.slice(0, maxTracks).map((item) => normalizeTrack("tx", item));
                const total = Math.max(count(detail.total_song_num), count(detail.songnum), detail.songlist.length);
                return { id, source: "tx", name: text(detail.dissname), tracks, total, truncated: tracks.length < total };
            },
        }),
        kw: provider("kw", {
            async search(keyword, page = 1, limit = 5, { signal } = {}) {
                ({ page, limit } = pageOptions(page, limit));
                const body = await request("kw", makeUrl("https://search.kuwo.cn/r.s", {
                    all: keyword, pn: page - 1, rn: limit, rformat: "json", encoding: "utf8", ver: "mbox",
                    vipver: "MUSIC_8.7.7.0_BCS37", plat: "pc", devid: "28156413", ft: "playlist", pay: 0, needliveshow: 0,
                }), { signal });
                if (!Array.isArray(body?.abslist)) throw new Error("响应格式无效");
                const playlists = body.abslist.slice(0, limit).map((item) => ({
                    id: playlistId(item.playlistid), source: "kw", name: text(item.name),
                    creator: text(item.nickname, "未知创建者"), trackCount: count(item.songnum), playCount: count(item.playcnt),
                }));
                const total = count(body.TOTAL, playlists.length);
                return { playlists, total, hasMore: page * limit < total };
            },
            async details(value, { signal, maxTracks = 500 } = {}) {
                const id = playlistId(value);
                trackLimit(maxTracks);
                const body = await request("kw", makeUrl("https://nplserver.kuwo.cn/pl.svc", {
                    op: "getlistinfo", pid: id, pn: 0, rn: maxTracks, encode: "utf8", keyset: "pl2012",
                    identity: "kuwo", pcmp4: 1, vipver: "MUSIC_9.0.5.0_W1", newver: 1,
                }), { signal });
                if (body?.result !== "ok" || !Array.isArray(body.musiclist)) throw new Error("响应格式无效");
                const tracks = body.musiclist.slice(0, maxTracks).map((item) => normalizeTrack("kw", item));
                const total = Math.max(count(body.total), body.musiclist.length);
                return { id, source: "kw", name: text(body.title), tracks, total, truncated: tracks.length < total };
            },
        }),
    };
}
