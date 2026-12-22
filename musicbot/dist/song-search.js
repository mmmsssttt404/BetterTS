// True parallel multi-source search (NetEase + MusicDL Kuwo/Migu FLAC + Bilibili + YouTube + Yinyun) and smart fuzzy matching.
import { search as neteaseSearch } from "./netease.js";
import { yinyun } from "./yinyun.js";
import { searchBilibili, searchYoutube } from "./ytdlp-source.js";
import { searchMusicdl, isMusicdlEnabled } from "./musicdl-source.js";

export function waitForSource(promise, { signal, timeoutMs = 5000, label = "音源" } = {}) {
    return new Promise((resolve, reject) => {
        const cleanup = () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", abort);
        };
        const abort = () => { cleanup(); reject(new Error("音源请求已取消")); };
        const timer = setTimeout(() => { cleanup(); reject(new Error(`${label}请求超时`)); }, timeoutMs);
        Promise.resolve(promise).then(
            (value) => { cleanup(); resolve(value); },
            (error) => { cleanup(); reject(error); },
        );
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
    });
}

function normBase(value) {
    return String(value ?? "")
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[【】\[\]《》「」『』()（）]/g, " ")
        .replace(/\b(feat|ft|prod|official|mv|hd|4k|hi-?res|lossless|flac|hq|音频|无损|音质|歌词版|完整版|高清|修复版)\b\.?/gi, " ")
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();
}

function normArtistTokens(value) {
    return String(value ?? "")
        .normalize("NFKC")
        .toLowerCase()
        .split(/[、/&＆,，×xX\-|]+/)
        .map((s) => s.replace(/[^\p{L}\p{N}]+/gu, "").trim())
        .filter((s) => s.length > 0);
}

/**
 * Smart fuzzy scorer for cross-platform track matching (handles brackets, Live/Hi-Res tags, artist order, etc.).
 * Returns null if no acceptable candidate is found.
 */
export function findBestTrackMatch(target, candidates, { minScore = 45, allowCover = false } = {}) {
    if (!Array.isArray(candidates) || !candidates.length) return null;
    const wantTitle = normBase(target?.name);
    const wantRaw = String(target?.name ?? "").normalize("NFKC").toLowerCase();
    const wantArtists = normArtistTokens(target?.artist);
    const wantDur = Number(target?.durationMs || 0);
    const wantRemix = /dj|remix|翻唱|cover|伴奏|纯音乐|live|现场|加速|降调|0\.8x/i.test(wantRaw);

    let best = null;
    let bestScore = -999;

    for (const c of candidates) {
        if (!c || !c.name) continue;
        const cTitle = normBase(c.name);
        const cRaw = `${c.name} ${c.artist || ""}`.normalize("NFKC").toLowerCase();
        const cArtists = normArtistTokens(c.artist);
        let score = 0;

        if (wantTitle && cTitle === wantTitle) {
            score += 65;
        } else if (wantTitle && cTitle.includes(wantTitle)) {
            score += 48;
        } else if (wantTitle && wantTitle.includes(cTitle) && cTitle.length >= 2) {
            score += 38;
        } else {
            // Token overlap fallback
            const wToks = wantTitle.split(/\s+/).filter(Boolean);
            const hits = wToks.filter((t) => cTitle.includes(t) || cRaw.includes(t)).length;
            if (wToks.length > 0) score += Math.round((hits / wToks.length) * 42);
        }

        // Artist match (either in artist field or in Bilibili/YT video title)
        if (wantArtists.length > 0) {
            let artistHits = 0;
            for (const wa of wantArtists) {
                if (cArtists.some((ca) => ca === wa || ca.includes(wa) || wa.includes(ca)) || cRaw.includes(wa)) {
                    artistHits++;
                }
            }
            if (artistHits > 0) {
                score += Math.round((artistHits / wantArtists.length) * 35);
            } else {
                score -= 20;
            }
        }

        // Duration proximity bonus / penalty
        const cDur = Number(c.durationMs || 0);
        if (wantDur > 20_000 && cDur > 0) {
            const diff = Math.abs(cDur - wantDur);
            if (diff <= 5_000) score += 20;
            else if (diff <= 15_000) score += 12;
            else if (diff <= 35_000) score += 4;
            else if (cDur < 45_000 || diff > 120_000) score -= 35;
        } else if (cDur > 0 && cDur < 45_000) {
            score -= 25; // Avoid clips/shorts
        }

        // Penalize unwanted DJ/cover/karaoke/sped-up versions unless requested
        if (!wantRemix && !allowCover) {
            if (/\bdj\b|remix|伴奏|karaoke|ktv版|消音|加速版|0\.8x|鬼畜|翻唱|cover/i.test(cRaw)) {
                score -= 35;
            }
        }
        // Prefer playable non-VIP / non-noCopyright NetEase tracks
        if (c.noCopyright) score -= 50;
        if (c.isVip) score -= 8;
        if (c.lossless || /hi-?res|无损|flac|official|官方/i.test(cRaw)) score += 8;

        if (score > bestScore) {
            bestScore = score;
            best = c;
        }
    }
    return bestScore >= minScore ? best : null;
}

/** Backwards-compatible export used by older callers. */
export function findSameRecording(track, candidates) {
    return findBestTrackMatch(track, candidates, { minScore: 55 });
}

function interleaveGroups(groups, limit) {
    const out = [];
    const seen = new Set();
    const maxLen = Math.max(0, ...groups.map((g) => g.length));
    for (let i = 0; i < maxLen && out.length < limit; i++) {
        for (const group of groups) {
            const item = group[i];
            if (!item) continue;
            const key = `${item.source || "wy"}:${item.id}`;
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(item);
            if (out.length >= limit) break;
        }
    }
    return out;
}

