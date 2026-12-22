const UPDATE_INTERVAL_MS = 20_000;

export class NowPlayingNotifier {
    lastBucket = -1;
    constructor(ts) {
        this.ts = ts;
    }
    async update(track, state, force = false) {
        const elapsedMs = Math.max(0, Number(state.elapsedMs) || 0);
        const bucket = Math.floor(elapsedMs / UPDATE_INTERVAL_MS);
        if (!force && bucket === this.lastBucket) {
            return false;
        }
        this.lastBucket = bucket;
        const speed = Number.isFinite(Number(state.speed)) ? Number(state.speed) : 1;
        const durationMs = Math.max(0, Number(track.durationMs) || 0);
        const mediaPositionMs = Math.max(0, Math.round(elapsedMs * speed));
        const positionMs = durationMs > 0
            ? Math.min(mediaPositionMs, durationMs)
            : mediaPositionMs;
        await this.ts.setNowPlaying(track.name, {
            positionMs,
            durationMs,
            paused: state.paused === true,
        });
        return true;
    }
    reset() {
        this.lastBucket = -1;
    }
}
