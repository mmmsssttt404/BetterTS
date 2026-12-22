import test from "node:test";
import assert from "node:assert/strict";
import {
    DSP_PRESETS,
    PCM_FRAME_BYTES,
    PcmChunkQueue,
    applyGainDuckFade,
    buildAudioFilter,
    computeDuckGain,
    normalizeDspPreset,
    normalizeLoudnessMode,
} from "../dist/audio-dsp.js";

test("PcmChunkQueue handles cross-chunk reads, partial leftovers, and compaction", () => {
    const q = new PcmChunkQueue();
    const a = Buffer.alloc(100, 1);
    const b = Buffer.alloc(200, 2);
    q.push(a);
    q.push(b);
    assert.equal(q.byteLength, 300);
    assert.equal(q.readFrame(301), null);

    const frame = q.readFrame(150);
    assert.equal(frame.length, 150);
    assert.equal(frame[0], 1);
    assert.equal(frame[99], 1);
    assert.equal(frame[100], 2);
    assert.equal(frame[149], 2);
    assert.equal(q.byteLength, 150);

    for (let i = 0; i < 80; i++) {
        q.push(Buffer.from([i % 256]));
    }
    for (let i = 0; i < 70; i++) {
        assert.equal(q.readFrame(1).length, 1);
    }
    q.clear();
    assert.equal(q.byteLength, 0);
});

test("buildAudioFilter supports EBU R128, dynaudnorm, off, and all DSP presets", () => {
    const r128 = buildAudioFilter({ speed: 1, loudnessMode: "r128", dspPreset: "bass" });
    assert.match(r128, /soxr/);
    assert.match(r128, /bass=g=7/);
    assert.match(r128, /loudnorm=I=-16/);

    const legacy = buildAudioFilter(1.5, 2, false, true);
    assert.match(legacy, /asetrate=/);
    assert.match(legacy, /atempo=1\.500000/);
    assert.match(legacy, /dynaudnorm=/);

    const raw = buildAudioFilter({ speed: 1, loudnessMode: "off", dspPreset: "off" });
    assert.doesNotMatch(raw, /loudnorm|dynaudnorm|bass|aecho/);

    for (const preset of DSP_PRESETS) {
        assert.equal(normalizeDspPreset(preset.id), preset.id);
        const f = buildAudioFilter({ speed: 1, loudnessMode: "off", dspPreset: preset.id });
        assert.ok(f.includes("soxr"));
    }
    assert.equal(normalizeLoudnessMode("r128"), "r128");
    assert.equal(normalizeLoudnessMode("invalid", false), "off");
    assert.equal(normalizeDspPreset("nonexistent"), "off");
    assert.match(buildAudioFilter({ speed: 1, loudnessMode: "off", dspPreset: "8d" }), /apulsator/);
    assert.match(buildAudioFilter({ speed: 1, loudnessMode: "off", dspPreset: "swap_lr" }), /pan=stereo/);
});

test("computeDuckGain attacks quickly and releases smoothly without overshoot", () => {
    let g = 1;
    for (let i = 0; i < 10; i++) {
        g = computeDuckGain({ currentGain: g, isTalking: true, duckLevel: 0.35 });
    }
    assert.equal(g, 0.35);

    const firstRelease = computeDuckGain({ currentGain: g, isTalking: false, duckLevel: 0.35 });
    assert.ok(firstRelease > 0.35 && firstRelease < 1);
    for (let i = 0; i < 50; i++) {
        g = computeDuckGain({ currentGain: g, isTalking: false, duckLevel: 0.35 });
    }
    assert.equal(g, 1);
});

test("applyGainDuckFade scales int16 frames safely with zero clipping", () => {
    const pcm = Buffer.alloc(PCM_FRAME_BYTES);
    for (let s = 0; s < pcm.length / 2; s++) {
        pcm.writeInt16LE(s % 2 === 0 ? 32767 : -32768, s * 2);
    }
    const passthrough = applyGainDuckFade(pcm, { volume: 100, duckGain: 1, fadeFramesLeft: 0 });
    assert.equal(passthrough, pcm);

    const ducked = applyGainDuckFade(pcm, { volume: 100, duckGain: 0.5, fadeFramesLeft: 0 });
    assert.ok(Math.abs(ducked.readInt16LE(0) - 16384) <= 1);
    assert.ok(Math.abs(ducked.readInt16LE(2) + 16384) <= 1);

    const faded = applyGainDuckFade(pcm, { volume: 100, duckGain: 1, fadeFramesLeft: 6, fadeTotalFrames: 6 });
    assert.equal(faded.readInt16LE(0), 0);
});
