// Dual-track instant SFX & pre-cached TTS PCM overlay mixer (zero interruption to active music).
import { performance } from "node:perf_hooks";
import { PCM_FRAME_BYTES, FRAME_MS } from "./audio-dsp.js";
import { getClipPcm } from "./soundboard.js";

const PUMP_INTERVAL_MS = 5;
const OPUS_MAX_FRAME_BYTES = 484;

export class SfxMixer {
    voices = [];
    cache = new Map();
    pump = null;
    nextFrameAt = 0;

    constructor({ getSfxVolume, isMusicPumping, getEncoder, getTs }) {
        this.getSfxVolume = getSfxVolume;
        this.isMusicPumping = isMusicPumping;
        this.getEncoder = getEncoder;
        this.getTs = getTs;
    }

    masterGain() {
        const vol = this.getSfxVolume();
        return vol >= 100 ? 1 : Math.pow(Math.max(0, vol) / 100, 1.5);
    }

    playClip(clipId, { volumeOverride } = {}) {
        let entry = this.cache.get(clipId);
        if (!entry) {
            entry = getClipPcm(clipId);
            if (!entry) throw new Error("音效文件不存在");
            if (this.cache.size >= 24) this.cache.delete(this.cache.keys().next().value);
            this.cache.set(clipId, entry);
        }
        const clipVol = Number.isFinite(Number(volumeOverride))
            ? Number(volumeOverride)
            : Number(entry.meta.volume ?? 100);
        const gain = this.masterGain() * (Math.max(0, Math.min(150, clipVol)) / 100);
        if (this.voices.length >= 6) this.voices.shift();
        this.voices.push({ id: clipId, pcm: entry.pcm, offset: 0, gain });
        this.ensureIdlePump();
        return {
            id: clipId,
            name: entry.meta.name,
            emoji: entry.meta.emoji || "🔊",
            category: entry.meta.category || "custom",
            durationMs: entry.meta.durationMs,
        };
    }

    playPcm(pcm, { id = "tts_cache", name = "欢迎语音", volumeOverride = 100 } = {}) {
        if (!Buffer.isBuffer(pcm) || pcm.length < 4) return null;
        const gain = this.masterGain() * (Math.max(0, Math.min(150, Number(volumeOverride) || 100)) / 100);
        if (this.voices.length >= 6) this.voices.shift();
        this.voices.push({ id, pcm, offset: 0, gain });
        this.ensureIdlePump();
        return { id, name, durationMs: Math.round((pcm.length / 192000) * 1000) };
    }

    evict(clipId) {
        this.cache.delete(clipId);
    }

    stopAll() {
        const count = this.voices.length;
        this.voices = [];
        if (this.pump) {
            clearInterval(this.pump);
            this.pump = null;
        }
        return count;
    }

    mixInto(baseFrame) {
        if (!this.voices.length) return baseFrame;
        const out = Buffer.from(baseFrame);
        for (let v = this.voices.length - 1; v >= 0; v--) {
            const voice = this.voices[v];
            const avail = Math.min(out.length, voice.pcm.length - voice.offset);
            const count = avail >> 1;
            const g = voice.gain;
            for (let s = 0; s < count; s++) {
                const mixed = out.readInt16LE(s << 1) + Math.round(voice.pcm.readInt16LE(voice.offset + (s << 1)) * g);
                out.writeInt16LE(Math.max(-32768, Math.min(32767, mixed)), s << 1);
            }
            voice.offset += avail;
            if (voice.offset >= voice.pcm.length) this.voices.splice(v, 1);
        }
        return out;
    }

    ensureIdlePump() {
        if (this.pump) return;
        this.nextFrameAt = performance.now();
        this.pump = setInterval(() => {
            if (!this.voices.length) {
                clearInterval(this.pump);
                this.pump = null;
                return;
            }
            if (this.isMusicPumping()) {
                this.nextFrameAt = performance.now();
                return;
            }
            const now = performance.now();
            if (now - this.nextFrameAt > 80) this.nextFrameAt = now;
            let sent = 0;
            const ts = this.getTs();
            const encoder = this.getEncoder();
            while (now >= this.nextFrameAt && sent < 2 && this.voices.length > 0) {
                const mixed = this.mixInto(Buffer.alloc(PCM_FRAME_BYTES));
                if (ts.connected) {
                    const encoded = encoder.encode(mixed);
                    if (encoded.length <= OPUS_MAX_FRAME_BYTES) ts.sendOpusFrame(encoded);
                }
                this.nextFrameAt += FRAME_MS;
                sent++;
            }
        }, PUMP_INTERVAL_MS);
        this.pump.unref?.();
    }
}
