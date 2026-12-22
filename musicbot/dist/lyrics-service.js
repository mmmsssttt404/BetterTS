// Layer-1 Multi-Source Synced & Bilingual Lyrics Resolver (NetEase YRC/LRC/tlyric/romalrc + LRCLIB + Kuwo/musicdl + disk cache).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { writeJsonAtomic } from "./state-store.js";
import { join } from "node:path";
import { dataDir } from "./config.js";
import { search as neteaseSearch, lyricsDetailed as neteaseLyricsDetailed } from "./netease.js";
import { fetchMusicdlLyrics, isMusicdlEnabled, isMusicdlId, searchMusicdl } from "./musicdl-source.js";
import { navidrome, isNavidromeId } from "./navidrome-library.js";
import { yinyun, isYinyunId } from "./yinyun.js";

const CACHE_DIR = join(dataDir, "lyrics-cache");
const HIT_TTL_MS = 14 * 24 * 3600 * 1000;
const MISS_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_FILES = 600;

try { mkdirSync(CACHE_DIR, { recursive: true }); } catch {}

const NOISE_BRACKET_RE = /【[^】]*】|\[[^\]]*(?:Hi-Res|FLAC|无损|MV|Official|Lyrics?|Audio|Video|4K|HD|HQ|Live|纯享|完整|高音质|字幕|中字|搬运|动态歌词|Visualizer|Remaster)[^\]]*\]|\([^)]*(?:Official|Audio|Video|Lyrics?|MV|HD|4K|HQ|Visualizer|Remaster|Full|Radio Edit|Topic|Feat\.?|ft\.?)[^)]*\)|（[^）]*(?:无损|Hi-Res|FLAC|MV|完整|纯享|高音质|动态歌词|原唱|伴奏|Live|现场|电影|主题曲|片尾曲|插曲)[^）]*）/giu;
const GENERIC_ARTISTS = /^(?:未知|未知歌手|b站up主|youtube|bilibili|fm|radio|various artists|va|official|music|vevo|topic)$/i;

function normalizeText(s) {
    return String(s || "")
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[\u200b-\u200d\ufeff]/g, "")
        .replace(/[^\p{L}\p{N}\s]/gu, " ")
        .replace(/\s+/g, " ")
        .trim();
}

