// Self-hosted multi-source recommendation engine:
// Local backend builds the channel taste profile (history.json + stats.json + saved playlists),
// recalls per-platform natively (Bilibili archive/related, NetEase simi_song/artist, YouTube cached search,
// plus local throwbacks), then filters, deduplicates, diversifies, and mixes proportionally.
import NeteaseApi from "NeteaseCloudMusicApi";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { dataDir } from "./config.js";
import { cleanTrackQuery } from "./lyrics-service.js";
import { isBiliId, isYtId, searchYoutube } from "./ytdlp-source.js";

const COOKIE_FILE = join(dataDir, "netease-cookie.txt");
const STATS_FILE = join(dataDir, "stats.json");
const CACHE_TTL_MS = 10 * 60_000;
const FOR_YOU_TTL_MS = 4 * 60_000;
const BILI_REL_TTL_MS = 15 * 60_000;
const YT_REL_TTL_MS = 30 * 60_000;
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

const NOISE_TITLE_RE = /天气预报|严寒|降温|降雨|暴雨|台风|气温|零下|℃|新闻联播|早间新闻|时政|财经|股票|基金|开箱|评测|直播回放|装机|教程|考研|真题|讲座/;
const NOISE_TNAME_RE = /科普|财经|时政|资讯|数码|硬件|汽车|家居|美食|运动|健康|法律|职场|校园|教程|科学/;
const MUSIC_TNAME_RE = /音乐|MV|原创|翻唱|演奏|电台|VOCALOID|乐评|现场|Hi-Res|说唱|纯音|BGM/i;
const GENERIC_ARTIST_RE = /^(未知|未知歌手|b站up主|youtube|fm|various|various artists|群星)$/i;

let homeBaseCache = null;
let homeBaseCacheAt = 0;
let forYouCache = null;
let forYouCacheSig = "";
let forYouCacheAt = 0;
let refreshRound = 0;
const playlistCache = new Map(); // id -> { data, at }
const seedWyIdCache = new Map(); // query -> number
const biliRelatedCache = new Map(); // bvid -> { items, at }
const ytRelatedCache = new Map(); // key -> { items, at }
const ytInflights = new Set();

function loadCookie() {
    try {
        return existsSync(COOKIE_FILE) ? readFileSync(COOKIE_FILE, "utf8").trim() : "";
    } catch {
        return "";
    }
}

function loadPlayCounts() {
    const counts = new Map();
    try {
        if (!existsSync(STATS_FILE)) return counts;
        const raw = JSON.parse(readFileSync(STATS_FILE, "utf8"));
        const songs = raw?.allTime?.songs || {};
        for (const [key, item] of Object.entries(songs)) {
            const id = String(item?.id ?? key);
            const c = Number(item?.count || 0);
            if (id && c > 0) counts.set(id, c);
        }
    } catch {}
    return counts;
}

function fmtCount(n) {
    const num = Number(n || 0);
    if (num >= 100_000_000) return (num / 100_000_000).toFixed(1) + "亿";
    if (num >= 10_000) return Math.round(num / 10_000) + "万";
    return String(num);
}

