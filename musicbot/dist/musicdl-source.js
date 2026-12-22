// Optional adapter for a user-deployed local HTTP audio service (configured via MUSICDL_URL).
import { writeFile, unlink } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

const MUSICDL_URL = (process.env.MUSICDL_URL || "http://127.0.0.1:5016").replace(/\/+$/, "");
const MUSICDL_USER = process.env.MUSICDL_USER || "admin";
const MUSICDL_PASS = process.env.MUSICDL_PASS || "";

const SOURCE_MAP = {
    kw: ["KuwoMusicClient"],
    kuwo: ["KuwoMusicClient"],
    mg: ["MiguMusicClient"],
    migu: ["MiguMusicClient"],
    mdl: ["KuwoMusicClient", "MiguMusicClient"],
};

export function isMusicdlEnabled() {
    return Boolean(MUSICDL_PASS);
}

function authHeaders(extra = {}) {
    return {
        Authorization: "Basic " + Buffer.from(`${MUSICDL_USER}:${MUSICDL_PASS}`).toString("base64"),
        ...extra,
    };
}

export function isMusicdlId(value) {
    return typeof value === "string" && /^mdl:[a-z]+:[a-f0-9]{8,32}$/i.test(value);
}

export function parseMusicdlId(id) {
    const m = /^mdl:([a-z]+):([a-f0-9]{8,32})$/i.exec(String(id || ""));
    if (!m) return null;
    return { sub: m[1].toLowerCase(), token: m[2] };
}

function parseDurationMs(raw) {
    const s = String(raw || "").trim();
    if (!s) return 0;
    const parts = s.split(":").map((x) => Number(x));
    if (parts.some((n) => !Number.isFinite(n))) return 0;
    if (parts.length === 3) return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
    if (parts.length === 2) return Math.round((parts[0] * 60 + parts[1]) * 1000);
    return 0;
}

function normalizeTrack(item) {
    const sub = String(item.source || "kuwo").toLowerCase();
    const ext = String(item.ext || "mp3").toLowerCase();
    return {
        id: `mdl:${sub}:${item.token}`,
        source: "musicdl",
        mdlSource: item.source || "Kuwo",
        name: String(item.song_name || "未知歌曲").trim(),
        artist: String(item.singers || "未知歌手").trim(),
        album: String(item.album || "").trim(),
        durationMs: parseDurationMs(item.duration),
        coverUrl: String(item.cover_url || "").trim(),
        lossless: Boolean(item.lossless || ext === "flac" || ext === "wav" || ext === "ape"),
        ext,
        fileSize: String(item.file_size || "").trim(),
        hasLyric: Boolean(item.has_lyric),
    };
}

/**
 * Search local musicdl SSE stream (Kuwo FLAC / Migu 320k).
 * Aborts immediately once `limit` results arrive, all sources finish, or `timeoutMs` elapses.
 */
export async function searchMusicdl(keyword, { sources = "mdl", limit = 8, timeoutMs = 3000, signal } = {}) {
    if (!isMusicdlEnabled()) return { tracks: [], hasMore: false };
    const q = String(keyword || "").trim();
    if (!q) return { tracks: [], hasMore: false };

    const clientList = Array.isArray(sources) ? sources : (SOURCE_MAP[sources] || SOURCE_MAP.mdl);
    const url = `${MUSICDL_URL}/api/search?q=${encodeURIComponent(q)}&sources=${encodeURIComponent(clientList.join(","))}`;

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) return { tracks: [], hasMore: false };

    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const tracks = [];
    const seen = new Set();
    let doneSources = 0;

    try {
        const res = await fetch(url, {
            headers: authHeaders({ Accept: "text/event-stream" }),
            signal: controller.signal,
        });
        if (!res.ok || !res.body) {
            await res.body?.cancel().catch(() => {});
            return { tracks: [], hasMore: false };
        }
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let curEvent = "";

        while (true) {
            let chunk;
            try {
                chunk = await reader.read();
            } catch {
                break; // Timeout or early abort after collecting tracks
            }
            if (chunk.done) break;
            buf += decoder.decode(chunk.value, { stream: true });
            let nl;
            while ((nl = buf.indexOf("\n")) !== -1) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line) {
                    curEvent = "";
                    continue;
                }
                if (line.startsWith("event:")) {
                    curEvent = line.slice(6).trim();
                } else if (line.startsWith("data:")) {
                    const raw = line.slice(5).trim();
                    try {
                        const obj = JSON.parse(raw);
                        if (curEvent === "result" && obj.token && !seen.has(obj.token)) {
                            seen.add(obj.token);
                            tracks.push(normalizeTrack(obj));
                            if (tracks.length >= limit) {
                                controller.abort();
                                await reader.cancel().catch(() => {});
                                return { tracks, hasMore: false };
                            }
                        } else if (curEvent === "source_done" || curEvent === "source_error") {
                            doneSources++;
                            if (doneSources >= clientList.length) {
                                controller.abort();
                                await reader.cancel().catch(() => {});
                                return { tracks, hasMore: false };
                            }
                        } else if (curEvent === "done") {
                            controller.abort();
                            await reader.cancel().catch(() => {});
                            return { tracks, hasMore: false };
                        }
                    } catch {}
                }
            }
        }
    } catch {
        // Return whatever tracks arrived before timeout
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
    }

    return { tracks, hasMore: false };
}

