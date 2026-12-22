// Open-source-grade FM Radio engine:
// - 27 live-verified Chinese & global preset stations (CNR, CRI, 891, AsiaFM, Radio Paradise 320k, Lo-Fi, BBC, Classic FM, AniSon, LISTEN.moe)
// - Global 45,000+ station search via Radio Browser API (github.com/segler-alex/radiobrowser-api) with mirror failover
// - Pure-Node HLS (.m3u8) live segment puller (avoids static-ffmpeg glibc DNS SIGSEGV, low-latency live edge)
// - Pure-Node Icecast/Shoutcast ICY metadata demuxer (modeled after @music-metadata/icy) with real-time StreamTitle callbacks
// - Automatic IPv4 direct / Clash proxy failover + .pls/.m3u unwrapping + persistent channel FM favorites
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { dataDir } from "./config.js";
import { RADIO_CATEGORIES, PRESET_STATIONS, isRadioId, shouldUseProxyForUrl, toRadioTrack, radioFavorites, findPresetStation } from "./radio-catalog.js";
export { RADIO_CATEGORIES, PRESET_STATIONS, isRadioId, shouldUseProxyForUrl, toRadioTrack, radioFavorites, findPresetStation };

const RADIO_PROXY = process.env.YT_PROXY || "";
const RADIO_BROWSER_MIRRORS = [
    "https://de1.api.radio-browser.info",
    "https://de2.api.radio-browser.info",
    "https://nl1.api.radio-browser.info",
];
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 TSMusicBot/2.0";

// ---- Curl HTTP Helpers (IPv4-first + optional Clash proxy) ----
function curlFetchBuffer(url, { useProxy = false, timeoutSec = 7, signal } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("请求已取消"));
        const args = ["-fsSL", "--max-time", String(timeoutSec), "--connect-timeout", "4", "-A", UA];
        if (useProxy) args.push("-x", RADIO_PROXY);
        else args.push("-4");
        args.push(url);
        const proc = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"] });
        const chunks = [];
        let errTxt = "";
        let settled = false;
        const onAbort = () => {
            if (settled) return;
            settled = true;
            try { proc.kill("SIGKILL"); } catch {}
            reject(new Error("请求已取消"));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        proc.stdout.on("data", (d) => chunks.push(d));
        proc.stderr.on("data", (d) => { if (errTxt.length < 300) errTxt += d.toString(); });
        proc.on("error", (e) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            reject(e);
        });
        proc.on("close", (code) => {
            if (settled) return;
            settled = true;
            signal?.removeEventListener("abort", onAbort);
            if (code === 0) resolve(Buffer.concat(chunks));
            else reject(new Error(errTxt.trim() || `curl exit ${code}`));
        });
    });
}

// ---- Global Search via Radio Browser API (github.com/segler-alex/radiobrowser-api) ----
export async function searchRadioStations({ q = "", tag = "", country = "", limit = 20, signal } = {}) {
    const params = new URLSearchParams({
        lastcheckok: "1",
        hidebroken: "true",
        order: "clickcount",
        reverse: "true",
        limit: String(Math.max(1, Math.min(40, Number(limit) || 20))),
    });
    const cleanQ = String(q || "").trim();
    const cleanTag = String(tag || "").trim();
    const cleanCountry = String(country || "").trim().toUpperCase();
    if (cleanQ) params.set("name", cleanQ);
    if (cleanTag) params.set("tag", cleanTag.toLowerCase());
    if (cleanCountry && /^[A-Z]{2}$/.test(cleanCountry)) params.set("countrycode", cleanCountry);

    const path = `/json/stations/search?${params.toString()}`;
    let raw = null;
    for (const mirror of RADIO_BROWSER_MIRRORS) {
        try {
            raw = await curlFetchBuffer(mirror + path, { useProxy: false, timeoutSec: 5, signal });
            if (raw && raw.length > 2) break;
        } catch (err) {
            if (signal?.aborted) throw err;
        }
        try {
            raw = await curlFetchBuffer(mirror + path, { useProxy: true, timeoutSec: 6, signal });
            if (raw && raw.length > 2) break;
        } catch (err) {
            if (signal?.aborted) throw err;
        }
    }
    if (!raw) throw new Error("全球电台目录暂时不可达，请使用精选台或稍后重试");

    const items = JSON.parse(raw.toString("utf8"));
    const seen = new Set();
    const stations = [];
    for (const s of Array.isArray(items) ? items : []) {
        const url = String(s.url_resolved || s.url || "").trim();
        if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
        seen.add(url);
        const name = String(s.name || "").replace(/[\r\n\t]+/g, " ").trim();
        if (!name) continue;
        const codec = String(s.codec || "").toUpperCase();
        const bitrate = Number(s.bitrate || 0) || 0;
        const countryLabel = String(s.countrycode || s.country || "").trim();
        const tagList = String(s.tags || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 3);
        stations.push(toRadioTrack({
            id: `fm:rb:${s.stationuuid || Buffer.from(url).toString("base64url").slice(0, 16)}`,
            name,
            freq: [countryLabel, bitrate ? `${bitrate}k` : "", codec && codec !== "UNKNOWN" ? codec : ""].filter(Boolean).join(" · ") || "FM",
            subtitle: tagList.join(" · ") || s.country || "全球调频电台",
            category: "global",
            streamUrl: url,
            codec: codec === "UNKNOWN" ? (url.includes(".m3u8") ? "HLS" : "LIVE") : codec,
            bitrate,
            coverUrl: /^https?:\/\//i.test(String(s.favicon || "")) ? String(s.favicon).trim() : "",
            tags: tagList,
        }));
    }
    return stations;
}

