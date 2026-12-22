// Background prefetch manager for instant <0.2s track skipping & gapless transitions.
import { unlink } from "node:fs/promises";
import { sourceShortLabel, trackCacheKey } from "./player-queue.js";

export class PrefetchManager {
    state = null; // { key, filePath, quality, resolvedSource, controller }
    timer = null;

    constructor({ getNextTrack, isActive, getSources, resolveQuality }) {
        this.getNextTrack = getNextTrack;
        this.isActive = isActive;
        this.getSources = getSources;
        this.resolveQuality = resolveQuality;
    }

    clear(keepFilePath = null) {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        const pf = this.state;
        this.state = null;
        if (!pf) return;
        try { pf.controller?.abort(); } catch {}
        if (pf.filePath && pf.filePath !== keepFilePath) {
            unlink(pf.filePath).catch(() => {});
        }
    }

    schedule(delayMs = 1800) {
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        const next = this.getNextTrack();
        if (!next || !this.isActive()) {
            if (!next) this.clear();
            return;
        }
        const key = trackCacheKey(next);
        if (this.state && this.state.key === key) return;
        this.clear();
        this.timer = setTimeout(() => {
            this.timer = null;
            void this.run(next, key);
        }, delayMs);
        this.timer.unref?.();
    }

    async run(track, key) {
        const curNext = this.getNextTrack();
        if (!curNext || trackCacheKey(curNext) !== key) return;
        const sources = this.getSources();
        if (typeof sources.prefetchToFile !== "function") return;
        const controller = new AbortController();
        const entry = { key, filePath: null, quality: null, resolvedSource: null, controller };
        this.state = entry;
        try {
            const effQ = this.resolveQuality();
            const res = await sources.prefetchToFile(track, { signal: controller.signal, qualityPref: effQ.level });
            if (this.state !== entry) {
                if (res?.filePath) unlink(res.filePath).catch(() => {});
                return;
            }
            if (res?.filePath) {
                entry.filePath = res.filePath;
                entry.quality = res.quality || null;
                entry.resolvedSource = res.resolvedSource || track.resolvedSource || null;
                console.log(`⚡ 已预取下一首：「${track.name}」[${sourceShortLabel(track)}]`);
            }
        } catch (err) {
            if (this.state === entry) this.state = null;
            if (!controller.signal.aborted) {
                console.log(`预取跳过(${track.name}): ${err.message}`);
            }
        }
    }
}