async function fetchStreamByToken(token, { signal, timeoutMs = 15_000 } = {}) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) controller.abort();
    const timer = setTimeout(onAbort, timeoutMs);
    try {
        const res = await fetch(`${MUSICDL_URL}/api/stream/${encodeURIComponent(token)}`, {
            headers: authHeaders(),
            signal: controller.signal,
        });
        return res;
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
    }
}

/**
 * Open audio stream for a musicdl track; if token expired (e.g. saved playlist or container restart),
 * automatically re-search Kuwo/Migu on musicdl and update the token seamlessly.
 */
export async function openMusicdlStream(track, { signal, timeoutMs = 15_000, findMatch } = {}) {
    if (!isMusicdlEnabled()) throw new Error("本地 musicdl 未配置");
    const parsed = parseMusicdlId(track.resolvedFallbackId || track.id);
    let token = parsed?.token || "";
    let quality = track.lossless ? "FLAC 无损" : (track.ext ? track.ext.toUpperCase() : "HQ");

    if (token) {
        const res = await fetchStreamByToken(token, { signal, timeoutMs });
        if (res.ok && res.body) {
            return { kind: "http", body: res.body, quality, resolvedSource: "musicdl" };
        }
        await res.body?.cancel().catch(() => {});
        if (res.status !== 404) {
            throw new Error(`musicdl 上游音频异常(HTTP ${res.status})`);
        }
    }

    // Re-resolve expired token by metadata
    const q = `${track.name || ""} ${track.artist || ""}`.trim();
    if (!q) throw new Error("musicdl token 已失效且缺少歌名");
    const pref = parsed?.sub === "migu" ? ["MiguMusicClient", "KuwoMusicClient"] : ["KuwoMusicClient", "MiguMusicClient"];
    const sr = await searchMusicdl(q, { sources: pref, limit: 6, timeoutMs: 4500, signal });
    const match = typeof findMatch === "function"
        ? (findMatch(track, sr.tracks) || sr.tracks[0])
        : sr.tracks[0];
    if (!match) throw new Error("musicdl 重新匹配失败");

    const fresh = parseMusicdlId(match.id);
    if (!fresh) throw new Error("musicdl 返回无效编号");
    track.resolvedFallbackId = match.id;
    track.mdlSource = match.mdlSource;
    track.lossless = match.lossless;
    track.ext = match.ext;
    if (!track.coverUrl && match.coverUrl) track.coverUrl = match.coverUrl;
    quality = match.lossless ? "FLAC 无损" : (match.ext ? match.ext.toUpperCase() : "HQ");

    const res2 = await fetchStreamByToken(fresh.token, { signal, timeoutMs });
    if (!res2.ok || !res2.body) {
        await res2.body?.cancel().catch(() => {});
        throw new Error(`musicdl 音频流失败(HTTP ${res2.status})`);
    }
    return { kind: "http", body: res2.body, quality, resolvedSource: "musicdl" };
}

export async function downloadMusicdlToFile(track, outDir, { signal, timeoutMs = 35_000, findMatch } = {}) {
    const opened = await openMusicdlStream(track, { signal, timeoutMs: 15_000, findMatch });
    const filePath = join(outDir, `pf_mdl_${Date.now()}_${randomBytes(4).toString("hex")}.${track.ext || "audio"}`);
    const timer = setTimeout(() => { void opened.body?.cancel().catch(() => {}); }, timeoutMs);
    try {
        const chunks = [];
        let total = 0;
        const MAX_BYTES = 85 * 1024 * 1024; // Kuwo FLAC can be ~30-65MB
        const reader = opened.body.getReader();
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
        return { filePath, quality: opened.quality, resolvedSource: "musicdl" };
    } catch (err) {
        await unlink(filePath).catch(() => {});
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

export async function fetchMusicdlCover(id) {
    if (!isMusicdlEnabled()) return null;
    const parsed = parseMusicdlId(id);
    if (!parsed) return null;
    try {
        const res = await fetch(`${MUSICDL_URL}/api/cover/${encodeURIComponent(parsed.token)}`, {
            headers: authHeaders(),
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return null;
        return Buffer.from(await res.arrayBuffer());
    } catch {
        return null;
    }
}

export async function fetchMusicdlLyrics(id) {
    if (!isMusicdlEnabled()) return "";
    const parsed = parseMusicdlId(id);
    if (!parsed) return "";
    try {
        const res = await fetch(`${MUSICDL_URL}/api/lyric/${encodeURIComponent(parsed.token)}`, {
            headers: authHeaders(),
            signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return "";
        const data = await res.json();
        return String(data?.lyric || "");
    } catch {
        return "";
    }
}
