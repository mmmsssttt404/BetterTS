// Unified multi-source audio resolver, automatic trial/copyright fallback, and disk prefetch cache.
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { writeFile, open as fsOpen, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { streamInfo, search as neteaseSearch, coverImage, lyrics } from "./netease.js";
import { cleanTrackQuery, resolveLyrics } from "./lyrics-service.js";
import { navidrome, isNavidromeId } from "./navidrome-library.js";
import { yinyun, isYinyunId } from "./yinyun.js";
import {
    isBiliId,
    isYtId,
    isYtdlpId,
    searchBilibili,
    searchYoutube,
    openYtdlpStream,
    resolveYtdlpDirectUrl,
    invalidateYtdlpUrlCache,
    downloadYtdlpToFile,
    openCachedFile,
    fetchYtdlpCover,
} from "./ytdlp-source.js";
import {
    isMusicdlEnabled,
    isMusicdlId,
    parseMusicdlId,
    searchMusicdl,
    openMusicdlStream,
    downloadMusicdlToFile,
    fetchMusicdlCover,
    fetchMusicdlLyrics,
} from "./musicdl-source.js";
import { isRadioId, openRadioStream } from "./radio-source.js";
import { findBestTrackMatch, waitForSource } from "./song-search.js";

export const PREFETCH_DIR = "/tmp/tsbot-prefetch";
try {
    mkdirSync(PREFETCH_DIR, { recursive: true });
    // Clean any leftover temp prefetch files from previous runs on boot
    for (const f of readdirSync(PREFETCH_DIR)) {
        try { unlinkSync(join(PREFETCH_DIR, f)); } catch {}
    }
} catch {}

export function isLazyId(value) {
    return typeof value === "string" && /^lazy:[a-z0-9_-]+:.{1,240}$/i.test(value);
}

function bounded(promise, signal, timeoutMs) {
    return new Promise((resolve, reject) => {
        const abort = () => { cleanup(); reject(new Error("音源请求已取消")); };
        const timer = setTimeout(() => { cleanup(); reject(new Error("获取播放地址超时")); }, timeoutMs);
        const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
        promise.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
    });
}

async function fetchHttpAudio(url, { signal, timeoutMs = 15_000 } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    try {
        const response = await fetch(url, { signal: controller.signal });
        if (!response.ok || !response.body) {
            await response.body?.cancel().catch(() => {});
            throw new Error(`音源响应异常(HTTP ${response.status})`);
        }
        return response;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
    }
}

async function downloadHttpToFile(url, quality, { signal, timeoutMs = 30_000 } = {}) {
    const response = await fetchHttpAudio(url, { signal, timeoutMs: 12_000 });
    const filePath = join(PREFETCH_DIR, `pf_${Date.now()}_${randomBytes(4).toString("hex")}.audio`);
    const timer = setTimeout(() => { void response.body?.cancel().catch(() => {}); }, timeoutMs);
    try {
        const chunks = [];
        let total = 0;
        const MAX_BYTES = 55 * 1024 * 1024;
        const reader = response.body.getReader();
        while (true) {
            if (signal?.aborted) {
                await reader.cancel().catch(() => {});
                throw new Error("预取已取消");
            }
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > MAX_BYTES) {
                await reader.cancel().catch(() => {});
                throw new Error("音频文件过大跳过预取");
            }
            chunks.push(value);
        }
        if (total === 0) throw new Error("空音频流");
        await writeFile(filePath, Buffer.concat(chunks, total));
        return { filePath, quality };
    } catch (err) {
        await unlink(filePath).catch(() => {});
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

export function createMusicSources({
    library = navidrome,
    online = yinyun,
    netUrl = streamInfo,
    netSearch = neteaseSearch,
    netCover = coverImage,
    netLyrics = lyrics,
} = {}) {
    async function openNeteaseFull(id, expectedDurationMs, signal, { preferDirectUrl = false, qualityPref = "lossless" } = {}) {
        const info = await bounded(netUrl(id, { expectedDurationMs, qualityPref }), signal, 12_000);
        const url = typeof info === "string" ? info : info.url;
        const meta = {
            quality: info.quality,
            bitrateKbps: info.bitrateKbps || 0,
            format: info.format || "",
            resolvedSource: "netease",
        };
        if (preferDirectUrl) {
            return { kind: "url", url, headers: {}, useProxy: false, ...meta };
        }
        const response = await fetchHttpAudio(url, { signal, timeoutMs: 15_000 });
        return { kind: "http", body: response.body, ...meta, directUrl: url };
    }

    /**
     * Fallback chain when primary NetEase / Yinyun / Lazy track cannot play full audio:
     * 1) NetEase (if not skipped)
     * 1.5) local musicdl Docker (Kuwo FLAC / Migu 320k)
     * 2) Bilibili (fast Beijing CDN, covers almost all Chinese / Jay Chou / ACG / Live)
     * 3) YouTube (via optional YT_PROXY, covers almost all global/official tracks)
     * 4) Yinyun (fast 4s timeout so dead upstream never stalls playback for 20s)
     */
    async function openFallbackByMetadata(track, { signal, skipNetease = false, skipYoutube = false, downloadToFile = false, qualityPref = "lossless" } = {}) {
        const cleaned = cleanTrackQuery(track || {});
        const shortTitle = String(cleaned.title || track.name || "")
            .replace(/\([^)]*\)|\[[^\]]*\]|（[^）]*）|【[^】]*】/g, " ")
            .replace(/\s+/g, " ")
            .trim();
        const query = [shortTitle || cleaned.title, cleaned.artist].filter(Boolean).join(" ").trim()
            || `${track.name || ""} ${track.artist || ""}`.trim();
        if (!query) throw new Error("缺少歌曲名称无法多源匹配");
        const isLongMix = Number(track.durationMs || 0) > 900_000;
        const matchTarget = {
            ...track,
            name: shortTitle || cleaned.title || track.name,
            artist: isLongMix ? "" : (cleaned.artist || ""),
            durationMs: isLongMix ? 0 : track.durationMs,
        };

        // 1. Try NetEase full first (skip for >15min long mixes/podcasts where only video sites have full recordings)
        if (!skipNetease && !isLongMix) {
            try {
                if (track.wyId && Number.isSafeInteger(Number(track.wyId)) && Number(track.wyId) > 0) {
                    const info = await bounded(netUrl(Number(track.wyId), { expectedDurationMs: track.durationMs, qualityPref }), signal, 8000);
                    if (downloadToFile) {
                        const dl = await downloadHttpToFile(info.url, info.quality, { signal });
                        track.resolvedSource = "netease";
                        return { ...dl, bitrateKbps: info.bitrateKbps || 0, format: info.format || "", resolvedSource: "netease" };
                    }
                    const res = await fetchHttpAudio(info.url, { signal, timeoutMs: 12_000 });
                    track.resolvedSource = "netease";
                    return { kind: "http", body: res.body, quality: info.quality, bitrateKbps: info.bitrateKbps || 0, format: info.format || "", resolvedSource: "netease" };
                }
                const wySearch = await waitForSource(netSearch(query, 1, 8), { signal, timeoutMs: 4000, label: "网易云" });
                const match = findBestTrackMatch(matchTarget, wySearch.tracks, { minScore: 55 });
                if (match && !match.noCopyright) {
                    const info = await bounded(netUrl(match.id, { expectedDurationMs: track.durationMs || match.durationMs, qualityPref }), signal, 8000);
                    track.wyId = match.id;
                    track.resolvedSource = "netease";
                    if (downloadToFile) {
                        const dl = await downloadHttpToFile(info.url, info.quality, { signal });
                        return { ...dl, bitrateKbps: info.bitrateKbps || 0, format: info.format || "", resolvedSource: "netease" };
                    }
                    const res = await fetchHttpAudio(info.url, { signal, timeoutMs: 12_000 });
                    return { kind: "http", body: res.body, quality: info.quality, bitrateKbps: info.bitrateKbps || 0, format: info.format || "", resolvedSource: "netease" };
                }
            } catch (err) {
                if (signal?.aborted) throw err;
            }
        }

        // 1.5 Try local musicdl Docker (skip for >15min long mixes/podcasts)
        if (isMusicdlEnabled() && !isLongMix) {
            try {
                const mdlSrcs = qualityPref === "standard" ? ["MiguMusicClient", "KuwoMusicClient"] : "mdl";
                const mdlRes = await searchMusicdl(query, { sources: mdlSrcs, limit: 6, timeoutMs: 3500, signal });
                const mdlMatch = findBestTrackMatch(matchTarget, mdlRes.tracks, { minScore: 46 });
                if (mdlMatch) {
                    console.log(`多源自动兜底 → ${mdlMatch.mdlSource}(musicdl)：${track.name} => ${mdlMatch.name} (${mdlMatch.ext || "audio"})`);
                    track.resolvedFallbackId = mdlMatch.id;
                    track.resolvedSource = "musicdl";
                    track.mdlSource = mdlMatch.mdlSource;
                    track.lossless = mdlMatch.lossless;
                    track.ext = mdlMatch.ext;
                    if (!track.coverUrl && mdlMatch.coverUrl) track.coverUrl = mdlMatch.coverUrl;
                    if (!track.durationMs && mdlMatch.durationMs) track.durationMs = mdlMatch.durationMs;
                    if (downloadToFile) {
                        return await downloadMusicdlToFile(track, PREFETCH_DIR, {
                            signal,
                            findMatch: (t, cands) => findBestTrackMatch(t, cands, { minScore: 45 }),
                        });
                    }
                    return await openMusicdlStream(track, {
                        signal,
                        findMatch: (t, cands) => findBestTrackMatch(t, cands, { minScore: 45 }),
                    });
                }
            } catch (err) {
                if (signal?.aborted) throw err;
                console.log(`musicdl兜底未命中(${track.name}): ${err.message}`);
            }
        }

        // 2. Try Bilibili (fast & reliable; for >15min long mixes require candidate >= 10min!)
        try {
            const biliRes = await searchBilibili(query, 1, 8, { signal, timeoutMs: 5000 });
            const biliPool = isLongMix ? (biliRes.tracks || []).filter((t) => Number(t.durationMs || 0) >= 600_000) : biliRes.tracks;
            const biliMatch = findBestTrackMatch(matchTarget, biliPool, { minScore: isLongMix ? 30 : 42 });
            if (biliMatch) {
                console.log(`多源自动兜底 → B站：${track.name} => ${biliMatch.name} (${biliMatch.id})`);
                track.resolvedFallbackId = biliMatch.id;
                track.resolvedSource = "bilibili";
                if (!track.coverUrl && biliMatch.coverUrl) track.coverUrl = biliMatch.coverUrl;
                if (!track.durationMs && biliMatch.durationMs) track.durationMs = biliMatch.durationMs;
                if (downloadToFile) {
                    const dl = await downloadYtdlpToFile(biliMatch, PREFETCH_DIR, { signal });
                    return { ...dl, resolvedSource: "bilibili" };
                }
                const proc = await openYtdlpStream(biliMatch, { signal, timeoutMs: 15_000 });
                return { ...proc, resolvedSource: "bilibili" };
            }
        } catch (err) {
            if (signal?.aborted) throw err;
            console.log(`B站兜底未命中(${track.name}): ${err.message}`);
        }

        // 3. Try YouTube via local proxy (skip if falling back from a failed YouTube track)
        if (!skipYoutube) try {
            const ytRes = await searchYoutube(query, 5, { signal, timeoutMs: 8000 });
            const ytMatch = findBestTrackMatch(matchTarget, ytRes.tracks, { minScore: 40 });
            if (ytMatch) {
                console.log(`多源自动兜底 → YouTube：${track.name} => ${ytMatch.name} (${ytMatch.id})`);
                track.resolvedFallbackId = ytMatch.id;
                track.resolvedSource = "youtube";
                if (!track.coverUrl && ytMatch.coverUrl) track.coverUrl = ytMatch.coverUrl;
                if (!track.durationMs && ytMatch.durationMs) track.durationMs = ytMatch.durationMs;
                if (downloadToFile) {
                    const dl = await downloadYtdlpToFile(ytMatch, PREFETCH_DIR, { signal });
                    return { ...dl, resolvedSource: "youtube" };
                }
                const proc = await openYtdlpStream(ytMatch, { signal, timeoutMs: 18_000 });
                return { ...proc, resolvedSource: "youtube" };
            }
        } catch (err) {
            if (signal?.aborted) throw err;
            console.log(`YouTube兜底未命中(${track.name}): ${err.message}`);
        }

        // 4. Fast-timeout Yinyun attempt (4.5s max so dead upstream never hangs)
        try {
            const yySearch = await online.search(query, 1, 5, { signal, timeoutMs: 4000 });
            const yyMatch = findBestTrackMatch(matchTarget, yySearch.tracks, { minScore: 50 });
            if (yyMatch) {
                const yyStream = await bounded(online.openAudio(yyMatch, { signal }), signal, 4500);
                track.resolvedSource = "yinyun";
                if (downloadToFile) {
                    const reader = yyStream.body.getReader();
                    const chunks = [];
                    let total = 0;
                    const fp = join(PREFETCH_DIR, `pf_${Date.now()}_${randomBytes(4).toString("hex")}.audio`);
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) break;
                        total += value.byteLength;
                        chunks.push(value);
                    }
                    await writeFile(fp, Buffer.concat(chunks, total));
                    return { filePath: fp, quality: yyStream.quality, resolvedSource: "yinyun" };
                }
                return { ...yyStream, resolvedSource: "yinyun" };
            }
        } catch (err) {
            if (signal?.aborted) throw err;
        }

        throw new Error("网易云/B站/YouTube均未找到可播放的完整音源");
    }

    async function openAudio(track, { signal, onMetadata, seekMs = 0, allowDirectUrl = true, qualityPref = "lossless" } = {}) {
        if (signal?.aborted) throw new Error("音源请求已取消");

        if (track.isLive || isRadioId(track.id) || track.source === "radio") {
            return openRadioStream(track, { signal, onMetadata });
        }

        const wantRangeUrl = allowDirectUrl && seekMs > 0;

        // If previously resolved to a fast fallback id (e.g. during seek/restart), use it directly!
        if (track.resolvedFallbackId && isMusicdlId(track.resolvedFallbackId)) {
            if (wantRangeUrl) {
                const parsed = parseMusicdlId(track.resolvedFallbackId);
                if (parsed && process.env.MUSICDL_PASS) {
                    const mUrl = `${(process.env.MUSICDL_URL || "http://127.0.0.1:5016").replace(/\/+$/, "")}/api/stream/${encodeURIComponent(parsed.token)}`;
                    const auth = "Basic " + Buffer.from(`${process.env.MUSICDL_USER || "admin"}:${process.env.MUSICDL_PASS}`).toString("base64");
                    return { kind: "url", url: mUrl, headers: { Authorization: auth }, useProxy: false, quality: track.lossless ? "FLAC 无损" : "HQ", resolvedSource: "musicdl" };
                }
            }
            return openMusicdlStream(track, {
                signal,
                findMatch: (t, cands) => findBestTrackMatch(t, cands, { minScore: 45 }),
            });
        }
        if (track.resolvedFallbackId && isYtdlpId(track.resolvedFallbackId)) {
            const subTrack = { ...track, id: track.resolvedFallbackId };
            if (wantRangeUrl) {
                try {
                    const direct = await resolveYtdlpDirectUrl(subTrack, { signal });
                    return { ...direct, resolvedSource: isBiliId(subTrack.id) ? "bilibili" : "youtube" };
                } catch (err) {
                    if (signal?.aborted) throw err;
                }
            }
            return openYtdlpStream(subTrack, { signal });
        }

        if (isMusicdlId(track.id)) {
            if (wantRangeUrl) {
                const parsed = parseMusicdlId(track.id);
                if (parsed && process.env.MUSICDL_PASS) {
                    const mUrl = `${(process.env.MUSICDL_URL || "http://127.0.0.1:5016").replace(/\/+$/, "")}/api/stream/${encodeURIComponent(parsed.token)}`;
                    const auth = "Basic " + Buffer.from(`${process.env.MUSICDL_USER || "admin"}:${process.env.MUSICDL_PASS}`).toString("base64");
                    return { kind: "url", url: mUrl, headers: { Authorization: auth }, useProxy: false, quality: track.lossless ? "FLAC 无损" : "HQ", resolvedSource: "musicdl" };
                }
            }
            try {
                const res = await openMusicdlStream(track, {
                    signal,
                    findMatch: (t, cands) => findBestTrackMatch(t, cands, { minScore: 45 }),
                });
                track.resolvedSource = "musicdl";
                return res;
            } catch (err) {
                if (signal?.aborted) throw err;
                console.log(`musicdl直播失败(${track.name}: ${err.message})，自动兜底B站/YT...`);
                return openFallbackByMetadata(track, { signal, skipNetease: false, downloadToFile: false, qualityPref });
            }
        }

        if (isYtdlpId(track.id)) {
            const isYt = isYtId(track.id);
            if (wantRangeUrl) {
                try {
                    const direct = await resolveYtdlpDirectUrl(track, { signal });
                    track.resolvedSource = isYt ? "youtube" : "bilibili";
                    return { ...direct, resolvedSource: track.resolvedSource };
                } catch (err) {
                    if (signal?.aborted) throw err;
                }
            }
            try {
                const res = await openYtdlpStream(track, { signal });
                track.resolvedSource = isYt ? "youtube" : "bilibili";
                return res;
            } catch (err) {
                if (signal?.aborted) throw err;
                if (isYt) {
                    console.warn(`YouTube直连受限(${track.name}: ${err.message})，自动尝试网易云/酷我/B站兜底...`);
                    try {
                        return await openFallbackByMetadata(track, { signal, skipNetease: false, skipYoutube: true, downloadToFile: false, qualityPref });
                    } catch (fbErr) {
                        if (signal?.aborted) throw fbErr;
                        throw err;
                    }
                }
                throw err;
            }
        }

        if (isNavidromeId(track.id)) {
            const handle = await library.openAudio(track.id);
            if (signal?.aborted) { await handle.close().catch(() => {}); throw new Error("音源请求已取消"); }
            track.resolvedSource = "navidrome";
            return { kind: "file", handle, resolvedSource: "navidrome", quality: "本地原盘" };
        }

        if (isLazyId(track.id)) {
            return openFallbackByMetadata(track, { signal, skipNetease: false, downloadToFile: false, qualityPref });
        }

        if (isYinyunId(track.id)) {
            const nativeWy = /^yy:wy_(\d+)$/.exec(track.id)?.[1];
            if (nativeWy) {
                try {
                    return await openNeteaseFull(Number(nativeWy), track.durationMs, signal, { preferDirectUrl: wantRangeUrl, qualityPref });
                } catch (err) {
                    if (signal?.aborted) throw err;
                }
            }
            try {
                const yy = await bounded(online.openAudio(track, { signal }), signal, 4500);
                track.resolvedSource = "yinyun";
                return { ...yy, resolvedSource: "yinyun" };
            } catch (err) {
                if (signal?.aborted) throw err;
                console.log(`音云直连超时/失败(${track.name})，自动多源兜底...`);
                return openFallbackByMetadata(track, { signal, skipNetease: Boolean(nativeWy), downloadToFile: false, qualityPref });
            }
        }

        // Standard numeric NetEase track
        try {
            return await openNeteaseFull(track.id, track.durationMs, signal, { preferDirectUrl: wantRangeUrl, qualityPref });
        } catch (err) {
            if (signal?.aborted) throw err;
            console.log(`网易云「${track.name}」不可播(${err.message})，自动尝试B站/YouTube兜底...`);
            try {
                return await openFallbackByMetadata(track, { signal, skipNetease: true, downloadToFile: false, qualityPref });
            } catch (fbErr) {
                if (signal?.aborted) throw fbErr;
                throw new Error(`${err.message}，且B站/YT兜底失败`);
            }
        }
    }

    /**
     * Background prefetch to a local temp file in /tmp/tsbot-prefetch so skip/next starts in ~50ms AND seek works instantly!
     */
    async function prefetchToFile(track, { signal, qualityPref = "lossless" } = {}) {
        if (signal?.aborted) throw new Error("预取已取消");
        if (track.isLive || isRadioId(track.id) || track.source === "radio") {
            return { skipLive: true };
        }
        if (isNavidromeId(track.id)) {
            // Local file is already instant on disk — no copy needed
            return { localNavidrome: true };
        }
        if (track.resolvedFallbackId && isMusicdlId(track.resolvedFallbackId)) {
            return downloadMusicdlToFile(track, PREFETCH_DIR, {
                signal,
                findMatch: (t, cands) => findBestTrackMatch(t, cands, { minScore: 45 }),
            });
        }
        if (track.resolvedFallbackId && isYtdlpId(track.resolvedFallbackId)) {
            return downloadYtdlpToFile({ ...track, id: track.resolvedFallbackId }, PREFETCH_DIR, { signal });
        }
        if (isMusicdlId(track.id)) {
            return downloadMusicdlToFile(track, PREFETCH_DIR, {
                signal,
                findMatch: (t, cands) => findBestTrackMatch(t, cands, { minScore: 45 }),
            });
        }
        if (isYtdlpId(track.id)) {
            return downloadYtdlpToFile(track, PREFETCH_DIR, { signal });
        }
        if (isLazyId(track.id)) {
            return openFallbackByMetadata(track, { signal, skipNetease: false, downloadToFile: true, qualityPref });
        }
        if (isYinyunId(track.id)) {
            const nativeWy = /^yy:wy_(\d+)$/.exec(track.id)?.[1];
            if (nativeWy) {
                try {
                    const info = await bounded(netUrl(Number(nativeWy), { expectedDurationMs: track.durationMs, qualityPref }), signal, 8000);
                    return await downloadHttpToFile(info.url, info.quality, { signal });
                } catch {}
            }
            return openFallbackByMetadata(track, { signal, skipNetease: Boolean(nativeWy), downloadToFile: true, qualityPref });
        }
        // Standard numeric NetEase
        try {
            const info = await bounded(netUrl(track.id, { expectedDurationMs: track.durationMs, qualityPref }), signal, 10_000);
            return await downloadHttpToFile(info.url, info.quality, { signal });
        } catch (err) {
            if (signal?.aborted) throw err;
            return openFallbackByMetadata(track, { signal, skipNetease: true, downloadToFile: true, qualityPref });
        }
    }

    async function cover(track) {
        if (!track) return null;
        if (isMusicdlId(track.id)) {
            const buf = await fetchMusicdlCover(track.id);
            if (buf) return buf;
        }
        if (isYtdlpId(track.id) || track.coverUrl) {
            return fetchYtdlpCover(track);
        }
        if (isYinyunId(track.id)) return online.cover(track);
        if (isNavidromeId(track.id)) return library.cover(track.id);
        if (typeof track.id === "number") return netCover(track.id);
        if (track.wyId) return netCover(Number(track.wyId));
        return null;
    }

    async function fetchLyrics(idOrTrack) {
        if (idOrTrack && typeof idOrTrack === "object") {
            return resolveLyrics(idOrTrack);
        }
        const id = idOrTrack;
        if (isRadioId(id)) return "";
        if (isMusicdlId(id)) return fetchMusicdlLyrics(id);
        if (isYtdlpId(id) || isLazyId(id)) return "";
        if (isYinyunId(id)) return online.lyrics(id);
        if (isNavidromeId(id)) return library.lyrics(id);
        return netLyrics(Number(id));
    }

    /** Find alternative playable versions across Kuwo FLAC, Migu, NetEase, Bilibili, and YouTube for one-click source switching. */
    async function searchAlternatives(track) {
        const cleaned = cleanTrackQuery(track || {});
        const q = cleaned.query || `${track?.name || ""} ${track?.artist || ""}`.trim();
        if (!q) return { query: "", items: [] };

        const tasks = [
            isMusicdlEnabled()
                ? searchMusicdl(q, { sources: "mdl", limit: 6, timeoutMs: 3600 }).catch(() => ({ tracks: [] }))
                : Promise.resolve({ tracks: [] }),
            waitForSource(netSearch(q, 1, 6), { timeoutMs: 3600, label: "网易云" }).catch(() => ({ tracks: [] })),
            searchBilibili(q, 1, 6, { timeoutMs: 4000 }).catch(() => ({ tracks: [] })),
            searchYoutube(q, 5, { timeoutMs: 5500 }).catch(() => ({ tracks: [] })),
        ];
        const [mdlRes, wyRes, biliRes, ytRes] = await Promise.all(tasks);

        const tagTrack = (t, groupLabel, hint) => ({
            ...t,
            altGroup: groupLabel,
            qualityHint: hint,
        });

        const out = [];
        const seen = new Set();
        const pushUnique = (list, groupLabel, hintFn) => {
            for (const t of list || []) {
                const k = String(t.id);
                if (!k || seen.has(k)) continue;
                seen.add(k);
                out.push(tagTrack(t, groupLabel, hintFn(t)));
            }
        };

        pushUnique((mdlRes.tracks || []).slice(0, 4), "酷我/咪咕", (t) => (t.lossless ? "FLAC 无损" : (t.ext ? t.ext.toUpperCase() : "320k")));
        pushUnique((wyRes.tracks || []).filter((t) => !t.noCopyright).slice(0, 4), "网易云", (t) => (t.isVip ? "VIP/无损" : "无损/320k"));
        pushUnique((biliRes.tracks || []).slice(0, 4), "B站", () => "B站音频");
        pushUnique((ytRes.tracks || []).slice(0, 3), "YouTube", () => "YouTube");

        return { query: q, items: out };
    }

    return {
        openAudio,
        prefetchToFile,
        openCachedFile,
        invalidateDirectCache: invalidateYtdlpUrlCache,
        searchAlternatives,
        cover,
        lyrics: fetchLyrics,
    };
}

export const musicSources = createMusicSources();

export function normalizeMusicId(value) {
    if (isRadioId(value) || isMusicdlId(value) || isYtdlpId(value) || isYinyunId(value) || isNavidromeId(value) || isLazyId(value)) return value;
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error("歌曲编号无效");
    return number;
}

export function musicSourceForId(id) {
    if (isRadioId(id)) return "radio";
    if (isMusicdlId(id)) return "musicdl";
    if (isBiliId(id)) return "bilibili";
    if (isYtId(id)) return "youtube";
    if (isYinyunId(id)) return "yinyun";
    if (isNavidromeId(id)) return "navidrome";
    if (isLazyId(id)) return "lazy";
    return "netease";
}
