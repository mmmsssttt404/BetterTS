// Bilibili & YouTube multi-source search, direct URL/BV parsing, yt-dlp audio streaming, and prefetch download.
import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { open as fsOpen, unlink, stat } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { dataDir } from "./config.js";

const YTDLP_BIN = "/usr/local/bin/yt-dlp";
const YT_PROXY = process.env.YT_PROXY || "";
const YT_COOKIES_FILE = join(dataDir, "youtube-cookies.txt");
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function ytCommonArgs() {
    const args = ["--proxy", YT_PROXY];
    if (process.execPath && existsSync(process.execPath)) {
        args.push("--js-runtimes", `node:${process.execPath}`);
    }
    try {
        if (existsSync(YT_COOKIES_FILE) && statSync(YT_COOKIES_FILE).size > 20) {
            args.push("--cookies", YT_COOKIES_FILE);
        }
    } catch {}
    return args;
}

function friendlyYtdlpError(errText, code) {
    const raw = String(errText || "").trim();
    if (/sign in to confirm|not a bot|cookies-from-browser/i.test(raw)) {
        const err = new Error("YouTube 要求登录验证（需配置 youtube-cookies.txt 或更换非机房代理节点）");
        err.isBotGate = true;
        return err;
    }
    const lastLine = raw.split("\n").filter(Boolean).pop() || `音频流异常退出(${code})`;
    return new Error(lastLine);
}

let biliCookie = "";
let biliCookieAt = 0;
const BILI_COOKIE_TTL_MS = 30 * 60_000;

export function isBiliId(value) {
    return typeof value === "string" && /^bili:BV[0-9A-Za-z]{10}(?::\d+)?$/.test(value);
}

export function isYtId(value) {
    return typeof value === "string" && /^yt:[A-Za-z0-9_-]{6,20}$/.test(value);
}

export function isYtdlpId(value) {
    return isBiliId(value) || isYtId(value);
}

function stripHtml(text) {
    return String(text ?? "")
        .replace(/<[^>]*>/g, "")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function parseDurationText(val) {
    if (typeof val === "number" && Number.isFinite(val)) {
        return Math.max(0, Math.round(val * 1000));
    }
    const text = String(val ?? "").trim();
    if (!text) return 0;
    const parts = text.split(":").map(Number);
    if (parts.some((n) => !Number.isFinite(n) || n < 0)) return 0;
    if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
    if (parts.length === 3) return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
    return 0;
}

async function getBiliCookie(signal) {
    if (biliCookie && Date.now() - biliCookieAt < BILI_COOKIE_TTL_MS) {
        return biliCookie;
    }
    const res = await fetch("https://www.bilibili.com/", {
        headers: { "User-Agent": UA },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5000)]) : AbortSignal.timeout(5000),
    });
    await res.body?.cancel().catch(() => {});
    const raw = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    const parsed = raw.map((c) => c.split(";")[0]).filter(Boolean).join("; ");
    if (parsed) {
        biliCookie = parsed;
        biliCookieAt = Date.now();
    }
    return biliCookie;
}

/** Fast Bilibili keyword search via public web search API (~400-900ms). */
export async function searchBilibili(keyword, page = 1, limit = 8, { signal, timeoutMs = 6000 } = {}) {
    const q = String(keyword ?? "").trim();
    if (!q) return { tracks: [], hasMore: false };
    const pageNum = Math.max(1, Math.floor(Number(page) || 1));
    const pageSize = Math.min(20, Math.max(1, Math.floor(Number(limit) || 8)));
    const combinedSignal = signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs);

    const cookie = await getBiliCookie(combinedSignal).catch(() => "");
    const url = `https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=${encodeURIComponent(q)}&page=${pageNum}&page_size=${pageSize}`;
    const res = await fetch(url, {
        headers: {
            "User-Agent": UA,
            Referer: "https://www.bilibili.com/",
            ...(cookie ? { Cookie: cookie } : {}),
        },
        signal: combinedSignal,
    });
    if (!res.ok) throw new Error(`B站搜索异常(HTTP ${res.status})`);
    const json = await res.json();
    if (json.code !== 0) {
        biliCookie = "";
        throw new Error(`B站搜索受限(code ${json.code})`);
    }
    const items = Array.isArray(json?.data?.result) ? json.data.result : [];
    const numPages = Number(json?.data?.numPages || 1);
    const tracks = items
        .filter((it) => it && /^BV[0-9A-Za-z]{10}$/.test(String(it.bvid || "")))
        .slice(0, pageSize)
        .map((it) => {
            let pic = String(it.pic || "");
            if (pic.startsWith("//")) pic = "https:" + pic;
            return {
                id: `bili:${it.bvid}`,
                source: "bilibili",
                name: stripHtml(it.title) || it.bvid,
                artist: stripHtml(it.author) || "B站UP主",
                album: "B站",
                durationMs: parseDurationText(it.duration),
                coverUrl: pic,
            };
        });
    return { tracks, hasMore: pageNum < numPages && tracks.length > 0 };
}

