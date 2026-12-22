// TeamSpeak 3 / TeamSpeak 6 compatibility layer:
// - TS6-safe BBCode URL formatting (works around TS6 plain-text auto-linker breaking on `:port`)
// - Server generation detection (ts3 vs ts6)
// - Human listener counting (excludes bots & ServerQuery clients) for idle auto-pause
// - TS6 native HTTP/HTTPS WebQuery client adapter (zero dependence on third-party panels)

import { DEFAULT_BOT_NAME_PATTERN } from "./site-settings.js";

const DEFAULT_BOT_NICK_RE = new RegExp(DEFAULT_BOT_NAME_PATTERN, "i");

export function formatSafeTsLink(rawUrl, label = "") {
    const url = String(rawUrl || "").trim();
    if (!url) return label || "";
    const hasExplicitPort = /^https?:\/\/[^/]+:\d+/i.test(url);
    if (label) return `[url=${url}]${label}[/url]`;
    return hasExplicitPort ? `[url=${url}]${url}[/url]` : url;
}

export function detectServerGeneration(rawVersion = "") {
    const v = String(rawVersion || "").trim();
    if (!v) return "unknown";
    if (/^6\.\d+|teamspeak\s*6|ts6/i.test(v)) return "ts6";
    if (/^3\.\d+|teamspeak\s*3|ts3/i.test(v)) return "ts3";
    return "unknown";
}

export function countHumanListeners(clientsIterable, {
    selfClientId = -1,
    channelId = "",
    botNickRegex = DEFAULT_BOT_NICK_RE,
} = {}) {
    const targetCid = String(channelId || "");
    if (!targetCid || targetCid === "0" || !clientsIterable) return 0;
    let count = 0;
    for (const c of clientsIterable) {
        if (!c) continue;
        if (Number(c.type) !== 0) continue; // Ignore ServerQuery clients
        if (Number(c.id) === Number(selfClientId)) continue;
        if (String(c.channelId || "") !== targetCid) continue;
        if (botNickRegex && botNickRegex.test(String(c.nickname || ""))) continue;
        count++;
    }
    return count;
}

/**
 * Lightweight TeamSpeak 6 / 3.13+ HTTP(S) WebQuery adapter.
 * Uses scoped `x-api-key` authentication rather than plaintext ServerQuery telnet passwords.
 */
export function createWebQueryClient({
    baseUrl = "",
    apiKey = "",
    virtualServerId = 1,
    timeoutMs = 8000,
    fetchImpl = globalThis.fetch,
} = {}) {
    const normalizedBase = String(baseUrl || "").trim().replace(/\/+$/, "");
    if (!normalizedBase) return null;
    let parsed;
    try {
        parsed = new URL(normalizedBase);
    } catch {
        throw new Error(`Invalid TS_WEBQUERY_URL: ${baseUrl}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new Error("TS_WEBQUERY_URL must use http or https");
    }
    const vsid = Number.isInteger(Number(virtualServerId)) && Number(virtualServerId) >= 1
        ? Number(virtualServerId)
        : 1;

    async function call(command, params = {}, { method = "GET", signal } = {}) {
        const cleanCmd = String(command || "").replace(/^\/+|\/+$/g, "");
        if (!/^[a-z0-9_]+$/i.test(cleanCmd)) {
            throw new Error(`Invalid WebQuery command: ${command}`);
        }
        const url = new URL(`${normalizedBase}/${vsid}/${cleanCmd}`);
        const headers = { Accept: "application/json" };
        if (apiKey) headers["x-api-key"] = apiKey;

        const upper = String(method || "GET").toUpperCase();
        let body;
        if (upper === "GET") {
            for (const [k, v] of Object.entries(params || {})) {
                if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
            }
        } else {
            headers["Content-Type"] = "application/json";
            body = JSON.stringify(params || {});
        }

        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), timeoutMs);
        timer.unref?.();
        const combinedSignal = signal
            ? AbortSignal.any([signal, ctrl.signal])
            : ctrl.signal;

        try {
            const resp = await fetchImpl(url.toString(), {
                method: upper,
                headers,
                body,
                signal: combinedSignal,
            });
            const json = await resp.json().catch(() => null);
            if (!resp.ok) {
                const msg = json?.status?.message || `HTTP ${resp.status}`;
                throw new Error(`WebQuery ${cleanCmd} failed: ${msg}`);
            }
            if (json?.status?.code !== undefined && Number(json.status.code) !== 0) {
                throw new Error(`WebQuery ${cleanCmd} error ${json.status.code}: ${json.status.message || "unknown"}`);
            }
            return json?.body ?? json;
        } finally {
            clearTimeout(timer);
        }
    }

    return {
        baseUrl: normalizedBase,
        virtualServerId: vsid,
        call,
        serverInfo: (opts) => call("serverinfo", {}, opts),
        channelList: (opts) => call("channellist", { "-flags": "", "-voice": "" }, opts),
        clientList: (opts) => call("clientlist", { "-uid": "", "-voice": "" }, opts),
    };
}
