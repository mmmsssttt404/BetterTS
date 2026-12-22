// FFmpeg argument builder, source lifecycle cleanup, and Opus music encoder factory.
import { unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { PassThrough, Readable } from "node:stream";
import opusModule from "@discordjs/opus";
import ffmpegStaticPath from "ffmpeg-static";
import { CHANNELS, FFMPEG_RESAMPLE_FILTER, SAMPLE_RATE, buildAudioFilter } from "./audio-dsp.js";

export const ffmpegPath = existsSync("/usr/bin/ffmpeg") ? "/usr/bin/ffmpeg" : ffmpegStaticPath;
const { OpusEncoder } = opusModule;

export const OPUS_BITRATE = 184000;
export const OPUS_MAX_FRAME_BYTES = 484;
const OPUS_SET_VBR_REQUEST = 4006;
const OPUS_SET_COMPLEXITY_REQUEST = 4010;
const OPUS_SET_INBAND_FEC_REQUEST = 4012;
const OPUS_SET_PACKET_LOSS_PERC_REQUEST = 4014;
const OPUS_SET_VBR_CONSTRAINT_REQUEST = 4020;
const OPUS_SET_SIGNAL_REQUEST = 4024;
const OPUS_SIGNAL_MUSIC = 3002;
export const PREBUFFER_BYTES = 32 * 1024 * 1024;

export function createMusicEncoder() {
    const encoder = new OpusEncoder(SAMPLE_RATE, CHANNELS);
    encoder.setBitrate(OPUS_BITRATE);
    encoder.applyEncoderCTL(OPUS_SET_VBR_REQUEST, 0);
    encoder.applyEncoderCTL(OPUS_SET_VBR_CONSTRAINT_REQUEST, 1);
    encoder.applyEncoderCTL(OPUS_SET_COMPLEXITY_REQUEST, 10);
    encoder.applyEncoderCTL(OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_MUSIC);
    encoder.applyEncoderCTL(OPUS_SET_INBAND_FEC_REQUEST, 1);
    encoder.applyEncoderCTL(OPUS_SET_PACKET_LOSS_PERC_REQUEST, 1);
    return encoder;
}

export function buildFfmpegArgs(source, { isLive, seekOffsetMs, speed, pitchSemitones, pitchFollowsSpeed, loudnessMode, dspPreset }) {
    const fileSource = source.kind === "file";
    const urlSource = source.kind === "url";
    const seekSec = !isLive && seekOffsetMs > 0 ? (seekOffsetMs / 1000).toFixed(2) : null;
    const args = ["-loglevel", "error", "-nostats"];
    if (isLive) args.push("-analyzeduration", "1800000", "-probesize", "524288");
    if (urlSource) {
        args.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "3");
        const hdrEntries = Object.entries(source.headers || {}).filter(([k, v]) => k && v !== undefined && v !== "");
        if (hdrEntries.length) {
            args.push("-headers", hdrEntries.map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n");
        }
        if (seekSec) args.push("-ss", seekSec);
        args.push("-i", source.url);
    } else {
        if (fileSource && seekSec) args.push("-ss", seekSec);
        args.push("-i", fileSource ? "/proc/self/fd/3" : "pipe:0");
        if (!fileSource && seekSec) args.push("-ss", seekSec);
    }
    args.push(
        "-vn",
        "-af", isLive
            ? FFMPEG_RESAMPLE_FILTER
            : buildAudioFilter({ speed, pitchSemitones, pitchFollowsSpeed, loudnessMode, dspPreset }),
        "-f", "s16le",
        "-ar", String(SAMPLE_RATE),
        "-ac", String(CHANNELS),
        "pipe:1",
    );
    return args;
}

export function pipeSourceIntoFfmpeg(source, ff, onBandwidthSample) {
    const fileSource = source.kind === "file";
    const urlSource = source.kind === "url";
    if (fileSource) {
        void source.handle.close().catch(() => {});
        ff.stdin.end();
        return { download: null, sourceProc: null, prebuffer: null };
    }
    if (urlSource) {
        ff.stdin.end();
        return { download: null, sourceProc: null, prebuffer: null };
    }
    if (source.kind === "stream") {
        const liveBuf = new PassThrough({ highWaterMark: 512 * 1024 });
        liveBuf.on("error", () => {});
        source.stream.on("error", () => {});
        source.stream.pipe(liveBuf).pipe(ff.stdin);
        return { download: source.stream, sourceProc: source.proc || null, prebuffer: liveBuf };
    }
    if (source.kind === "proc") {
        const prebuffer = new PassThrough({ highWaterMark: PREBUFFER_BYTES });
        prebuffer.on("error", () => {});
        source.stream.on("error", () => {});
        source.stream.pipe(prebuffer).pipe(ff.stdin);
        return { download: null, sourceProc: source.proc, prebuffer };
    }
    const download = Readable.fromWeb(source.body);
    let dlBytes = 0;
    const dlStarted = Date.now();
    download.on("data", (chunk) => {
        dlBytes += chunk.length;
        if (dlBytes >= 512 * 1024 && dlBytes < 600 * 1024) onBandwidthSample(dlBytes, Date.now() - dlStarted);
    });
    download.on("end", () => onBandwidthSample(dlBytes, Date.now() - dlStarted));
    download.on("error", () => {});
    const prebuffer = new PassThrough({ highWaterMark: PREBUFFER_BYTES });
    prebuffer.on("error", () => {});
    download.pipe(prebuffer).pipe(ff.stdin);
    return { download, sourceProc: null, prebuffer };
}

export function disposeAudioSource(source) {
    if (!source) return;
    if (source.kind === "file") {
        void source.handle?.close().catch(() => {});
        if (source.tempFilePath) unlink(source.tempFilePath).catch(() => {});
    } else if (source.kind === "proc") {
        try { source.proc?.kill("SIGKILL"); } catch {}
    } else if (source.kind === "stream") {
        try { source.stream?.destroy(); } catch {}
        try { source.proc?.kill("SIGKILL"); } catch {}
    } else if (source.body) {
        void source.body.cancel().catch(() => {});
    }
}
