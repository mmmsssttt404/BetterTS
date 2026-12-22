// 网易云音乐元数据与流适配器：搜索、直链解析（跳过不完整试听片段）、单曲详情与扫码登录。
import api from "NeteaseCloudMusicApi";
import { readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./config.js";

const COOKIE_FILE = join(dataDir, "netease-cookie.txt");
const REQUESTED_AUDIO_LEVEL = "lossless";
let cookie = existsSync(COOKIE_FILE) ? readFileSync(COOKIE_FILE, "utf8").trim() : "";

function mapNeteaseSong(s) {
    const fee = Number(s?.fee ?? 0);
    const noCopyright = Boolean(s?.noCopyrightRcmd);
    const pic = s?.al?.picUrl || s?.album?.picUrl || "";
    return {
        id: s.id,
        source: "netease",
        name: s.name || "未知歌曲",
        artist: (s.ar ?? s.artists ?? []).map((a) => a.name).filter(Boolean).join("/") || "未知",
        album: s.al?.name || s.album?.name || "",
        durationMs: Number(s.dt ?? s.duration ?? 0),
        coverUrl: pic ? `${pic}?param=120y120` : "",
        fee,
        isVip: fee === 1 || fee === 4,
        noCopyright,
    };
}

export async function search(keyword, page = 1, limit = 10) {
    const offset = (page - 1) * limit;
    const res = await api.cloudsearch({ keywords: keyword, limit, offset, cookie });
    const body = res.body;
    const songs = body?.result?.songs ?? [];
    const total = Number(body?.result?.songCount ?? 0);
    return {
        tracks: songs.map(mapNeteaseSong),
        hasMore: offset + songs.length < total,
    };
}

export async function songDetail(id) {
    const num = Number(id);
    if (!Number.isSafeInteger(num) || num <= 0) {
        throw new Error("网易云歌曲ID无效");
    }
    const res = await api.song_detail({ ids: String(num), cookie });
    const s = res.body?.songs?.[0];
    if (!s) throw new Error("未找到该网易云歌曲");
    return mapNeteaseSong(s);
}

function albumArtist(album) {
    const artists = (album?.artists ?? []).map((artist) => artist.name).filter(Boolean).join("/");
    return album?.artist?.name || artists || "未知";
}

export async function searchAlbums(keyword, page = 1, limit = 10) {
    const offset = (page - 1) * limit;
    const res = await api.cloudsearch({
        keywords: keyword,
        type: 10,
        limit,
        offset,
        cookie,
    });
    const body = res.body;
    const albums = body?.result?.albums ?? [];
    const total = Number(body?.result?.albumCount ?? 0);
    return {
        albums: albums.map((album) => ({
            id: album.id,
            name: album.name,
            artist: albumArtist(album),
            trackCount: Number(album.size ?? 0),
            publishTime: Number(album.publishTime ?? 0),
        })),
        hasMore: offset + albums.length < total,
    };
}

export async function searchPlaylists(keyword, page = 1, limit = 10) {
    const requestedPage = Number(page);
    const requestedLimit = Number(limit);
    const pageNumber = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const limitNumber = Number.isSafeInteger(requestedLimit) && requestedLimit > 0 ? Math.min(50, requestedLimit) : 10;
    const requestedOffset = (pageNumber - 1) * limitNumber;
    const offset = Number.isSafeInteger(requestedOffset) ? requestedOffset : 0;
    const res = await api.cloudsearch({
        keywords: keyword,
        type: 1000,
        limit: limitNumber,
        offset,
        cookie,
    });
    const body = res.body;
    const playlists = Array.isArray(body?.result?.playlists) ? body.result.playlists : [];
    const rawTotal = body?.result?.playlistCount;
    const total = Number(rawTotal);
    const hasKnownTotal = rawTotal !== null && rawTotal !== undefined && rawTotal !== "" && Number.isFinite(total) && total >= 0;
    const candidates = playlists.flatMap((item) => {
        const id = Number(item?.id);
        if (!Number.isSafeInteger(id) || id <= 0) return [];
        return [{
            id,
            name: String(item?.name ?? "").trim() || `歌单 ${id}`,
            creator: String(item?.creator?.nickname ?? "").trim() || "未知创建者",
            trackCount: Math.max(0, Math.floor(Number(item?.trackCount) || 0)),
            playCount: Math.max(0, Math.floor(Number(item?.playCount) || 0)),
        }];
    });
    return {
        playlists: candidates,
        hasMore: hasKnownTotal ? offset + playlists.length < total : playlists.length === limitNumber,
    };
}

export async function albumDetails(albumId) {
    const id = Number(albumId);
    if (!Number.isInteger(id) || id <= 0) {
        throw new Error("无法识别专辑ID");
    }
    const res = await api.album({ id, cookie });
    const body = res.body;
    const album = body?.album;
    const songs = body?.songs ?? [];
    if (songs.length === 0) {
        throw new Error("专辑为空或无法访问");
    }
    return {
        id,
        name: album?.name || `专辑${id}`,
        artist: albumArtist(album),
        tracks: songs.map(mapNeteaseSong),
    };
}

const LEVEL_MAP = {
    lossless: "lossless",
    exhigh: "exhigh",
    higher: "higher",
    standard: "standard",
};

export async function streamInfo(id, { expectedDurationMs = 0, qualityPref = "lossless" } = {}) {
    const level = LEVEL_MAP[qualityPref] || REQUESTED_AUDIO_LEVEL;
    let res;
    try {
        res = await api.song_url_v1({ id, level, cookie, crypto: "weapi" });
    } catch (error) {
        if (Number(error?.body?.code) !== -460) throw error;
        res = await api.song_url_v1({ id, level, cookie, crypto: "eapi" });
    }
    const body = res.body;
    const source = body?.data?.[0];
    const url = source?.url ?? null;
    if (!url) {
        const err = new Error(cookie ? "网易云无可用完整音源（无版权或需付费）" : "网易云无可用音源（VIP需登录）");
        err.isUnavailable = true;
        throw err;
    }
    // CRITICAL FIX: Detect 30s VIP trial clips so multi-source fallback replaces them with full tracks!
    const trial = source?.freeTrialInfo;
    const returnedMs = Number(source?.time || 0);
    const looksLikeShortTrial = expectedDurationMs > 65_000 && returnedMs > 0 && returnedMs < 46_000;
    if ((trial && (Number(trial.end || 0) > 0 || Number(trial.start || 0) >= 0)) || looksLikeShortTrial) {
        console.log(`网易云仅返回试听片段(${Math.round(returnedMs / 1000)}s)，拒绝试听并切换其他音源: id=${id}`);
        const err = new Error("网易云仅返回30秒试听片段");
        err.isTrial = true;
        err.fallbackUrl = url;
        throw err;
    }
    const fmt = String(source.type || "").toLowerCase();
    const bitrateKbps = Math.round(Number(source.br || 0) / 1000);
    console.log(`网易云音源：请求 ${level}，返回 ${source.level ?? "未知"} ${source.br ?? 0}bps ${source.type ?? "未知"}`);
    return {
        url,
        bitrateKbps,
        format: fmt || "audio",
        level: String(source.level || level),
        quality: fmt === "flac"
            ? (bitrateKbps > 0 ? `FLAC ${bitrateKbps}k` : "FLAC 无损")
            : (bitrateKbps > 0 ? `${(fmt || "MP3").toUpperCase()} ${bitrateKbps}k` : "标准"),
    };
}

export async function streamUrl(id) {
    return (await streamInfo(id)).url;
}

export async function lyricsDetailed(id) {
    const num = Number(id);
    if (!Number.isSafeInteger(num) || num <= 0) return null;
    try {
        let body = null;
        if (typeof api.lyric_new === "function") {
            try {
                const resNew = await api.lyric_new({ id: num, cookie });
                body = resNew?.body || null;
            } catch {}
        }
        if (!body || (!body.lrc?.lyric && !body.yrc?.lyric)) {
            const res = await api.lyric({ id: num, cookie });
            body = res?.body || null;
        }
        if (!body || body.nolyric || body.pureMusic) {
            return { lrc: "", tlyric: "", romalrc: "", yrc: "", pureMusic: Boolean(body?.pureMusic) };
        }
        return {
            lrc: String(body?.lrc?.lyric ?? ""),
            tlyric: String(body?.tlyric?.lyric ?? ""),
            romalrc: String(body?.romalrc?.lyric ?? ""),
            yrc: String(body?.yrc?.lyric ?? ""),
            pureMusic: false,
        };
    } catch {
        return null;
    }
}

export async function lyrics(id) {
    const d = await lyricsDetailed(id);
    return d?.lrc || "";
}

export async function coverImage(id) {
    try {
        const res = await api.song_detail({ ids: String(id), cookie });
        const picUrl = res.body?.songs?.[0]?.al?.picUrl;
        if (!picUrl) return null;
        const img = await fetch(`${picUrl}?param=300y300`, { signal: AbortSignal.timeout(5000) });
        if (!img.ok) return null;
        return Buffer.from(await img.arrayBuffer());
    } catch {
        return null;
    }
}

const PLAYLIST_MAX_TRACKS = 500;
function parsePlaylistId(input) {
    const value = String(input ?? "").trim();
    const fromUrl = value.match(/[?&]id=(\d+)(?=[&#]|$)/u);
    const raw = fromUrl ? fromUrl[1] : value;
    if (!/^\d+$/u.test(raw)) {
        throw new Error("无法识别歌单，请粘贴歌单链接或数字 ID");
    }
    const id = Number(raw);
    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error("无法识别歌单，请粘贴歌单链接或数字 ID");
    }
    return id;
}

export async function playlist(idOrUrl) {
    const id = parsePlaylistId(idOrUrl);
    const [detailRes, tracksRes] = await Promise.all([
        api.playlist_detail({ id, cookie }),
        api.playlist_track_all({ id, limit: PLAYLIST_MAX_TRACKS, cookie }),
    ]);
    const name = detailRes.body?.playlist?.name ?? `歌单 ${id}`;
    const songs = tracksRes.body?.songs ?? [];
    if (songs.length === 0) {
        throw new Error("歌单为空或无法访问（私密歌单需登录对应账号）");
    }
    return {
        id,
        name,
        tracks: songs.map(mapNeteaseSong),
    };
}

export async function qrStart() {
    const keyRes = await api.login_qr_key({});
    const key = keyRes.body?.data?.unikey;
    if (!key) throw new Error("获取二维码 key 失败");
    const qrRes = await api.login_qr_create({ key, qrimg: true });
    const qrimg = qrRes.body?.data?.qrimg;
    if (!qrimg) throw new Error("生成二维码失败");
    return { key, qrimg };
}

export async function qrCheck(key) {
    const res = await api.login_qr_check({ key });
    const body = res.body;
    const code = Number(body?.code ?? 0);
    if (code === 803 && body.cookie) {
        cookie = String(body.cookie);
        writeFileSync(COOKIE_FILE, cookie, { mode: 0o600 });
    }
    const messages = {
        800: "二维码已过期，请重新生成",
        801: "等待扫码",
        802: "已扫码，请在手机上确认",
        803: "登录成功",
    };
    return { code, message: messages[code] ?? `未知状态 ${code}` };
}

export async function profile() {
    if (!cookie) return { loggedIn: false };
    const res = await api.login_status({ cookie });
    const data = res.body?.data;
    const prof = data?.profile;
    if (!prof) return { loggedIn: false };
    return {
        loggedIn: true,
        nickname: prof.nickname ?? "未知用户",
        vip: (prof.vipType ?? 0) > 0 || (data?.account?.vipType ?? 0) > 0,
    };
}

export function logout() {
    cookie = "";
    rmSync(COOKIE_FILE, { force: true });
}
