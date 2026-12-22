// HTTP static/JSON helpers, cover proxy, and Tailscale/IP actor identity resolver.
import { readFileSync, existsSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { join } from "node:path";
import { spawn, execFile } from "node:child_process";
import { dataDir } from "./config.js";
import { readJsonSafe, writeJsonAtomic } from "./state-store.js";
import { favorites } from "./favorites.js";

const USER_NAMES_FILE = join(dataDir, "user-names.json");
const YT_PROXY = process.env.YT_PROXY || "";


export function acceptsGzip(req) {
    return /\bgzip\b/i.test(String(req?.headers?.["accept-encoding"] || ""));
}
const staticCache = new Map();
export function sendStaticFile(req, res, filePath, contentType, cacheControl = "no-cache", compressible = true) {
    const st = statSync(filePath);
    const etag = `W/"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    let entry = staticCache.get(filePath);
    if (!entry || entry.mtimeMs !== st.mtimeMs || entry.size !== st.size) {
        const raw = readFileSync(filePath);
        const gz = compressible && raw.length >= 256 ? gzipSync(raw, { level: 6 }) : null;
        entry = { raw, gz: gz && gz.length < raw.length ? gz : null, etag, mtimeMs: st.mtimeMs, size: st.size };
        staticCache.set(filePath, entry);
    }
    const headers = {
        "Content-Type": contentType,
        "Cache-Control": cacheControl,
        ETag: entry.etag,
        ...(entry.gz ? { Vary: "Accept-Encoding" } : {}),
    };
    if (req.headers["if-none-match"] === entry.etag) {
        res.writeHead(304, headers);
        res.end();
        return;
    }
    if (entry.gz && acceptsGzip(req)) {
        res.writeHead(200, { ...headers, "Content-Encoding": "gzip", "Content-Length": entry.gz.length });
        res.end(entry.gz);
        return;
    }
    res.writeHead(200, { ...headers, "Content-Length": entry.raw.length });
    res.end(entry.raw);
}
export function sendJson(res, status, payload, extraHeaders = {}, req = null) {
    const raw = Buffer.from(JSON.stringify(payload), "utf8");
    const useGz = req && raw.length >= 1024 && acceptsGzip(req);
    const body = useGz ? gzipSync(raw, { level: 5 }) : raw;
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        ...(raw.length >= 1024 ? { Vary: "Accept-Encoding" } : {}),
        ...(useGz ? { "Content-Encoding": "gzip" } : {}),
        "Content-Length": body.length,
        ...extraHeaders,
    });
    res.end(body);
}

export async function readBody(req, maxBytes = 64 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const c of req) {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        total += buf.length;
        if (total > maxBytes) throw new Error("请求体过大");
        chunks.push(buf);
    }
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function fetchCoverProxy(rawUrl) {
    const url = String(rawUrl || "").trim();
    if (!/^https?:\/\//i.test(url)) return null;
    const host = new URL(url).hostname.toLowerCase();
    const allowed = host.endsWith(".music.126.net") || host.endsWith(".hdslb.com")
        || host.endsWith(".ytimg.com") || host.endsWith(".ggpht.com")
        || host.endsWith(".qq.com") || host.endsWith(".kuwo.cn") || host.endsWith(".migu.cn");
    if (!allowed) return null;

    if (host.endsWith(".ytimg.com") || host.endsWith(".ggpht.com")) {
        return new Promise((resolve) => {
            const p = spawn("curl", ["-fsSL", "-m", "5", "-x", YT_PROXY, url], { stdio: ["ignore", "pipe", "ignore"] });
            const chunks = [];
            p.stdout.on("data", (d) => chunks.push(d));
            p.on("close", (code) => resolve(code === 0 && chunks.length ? { buf: Buffer.concat(chunks), type: "image/jpeg" } : null));
            p.on("error", () => resolve(null));
        });
    }
    const headers = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36" };
    if (host.endsWith(".hdslb.com")) headers.Referer = "https://www.bilibili.com/";
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const type = res.headers.get("content-type") || "image/jpeg";
    if (!type.startsWith("image/")) return null;
    return { buf: Buffer.from(await res.arrayBuffer()), type };
}

let tsPeerMap = new Map(); // tailscale IP -> friendly hostname
let tsPeerMapAt = 0;

export function refreshTailscalePeers() {
    if (Date.now() - tsPeerMapAt < 60_000) return;
    tsPeerMapAt = Date.now();
    execFile("tailscale", ["status", "--json"], { timeout: 2500 }, (err, stdout) => {
        if (err || !stdout) return;
        try {
            const d = JSON.parse(stdout);
            const next = new Map();
            const addPeer = (p) => {
                const ips = Array.isArray(p?.TailscaleIPs) ? p.TailscaleIPs : [];
                const rawHost = String(p?.HostName || (p?.DNSName || "").split(".")[0] || "").trim();
                if (!rawHost) return;
                for (const ip of ips) next.set(String(ip), rawHost);
            };
            if (d?.Self) addPeer(d.Self);
            for (const p of Object.values(d?.Peer || {})) addPeer(p);
            if (next.size) tsPeerMap = next;
        } catch {}
    });
}

export function loadUserNames() {
    try {
        if (!existsSync(USER_NAMES_FILE)) return {};
        const parsed = JSON.parse(readFileSync(USER_NAMES_FILE, "utf8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

export function saveUserNameForIp(ip, name) {
    if (!ip || !name) return;
    try {
        const map = loadUserNames();
        map[ip] = name;
        const keys = Object.keys(map);
        if (keys.length > 200) delete map[keys[0]];
        writeJsonAtomic(USER_NAMES_FILE, map, { pretty: true });
    } catch {}
}

export function getClientIp(req) {
    const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
    const raw = (req.headers["x-public-proxy"] === "1" && xff)
        ? xff
        : String(req.socket?.remoteAddress || "");
    return raw.replace(/^::ffff:/, "").trim();
}

export function getUserHint(req) {
    refreshTailscalePeers();
    const ip = getClientIp(req);
    const tsServeName = String(req.headers["tailscale-user-name"] || "").trim().slice(0, 20);
    const tsServeLogin = String(req.headers["tailscale-user-login"] || "").trim();
    const isTailscale = Boolean(tsServeLogin) || (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) && req.headers["x-public-proxy"] !== "1");
    const tsHost = isTailscale ? (tsServeName || tsPeerMap.get(ip) || "") : "";
    const saved = loadUserNames()[ip] || "";
    return {
        ip,
        isTailscale,
        suggestedName: saved || tsHost || "",
        savedName: saved,
        tsHost,
    };
}

export function resolveActor(req, body = null) {
    const fromBody = String(body?.requester || "").trim();
    if (fromBody) return fromBody.slice(0, 20);
    const rawHdr = String(req.headers["x-music-user"] || "").trim();
    if (rawHdr) {
        try {
            const dec = decodeURIComponent(rawHdr).trim();
            if (dec) return dec.slice(0, 20);
        } catch {
            return rawHdr.slice(0, 20);
        }
    }
    const hint = getUserHint(req);
    return (hint.savedName || hint.tsHost || "").slice(0, 20);
}

export function collectFavoriteTracks() {
    const out = [];
    try {
        for (const item of favorites.list().slice(0, 8)) {
            const det = favorites.get(item.name);
            if (det?.tracks?.length) out.push(...det.tracks.slice(0, 25));
        }
    } catch {}
    return out;
}
