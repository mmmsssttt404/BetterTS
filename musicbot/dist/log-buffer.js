// Bounded in-memory log ring buffer with secret masking for the Admin Console.
import { format } from "node:util";

const MAX_LOGS = 200;
const entries = [];
let installed = false;
let seq = 1;

export function maskSecrets(text) {
    return String(text ?? "")
        .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***")
        .replace(/(x-api-key["']?\s*[:=]\s*["']?)[^\s"',&}]+/gi, "$1***")
        .replace(/([?&](?:pass|token|apiKey|api_key|key)=)[^&\s"']+/gi, "$1***")
        .replace(/((?:MUSIC_UI_(?:ADMIN_)?PASS|API_TOKEN|SPEAKBOT_TOKEN|TS_WEBQUERY_API_KEY)\s*=\s*)[^\s"']+/gi, "$1***")
        .slice(0, 600);
}

export function appendLog(level, args) {
    const raw = args.length === 1 && typeof args[0] === "string" ? args[0] : format(...args);
    entries.push({
        id: seq++,
        ts: Date.now(),
        level: level === "error" || level === "warn" ? level : "info",
        message: maskSecrets(raw),
    });
    if (entries.length > MAX_LOGS) {
        entries.splice(0, entries.length - MAX_LOGS);
    }
}

export function installLogCapture() {
    if (installed) return;
    installed = true;
    for (const level of ["log", "warn", "error"]) {
        const orig = console[level].bind(console);
        console[level] = (...args) => {
            try {
                appendLog(level === "log" ? "info" : level, args);
            } catch {}
            orig(...args);
        };
    }
}

export function getRecentLogs({ limit = 120, level = "all" } = {}) {
    const cap = Math.max(1, Math.min(MAX_LOGS, Math.round(Number(limit) || 120)));
    const wanted = String(level || "all").toLowerCase();
    const filtered = wanted === "all" ? entries : entries.filter((e) => e.level === wanted);
    return filtered.slice(-cap).reverse();
}