// ---- Playlist (.pls / .m3u) Unwrapper ----
async function unwrapPlaylistIfNeeded(url, useProxy, signal) {
    if (!/\.(pls|m3u)(\?|$)/i.test(url) || /\.m3u8(\?|$)/i.test(url)) return url;
    try {
        const buf = await curlFetchBuffer(url, { useProxy, timeoutSec: 5, signal });
        const text = buf.toString("utf8");
        if (text.includes("#EXT-X-")) return url; // Actually HLS!
        if (/\.pls(\?|$)/i.test(url) || /\[playlist\]/i.test(text)) {
            const m = text.match(/^File\d+\s*=\s*(https?:\/\/\S+)/im);
            if (m) return m[1].trim();
        } else {
            for (const line of text.split(/\r?\n/)) {
                const l = line.trim();
                if (l && !l.startsWith("#") && /^https?:\/\//i.test(l)) return l;
            }
        }
    } catch {}
    return url;
}

// ---- Engine A: Pure-Node Low-Latency HLS (.m3u8) Live Puller ----
function resolveUrl(base, rel) {
    try {
        return new URL(rel, base).toString();
    } catch {
        return rel;
    }
}

function parseM3u8(text, baseUrl) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    // Master playlist? Pick best bandwidth variant
    if (lines.some((l) => l.startsWith("#EXT-X-STREAM-INF"))) {
        let bestUrl = null;
        let bestBw = -1;
        for (let i = 0; i < lines.length; i++) {
            if (lines[i].startsWith("#EXT-X-STREAM-INF")) {
                const bw = Number((lines[i].match(/BANDWIDTH=(\d+)/i) || [])[1] || 0);
                const next = lines[i + 1];
                if (next && !next.startsWith("#") && bw >= bestBw) {
                    bestBw = bw;
                    bestUrl = resolveUrl(baseUrl, next);
                }
            }
        }
        if (bestUrl) return { kind: "master", variantUrl: bestUrl };
    }
    let targetDuration = 4;
    let initMap = null;
    const segments = [];
    for (const line of lines) {
        if (line.startsWith("#EXT-X-TARGETDURATION:")) {
            const d = Number(line.slice(22).trim());
            if (Number.isFinite(d) && d > 0) targetDuration = d;
        } else if (line.startsWith("#EXT-X-MAP:")) {
            const u = (line.match(/URI="([^"]+)"/i) || [])[1];
            if (u) initMap = resolveUrl(baseUrl, u);
        } else if (!line.startsWith("#")) {
            segments.push(resolveUrl(baseUrl, line));
        }
    }
    return { kind: "media", targetDuration, initMap, segments };
}

