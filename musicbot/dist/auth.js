// Dual-role (admin / member) authentication, constant-time passcode checks, and sliding-window rate limiting.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const COOKIE_NAME = "ts_music_auth";
export const COOKIE_MAX_AGE = 30 * 24 * 3600;

const ADMIN_ROUTE_KEYS = new Set([
    "POST /api/channel/move",
    "POST /api/clear",
    "POST /api/sfx/upload",
    "POST /api/sfx/update",
    "POST /api/sfx/delete",
    "POST /api/entrances/settings",
    "POST /api/entrances/rule",
    "POST /api/entrances/delete",
    "POST /api/stats/settings",
    "POST /api/stats/post",
    "POST /api/hub/speakbot/model",
    "POST /api/ducking",
    "POST /api/idle-pause",
    "POST /api/loudness",
    "POST /api/dsp",
    "GET /api/webquery/health",
    "GET /api/admin/overview",
    "GET /api/admin/settings",
    "POST /api/admin/settings",
    "POST /api/admin/audio-defaults",
    "GET /api/admin/ts/clients",
    "POST /api/admin/ts/broadcast",
    "POST /api/admin/ts/move",
    "GET /api/admin/logs",
    "POST /api/admin/maintenance",
]);

export function isAdminRoute(method, pathname) {
    return ADMIN_ROUTE_KEYS.has(`${String(method || "").toUpperCase()} ${String(pathname || "")}`);
}

export function passMatches(candidate, expected) {
    if (typeof expected !== "string" || expected === "") return false;
    const a = createHash("sha256").update(String(candidate ?? "")).digest();
    const b = createHash("sha256").update(expected).digest();
    return timingSafeEqual(a, b);
}

/**
 * Determine role from a submitted passcode:
 * - Matches `adminPass` (when set) -> "admin"
 * - Matches `memberPass` (when set) -> "member" (or "admin" if no separate adminPass is configured)
 * - Otherwise -> null
 */
export function resolvePasscodeRole(candidate, { memberPass = "", adminPass = "" } = {}) {
    if (adminPass && passMatches(candidate, adminPass)) return "admin";
    if (memberPass && passMatches(candidate, memberPass)) return adminPass ? "member" : "admin";
    return null;
}

export function signRoleToken(secret, role, { memberPass = "", adminPass = "" } = {}) {
    const cleanRole = role === "admin" ? "admin" : "member";
    const keyTag = cleanRole === "admin" ? adminPass : memberPass;
    const mac = createHmac("sha256", String(secret))
        .update(`music-ui:v1:${cleanRole}:${keyTag}`)
        .digest("hex");
    return `v1.${cleanRole}.${mac}`;
}

export function parseCookies(header) {
    const out = {};
    for (const part of String(header || "").split(";")) {
        const idx = part.indexOf("=");
        if (idx <= 0) continue;
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        try {
            out[k] = decodeURIComponent(v);
        } catch {
            out[k] = v;
        }
    }
    return out;
}

export function verifyRoleToken(token, secret, { memberPass = "", adminPass = "" } = {}) {
    if (typeof token !== "string") return null;
    const parts = token.split(".");
    if (parts.length !== 3 || parts[0] !== "v1") return null;
    const role = parts[1];
    if (role !== "admin" && role !== "member") return null;
    const expected = signRoleToken(secret, role, { memberPass, adminPass });
    if (token.length !== expected.length) return null;
    try {
        return timingSafeEqual(Buffer.from(token), Buffer.from(expected)) ? role : null;
    } catch {
        return null;
    }
}

export function buildAuthCookieHeader(req, secret, role, passCfg = {}) {
    const tok = signRoleToken(secret, role, passCfg);
    const secure = req?.headers?.["x-forwarded-proto"] === "https" ? "; Secure" : "";
    return `${COOKIE_NAME}=${encodeURIComponent(tok)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax${secure}`;
}

export function clearAuthCookieHeader(req) {
    const secure = req?.headers?.["x-forwarded-proto"] === "https" ? "; Secure" : "";
    return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure}`;
}

/** Reject cross-site browser POST requests when an Origin header is present. Non-browser CLI clients without Origin pass. */
export function verifyCsrfOrigin(req) {
    const origin = String(req?.headers?.origin || "").trim();
    if (!origin) return true;
    const expectedHost = String(req?.headers?.["x-forwarded-host"] || req?.headers?.host || "")
        .split(",")[0].trim().toLowerCase();
    if (!expectedHost) return true;
    try {
        const originHost = new URL(origin).host.toLowerCase();
        return originHost === expectedHost;
    } catch {
        return false;
    }
}

/**
 * Evaluate request role:
 * - Public proxy (`x-public-proxy: 1`) OR `requireAuth=true`: MUST present valid HMAC role cookie.
 * - Trusted LAN/Tailscale direct request with `requireAuth=false`: granted "admin" when no separate
 *   `adminPass` is set, otherwise "member" until elevated with `adminPass`.
 */
export function resolveRequestRole(req, secret, { memberPass = "", adminPass = "", requireAuth = false } = {}) {
    const cookies = parseCookies(req?.headers?.cookie);
    const cookieRole = verifyRoleToken(cookies[COOKIE_NAME] || "", secret, { memberPass, adminPass });
    if (cookieRole) return cookieRole;

    const isPublic = req?.headers?.["x-public-proxy"] === "1";
    if (isPublic || requireAuth) return null;
    return adminPass ? "member" : "admin";
}

export function createRateLimiter({ maxBuckets = 400 } = {}) {
    const buckets = new Map();

    return {
        check(bucket, key, limit, windowMs, now = Date.now()) {
            const mapKey = `${bucket}:${key}`;
            const arr = (buckets.get(mapKey) || []).filter((t) => now - t < windowMs);
            if (arr.length >= limit) {
                const retryAfterSec = Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000));
                buckets.set(mapKey, arr);
                return { ok: false, retryAfterSec };
            }
            arr.push(now);
            buckets.set(mapKey, arr);
            if (buckets.size > maxBuckets) {
                for (const [k, v] of buckets.entries()) {
                    if (!v.length || now - v[v.length - 1] > 10 * 60_000) buckets.delete(k);
                }
            }
            return { ok: true, retryAfterSec: 0 };
        },
        peekLimited(bucket, key, limit, windowMs, now = Date.now()) {
            const mapKey = `${bucket}:${key}`;
            const arr = (buckets.get(mapKey) || []).filter((t) => now - t < windowMs);
            buckets.set(mapKey, arr);
            if (arr.length >= limit) {
                return { limited: true, retryAfterSec: Math.max(1, Math.ceil((windowMs - (now - arr[0])) / 1000)) };
            }
            return { limited: false, retryAfterSec: 0 };
        },
        record(bucket, key, windowMs, now = Date.now()) {
            const mapKey = `${bucket}:${key}`;
            const arr = (buckets.get(mapKey) || []).filter((t) => now - t < windowMs);
            arr.push(now);
            buckets.set(mapKey, arr);
        },
        clear(bucket, key) {
            buckets.delete(`${bucket}:${key}`);
        },
    };
}