function shortLabel(name, max = 12) {
    const clean = String(name || "")
        .replace(/【[^】]*】|\[[^\]]*\]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .split(/[：:｜|（(]/)[0]
        .trim() || String(name || "").trim();
    return clean.length > max ? clean.slice(0, max) : clean;
}

function isNoiseTrack(track) {
    if (!track) return true;
    const text = `${track.name || ""} ${track.artist || ""}`;
    return NOISE_TITLE_RE.test(text);
}

function trackSource(track) {
    if (!track) return "other";
    const id = String(track.id ?? "");
    if (track.isLive || id.startsWith("fm:")) return "radio";
    if (isBiliId(id) || track.source === "bilibili" || track.resolvedSource === "bilibili") return "bilibili";
    if (isYtId(id) || track.source === "youtube" || track.resolvedSource === "youtube") return "youtube";
    if (/^\d+$/.test(id) || track.source === "netease" || track.resolvedSource === "netease") return "netease";
    if (id.startsWith("mdl:") || track.source === "musicdl") return "musicdl";
    return "other";
}

function extractBvid(track) {
    const id = String(track?.id || "");
    const m = id.match(/^bili:(BV[0-9A-Za-z]{10})/i);
    return m ? m[1] : "";
}

function normPlaylistCard(p, tagOverride = "") {
    return {
        id: String(p.id),
        name: String(p.name || "精选歌单").trim(),
        coverUrl: String(p.coverImgUrl || p.picUrl || "").replace(/^http:\/\//i, "https://"),
        description: String(p.copywriter || p.description || "").replace(/\s+/g, " ").trim().slice(0, 90),
        tag: tagOverride || String(p.tag || (Array.isArray(p.tags) ? p.tags[0] : "") || "精选"),
        playCount: fmtCount(p.playCount),
        trackCount: Number(p.trackCount || 0),
        creator: String(p.creator?.nickname || "编辑精选"),
    };
}

function normSong(s, reason = "") {
    const fee = Number(s.fee ?? 0);
    const noCopyright = Number(s.noCopyrightRcmd?.type ?? 0) > 0;
    const pic = String((s.al || s.album)?.picUrl || "").replace(/^http:\/\//i, "https://");
    return {
        id: Number(s.id),
        source: "netease",
        name: String(s.name || "未知歌曲"),
        artist: Array.isArray(s.ar || s.artists)
            ? (s.ar || s.artists).map((a) => a.name).filter(Boolean).join(" / ") || "未知歌手"
            : "未知歌手",
        album: String((s.al || s.album)?.name || ""),
        durationMs: Number(s.dt ?? s.duration ?? 0),
        coverUrl: pic,
        fee,
        isVip: fee === 1 || fee === 4,
        noCopyright,
        ...(reason ? { reason } : {}),
    };
}

function normKey(name, artist) {
    const n = String(name || "").toLowerCase().replace(/【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）/g, "").replace(/[^\p{L}\p{N}]+/gu, "");
    const a = String(artist || "").toLowerCase().split(/[/,&、]/)[0].replace(/[^\p{L}\p{N}]+/gu, "");
    return `${n}|${a}`;
}

function titleMatches(queryTitle, candidateTitle) {
    const norm = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
    const q = norm(queryTitle);
    const c = norm(candidateTitle);
    if (!q || !c) return false;
    if (q === c || c.includes(q) || q.includes(c)) return true;
    const qTokens = String(queryTitle || "").toLowerCase().split(/[^a-z0-9\u4e00-\u9fa5]+/).filter((t) => t.length >= 2);
    if (!qTokens.length) return false;
    const hits = qTokens.filter((t) => c.includes(t)).length;
    return hits / qTokens.length >= 0.6;
}

function rotateAndShuffle(arr, seed, shuffle = false) {
    const copy = [...arr];
    if (!copy.length) return copy;
    if (shuffle) {
        for (let i = copy.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [copy[i], copy[j]] = [copy[j], copy[i]];
        }
        return copy;
    }
    const shift = seed % copy.length;
    return shift ? [...copy.slice(shift), ...copy.slice(0, shift)] : copy;
}

/** Strict NetEase seed resolver — ONLY used for NetEase/musicdl tracks, NEVER for Bilibili/YouTube videos. */
async function resolveSeedNeteaseId(track, opts) {
    if (!track) return 0;
    const src = trackSource(track);
    if (src === "bilibili" || src === "youtube" || src === "radio") return 0;
    if (typeof track.id === "number" && track.id > 0) return track.id;
    if (/^\d+$/.test(String(track.id || ""))) return Number(track.id);
    if (track.wyId && Number(track.wyId) > 0) return Number(track.wyId);
    const cleaned = cleanTrackQuery(track);
    if (!cleaned.query) return 0;
    if (seedWyIdCache.has(cleaned.query)) return seedWyIdCache.get(cleaned.query);
    try {
        const sr = await Promise.race([
            NeteaseApi.cloudsearch({ ...opts, keywords: cleaned.query, limit: 3 }),
            new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 2500)),
        ]);
        const songs = sr?.body?.result?.songs || [];
        const matched = songs.find((s) => titleMatches(cleaned.title || track.name, s.name));
        const id = Number(matched?.id || 0);
        if (seedWyIdCache.size > 120) seedWyIdCache.delete(seedWyIdCache.keys().next().value);
        seedWyIdCache.set(cleaned.query, id);
        return id;
    } catch {
        return 0;
    }
}

/** Native Bilibili related-video recall (~100-160ms, no cookie needed). */
async function fetchBiliRelated(seedTrack, { forceRefresh = false } = {}) {
    const bvid = extractBvid(seedTrack);
    if (!bvid) return [];
    const now = Date.now();
    const cached = biliRelatedCache.get(bvid);
    if (!forceRefresh && cached && now - cached.at < BILI_REL_TTL_MS) {
        return cached.items;
    }
    const seedLabel = shortLabel(seedTrack.name, 12);
    const url = `https://api.bilibili.com/x/web-interface/archive/related?bvid=${encodeURIComponent(bvid)}`;
    try {
        const res = await fetch(url, {
            headers: { "User-Agent": UA, Referer: "https://www.bilibili.com/" },
            signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return cached?.items || [];
        const json = await res.json();
        const raw = Array.isArray(json?.data) ? json.data : [];
        const scored = [];
        for (const x of raw) {
            const relBv = String(x?.bvid || "").trim();
            const dur = Number(x?.duration || 0);
            const title = String(x?.title || "").replace(/<[^>]+>/g, "").trim();
            const owner = String(x?.owner?.name || "B站UP主").trim();
            const tname = String(x?.tname || "B站").trim();
            if (!relBv || !title || dur < 60 || dur > 36_000) continue; // skip <60s shorts and >10h mega packs
            if (NOISE_TITLE_RE.test(title) || NOISE_TNAME_RE.test(tname)) continue;
            const views = Number(x?.stat?.view || 0);
            const isMusicCat = MUSIC_TNAME_RE.test(tname) || /FM|电台|歌单|原声|BGM|Hi-Res|无损|OST|MV|翻译/i.test(title);
            const score = (isMusicCat ? 6 : 0) + (dur >= 120 && dur <= 12_000 ? 3 : 0) + Math.min(5, Math.log10(Math.max(10, views)));
            scored.push({
                score,
                track: {
                    id: `bili:${relBv}`,
                    source: "bilibili",
                    name: title,
                    artist: owner,
                    album: tname,
                    durationMs: dur * 1000,
                    coverUrl: String(x?.pic || "").replace(/^http:\/\//i, "https://"),
                    reason: `B站相关 · ${seedLabel}`,
                },
            });
        }
        scored.sort((a, b) => b.score - a.score);
        const items = scored.slice(0, 24).map((x) => x.track);
        if (biliRelatedCache.size > 40) biliRelatedCache.delete(biliRelatedCache.keys().next().value);
        biliRelatedCache.set(bvid, { items, at: now });
        return items;
    } catch {
        return cached?.items || [];
    }
}

/** Lightweight YouTube related recall: reads cache immediately and warms in background so /api/discover stays fast. */
function getYtRelatedCached(seedTrack) {
    if (!seedTrack) return [];
    const q = shortLabel(seedTrack.name, 28);
    if (!q || isNoiseTrack(seedTrack)) return [];
    const key = q.toLowerCase();
    const cached = ytRelatedCache.get(key);
    const stale = !cached || Date.now() - cached.at > YT_REL_TTL_MS;
    if (stale && !ytInflights.has(key)) {
        ytInflights.add(key);
        void searchYoutube(q, 8)
            .then((res) => {
                const tracks = (res?.tracks || [])
                    .filter((t) => t && t.durationMs >= 60_000 && t.durationMs <= 36_000_000 && !isNoiseTrack(t))
                    .map((t) => ({ ...t, reason: `YT相关 · ${shortLabel(seedTrack.name, 10)}` }));
                if (tracks.length) {
                    if (ytRelatedCache.size > 20) ytRelatedCache.delete(ytRelatedCache.keys().next().value);
                    ytRelatedCache.set(key, { items: tracks, at: Date.now() });
                }
            })
            .catch(() => {})
            .finally(() => ytInflights.delete(key));
    }
    return cached?.items || [];
}

/** Build the channel's own taste profile from local history.json + stats.json + saved playlists. */
function buildChannelProfile(history, favTracks) {
    const playCounts = loadPlayCounts();
    const recentRaw = (Array.isArray(history) ? history : []).filter((t) => t && !t.isLive).slice(0, 80);
    const favPool = (Array.isArray(favTracks) ? favTracks : []).filter((t) => t && !t.isLive).slice(0, 80);

    // Deduplicate all known tracks while keeping recency rank, cumulative play count, and favorite status
    const byId = new Map();
    const sourceWeights = { bilibili: 0, netease: 0, youtube: 0 };
    const verifiedArtistScores = new Map(); // ONLY real music artists (netease / musicdl), never B站 UP主!

    const bumpVerifiedArtist = (rawArtist, weight) => {
        for (const raw of String(rawArtist || "").split(/[/,&、]/)) {
            const a = raw.trim();
            if (!a || a.length < 2 || GENERIC_ARTIST_RE.test(a)) continue;
            verifiedArtistScores.set(a, (verifiedArtistScores.get(a) || 0) + weight);
        }
    };

    recentRaw.forEach((t, idx) => {
        const id = String(t.id ?? "");
        if (!id) return;
        const src = trackSource(t);
        const recency = Math.max(1, 10 - idx * 0.35);
        if (!isNoiseTrack(t)) {
            if (src === "bilibili") sourceWeights.bilibili += recency;
            else if (src === "netease" || src === "musicdl") sourceWeights.netease += recency;
            else if (src === "youtube") sourceWeights.youtube += recency;
        }
        if ((src === "netease" || src === "musicdl") && !isNoiseTrack(t)) {
            bumpVerifiedArtist(t.artist, recency);
        }
        if (!byId.has(id)) {
            byId.set(id, {
                track: t,
                src,
                idx,
                playCount: Math.max(1, playCounts.get(id) || 1),
                isFav: false,
                noise: isNoiseTrack(t),
            });
        }
    });

    for (const t of favPool) {
        const id = String(t.id ?? "");
        if (!id) continue;
        const src = trackSource(t);
        if (!isNoiseTrack(t)) {
            if (src === "bilibili") sourceWeights.bilibili += 4;
            else if (src === "netease" || src === "musicdl") sourceWeights.netease += 4;
            else if (src === "youtube") sourceWeights.youtube += 4;
            if (src === "netease" || src === "musicdl") bumpVerifiedArtist(t.artist, 3.5);
        }
        const existing = byId.get(id);
        if (existing) existing.isFav = true;
        else {
            byId.set(id, {
                track: t,
                src,
                idx: 90,
                playCount: playCounts.get(id) || 0,
                isFav: true,
                noise: isNoiseTrack(t),
            });
        }
    }

    const validEntries = [...byId.values()].filter((e) => !e.noise && e.src !== "radio");
    const scoreSeed = (e) => Math.log1p(e.playCount) * 4 + Math.max(0.5, 10 - e.idx * 0.35) + (e.isFav ? 5 : 0);

    const biliSeeds = validEntries
        .filter((e) => e.src === "bilibili" && extractBvid(e.track))
        .sort((a, b) => scoreSeed(b) - scoreSeed(a))
        .slice(0, 3)
        .map((e) => e.track);

    const wySeeds = validEntries
        .filter((e) => e.src === "netease" || e.src === "musicdl")
        .sort((a, b) => scoreSeed(b) - scoreSeed(a))
        .slice(0, 3)
        .map((e) => e.track);

    const ytSeeds = validEntries
        .filter((e) => e.src === "youtube")
        .sort((a, b) => scoreSeed(b) - scoreSeed(a))
        .slice(0, 2)
        .map((e) => e.track);

    const topArtists = [...verifiedArtistScores.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([name]) => name);

    // Local throwbacks / favorites (exclude the very latest 2 tracks so we don't echo what's just playing)
    const headIds = new Set(recentRaw.slice(0, 2).map((t) => String(t.id)));
    const localReplays = validEntries
        .filter((e) => !headIds.has(String(e.track.id)))
        .map((e) => ({
            score: Math.log1p(e.playCount) * 3 + Math.min(8, e.idx * 0.7) + (e.isFav ? 4 : 0),
            track: {
                ...e.track,
                reason: e.playCount >= 2 ? `频道常听 · 播过 ${e.playCount} 次` : "频道回味 · 很久没放",
            },
        }))
        .sort((a, b) => b.score - a.score)
        .map((x) => x.track);

    const totalW = sourceWeights.bilibili + sourceWeights.netease + sourceWeights.youtube;
    const shares = totalW > 0
        ? {
            bilibili: sourceWeights.bilibili / totalW,
            netease: sourceWeights.netease / totalW,
            youtube: sourceWeights.youtube / totalW,
        }
        : { bilibili: 0, netease: 0, youtube: 0 };

    return {
        uniqueCount: byId.size,
        recentIds: new Set(recentRaw.slice(0, 20).map((t) => String(t.id))),
        recentKeys: new Set(recentRaw.slice(0, 20).map((t) => normKey(t.name, t.artist))),
        biliSeeds,
        wySeeds,
        ytSeeds,
        topArtists,
        localReplays,
        shares,
        totalWeight: totalW,
    };
}

/**
 * Multi-source "猜你喜欢" engine owned by our backend.
 */
export async function getPersonalizedDiscover({ history = [], favTracks = [], forceRefresh = false } = {}) {
    const profile = buildChannelProfile(history, favTracks);
    const sig = [
        profile.biliSeeds.map((t) => t.id).join(","),
        profile.wySeeds.map((t) => t.id).join(","),
        profile.ytSeeds.map((t) => t.id).join(","),
        profile.uniqueCount,
    ].join("|");

    if (!forceRefresh && forYouCache && forYouCacheSig === sig && Date.now() - forYouCacheAt < FOR_YOU_TTL_MS) {
        return forYouCache;
    }
    if (forceRefresh) refreshRound++;

    const cookie = loadCookie();
    const opts = cookie ? { cookie } : {};

    // Cold start when channel has no valid music history yet
    if (!profile.biliSeeds.length && !profile.wySeeds.length && !profile.ytSeeds.length) {
        const [pNewsong, pPl] = await Promise.allSettled([
            NeteaseApi.personalized_newsong({ ...opts, limit: 12 }),
            NeteaseApi.personalized({ ...opts, limit: 6 }),
        ]);
        const coldTracks = (pNewsong.status === "fulfilled" ? (pNewsong.value?.body?.result || []) : [])
            .map((item) => normSong(item.song || item, "精选起步"))
            .filter((t) => t.id > 0 && !t.noCopyright)
            .slice(0, 12);
        const coldPlaylists = (pPl.status === "fulfilled" ? (pPl.value?.body?.result || []) : [])
            .slice(0, 6)
            .map((p) => normPlaylistCard(p, "推荐"));
        const res = {
            isColdStart: true,
            basedOn: [],
            subtitle: "播放几首歌或收藏喜欢的曲目后，本站引擎会按频道真实口味多源混排推荐",
            tracks: coldTracks,
            playlists: coldPlaylists,
        };
        forYouCache = res;
        forYouCacheSig = sig;
        forYouCacheAt = Date.now();
        return res;
    }

    // Parallel per-platform native recall (strictly isolated — zero cross-platform guessing!)
    const biliPromise = Promise.all(profile.biliSeeds.map((s) => fetchBiliRelated(s, { forceRefresh: false })));

    const wyPromise = (async () => {
        if (!profile.wySeeds.length && !profile.topArtists.length) {
            return { songs: [], playlists: [] };
        }
        const resolvedIds = (await Promise.all(profile.wySeeds.map((t) => resolveSeedNeteaseId(t, opts))))
            .filter((id) => id > 0);
        const uniqueSeedIds = [...new Set(resolvedIds)].slice(0, 3);

        const simiSongPromises = uniqueSeedIds.map((id, i) =>
            Promise.race([
                NeteaseApi.simi_song({ ...opts, id }).then((r) => ({
                    seedName: shortLabel(cleanTrackQuery(profile.wySeeds[i]).title || profile.wySeeds[i]?.name || "", 12),
                    songs: r?.body?.songs || [],
                })),
                new Promise((res) => setTimeout(() => res({ seedName: "", songs: [] }), 3200)),
            ]).catch(() => ({ seedName: "", songs: [] })),
        );
        const simiPlPromises = uniqueSeedIds.slice(0, 2).map((id) =>
            Promise.race([
                NeteaseApi.simi_playlist({ ...opts, id }).then((r) => r?.body?.playlists || []),
                new Promise((res) => setTimeout(() => res([]), 3200)),
            ]).catch(() => []),
        );
        const artistSongPromises = profile.topArtists.slice(0, 2).map((artist) =>
            Promise.race([
                NeteaseApi.cloudsearch({ ...opts, keywords: artist, limit: 8 }).then((r) => ({
                    artist,
                    songs: r?.body?.result?.songs || [],
                })),
                new Promise((res) => setTimeout(() => res({ artist, songs: [] }), 3000)),
            ]).catch(() => ({ artist, songs: [] })),
        );

        const [simiSongLists, simiPlLists, artistSongLists] = await Promise.all([
            Promise.all(simiSongPromises),
            Promise.all(simiPlPromises),
            Promise.all(artistSongPromises),
        ]);

        const songs = [];
        for (let round = 0; round < 5; round++) {
            for (const g of simiSongLists) {
                const raw = g.songs[round];
                if (!raw) continue;
                const s = normSong(raw, g.seedName ? `网易相似 · ${g.seedName}` : "网易相似");
                if (s.id > 0 && !s.noCopyright) songs.push(s);
            }
        }
        for (const g of artistSongLists) {
            for (const raw of g.songs.slice(0, 4)) {
                const s = normSong(raw, `常听歌手 · ${g.artist}`);
                if (s.id > 0 && !s.noCopyright) songs.push(s);
            }
        }
        const playlists = [];
        const seenPl = new Set();
        for (const list of simiPlLists) {
            for (const p of list) {
                const pid = String(p.id || "");
                if (!pid || seenPl.has(pid)) continue;
                seenPl.add(pid);
                playlists.push(normPlaylistCard(p, "口味匹配"));
                if (playlists.length >= 6) break;
            }
        }
        return { songs, playlists };
    })();

    // Non-blocking YouTube lane (serves cache immediately & warms in background)
    const ytPoolRaw = profile.ytSeeds.flatMap((s) => getYtRelatedCached(s));

    const [biliLists, wyRes] = await Promise.all([biliPromise, wyPromise]);

    // Interleave Bilibili related lists across seeds
    const biliPoolRaw = [];
    const maxBiliLen = Math.max(0, ...biliLists.map((l) => l.length));
    for (let i = 0; i < maxBiliLen; i++) {
        for (const list of biliLists) {
            if (list[i]) biliPoolRaw.push(list[i]);
        }
    }

    // Rotate/shuffle per lane when user clicks 换一批
    const biliLane = rotateAndShuffle(biliPoolRaw, refreshRound * 4, forceRefresh);
    const wyLane = rotateAndShuffle(wyRes.songs, refreshRound * 4, forceRefresh);
    const ytLane = rotateAndShuffle(ytPoolRaw, refreshRound * 2, forceRefresh);
    const localLane = rotateAndShuffle(profile.localReplays, refreshRound, forceRefresh);

    // Proportional quota allocation across 12 slots driven by local play share
    const TARGET = 12;
    const localQuota = Math.min(2, localLane.length);
    const freshBudget = TARGET - localQuota;
    const activeShares = {
        bilibili: biliLane.length ? profile.shares.bilibili : 0,
        netease: wyLane.length ? profile.shares.netease : 0,
        youtube: ytLane.length ? Math.max(profile.shares.youtube, 0.12) : 0,
    };
    const sumActive = activeShares.bilibili + activeShares.netease + activeShares.youtube;
    const quotas = {
        bilibili: sumActive > 0 && biliLane.length ? Math.max(1, Math.round((activeShares.bilibili / sumActive) * freshBudget)) : 0,
        netease: sumActive > 0 && wyLane.length ? Math.max(1, Math.round((activeShares.netease / sumActive) * freshBudget)) : 0,
        youtube: sumActive > 0 && ytLane.length ? Math.max(1, Math.round((activeShares.youtube / sumActive) * freshBudget)) : 0,
    };

    const tracks = [];
    const seenIds = new Set(profile.recentIds);
    const seenKeys = new Set(profile.recentKeys);
    const artistCount = new Map();

    const tryPush = (t, { allowRecent = false, maxPerArtist = 2 } = {}) => {
        if (!t || !t.id || tracks.length >= TARGET) return false;
        const idStr = String(t.id);
        const key = normKey(t.name, t.artist);
        if (!allowRecent && (seenIds.has(idStr) || seenKeys.has(key))) return false;
        if (allowRecent && tracks.some((x) => String(x.id) === idStr || normKey(x.name, x.artist) === key)) return false;
        const artKey = String(t.artist || "").toLowerCase().split(/[/,&、]/)[0].trim();
        if (artKey && (artistCount.get(artKey) || 0) >= maxPerArtist) return false;
        seenIds.add(idStr);
        seenKeys.add(key);
        if (artKey) artistCount.set(artKey, (artistCount.get(artKey) || 0) + 1);
        tracks.push(t);
        return true;
    };

    const pullLane = (lane, count, opts) => {
        let added = 0;
        for (const t of lane) {
            if (added >= count || tracks.length >= TARGET) break;
            if (tryPush(t, opts)) added++;
        }
        return added;
    };

    // Primary proportional fill (interleaved so the grid feels balanced!)
    pullLane(biliLane, quotas.bilibili);
    pullLane(wyLane, quotas.netease);
    pullLane(ytLane, quotas.youtube);
    pullLane(localLane, localQuota, { allowRecent: true, maxPerArtist: 2 });

    // Backfill any remaining slots from whichever lanes still have fresh variety
    if (tracks.length < TARGET) pullLane(biliLane, TARGET, { maxPerArtist: 3 });
    if (tracks.length < TARGET) pullLane(wyLane, TARGET, { maxPerArtist: 3 });
    if (tracks.length < TARGET) pullLane(ytLane, TARGET, { maxPerArtist: 3 });
    if (tracks.length < TARGET) pullLane(localLane, TARGET, { allowRecent: true, maxPerArtist: 3 });

    // Round-robin rearrange final cards by source so B站 / 网易 / 本地回味 are nicely mixed visually
    const buckets = { bilibili: [], netease: [], youtube: [], other: [] };
    for (const t of tracks) {
        const s = String(t.reason || "").startsWith("频道") ? "other" : trackSource(t);
        (buckets[s] || buckets.other).push(t);
    }
    const mixed = [];
    const order = ["bilibili", "netease", "youtube", "other"];
    let progress = true;
    while (progress && mixed.length < TARGET) {
        progress = false;
        for (const k of order) {
            const item = buckets[k].shift();
            if (item) {
                mixed.push(item);
                progress = true;
            }
        }
    }

    // Honest profile pills (NEVER labeling a Bilibili uploader as a NetEase singer!)
    const basedOn = [];
    if (profile.shares.bilibili >= 0.05) basedOn.push(`B站 ${Math.round(profile.shares.bilibili * 100)}%`);
    if (profile.shares.netease >= 0.05) basedOn.push(`网易 ${Math.round(profile.shares.netease * 100)}%`);
    if (profile.shares.youtube >= 0.03) basedOn.push(`YT ${Math.round(profile.shares.youtube * 100)}%`);
    for (const a of profile.topArtists.slice(0, 2)) basedOn.push(a);

    const res = {
        isColdStart: false,
        basedOn: basedOn.slice(0, 5),
        subtitle: `由本站后台按真实播放占比多源混排（已记录 ${profile.uniqueCount} 首去重曲目）`,
        tracks: mixed.slice(0, TARGET),
        playlists: wyRes.playlists,
    };
    forYouCache = res;
    forYouCacheSig = sig;
    forYouCacheAt = Date.now();
    return res;
}

/** Pick 1 fresh similar song for Smart Auto-Radio continuation — now multi-source native! */
export async function getSimilarNextTrack(lastTrack, recentHistory = []) {
    const cookie = loadCookie();
    const opts = cookie ? { cookie } : {};
    const recentIds = new Set(recentHistory.slice(0, 30).map((t) => String(t.id)));
    const recentKeys = new Set(recentHistory.slice(0, 30).map((t) => normKey(t.name, t.artist)));
    if (lastTrack) {
        recentIds.add(String(lastTrack.id));
        recentKeys.add(normKey(lastTrack.name, lastTrack.artist));
    }

    const src = trackSource(lastTrack);
    if (src === "bilibili") {
        const rel = await fetchBiliRelated(lastTrack);
        const maxDurMs = Number(lastTrack?.durationMs || 0) > 3600_000 ? 36_000_000 : 1200_000;
        const cands = rel.filter((t) =>
            t.durationMs <= maxDurMs
            && !recentIds.has(String(t.id))
            && !recentKeys.has(normKey(t.name, t.artist)));
        if (cands.length) {
            return { ...cands[Math.floor(Math.random() * Math.min(4, cands.length))], reason: "B站相似续播" };
        }
    } else if (src === "netease" || src === "musicdl") {
        const seedId = await resolveSeedNeteaseId(lastTrack, opts);
        if (seedId > 0) {
            try {
                const r = await NeteaseApi.simi_song({ ...opts, id: seedId });
                const cands = (r?.body?.songs || [])
                    .map((s) => normSong(s, "相似续播"))
                    .filter((s) => s.id > 0 && !s.noCopyright && !recentIds.has(String(s.id)) && !recentKeys.has(normKey(s.name, s.artist)));
                if (cands.length) {
                    return cands[Math.floor(Math.random() * Math.min(3, cands.length))];
                }
            } catch {}
        }
    }

    const forYou = await getPersonalizedDiscover({ history: recentHistory });
    const picked = (forYou.tracks || []).find((t) =>
        !String(t.reason || "").startsWith("频道")
        && !recentIds.has(String(t.id))
        && !recentKeys.has(normKey(t.name, t.artist)));
    return picked || null;
}

async function getHomeBase({ forceRefresh = false } = {}) {
    if (!forceRefresh && homeBaseCache && Date.now() - homeBaseCacheAt < CACHE_TTL_MS) {
        return homeBaseCache;
    }
    const cookie = loadCookie();
    const opts = cookie ? { cookie } : {};

    const [toplistRes, hqAllRes, hqWestRes, hqZhRes, hotSongsRes] = await Promise.allSettled([
        NeteaseApi.toplist(opts),
        NeteaseApi.top_playlist_highquality({ ...opts, limit: 12 }),
        NeteaseApi.top_playlist_highquality({ ...opts, cat: "欧美", limit: 10 }),
        NeteaseApi.top_playlist_highquality({ ...opts, cat: "华语", limit: 10 }),
        NeteaseApi.playlist_track_all({ ...opts, id: 3778678, limit: 18, offset: 0 }),
    ]);

    const allLists = toplistRes.status === "fulfilled" ? (toplistRes.value.body?.list || []) : [];
    const heroSpecs = [
        { id: 3778678, badge: "全网热播", fallbackName: "热歌榜", desc: "全网当下最受欢迎的流行热曲，实时更新" },
        { id: 19723756, badge: "今日飙升", fallbackName: "飙升榜", desc: "24 小时热度增速最快的宝藏新单曲" },
        { id: 3779629, badge: "新歌首发", fallbackName: "新歌榜", desc: "近期发行的华语与全球高质量新歌" },
    ];
    const hero = heroSpecs.map((sp) => {
        const found = allLists.find((x) => Number(x.id) === sp.id);
        return {
            id: String(sp.id),
            name: found?.name || sp.fallbackName,
            badge: sp.badge,
            coverUrl: String(found?.coverImgUrl || "").replace(/^http:\/\//i, "https://"),
            description: found?.description ? String(found.description).slice(0, 72) : sp.desc,
            playCount: fmtCount(found?.playCount || 0),
            updateFrequency: String(found?.updateFrequency || "每日更新"),
        };
    });

    const seenPl = new Set(hero.map((h) => h.id));
    const takeUnique = (res, max, tagFallback) => {
        const arr = res.status === "fulfilled" ? (res.value.body?.playlists || []) : [];
        const out = [];
        for (const p of arr) {
            const pid = String(p.id);
            if (!pid || seenPl.has(pid)) continue;
            seenPl.add(pid);
            out.push(normPlaylistCard(p, tagFallback));
            if (out.length >= max) break;
        }
        return out;
    };

    const shelves = [
        {
            title: "精选歌单",
            subtitle: "像 Apple Music 一样挑一份好氛围",
            items: takeUnique(hqAllRes, 8, "编辑精选"),
        },
        {
            title: "华语严选 · 深夜与流行",
            subtitle: "高口碑华语人声、Indie 与城市夜色",
            items: takeUnique(hqZhRes, 8, "华语"),
        },
        {
            title: "欧美热歌 · 公路摇滚 · 电子",
            subtitle: "Billboard、Indie、Synth & 驾驶精选",
            items: takeUnique(hqWestRes, 8, "欧美"),
        },
    ].filter((s) => s.items.length > 0);

    const rawSongs = hotSongsRes.status === "fulfilled" ? (hotSongsRes.value.body?.songs || []) : [];
    const hotTracks = rawSongs.map((s) => normSong(s)).filter((t) => !t.noCopyright).slice(0, 12);

    homeBaseCache = { hero, shelves, hotTracks, updatedAt: Date.now() };
    homeBaseCacheAt = Date.now();
    return homeBaseCache;
}

export async function getDiscoverHome({ forceRefresh = false, history = [], favTracks = [] } = {}) {
    const [base, forYou] = await Promise.all([
        getHomeBase({ forceRefresh }),
        getPersonalizedDiscover({ history, favTracks, forceRefresh }).catch(() => ({
            isColdStart: true, basedOn: [], subtitle: "", tracks: [], playlists: [],
        })),
    ]);
    return { ...base, forYou };
}

export async function getDiscoverPlaylist(rawId) {
    const id = String(rawId || "").trim();
    if (!/^\d+$/.test(id)) throw new Error("歌单 ID 无效");
    const cached = playlistCache.get(id);
    if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.data;

    const cookie = loadCookie();
    const opts = cookie ? { cookie } : {};
    const [detRes, tracksRes] = await Promise.all([
        NeteaseApi.playlist_detail({ ...opts, id: Number(id) }),
        NeteaseApi.playlist_track_all({ ...opts, id: Number(id), limit: 100, offset: 0 }),
    ]);

    const pl = detRes.body?.playlist || {};
    const rawTracks = tracksRes.body?.songs || pl.tracks || [];
    const data = {
        id,
        name: String(pl.name || `歌单 ${id}`),
        coverUrl: String(pl.coverImgUrl || "").replace(/^http:\/\//i, "https://"),
        description: String(pl.description || "").trim().slice(0, 220),
        creator: String(pl.creator?.nickname || "编辑精选"),
        playCount: fmtCount(pl.playCount || 0),
        tags: Array.isArray(pl.tags) ? pl.tags.slice(0, 4) : [],
        tracks: rawTracks.map((s) => normSong(s)),
    };
    if (playlistCache.size >= 30) playlistCache.delete(playlistCache.keys().next().value);
    playlistCache.set(id, { data, at: Date.now() });
    return data;
}