async function openHlsLiveStream(rawUrl, { useProxy = false, signal } = {}) {
    let mediaUrl = rawUrl;
    let proxyFlag = useProxy;

    const fetchM3u8 = async (u) => {
        try {
            return (await curlFetchBuffer(u, { useProxy: proxyFlag, timeoutSec: 6, signal })).toString("utf8");
        } catch (err) {
            if (signal?.aborted) throw err;
            // Automatic proxy/direct failover on first fetch
            const alt = (await curlFetchBuffer(u, { useProxy: !proxyFlag, timeoutSec: 6, signal })).toString("utf8");
            proxyFlag = !proxyFlag;
            return alt;
        }
    };

    let firstText = await fetchM3u8(mediaUrl);
    if (!firstText.includes("#EXTM3U")) throw new Error("HLS 电台列表格式无效");
    let parsed = parseM3u8(firstText, mediaUrl);
    if (parsed.kind === "master" && parsed.variantUrl) {
        mediaUrl = parsed.variantUrl;
        firstText = await fetchM3u8(mediaUrl);
        parsed = parseM3u8(firstText, mediaUrl);
    }
    if (!parsed.segments?.length) throw new Error("HLS 电台暂无可用音频切片");

    const pass = new PassThrough({ highWaterMark: 512 * 1024 });
    const seen = [];
    const seenSet = new Set();
    let closed = false;
    let loopCtrl = new AbortController();

    const stopAll = () => {
        if (closed) return;
        closed = true;
        loopCtrl.abort();
        try { pass.end(); } catch {}
    };
    const onOuterAbort = () => stopAll();
    signal?.addEventListener("abort", onOuterAbort, { once: true });
    pass.on("close", () => {
        signal?.removeEventListener("abort", onOuterAbort);
        stopAll();
    });

    const remember = (segUrl) => {
        seenSet.add(segUrl);
        seen.push(segUrl);
        if (seen.length > 120) {
            const old = seen.shift();
            seenSet.delete(old);
        }
    };

    const writeChunk = (buf) => new Promise((resolve) => {
        if (closed || pass.destroyed) return resolve(false);
        if (pass.write(buf)) return resolve(true);
        const onDrain = () => { cleanup(); resolve(true); };
        const onClose = () => { cleanup(); resolve(false); };
        const cleanup = () => { pass.off("drain", onDrain); pass.off("close", onClose); };
        pass.once("drain", onDrain);
        pass.once("close", onClose);
    });

    // Fetch live edge (latest 1 segment for long >=8s segments, or 2 short segments) for fast <0.5s start!
    const edgeCount = (parsed.targetDuration || 4) >= 8 ? 1 : 2;
    let initSegs = parsed.segments.slice(-edgeCount);
    for (const s of parsed.segments.slice(0, -edgeCount)) remember(s);

    const firstBuffers = [];
    if (parsed.initMap) {
        try { firstBuffers.push(await curlFetchBuffer(parsed.initMap, { useProxy: proxyFlag, timeoutSec: 6, signal: loopCtrl.signal })); } catch {}
    }
    for (const segUrl of initSegs) {
        remember(segUrl);
        const segBuf = await curlFetchBuffer(segUrl, { useProxy: proxyFlag, timeoutSec: 7, signal: loopCtrl.signal });
        if (segBuf.length > 0) firstBuffers.push(segBuf);
    }
    if (!firstBuffers.length) {
        stopAll();
        throw new Error("HLS 电台首个音频分片拉取失败");
    }
    for (const b of firstBuffers) pass.write(b);

    // Background live segment puller loop
    void (async () => {
        let consecutiveErrs = 0;
        let waitMs = Math.max(1500, Math.min(4500, (parsed.targetDuration || 4) * 500));
        while (!closed) {
            await sleep(waitMs, loopCtrl.signal);
            if (closed) break;
            try {
                const txt = (await curlFetchBuffer(mediaUrl, { useProxy: proxyFlag, timeoutSec: 6, signal: loopCtrl.signal })).toString("utf8");
                const p = parseM3u8(txt, mediaUrl);
                if (p.kind !== "media" || !p.segments?.length) {
                    consecutiveErrs++;
                    if (consecutiveErrs >= 6) break;
                    continue;
                }
                waitMs = Math.max(1500, Math.min(4500, (p.targetDuration || 4) * 500));
                const fresh = p.segments.filter((u) => !seenSet.has(u));
                if (!fresh.length) {
                    waitMs = Math.min(2000, waitMs);
                    continue;
                }
                // If we fell way behind (e.g., transient pause), jump back to live edge
                const batch = fresh.length > 4 ? fresh.slice(-3) : fresh;
                for (const skipped of fresh.slice(0, fresh.length - batch.length)) remember(skipped);
                for (const segUrl of batch) {
                    if (closed) break;
                    remember(segUrl);
                    const segBuf = await curlFetchBuffer(segUrl, { useProxy: proxyFlag, timeoutSec: 8, signal: loopCtrl.signal });
                    if (segBuf.length > 0) {
                        const ok = await writeChunk(segBuf);
                        if (!ok) return;
                    }
                }
                consecutiveErrs = 0;
            } catch {
                consecutiveErrs++;
                if (consecutiveErrs >= 6) break;
                waitMs = Math.min(4000, 1000 * consecutiveErrs);
            }
        }
        stopAll();
    })();

    return {
        kind: "stream",
        stream: pass,
        quality: "FM HLS",
        resolvedSource: "radio",
        isLive: true,
    };
}