function runYtdlpJson(args, { signal, timeoutMs = 15_000 } = {}) {
    return new Promise((resolve, reject) => {
        const proc = spawn(YTDLP_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
        const chunks = [];
        let errText = "";
        let settled = false;
        const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            if (err) reject(err);
            else resolve(val);
        };
        const killProc = () => {
            try { proc.kill("SIGKILL"); } catch {}
        };
        const onAbort = () => {
            killProc();
            finish(new Error("音源请求已取消"));
        };
        const timer = setTimeout(() => {
            killProc();
            finish(new Error("解析音视频超时"));
        }, timeoutMs);
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        proc.stdout.on("data", (d) => chunks.push(d));
        proc.stderr.on("data", (d) => { if (errText.length < 1000) errText += d.toString("utf8"); });
        proc.on("error", (e) => finish(new Error(`yt-dlp启动失败: ${e.message}`)));
        proc.on("close", (code) => {
            if (code !== 0) {
                finish(friendlyYtdlpError(errText, code));
                return;
            }
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
            } catch {
                finish(new Error("解析音视频元数据失败"));
            }
        });
    });
}

const YT_SEARCH_CACHE = new Map(); // query -> { tracks, at }
const YTDLP_URL_CACHE = new Map(); // id -> { url, headers, useProxy, quality, expiresAt }

/** YouTube keyword search via yt-dlp through optional YT_PROXY with cached multi-page slicing. */
export async function searchYoutube(keyword, limit = 12, { page = 1, signal, timeoutMs = 12_000 } = {}) {
    const q = String(keyword ?? "").trim();
    if (!q) return { tracks: [], hasMore: false };
    const pageNum = Math.max(1, Math.floor(Number(page) || 1));
    const pageSize = Math.min(20, Math.max(1, Math.floor(Number(limit) || 12)));
    const cacheKey = q.toLowerCase();
    const cached = YT_SEARCH_CACHE.get(cacheKey);
    let allTracks;
    if (cached && Date.now() - cached.at < 5 * 60_000 && cached.tracks.length >= pageNum * pageSize) {
        allTracks = cached.tracks;
    } else {
        const fetchCount = Math.min(45, Math.max(24, pageNum * pageSize + 10));
        const data = await runYtdlpJson([
            ...ytCommonArgs(),
            "--flat-playlist",
            "--dump-single-json",
            "--no-warnings",
            `ytsearch${fetchCount}:${q}`,
        ], { signal, timeoutMs });
        const entries = Array.isArray(data?.entries) ? data.entries : [];
        allTracks = entries
            .filter((e) => e && e.id && /^[A-Za-z0-9_-]{6,20}$/.test(String(e.id)))
            .map((e) => ({
                id: `yt:${e.id}`,
                source: "youtube",
                name: stripHtml(e.title) || e.id,
                artist: stripHtml(e.uploader || e.channel || "YouTube"),
                album: "YouTube",
                durationMs: parseDurationText(e.duration),
                coverUrl: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
            }));
        if (YT_SEARCH_CACHE.size >= 40) YT_SEARCH_CACHE.delete(YT_SEARCH_CACHE.keys().next().value);
        YT_SEARCH_CACHE.set(cacheKey, { tracks: allTracks, at: Date.now() });
    }
    const start = (pageNum - 1) * pageSize;
    const tracks = allTracks.slice(start, start + pageSize);
    return { tracks, hasMore: start + tracks.length < allTracks.length || (pageNum < 3 && allTracks.length >= 24) };
}

/**
 * Resolve & cache direct signed audio URL + HTTP headers for instant native FFmpeg HTTP Range seeking (<0.3s!).
 */
