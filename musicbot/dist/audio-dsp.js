// Audio DSP helpers: zero-copy PCM FIFO queue, EBU R128 / dynaudnorm loudness modes,
// real-time DSP presets, voice-activity ducking envelope, and clipped s16le mixing/gain.

export const SAMPLE_RATE = 48000;
export const CHANNELS = 2;
export const FRAME_MS = 20;
export const PCM_FRAME_BYTES = (SAMPLE_RATE / 1000) * FRAME_MS * CHANNELS * 2; // 3840
export const FFMPEG_RESAMPLE_FILTER = `aresample=${SAMPLE_RATE}:resampler=soxr:precision=28:dither_method=triangular_hp`;

export const LOUDNESS_MODES = Object.freeze(["off", "dynaudnorm", "r128"]);
export const LOUDNESS_FILTERS = Object.freeze({
    off: "",
    dynaudnorm: "dynaudnorm=f=200:g=15:p=0.88:m=4:r=0.8:s=10",
    r128: "loudnorm=I=-16:TP=-1.5:LRA=11",
});

export const DSP_PRESETS = Object.freeze([
    Object.freeze({ id: "off", label: "原声直出", desc: "关闭音效着色，仅保留高精度重采样", filter: "" }),
    Object.freeze({ id: "bass", label: "重低音", desc: "110Hz 低频增强，适合电音/hip-hop", filter: "bass=g=7:f=110:w=0.6" }),
    Object.freeze({ id: "vocal", label: "人声增强", desc: "削弱低频轰鸣并提亮中高频人声", filter: "highpass=f=90,equalizer=f=2500:t=q:w=1.2:g=3.5" }),
    Object.freeze({ id: "slowed_reverb", label: "Slowed+Reverb", desc: "温柔混响空间感，适合氛围曲", filter: "aecho=0.8:0.88:55|85:0.32|0.22" }),
    Object.freeze({ id: "vaporwave", label: "蒸汽波", desc: "低通柔化 + 复古回声", filter: "lowpass=f=5200,aecho=0.8:0.9:70:0.25" }),
    Object.freeze({ id: "stereo_wide", label: "声场拓宽", desc: "拉宽左右声道立体声分离度", filter: "extrastereo=m=1.75" }),
    Object.freeze({ id: "karaoke", label: "伴奏模式", desc: "弱化中央人声，保留左右伴奏", filter: "stereotools=mlev=0.12" }),
    Object.freeze({ id: "warm_radio", label: "复古电台", desc: "中频温暖收缩，模拟老式收音机", filter: "highpass=f=180,lowpass=f=4800,acompressor=threshold=-18dB:ratio=3" }),
    Object.freeze({ id: "8d", label: "8D 环绕", desc: "声像左右缓慢旋转，耳机沉浸感强", filter: "apulsator=hz=0.125:amount=0.85" }),
    Object.freeze({ id: "swap_lr", label: "左右互换", desc: "交换左右声道（适合耳机戴反救急）", filter: "pan=stereo|c0=c1|c1=c0" }),
]);

const DSP_PRESET_MAP = new Map(DSP_PRESETS.map((p) => [p.id, p]));

export function normalizeLoudnessMode(mode, fallbackBool = true) {
    if (typeof mode === "boolean") return mode ? "r128" : "off";
    const s = String(mode ?? "").trim().toLowerCase();
    if (LOUDNESS_MODES.includes(s)) return s;
    if (s === "true" || s === "on" || s === "1" || s === "loudnorm") return "r128";
    if (s === "false" || s === "0") return "off";
    return fallbackBool ? "dynaudnorm" : "off";
}

export function normalizeDspPreset(raw) {
    const id = String(raw ?? "off").trim().toLowerCase();
    return DSP_PRESET_MAP.has(id) ? id : "off";
}

/** Zero-copy O(1) FIFO chunk queue — eliminates Buffer.concat allocations & GC pauses on the 20ms audio loop. */
export class PcmChunkQueue {
    chunks = [];
    head = 0;
    offset = 0;
    byteLength = 0;

    push(buf) {
        if (!buf || !buf.length) return;
        this.chunks.push(buf);
        this.byteLength += buf.length;
    }

    readFrame(size) {
        if (this.byteLength < size) return null;
        const first = this.chunks[this.head];
        const avail = first.length - this.offset;
        if (avail >= size) {
            const slice = first.subarray(this.offset, this.offset + size);
            this.offset += size;
            this.byteLength -= size;
            if (this.offset >= first.length) {
                this.chunks[this.head] = null;
                this.head++;
                this.offset = 0;
                this.compact();
            }
            return slice;
        }
        const out = Buffer.allocUnsafe(size);
        let written = 0;
        while (written < size) {
            const cur = this.chunks[this.head];
            const take = Math.min(size - written, cur.length - this.offset);
            cur.copy(out, written, this.offset, this.offset + take);
            written += take;
            this.offset += take;
            this.byteLength -= take;
            if (this.offset >= cur.length) {
                this.chunks[this.head] = null;
                this.head++;
                this.offset = 0;
            }
        }
        this.compact();
        return out;
    }

    compact() {
        if (this.head > 64 && this.head * 2 >= this.chunks.length) {
            this.chunks = this.chunks.slice(this.head);
            this.head = 0;
        }
    }