// ---- Engine B: Pure-Node Icecast/Shoutcast Streamer + Byte-Accurate ICY Metadata Demuxer ----
const CP1252_REVERSE = new Map([
    [0x20AC, 0x80], [0x201A, 0x82], [0x0192, 0x83], [0x201E, 0x84], [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87],
    [0x02C6, 0x88], [0x2030, 0x89], [0x0160, 0x8A], [0x2039, 0x8B], [0x0152, 0x8C], [0x017D, 0x8E],
    [0x2018, 0x91], [0x2019, 0x92], [0x201C, 0x93], [0x201D, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
    [0x02DC, 0x98], [0x2122, 0x99], [0x0161, 0x9A], [0x203A, 0x9B], [0x0153, 0x9C], [0x017E, 0x9E], [0x0178, 0x9F],
]);

function fixIcyEncoding(str) {
    // Recover double-encoded UTF-8-as-CP1252/Latin1 mojibake (e.g. "æ Žå®—ç›› - æ™šé£Ž" -> "李宗盛 - 晚风")
    if (/[\u00c0-\u00ff]/.test(str) && !/[\u4e00-\u9fff]/.test(str)) {
        try {
            const bytes = [];
            let allByte = true;
            for (const ch of str) {
                const cp = ch.codePointAt(0);
                if (cp <= 0xff) bytes.push(cp);
                else if (CP1252_REVERSE.has(cp)) bytes.push(CP1252_REVERSE.get(cp));
                else { allByte = false; break; }
            }
            if (allByte && bytes.length) {
                const fixed = Buffer.from(bytes).toString("utf8");
                if (fixed && !fixed.includes("\ufffd") && /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(fixed)) {
                    return fixed;
                }
            }
        } catch {}
    }
    return str;
}

function parseIcyTitle(metaBuf) {
    const raw = metaBuf.toString("utf8").replace(/\0+$/g, "").trim();
    const m = raw.match(/StreamTitle='(.*?)';/i) || raw.match(/StreamTitle='([^']*)'/i) || raw.match(/StreamTitle=([^;]+)/i);
    if (!m) return "";
    let title = fixIcyEncoding(m[1].trim());
    if (!title || /^StreamUrl\s*:/i.test(title) || title === "-" || title === " - ") return "";
    title = title.replace(/\s+/g, " ").slice(0, 120);
    return title;
}