export async function resolveYtdlpDirectUrl(track, { signal, timeoutMs = 12_000 } = {}) {
    const id = String(track?.id || "");
    const pageUrl = mediaUrlForTrack(track);
    if (!pageUrl) throw new Error("不支持的音视频编号");
    const cached = YTDLP_URL_CACHE.get(id);
    if (cached && Date.now() < cached.expiresAt) {
        return { kind: "url", ...cached, cacheKey: id };
    }
    const isYt = isYtId(id);
    const info = await runYtdlpJson([
        ...(isYt ? ytCommonArgs() : []),
        "--no-playlist",
        "--no-warnings",
        "--dump-single-json",
        "-f", "ba[acodec!=none]/ba/b",
        pageUrl,
    ], { signal, timeoutMs });
    const directUrl = String(info?.url || "").trim();
    if (!/^https?:\/\//i.test(directUrl)) {
        throw new Error("未解析到可直连音频地址");
    }
    const headers = info?.http_headers && typeof info.http_headers === "object" ? info.http_headers : {};
    const entry = {
        url: directUrl,
        headers,
        useProxy: isYt,
        quality: isYt ? "youtube" : "bilibili",
        expiresAt: Date.now() + 18 * 60_000,
    };
    if (YTDLP_URL_CACHE.size >= 60) YTDLP_URL_CACHE.delete(YTDLP_URL_CACHE.keys().next().value);
    YTDLP_URL_CACHE.set(id, entry);
    return { kind: "url", ...entry, cacheKey: id };
}

export function invalidateYtdlpUrlCache(track) {
    const id = String(track?.resolvedFallbackId || track?.id || "");
    if (id) YTDLP_URL_CACHE.delete(id);
}