/**
 * Multi-source search.
 * source: "auto" (NetEase + MusicDL Kuwo/Migu + Bilibili parallel),
 *         "all" (NetEase + MusicDL + Bilibili + YouTube + Yinyun),
 *         "wy" (NetEase), "kw" (Kuwo FLAC), "mg" (Migu), "mdl" (Kuwo+Migu),
 *         "bili" (Bilibili), "yt" (YouTube), "yy" (Yinyun).
 */
export async function searchMulti(keyword, { page = 1, limit = 8, source = "auto", signal } = {}) {
    let query = String(keyword ?? "").trim();
    if (!query) return { tracks: [], hasMore: false, source };

    // Keep legacy "综合:xxx" prefix working seamlessly
    if (source === "auto" && /^综合\s*[:：]\s*/.test(query)) {
        source = "all";
        query = query.replace(/^综合\s*[:：]\s*/, "").trim();
    }

    if (source === "wy") {
        const res = await waitForSource(neteaseSearch(query, page, limit), { signal, timeoutMs: 5000, label: "网易云" });
        return { ...res, source: "wy" };
    }
    if (source === "kw" || source === "mg" || source === "mdl") {
        const res = await searchMusicdl(query, { sources: source, limit, timeoutMs: 5000, signal });
        return { ...res, source };
    }
    if (source === "bili") {
        const res = await searchBilibili(query, page, limit, { signal, timeoutMs: 6000 });
        return { ...res, source: "bili" };
    }
    if (source === "yt") {
        const res = await searchYoutube(query, limit, { page, signal, timeoutMs: 12_000 });
        return { ...res, source: "yt" };
    }
    if (source === "yy") {
        const res = await yinyun.search(query, page, limit, { signal, timeoutMs: 5000 });
        return { ...res, source: "yy" };
    }

    if (source === "all") {
        const perSource = Math.max(3, Math.ceil(limit / 2));
        const [wyRes, mdlRes, biliRes, ytRes, yyRes] = await Promise.allSettled([
            waitForSource(neteaseSearch(query, page, perSource), { signal, timeoutMs: 5000, label: "网易云" }),
            page === 1 && isMusicdlEnabled()
                ? searchMusicdl(query, { sources: "mdl", limit: perSource, timeoutMs: 3200, signal })
                : Promise.resolve({ tracks: [], hasMore: false }),
            searchBilibili(query, page, perSource, { signal, timeoutMs: 6000 }),
            searchYoutube(query, perSource, { page, signal, timeoutMs: 11_000 }),
            yinyun.search(query, page, perSource, { signal, timeoutMs: 4500 }),
        ]);
        const groups = [wyRes, mdlRes, biliRes, ytRes, yyRes].map((r) => (r.status === "fulfilled" ? r.value.tracks || [] : []));
        const hasMore = [wyRes, biliRes, ytRes, yyRes].some((r) => r.status === "fulfilled" && r.value.hasMore);
        const tracks = interleaveGroups(groups, limit);
        if (!tracks.length && [wyRes, mdlRes, biliRes, ytRes, yyRes].every((r) => r.status === "rejected")) {
            throw new Error("各平台搜索暂时不可用，请稍后重试");
        }
        return { tracks, hasMore, source: "all" };
    }

    // Default "auto": NetEase + MusicDL(Kuwo FLAC / Migu) + Bilibili in parallel (~1.0-2.0s total!)
    const wyLimit = Math.ceil(limit * 0.55);
    const mdlLimit = Math.max(3, Math.ceil(limit * 0.45));
    const biliLimit = Math.max(3, Math.ceil(limit * 0.45));
    const [wyRes, mdlRes, biliRes] = await Promise.allSettled([
        waitForSource(neteaseSearch(query, page, wyLimit), { signal, timeoutMs: 4500, label: "网易云" }),
        page === 1 && isMusicdlEnabled()
            ? searchMusicdl(query, { sources: "mdl", limit: mdlLimit, timeoutMs: 2600, signal })
            : Promise.resolve({ tracks: [], hasMore: false }),
        searchBilibili(query, page, biliLimit, { signal, timeoutMs: 5000 }),
    ]);
    const wyTracks = wyRes.status === "fulfilled" ? (wyRes.value.tracks || []) : [];
    const mdlTracks = mdlRes.status === "fulfilled" ? (mdlRes.value.tracks || []) : [];
    const biliTracks = biliRes.status === "fulfilled" ? (biliRes.value.tracks || []) : [];
    const hasMore = (wyRes.status === "fulfilled" && wyRes.value.hasMore)
        || (biliRes.status === "fulfilled" && biliRes.value.hasMore);

    // Put playable non-noCopyright NetEase + studio Kuwo/Migu lossless + Bilibili interleaved cleanly
    const wySorted = [...wyTracks].sort((a, b) => Number(Boolean(a.noCopyright)) - Number(Boolean(b.noCopyright)));
    const tracks = interleaveGroups([wySorted, mdlTracks, biliTracks], limit);
    if (!tracks.length) {
        if (page === 1) {
            try {
                const yt = await searchYoutube(query, limit, { signal, timeoutMs: 8000 });
                if (yt.tracks.length) return { ...yt, source: "yt" };
            } catch {}
        }
        if (wyRes.status === "rejected" && biliRes.status === "rejected") {
            throw new Error("各曲库搜索均暂时不可用，请稍后重试");
        }
    }
    return { tracks, hasMore, source: "auto" };
}

/** Backwards-compatible default search(keyword, page, limit) for api.js. */
export function createSongSearch() {
    return (keyword, page = 1, limit = 10, options = {}) =>
        searchMulti(keyword, { page, limit, source: options?.source || "auto", signal: options?.signal });
}

export const search = createSongSearch();
