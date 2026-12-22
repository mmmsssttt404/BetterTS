// Crash-safe atomic JSON state persistence helper.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

let tmpSeq = 0;

export function readJsonSafe(filePath, fallback) {
    try {
        if (!existsSync(filePath)) return fallback;
        return JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
        return fallback;
    }
}

export function writeJsonAtomic(filePath, data, { pretty = false } = {}) {
    const dir = dirname(filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${++tmpSeq}`;
    const payload = pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data);
    writeFileSync(tmp, payload, "utf8");
    renameSync(tmp, filePath);
}