function tryOpenIcecastOnce(url, { useProxy = false, signal, onMetadata, timeoutMs = 8000 } = {}) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new Error("请求已取消"));
        const args = [
            "-fsSL", "-i", "--no-buffer",
            "--connect-timeout", "5",
            "-A", UA,
            "-H", "Icy-MetaData: 1",
        ];
        if (useProxy) args.push("-x", RADIO_PROXY);
        else args.push("-4");
        args.push(url);

        const proc = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"] });
        const pass = new PassThrough({ highWaterMark: 128 * 1024 });

        let settled = false;
        let headerBuf = Buffer.alloc(0);
        let inHeaders = true;
        let metaint = 0;
        let icyName = "";
        let icyBitrate = 0;
        let contentType = "";
        let lastStreamTitle = "";

        // ICY Demux state machine: 0=audio, 1=metaLenByte, 2=metaBody
        let state = 0;
        let audioRemaining = 0;
        let metaRemaining = 0;
        let metaAccum = Buffer.alloc(0);
        let stderr = "";

        const cleanupProc = () => {
            clearTimeout(openTimer);
            signal?.removeEventListener("abort", onAbort);
            try { proc.kill("SIGKILL"); } catch {}
        };
        const onAbort = () => {
            cleanupProc();
            try { pass.destroy(); } catch {}
            if (!settled) {
                settled = true;
                reject(new Error("请求已取消"));
            }
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        pass.on("close", cleanupProc);

        const openTimer = setTimeout(() => {
            if (!settled) {
                settled = true;
                cleanupProc();
                try { pass.destroy(); } catch {}
                reject(new Error("连接电台流超时"));
            }
        }, timeoutMs);

        function feedAudioWithIcy(buf) {
            if (!buf.length || pass.destroyed) return;
            if (metaint <= 0) {
                pass.write(buf);
                return;
            }
            let pos = 0;
            while (pos < buf.length) {
                if (state === 0) {
                    const take = Math.min(audioRemaining, buf.length - pos);
                    if (take > 0) {
                        pass.write(buf.subarray(pos, pos + take));
                        pos += take;
                        audioRemaining -= take;
                    }
                    if (audioRemaining === 0) state = 1;
                } else if (state === 1) {
                    const blocks = buf[pos++];
                    metaRemaining = blocks * 16;
                    metaAccum = Buffer.alloc(0);
                    if (metaRemaining === 0) {
                        audioRemaining = metaint;
                        state = 0;
                    } else {
                        state = 2;
                    }
                } else if (state === 2) {
                    const take = Math.min(metaRemaining, buf.length - pos);
                    metaAccum = Buffer.concat([metaAccum, buf.subarray(pos, pos + take)]);
                    pos += take;
                    metaRemaining -= take;
                    if (metaRemaining === 0) {
                        const title = parseIcyTitle(metaAccum);
                        if (title && title !== lastStreamTitle) {
                            lastStreamTitle = title;
                            try { onMetadata?.({ streamTitle: title, stationName: icyName, bitrate: icyBitrate }); } catch {}
                        }
                        audioRemaining = metaint;
                        state = 0;
                    }
                }
            }
        }

        proc.stdout.on("data", (chunk) => {
            if (!inHeaders) {
                feedAudioWithIcy(chunk);
                return;
            }
            headerBuf = Buffer.concat([headerBuf, chunk]);
            // Consume HTTP proxy 200 Connection Established & 3xx redirect header blocks cleanly
            while (inHeaders) {
                const sep = headerBuf.indexOf("\r\n\r\n");
                if (sep < 0) {
                    if (headerBuf.length > 32768) {
                        settled = true;
                        cleanupProc();
                        reject(new Error("电台响应头异常"));
                    }
                    return;
                }
                const hdrText = headerBuf.subarray(0, sep).toString("latin1");
                headerBuf = headerBuf.subarray(sep + 4);
                const firstLine = hdrText.split("\r\n")[0] || "";
                // Skip proxy tunnel handshake or redirects (curl -L follows them and writes next block)
                if (/^HTTP\/[\d.]+\s+(1\d\d|3\d\d)\b/i.test(firstLine) || /Connection established/i.test(firstLine)) {
                    continue;
                }
                if (!/^(HTTP\/[\d.]+|ICY)\s+200\b/i.test(firstLine)) {
                    if (!settled) {
                        settled = true;
                        cleanupProc();
                        reject(new Error(`电台返回异常: ${firstLine.slice(0, 60)}`));
                    }
                    return;
                }
                contentType = ((hdrText.match(/^content-type:\s*([^\r\n;]+)/im) || [])[1] || "").trim().toLowerCase();
                metaint = Number((hdrText.match(/^icy-metaint:\s*(\d+)/im) || [])[1] || 0) || 0;
                icyName = ((hdrText.match(/^icy-name:\s*([^\r\n]+)/im) || [])[1] || "").trim();
                icyBitrate = Number((hdrText.match(/^icy-br:\s*(\d+)/im) || [])[1] || 0) || 0;
                audioRemaining = metaint;
                inHeaders = false;

                // Detect if an unmarked URL is actually HLS (.m3u8)!
                const headPeek = headerBuf.subarray(0, 32).toString("utf8");
                if (contentType.includes("mpegurl") || headPeek.startsWith("#EXTM3U")) {
                    if (!settled) {
                        settled = true;
                        cleanupProc();
                        try { pass.destroy(); } catch {}
                        reject(Object.assign(new Error("SWITCH_TO_HLS"), { isHls: true }));
                    }
                    return;
                }
                if (contentType.startsWith("text/html")) {
                    if (!settled) {
                        settled = true;
                        cleanupProc();
                        try { pass.destroy(); } catch {}
                        reject(new Error("电台链接返回网页而非音频流"));
                    }
                    return;
                }

                // Ready! Emit audio stream immediately
                if (!settled) {
                    settled = true;
                    clearTimeout(openTimer);
                    signal?.removeEventListener("abort", onAbort);
                    resolve({
                        kind: "stream",
                        stream: pass,
                        proc,
                        quality: icyBitrate ? `FM ${icyBitrate}k` : "FM LIVE",
                        resolvedSource: "radio",
                        isLive: true,
                    });
                }
                if (headerBuf.length > 0) {
                    const rem = headerBuf;
                    headerBuf = Buffer.alloc(0);
                    feedAudioWithIcy(rem);
                }
            }
        });

        proc.stderr.on("data", (d) => { if (stderr.length < 300) stderr += d.toString(); });
        proc.on("error", (err) => {
            if (!settled) {
                settled = true;
                cleanupProc();
                reject(err);
            } else {
                pass.end();
            }
        });
        proc.on("close", (code) => {
            if (!settled) {
                settled = true;
                clearTimeout(openTimer);
                signal?.removeEventListener("abort", onAbort);
                reject(new Error(stderr.trim() || `电台流断开(code=${code})`));
            } else {
                pass.end();
            }
        });
    });
}