/** Detect direct Bilibili / YouTube / Netease single-song links or bare BV IDs. */
export function detectDirectInput(raw) {
    const text = String(raw ?? "").trim();
    if (!text) return null;

    // Bare BV id or Bilibili video URL
    const bvMatch = text.match(/(?:bilibili\.com\/video\/|^)(BV[0-9A-Za-z]{10})(?:[/?#]|$)/i);
    if (bvMatch) {
        const pMatch = text.match(/[?&]p=(\d+)/i);
        const page = pMatch ? Math.max(1, Number(pMatch[1])) : 1;
        return {
            kind: "bilibili",
            bvid: bvMatch[1],
            page,
            url: page > 1
                ? `https://www.bilibili.com/video/${bvMatch[1]}?p=${page}`
                : `https://www.bilibili.com/video/${bvMatch[1]}`,
        };
    }
    // Short b23.tv link
    const b23 = text.match(/https?:\/\/b23\.tv\/[0-9A-Za-z]+/i);
    if (b23) {
        return { kind: "b23", url: b23[0] };
    }
    // YouTube playlist or watch/short URL
    const ytPlaylist = text.match(/https?:\/\/(?:www\.|m\.|music\.)?youtube\.com\/playlist\?[^\s]*list=([A-Za-z0-9_-]+)/i);
    if (ytPlaylist) {
        return { kind: "youtube-playlist", listId: ytPlaylist[1], url: ytPlaylist[0] };
    }
    const ytVid = text.match(/(?:youtube\.com\/(?:watch\?[^\s]*v=|shorts\/)|youtu\.be\/|music\.youtube\.com\/watch\?[^\s]*v=)([A-Za-z0-9_-]{11})/i);
    if (ytVid) {
        return { kind: "youtube", videoId: ytVid[1], url: `https://www.youtube.com/watch?v=${ytVid[1]}` };
    }
    // Netease single song URL
    const wySong = text.match(/music\.163\.com\/(?:#\/)?song\?[^\s]*id=(\d+)/i);
    if (wySong) {
        return { kind: "netease-song", songId: Number(wySong[1]) };
    }
    return null;
}

/** Resolve direct Bilibili / b23.tv / YouTube link into playable track(s). */
export async function resolveDirectMedia(detected, { signal } = {}) {
    if (!detected) return null;
    if (detected.kind === "b23") {
        // Resolve redirect to find BV id
        const res = await fetch(detected.url, {
            redirect: "follow",
            headers: { "User-Agent": UA },
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
        });
        await res.body?.cancel().catch(() => {});
        const resolved = detectDirectInput(res.url);
        if (resolved && resolved.kind === "bilibili") {
            return resolveDirectMedia(resolved, { signal });
        }
        throw new Error("无法解析该 b23.tv 短链");
    }
    if (detected.kind === "bilibili") {
        const info = await runYtdlpJson([
            "--no-playlist",
            "--dump-single-json",
            "--no-warnings",
            detected.url,
        ], { signal, timeoutMs: 12_000 });
        const bvid = detected.bvid;
        const pageSuffix = detected.page > 1 ? `:${detected.page}` : "";
        return {
            tracks: [{
                id: `bili:${bvid}${pageSuffix}`,
                source: "bilibili",
                name: stripHtml(info.title) || bvid,
                artist: stripHtml(info.uploader || info.channel || "B站"),
                album: "B站",
                durationMs: parseDurationText(info.duration),
                coverUrl: info.thumbnail || "",
            }],
        };
    }
    if (detected.kind === "youtube") {
        const info = await runYtdlpJson([
            ...ytCommonArgs(),
            "--no-playlist",
            "--dump-single-json",
            "--no-warnings",
            detected.url,
        ], { signal, timeoutMs: 12_000 });
        return {
            tracks: [{
                id: `yt:${detected.videoId}`,
                source: "youtube",
                name: stripHtml(info.title) || detected.videoId,
                artist: stripHtml(info.uploader || info.channel || "YouTube"),
                album: "YouTube",
                durationMs: parseDurationText(info.duration),
                coverUrl: info.thumbnail || `https://i.ytimg.com/vi/${detected.videoId}/hqdefault.jpg`,
            }],
        };
    }
    if (detected.kind === "youtube-playlist") {
        const info = await runYtdlpJson([
            ...ytCommonArgs(),
            "--flat-playlist",
            "--dump-single-json",
            "--no-warnings",
            "--playlist-end", "200",
            detected.url,
        ], { signal, timeoutMs: 15_000 });
        const entries = Array.isArray(info?.entries) ? info.entries : [];
        const tracks = entries
            .filter((e) => e && e.id && /^[A-Za-z0-9_-]{6,20}$/.test(String(e.id)))
            .map((e) => ({
                id: `yt:${e.id}`,
                source: "youtube",
                name: stripHtml(e.title) || e.id,
                artist: stripHtml(e.uploader || e.channel || "YouTube"),
                album: stripHtml(info.title) || "YouTube歌单",
                durationMs: parseDurationText(e.duration),
                coverUrl: `https://i.ytimg.com/vi/${e.id}/hqdefault.jpg`,
            }));
        return { playlistName: stripHtml(info.title) || "YouTube歌单", tracks };
    }
    return null;
}

export function mediaUrlForTrack(track) {
    const id = String(track?.id || "");
    if (isBiliId(id)) {
        const [, bvid, page] = id.split(":");
        return page && Number(page) > 1
            ? `https://www.bilibili.com/video/${bvid}?p=${page}`
            : `https://www.bilibili.com/video/${bvid}`;
    }
    if (isYtId(id)) {
        return `https://www.youtube.com/watch?v=${id.slice(3)}`;
    }
    return null;
}

/**
 * Open a live streaming yt-dlp stdout process for immediate playback.
 * Waits for the first audio byte before resolving so broken videos fail cleanly before switching.
 */
export function openYtdlpStream(track, { signal, timeoutMs = 18_000 } = {}) {
    const url = mediaUrlForTrack(track);
    if (!url) return Promise.reject(new Error("不支持的音视频编号"));
    const isYt = isYtId(track.id);
    const args = [
        ...(isYt ? ytCommonArgs() : []),
        "-f", "ba[acodec!=none]/ba/b",
        "-o", "-",
        "--no-warnings",
        "--no-part",
        "--no-playlist",
        url,
    ];
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error("音源请求已取消"));
            return;
        }
        const proc = spawn(YTDLP_BIN, args, { stdio: ["ignore", "pipe", "pipe"] });
        let settled = false;
        let errText = "";
        const kill = () => { try { proc.kill("SIGKILL"); } catch {} };
        const onAbort = () => {
            kill();
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(new Error("音源请求已取消"));
            }
        };
        const timer = setTimeout(() => {
            kill();
            if (!settled) {
                settled = true;
                signal?.removeEventListener("abort", onAbort);
                reject(new Error(`${isYt ? "YouTube" : "B站"}音频加载超时`));
            }
        }, timeoutMs);
        signal?.addEventListener("abort", onAbort, { once: true });

        proc.stderr.on("data", (d) => {
            if (errText.length < 1000) errText += d.toString("utf8");
        });
        proc.on("error", (e) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                reject(new Error(`yt-dlp错误: ${e.message}`));
            }
        });
        // CRITICAL FIX: Wait for an actual non-empty audio chunk (NOT "readable", which fires on 0-byte EOF when yt-dlp exits with error!)
        const onFirstData = (chunk) => {
            if (settled || !chunk || !chunk.length) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            proc.stdout.removeListener("data", onFirstData);
            const out = new PassThrough({ highWaterMark: 2 * 1024 * 1024 });
            out.write(chunk);
            proc.stdout.pipe(out);
            resolve({
                kind: "proc",
                proc,
                stream: out,
                quality: isYt ? "youtube" : "bilibili",
            });
        };
        proc.stdout.on("data", onFirstData);
        proc.on("close", (code) => {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                reject(friendlyYtdlpError(errText, code));
            }
        });
    });
}