export function cleanTrackQuery(track = {}) {
    let rawName = String(track.name || "").trim();
    let rawArtist = String(track.artist || "").trim();

    // For live FM radio with ICY/API now-playing string: e.g. "The Weeknd - Blinding Lights"
    if (track.isLive && track.liveTitle) {
        const lt = String(track.liveTitle).trim();
        const sep = lt.match(/^(.+?)\s+[-–—]\s+(.+)$/);
        if (sep) {
            rawArtist = sep[1].trim();
            rawName = sep[2].trim();
        } else {
            rawName = lt;
            rawArtist = "";
        }
    }

    // Strip Unicode bold/math stylized letters (e.g. 𝐇𝐢-𝐑𝐞𝐬 -> Hi-Res) via NFKC first
    let title = rawName.normalize("NFKC")
        .replace(NOISE_BRACKET_RE, " ")
        .replace(/[|｜].*$/u, (m) => {
            // Keep quoted song title if it lives after a pipe (e.g., "【Hi-Res】｜《晴天》- 周杰伦")
            return /[《「『"']/.test(m) ? " " + m.slice(1) : "";
        });

    // Extract title inside Chinese guillemets 《...》 if present
    const bookMatch = title.match(/《([^》]{1,60})》/);
    let extractedArtist = "";
    if (bookMatch) {
        const after = title.slice(bookMatch.index + bookMatch[0].length).replace(/^[\s\-–—·/:|]+/, "").trim();
        const before = title.slice(0, bookMatch.index).replace(/[\s\-–—·/:|]+$/, "").trim();
        title = bookMatch[1].trim();
        const candidateArtist = (after.split(/[\s\-–—|｜/]/)[0] || before.split(/[\s\-–—|｜/]/).pop() || "").replace(/[‘’'"“”]/g, "").trim();
        if (candidateArtist && candidateArtist.length <= 24 && !/故事|无损|音质|歌词|完整/.test(candidateArtist)) {
            extractedArtist = candidateArtist;
        }
    } else {
        // Common "Artist - Title" format on YouTube/Bilibili
        const dash = title.match(/^([^—–\-]{1,40}?)\s+[-–—]\s+(.{1,80})$/);
        if (dash) {
            const left = dash[1].trim();
            const right = dash[2].trim();
            if (!rawArtist || GENERIC_ARTISTS.test(rawArtist) || /vevo|official|topic|music|搬运|音乐/i.test(rawArtist)) {
                extractedArtist = left;
                title = right;
            } else if (normalizeText(rawArtist).includes(normalizeText(left))) {
                title = right;
            }
        }
    }

    title = title
        .replace(/['"“”‘’「」『』]/g, " ")
        .replace(/\b(?:official|music video|lyric video|mv|hd|4k|hq|hi-res|flac|lossless|full audio|audio)\b/gi, " ")
        .replace(/\s+/g, " ")
        .trim();

    let artist = rawArtist.normalize("NFKC")
        .replace(/\s*-\s*Topic$/i, "")
        .replace(/VEVO$/i, "")
        .replace(/Official$/i, "")
        .trim();

    if (!artist || GENERIC_ARTISTS.test(artist) || /搬运|音乐馆|电台|无损|字幕|music|channel/i.test(artist)) {
        artist = extractedArtist || "";
    }
    if (!artist && extractedArtist) artist = extractedArtist;

    const query = [title, artist].filter(Boolean).join(" ").trim();
    return {
        title: title || rawName,
        artist,
        query: query || rawName,
        durationMs: Number(track.durationMs || 0),
    };
}

function hasSyncedLines(lrc) {
    return /\[\d{1,3}:\d{2}(?:\.\d{1,3})?\]/.test(String(lrc || ""));
}

function hasWordSyncLines(yrc) {
    return /^\[\d+,\d+\]\(\d+,\d+,\d+\)/m.test(String(yrc || ""));
}

function scoreCandidate(target, cand) {
    const tTitle = normalizeText(target.title);
    const cTitle = normalizeText(cand.title);
    if (!tTitle || !cTitle) return 0;

    let score = 0;
    if (cTitle === tTitle) score += 62;
    else if (cTitle.includes(tTitle) || tTitle.includes(cTitle)) {
        const ratio = Math.min(cTitle.length, tTitle.length) / Math.max(cTitle.length, tTitle.length);
        score += 36 + Math.round(ratio * 22);
    } else {
        const tWords = new Set(tTitle.split(" ").filter(Boolean));
        const cWords = cTitle.split(" ").filter(Boolean);
        let hits = 0;
        for (const w of cWords) if (tWords.has(w)) hits++;
        if (tWords.size > 0) score += Math.round((hits / Math.max(tWords.size, cWords.length)) * 45);
    }

    const tArt = normalizeText(target.artist);
    const cArt = normalizeText(cand.artist);
    if (tArt && cArt) {
        if (cArt === tArt || cArt.includes(tArt) || tArt.includes(cArt)) score += 26;
        else {
            const parts = tArt.split(/[\s/,&]+/).filter(Boolean);
            if (parts.some((p) => p.length >= 2 && cArt.includes(p))) score += 16;
        }
    }

    if (target.durationMs > 20_000 && cand.durationMs > 20_000) {
        const diffSec = Math.abs(target.durationMs - cand.durationMs) / 1000;
        if (diffSec <= 4) score += 18;
        else if (diffSec <= 12) score += 10;
        else if (diffSec <= 25) score += 3;
        else if (diffSec > 60) score -= 22;
    }

    if (cand.hasSync) score += 12;
    if (cand.hasTranslation) score += 6;
    if (cand.hasWordSync) score += 5;
    if (/\b(?:instrumental|karaoke|伴奏|纯音乐)\b/i.test(cand.title) && !/\b(?:instrumental|伴奏|纯音乐)\b/i.test(target.title)) {
        score -= 35;
    }
    return score;
}

function cacheKeyFor(track, cleaned) {
    const base = track.isLive
        ? `live:${normalizeText(cleaned.title)}|${normalizeText(cleaned.artist)}`
        : `id:${String(track.id || "")}|${normalizeText(cleaned.title)}|${normalizeText(cleaned.artist)}`;
    return createHash("sha1").update(base).digest("hex").slice(0, 24);
}

function readDiskCache(key) {
    try {
        const p = join(CACHE_DIR, `${key}.json`);
        if (!existsSync(p)) return null;
        const obj = JSON.parse(readFileSync(p, "utf8"));
        const age = Date.now() - Number(obj.cachedAt || 0);
        const ttl = obj.hit ? HIT_TTL_MS : MISS_TTL_MS;
        if (age > ttl) return null;
        return obj.data;
    } catch {
        return null;
    }
}

function writeDiskCache(key, data, hit) {
    try {
        const p = join(CACHE_DIR, `${key}.json`);
        writeJsonAtomic(p, { cachedAt: Date.now(), hit: Boolean(hit), data });
        // Opportunistic prune
        const files = readdirSync(CACHE_DIR).filter((f) => f.endsWith(".json"));
        if (files.length > MAX_CACHE_FILES) {
            const aged = files.map((f) => {
                const fp = join(CACHE_DIR, f);
                try { return { fp, mtime: statSync(fp).mtimeMs }; } catch { return { fp, mtime: 0 }; }
            }).sort((a, b) => a.mtime - b.mtime);
            for (const item of aged.slice(0, files.length - MAX_CACHE_FILES + 50)) {
                try { unlinkSync(item.fp); } catch {}
            }
        }
    } catch {}
}

function buildResult(fields = {}) {
    const lrc = String(fields.lrc || "");
    const tlyric = String(fields.tlyric || "");
    const romalrc = String(fields.romalrc || "");
    const yrc = String(fields.yrc || "");
    const plain = String(fields.plain || "");
    const hasSync = hasSyncedLines(lrc) || hasWordSyncLines(yrc);
    const hasTranslation = hasSyncedLines(tlyric) || tlyric.trim().length > 10;
    const hasWordSync = hasWordSyncLines(yrc);
    return {
        lrc,
        tlyric,
        romalrc,
        yrc,
        plain,
        source: String(fields.source || ""),
        matchedTitle: String(fields.matchedTitle || ""),
        matchedArtist: String(fields.matchedArtist || ""),
        queryUsed: String(fields.queryUsed || ""),
        hasSync,
        hasTranslation,
        hasWordSync,
        hasRomaji: hasSyncedLines(romalrc),
    };
}

async function queryLrclib(cleaned) {
    const params = new URLSearchParams();
    if (cleaned.title) params.set("track_name", cleaned.title);
    if (cleaned.artist) params.set("artist_name", cleaned.artist);
    const url = cleaned.title
        ? `https://lrclib.net/api/search?${params.toString()}`
        : `https://lrclib.net/api/search?q=${encodeURIComponent(cleaned.query)}`;

    let items = [];
    try {
        const res = await fetch(url, {
            headers: { "User-Agent": "TSMusicBot/2.0 (https://github.com/lrclib)" },
            signal: AbortSignal.timeout(3500),
        });
        if (res.ok) items = await res.json();
    } catch {}

    // Fallback to broad `q=` search if strict track_name+artist_name returned nothing
    if ((!Array.isArray(items) || !items.length) && cleaned.query) {
        try {
            const res2 = await fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(cleaned.query)}`, {
                headers: { "User-Agent": "TSMusicBot/2.0" },
                signal: AbortSignal.timeout(3500),
            });
            if (res2.ok) items = await res2.json();
        } catch {}
    }

    if (!Array.isArray(items) || !items.length) return null;

    let best = null;
    let bestScore = 0;
    for (const it of items.slice(0, 12)) {
        if (it.instrumental) continue;
        const synced = String(it.syncedLyrics || "");
        const plain = String(it.plainLyrics || "");
        if (!synced && !plain) continue;
        const cand = {
            title: String(it.trackName || it.name || ""),
            artist: String(it.artistName || ""),
            durationMs: Math.round(Number(it.duration || 0) * 1000),
            hasSync: hasSyncedLines(synced),
            hasTranslation: false,
            hasWordSync: false,
        };
        const sc = scoreCandidate(cleaned, cand);
        if (sc > bestScore) {
            bestScore = sc;
            best = { score: sc, item: it, cand };
        }
    }
    if (!best || bestScore < 42) return null;
    return {
        score: bestScore,
        result: buildResult({
            lrc: best.item.syncedLyrics || "",
            plain: best.item.plainLyrics || "",
            source: "LRCLIB",
            matchedTitle: best.cand.title,
            matchedArtist: best.cand.artist,
            queryUsed: cleaned.query,
        }),
    };
}

async function queryNeteaseByMeta(cleaned) {
    if (!cleaned.query) return null;
    try {
        const sr = await Promise.race([
            neteaseSearch(cleaned.query, 1, 8),
            new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 3500)),
        ]);
        const tracks = sr?.tracks || [];
        if (!tracks.length) return null;

        const ranked = tracks
            .map((t) => ({
                track: t,
                score: scoreCandidate(cleaned, {
                    title: t.name,
                    artist: t.artist,
                    durationMs: t.durationMs,
                    hasSync: true,
                    hasTranslation: false,
                    hasWordSync: false,
                }),
            }))
            .filter((x) => x.score >= 44)
            .sort((a, b) => b.score - a.score)
            .slice(0, 3);

        for (const cand of ranked) {
            const det = await neteaseLyricsDetailed(cand.track.id);
            if (!det || (!det.lrc && !det.yrc)) continue;
            const res = buildResult({
                lrc: det.lrc,
                tlyric: det.tlyric,
                romalrc: det.romalrc,
                yrc: det.yrc,
                source: det.yrc && hasWordSyncLines(det.yrc)
                    ? (det.tlyric ? "网易云逐字·双语" : "网易云逐字")
                    : (det.tlyric ? "网易云双语" : "网易云歌词"),
                matchedTitle: cand.track.name,
                matchedArtist: cand.track.artist,
                queryUsed: cleaned.query,
            });
            if (res.hasSync) {
                return {
                    score: cand.score + (res.hasTranslation ? 10 : 0) + (res.hasWordSync ? 8 : 0),
                    result: res,
                };
            }
        }
    } catch {}
    return null;
}

async function queryMusicdlByMeta(cleaned) {
    if (!isMusicdlEnabled() || !cleaned.query) return null;
    try {
        const sr = await searchMusicdl(cleaned.query, { sources: "mdl", limit: 5, timeoutMs: 3000 });
        const tracks = sr?.tracks || [];
        for (const t of tracks) {
            const sc = scoreCandidate(cleaned, {
                title: t.name,
                artist: t.artist,
                durationMs: t.durationMs,
                hasSync: true,
            });
            if (sc < 46) continue;
            const lrc = await fetchMusicdlLyrics(t.id);
            if (hasSyncedLines(lrc)) {
                return {
                    score: sc,
                    result: buildResult({
                        lrc,
                        source: `${t.mdlSource || "酷我"}歌词`,
                        matchedTitle: t.name,
                        matchedArtist: t.artist,
                        queryUsed: cleaned.query,
                    }),
                };
            }
        }
    } catch {}
    return null;
}

/**
 * Layer-1 Multi-Source Synced Lyrics Resolver:
 * 1. Disk cache
 * 2. Native source ID (NetEase lyric_new with YRC/tlyric/romalrc, Kuwo/Migu, Navidrome, Yinyun)
 * 3. Cross-DB parallel match (NetEase + LRCLIB + Kuwo/musicdl) for Bili / YouTube / FM live / missing lyrics
 */
export async function resolveLyrics(track = {}, { force = false } = {}) {
    const cleaned = cleanTrackQuery(track);
    if (track.isLive && !track.liveTitle) {
        return buildResult({ source: "", queryUsed: "" });
    }
    const key = cacheKeyFor(track, cleaned);
    if (!force) {
        const cached = readDiskCache(key);
        if (cached) return cached;
    }

    const id = track.id;
    let nativeResult = null;

    // 1) Direct native NetEase (rich: YRC + LRC + tlyric + romalrc)
    const directWyId = typeof id === "number" ? id : (track.wyId ? Number(track.wyId) : 0);
    if (directWyId > 0 && !track.isLive) {
        const det = await neteaseLyricsDetailed(directWyId);
        if (det && (hasSyncedLines(det.lrc) || hasWordSyncLines(det.yrc))) {
            nativeResult = buildResult({
                lrc: det.lrc,
                tlyric: det.tlyric,
                romalrc: det.romalrc,
                yrc: det.yrc,
                source: hasWordSyncLines(det.yrc)
                    ? (det.tlyric ? "网易云逐字·双语" : "网易云逐字")
                    : (det.tlyric ? "网易云双语" : "网易云歌词"),
                matchedTitle: track.name || cleaned.title,
                matchedArtist: track.artist || cleaned.artist,
                queryUsed: cleaned.query,
            });
            writeDiskCache(key, nativeResult, true);
            return nativeResult;
        }
    }

    // 2) Direct musicdl (Kuwo/Migu) — enrich with NetEase bilingual translation if foreign lyrics lack translation
    if (isMusicdlId(id) || isMusicdlId(track.resolvedFallbackId)) {
        const mid = isMusicdlId(id) ? id : track.resolvedFallbackId;
        const [mdlLrc, wyAlt] = await Promise.all([
            fetchMusicdlLyrics(mid).catch(() => ""),
            queryNeteaseByMeta(cleaned).catch(() => null),
        ]);
        // Prefer NetEase if it has rich word-sync or bilingual translation AND high match score
        if (wyAlt && wyAlt.score >= 70 && (wyAlt.result.hasTranslation || wyAlt.result.hasWordSync)) {
            writeDiskCache(key, wyAlt.result, true);
            return wyAlt.result;
        }
        if (hasSyncedLines(mdlLrc)) {
            const res = buildResult({
                lrc: mdlLrc,
                tlyric: wyAlt?.result?.tlyric || "",
                romalrc: wyAlt?.result?.romalrc || "",
                source: wyAlt?.result?.tlyric ? "酷我·双语增强" : "酷我歌词",
                matchedTitle: track.name || cleaned.title,
                matchedArtist: track.artist || cleaned.artist,
                queryUsed: cleaned.query,
            });
            writeDiskCache(key, res, true);
            return res;
        }
        if (wyAlt) {
            writeDiskCache(key, wyAlt.result, true);
            return wyAlt.result;
        }
    }

    // 3) Direct Navidrome / Yinyun
    if (isNavidromeId(id)) {
        const lrc = await navidrome.lyrics(id).catch(() => "");
        if (hasSyncedLines(lrc)) {
            const res = buildResult({ lrc, source: "本地曲库", matchedTitle: track.name, matchedArtist: track.artist, queryUsed: cleaned.query });
            writeDiskCache(key, res, true);
            return res;
        }
    } else if (isYinyunId(id)) {
        const lrc = await yinyun.lyrics(id).catch(() => "");
        if (hasSyncedLines(lrc)) {
            const res = buildResult({ lrc, source: "综合歌词", matchedTitle: track.name, matchedArtist: track.artist, queryUsed: cleaned.query });
            writeDiskCache(key, res, true);
            return res;
        }
    }

    // 4) Cross-database parallel search: NetEase + LRCLIB (covers Bili, YouTube, FM Live, and missing lyrics!)
    if (!cleaned.title) {
        const empty = buildResult({ queryUsed: "" });
        writeDiskCache(key, empty, false);
        return empty;
    }

    const [wyRes, lrcRes] = await Promise.allSettled([
        queryNeteaseByMeta(cleaned),
        queryLrclib(cleaned),
    ]);
    const wyHit = wyRes.status === "fulfilled" ? wyRes.value : null;
    const lrcHit = lrcRes.status === "fulfilled" ? lrcRes.value : null;

    let winner = null;
    if (wyHit && lrcHit) {
        // Prefer synced over plain; if both synced, pick higher score (NetEase gets bilingual & YRC bonuses!)
        if (wyHit.result.hasSync && !lrcHit.result.hasSync) winner = wyHit.result;
        else if (lrcHit.result.hasSync && !wyHit.result.hasSync) winner = lrcHit.result;
        else winner = wyHit.score >= lrcHit.score ? wyHit.result : lrcHit.result;
    } else if (wyHit) {
        winner = wyHit.result;
    } else if (lrcHit) {
        winner = lrcHit.result;
    }

    // 5) Fallback to Kuwo/musicdl if NetEase + LRCLIB both missed synced lyrics
    if (!winner || !winner.hasSync) {
        const mdlHit = await queryMusicdlByMeta(cleaned);
        if (mdlHit?.result?.hasSync) {
            winner = mdlHit.result;
        }
    }

    const finalRes = winner || buildResult({ queryUsed: cleaned.query });
    writeDiskCache(key, finalRes, finalRes.hasSync || Boolean(finalRes.plain));
    return finalRes;
}

/** Manual "换歌词" candidate search across NetEase + LRCLIB so users can override any mismatched lyric. */
export async function searchLyricsCandidates(rawQuery) {
    const q = String(rawQuery || "").trim();
    if (!q) return [];
    const [wyRes, lrcRes] = await Promise.allSettled([
        neteaseSearch(q, 1, 6),
        fetch(`https://lrclib.net/api/search?q=${encodeURIComponent(q)}`, {
            headers: { "User-Agent": "TSMusicBot/2.0" },
            signal: AbortSignal.timeout(3500),
        }).then((r) => (r.ok ? r.json() : [])),
    ]);

    const items = [];
    if (wyRes.status === "fulfilled") {
        for (const t of (wyRes.value?.tracks || []).slice(0, 6)) {
            items.push({
                provider: "netease",
                id: String(t.id),
                title: t.name,
                artist: t.artist,
                album: t.album || "",
                durationMs: Number(t.durationMs || 0),
                tag: "网易云·双语/逐字",
            });
        }
    }
    if (lrcRes.status === "fulfilled" && Array.isArray(lrcRes.value)) {
        for (const it of lrcRes.value.filter((x) => x.syncedLyrics || x.plainLyrics).slice(0, 6)) {
            items.push({
                provider: "lrclib",
                id: String(it.id),
                title: String(it.trackName || it.name || ""),
                artist: String(it.artistName || ""),
                album: String(it.albumName || ""),
                durationMs: Math.round(Number(it.duration || 0) * 1000),
                tag: it.syncedLyrics ? "LRCLIB·同步" : "LRCLIB·纯文本",
            });
        }
    }
    return items;
}

/** Apply a user-selected lyric candidate and persist it into the disk cache for this track. */
export async function selectLyricsChoice(track, { provider, id }) {
    let result = null;
    if (provider === "netease") {
        const det = await neteaseLyricsDetailed(Number(id));
        if (!det || (!det.lrc && !det.yrc)) throw new Error("该条目暂无可用歌词");
        result = buildResult({
            lrc: det.lrc,
            tlyric: det.tlyric,
            romalrc: det.romalrc,
            yrc: det.yrc,
            source: hasWordSyncLines(det.yrc) ? "网易云逐字 (手动)" : (det.tlyric ? "网易云双语 (手动)" : "网易云歌词 (手动)"),
            matchedTitle: track?.name || "",
            matchedArtist: track?.artist || "",
        });
    } else if (provider === "lrclib") {
        const res = await fetch(`https://lrclib.net/api/get/${encodeURIComponent(String(id))}`, {
            headers: { "User-Agent": "TSMusicBot/2.0" },
            signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) throw new Error("LRCLIB 获取失败");
        const it = await res.json();
        result = buildResult({
            lrc: it.syncedLyrics || "",
            plain: it.plainLyrics || "",
            source: "LRCLIB (手动)",
            matchedTitle: String(it.trackName || ""),
            matchedArtist: String(it.artistName || ""),
        });
    } else {
        throw new Error("不支持的歌词源");
    }

    if (track && (track.id !== undefined || track.liveTitle)) {
        const cleaned = cleanTrackQuery(track);
        const key = cacheKeyFor(track, cleaned);
        writeDiskCache(key, result, true);
    }
    return result;
}