/**
 * Unified Radio Stream Opener:
 * 1. Unwraps .pls / .m3u playlists
 * 2. Routes .m3u8 to Pure-Node Low-Latency HLS Puller
 * 3. Routes Icecast/Shoutcast/MP3/AAC/OGG to Pure-Node ICY Demuxer with automatic direct <-> proxy failover
 */
function attachRadioParadisePoller(rpChan, pass, onMetadata) {
    if (typeof rpChan !== "number" || typeof onMetadata !== "function") return;
    let stopped = false;
    let lastTitle = "";
    const poll = async () => {
        if (stopped || pass.destroyed) return;
        try {
            const buf = await curlFetchBuffer(`https://api.radioparadise.com/api/now_playing?chan=${rpChan}`, { useProxy: true, timeoutSec: 5 });
            const d = JSON.parse(buf.toString("utf8"));
            const title = [d?.artist, d?.title].filter(Boolean).join(" - ").trim();
            if (title && title !== lastTitle) {
                lastTitle = title;
                onMetadata({ streamTitle: title });
            }
        } catch {}
    };
    void poll();
    const iv = setInterval(() => void poll(), 15_000);
    iv.unref?.();
    pass.once("close", () => { stopped = true; clearInterval(iv); });
}

export async function openRadioStream(track, { signal, onMetadata } = {}) {
    const rawUrl = String(track?.streamUrl || track?.url_resolved || "").trim();
    if (!/^https?:\/\//i.test(rawUrl)) throw new Error("缺少有效的 FM 电台流地址");

    const preferredProxy = typeof track?.useProxy === "boolean" ? track.useProxy : shouldUseProxyForUrl(rawUrl);
    const streamUrl = await unwrapPlaylistIfNeeded(rawUrl, preferredProxy, signal);

    if (/\.m3u8(\?|$)/i.test(streamUrl)) {
        return openHlsLiveStream(streamUrl, { useProxy: preferredProxy, signal });
    }

    let opened;
    try {
        opened = await tryOpenIcecastOnce(streamUrl, { useProxy: preferredProxy, signal, onMetadata });
    } catch (err) {
        if (signal?.aborted) throw err;
        if (err?.isHls) {
            return openHlsLiveStream(streamUrl, { useProxy: preferredProxy, signal });
        }
        try {
            opened = await tryOpenIcecastOnce(streamUrl, { useProxy: !preferredProxy, signal, onMetadata });
            track.useProxy = !preferredProxy;
        } catch (err2) {
            if (err2?.isHls) {
                return openHlsLiveStream(streamUrl, { useProxy: !preferredProxy, signal });
            }
            throw err2;
        }
    }
    if (typeof track?.rpChan === "number" && opened?.stream) {
        attachRadioParadisePoller(track.rpChan, opened.stream, onMetadata);
    }
    return opened;
}

function sleep(ms, signal) {
    return new Promise((resolve) => {
        if (signal?.aborted) return resolve();
        const t = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(t);
            resolve();
        };
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}