    clear() {
        this.chunks = [];
        this.head = 0;
        this.offset = 0;
        this.byteLength = 0;
    }
}

export function tempoFilters(factor) {
    const filters = [];
    let remaining = factor;
    while (remaining > 2) {
        filters.push("atempo=2");
        remaining /= 2;
    }
    while (remaining < 0.5) {
        filters.push("atempo=0.5");
        remaining /= 0.5;
    }
    if (Math.abs(remaining - 1) > 1e-6) {
        filters.push(`atempo=${remaining.toFixed(6)}`);
    }
    return filters;
}

/**
 * Build FFmpeg `-af` chain. Accepts either legacy positional args:
 *   buildAudioFilter(speed, pitchSemitones, pitchFollowsSpeed, loudnessNorm, dspPreset)
 * or an options object:
 *   buildAudioFilter({ speed, pitchSemitones, pitchFollowsSpeed, loudnessMode, loudnessNorm, dspPreset })
 */
export function buildAudioFilter(speedOrOpts, pitchSemitones = 0, pitchFollowsSpeed = false, loudnessNorm = true, dspPreset = "off") {
    let opts;
    if (speedOrOpts && typeof speedOrOpts === "object") {
        opts = {
            speed: Number(speedOrOpts.speed ?? 1),
            pitchSemitones: Number(speedOrOpts.pitchSemitones ?? 0),
            pitchFollowsSpeed: Boolean(speedOrOpts.pitchFollowsSpeed),
            loudnessMode: speedOrOpts.loudnessMode !== undefined
                ? normalizeLoudnessMode(speedOrOpts.loudnessMode)
                : normalizeLoudnessMode(speedOrOpts.loudnessNorm),
            dspPreset: normalizeDspPreset(speedOrOpts.dspPreset),
        };
    } else {
        opts = {
            speed: Number(speedOrOpts ?? 1),
            pitchSemitones: Number(pitchSemitones ?? 0),
            pitchFollowsSpeed: Boolean(pitchFollowsSpeed),
            loudnessMode: typeof loudnessNorm === "string"
                ? normalizeLoudnessMode(loudnessNorm)
                : (loudnessNorm ? "dynaudnorm" : "off"),
            dspPreset: normalizeDspPreset(dspPreset),
        };
    }

    const speed = Number.isFinite(opts.speed) && opts.speed > 0 ? opts.speed : 1;
    const pitchFactor = opts.pitchFollowsSpeed ? speed : 2 ** (opts.pitchSemitones / 12);
    const filters = [];
    if (Math.abs(pitchFactor - 1) > 1e-6) {
        const pitchRate = Math.max(1, Math.round(SAMPLE_RATE * pitchFactor));
        filters.push(`asetrate=${pitchRate}`);
    }
    filters.push(FFMPEG_RESAMPLE_FILTER);
    if (Math.abs(pitchFactor - 1) > 1e-6) {
        filters.push(...tempoFilters(1 / pitchFactor));
    }
    filters.push(...tempoFilters(speed));
    const preset = DSP_PRESET_MAP.get(opts.dspPreset);
    if (preset?.filter) {
        filters.push(preset.filter);
    }
    const loud = LOUDNESS_FILTERS[opts.loudnessMode];
    if (loud) {
        filters.push(loud);
    }
    return filters.join(",");
}

/** Smooth per-20ms-frame ducking envelope (fast attack when someone speaks, gentle release after silence). */
export function computeDuckGain({
    currentGain = 1,
    isTalking = false,
    duckLevel = 0.35,
    attackStep = 0.16,
    releaseStep = 0.025,
} = {}) {
    const floor = Math.max(0.05, Math.min(1, Number(duckLevel) || 0.35));
    const cur = Math.max(floor, Math.min(1, Number.isFinite(currentGain) ? currentGain : 1));
    const target = isTalking ? floor : 1;
    if (Math.abs(cur - target) < 0.001) return target;
    if (target < cur) {
        return Math.max(target, cur - attackStep);
    }
    return Math.min(target, cur + releaseStep);
}

/** Single-pass perceptual volume curve + voice-ducking gain + start/resume fade-in with safe int16 clamping. */
export function applyGainDuckFade(pcm, { volume = 100, duckGain = 1, fadeFramesLeft = 0, fadeTotalFrames = 6 } = {}) {
    const volGain = volume >= 100 ? 1 : Math.pow(Math.max(0, volume) / 100, 1.5);
    const duck = Math.max(0, Math.min(1, Number.isFinite(duckGain) ? duckGain : 1));
    const fading = fadeFramesLeft > 0;
    const combined = volGain * duck;
    if (!fading && combined >= 0.999) return pcm;

    const fadeStart = fading ? (fadeTotalFrames - fadeFramesLeft) / fadeTotalFrames : 1;
    const fadeEnd = fading ? (fadeTotalFrames - fadeFramesLeft + 1) / fadeTotalFrames : 1;
    const out = Buffer.allocUnsafe(pcm.length);
    const samples = pcm.length >> 1;
    for (let s = 0; s < samples; s++) {
        const ramp = fading ? fadeStart + (fadeEnd - fadeStart) * (s / samples) : 1;
        const g = combined * ramp;
        const val = Math.round(pcm.readInt16LE(s << 1) * g);
        out.writeInt16LE(Math.max(-32768, Math.min(32767, val)), s << 1);
    }
    return out;
}