/**
 * Download a Bilibili or YouTube audio track to a temporary local file for instant prefetched playback + fast seek.
 */
export function downloadYtdlpToFile(track, cacheDir, { signal, timeoutMs = 45_000 } = {}) {
    const url = mediaUrlForTrack(track);
    if (!url) return Promise.reject(new Error("不支持的音视频编号"));
    const isYt = isYtId(track.id);
    const filePath = join(cacheDir, `pf_${Date.now()}_${randomBytes(4).toString("hex")}.audio`);
    const args = [
        ...(isYt ? ytCommonArgs() : []),
        "-f", "ba[acodec!=none]/ba/b",
        "-o", filePath,
        "--no-warnings",
        "--no-part",
        "--no-playlist",
        "--max-filesize", "60M",
        url,
    ];
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error("预取已取消"));
            return;
        }
        const proc = spawn(YTDLP_BIN, args, { stdio: ["ignore", "ignore", "pipe"] });
        let errText = "";
        let settled = false;
        const cleanup = () => { unlink(filePath).catch(() => {}); };
        const kill = () => { try { proc.kill("SIGKILL"); } catch {} };
        const finish = (err, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
            if (err) { cleanup(); reject(err); }
            else resolve(val);
        };
        const onAbort = () => { kill(); finish(new Error("预取已取消")); };
        const timer = setTimeout(() => { kill(); finish(new Error("预取超时")); }, timeoutMs);
        signal?.addEventListener("abort", onAbort, { once: true });
        proc.stderr.on("data", (d) => { if (errText.length < 500) errText += d.toString("utf8"); });
        proc.on("error", (e) => finish(e));
        proc.on("close", async (code) => {
            if (code !== 0) {
                finish(new Error(errText.trim().split("\n").pop() || `yt-dlp退出(${code})`));
                return;
            }
            try {
                const st = await stat(filePath);
                if (!st.size) throw new Error("预取文件为空");
                finish(null, { filePath, quality: isYt ? "youtube" : "bilibili" });
            } catch (e) {
                finish(e);
            }
        });
    });
}

export async function openCachedFile(filePath, quality = "unknown") {
    const handle = await fsOpen(filePath, "r");
    return { kind: "file", handle, quality, tempFilePath: filePath };
}

export async function fetchYtdlpCover(track) {
    try {
        let url = track?.coverUrl || "";
        if (!url && isYtId(track?.id)) {
            url = `https://i.ytimg.com/vi/${track.id.slice(3)}/hqdefault.jpg`;
        }
        if (!url) return null;
        if (isYtId(track?.id)) {
            // Use curl via proxy for YouTube thumbnails since Node fetch doesn't use HTTP_PROXY by default
            return await new Promise((resolve) => {
                const proc = spawn("curl", ["-fsSL", "-m", "5", "-x", YT_PROXY, url], { stdio: ["ignore", "pipe", "ignore"] });
                const chunks = [];
                proc.stdout.on("data", (d) => chunks.push(d));
                proc.on("close", (code) => resolve(code === 0 && chunks.length ? Buffer.concat(chunks) : null));
                proc.on("error", () => resolve(null));
            });
        }
        const res = await fetch(url, {
            headers: { "User-Agent": UA, Referer: "https://www.bilibili.com/" },
            signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) return null;
        return Buffer.from(await res.arrayBuffer());
    } catch {
        return null;
    }
}
