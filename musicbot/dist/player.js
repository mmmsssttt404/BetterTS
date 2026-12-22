// 播放器核心：多音源队列 + 后台预取秒切 + 无缝seek/变速/变调 + EBU R128/DSP/闪避/无人暂停 + 实时状态卡。
import { spawn } from "node:child_process";
import { performance } from "node:perf_hooks";
import { existsSync, unlinkSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { musicSources } from "./music-sources.js";
import { saveConfig } from "./config.js";
import { NowPlayingNotifier } from "./now-playing-notifier.js";
import { getSimilarNextTrack } from "./discover.js";
import { flushStats } from "./stats.js";
import {
    DSP_PRESETS,
    FRAME_MS,
    LOUDNESS_MODES,
    PCM_FRAME_BYTES,
    PcmChunkQueue,
    SAMPLE_RATE,
    applyGainDuckFade,
    computeDuckGain,
    normalizeDspPreset,
    normalizeLoudnessMode,
} from "./audio-dsp.js";
import { SfxMixer } from "./player-sfx.js";
import { PrefetchManager } from "./player-prefetch.js";
import { scheduleBotDescription, updateBotCover, updateBotTrackNickname } from "./player-notify.js";
import {
    PITCH_MAX, PITCH_MIN, SPEED_MAX, SPEED_MIN,
    applyDspPreset, applyDucking, applyIdlePauseMinutes, applyLoopMode,
    applyLoudnessMode, applyPitchMode, applyQualityPref, applySimpleFlag, applySpeed,
    startPlayerIdleMonitor,
} from "./player-settings.js";
import {
    handleRadioDisconnect, recoverEndedStream, startRadioStation, stopRadioStation, zapRadioStation,
} from "./player-radio.js";
import {
    OPUS_MAX_FRAME_BYTES,
    buildFfmpegArgs,
    createMusicEncoder,
    disposeAudioSource,
    ffmpegPath,
    pipeSourceIntoFfmpeg,
} from "./player-ffmpeg.js";
import {
    appendHistoryEntry,
    buildPlayerStatus,
    computeEffectiveQuality,
    consumeResumeFile,
    hasResumeFile,
    computeEnqueueMany,
    insertFairIntoQueue,
    moveQueueItemToTop,
    removeQueueItem,
    removeQueueRange,
    reorderQueueItems,
    shuffleQueueItems,
    loadHistoryFile,
    loadQueueFile,
    saveHistoryFile,
    saveQueueFile,
    saveResumeFile,
    sourceShortLabel,
    trackCacheKey,
} from "./player-queue.js";

export { sourceShortLabel };
export { SPEED_MIN, SPEED_MAX, PITCH_MIN, PITCH_MAX };

const DUCK_HOLD_MS = 700;
const PUMP_INTERVAL_MS = 5;
const PREROLL_FRAMES = 10;
const REFILL_FRAMES = 5;
const HISTORY_MAX = 50;
const STALL_TIMEOUT_MS = 20_000;
const YT_PROXY = process.env.YT_PROXY || "";
const NICKNAME_PROGRESS_FRAMES = 20_000 / FRAME_MS;
const FADE_IN_FRAMES = 6;
const MAX_CONSECUTIVE_ERRORS = 5;
const STABLE_PLAYBACK_FRAMES = 60_000 / FRAME_MS;

export class Player {
    ts;
    config;
    sources;
    encoder = createMusicEncoder();
    queue = [];
    history = [];
    recentHistory = [];
    current = null;
    seekingTrack = null;
    paused = false;
    ffmpeg = null;
    download = null;
    sourceProc = null;
    prebuffer = null;
    sourceController = null;
    activeTempFile = null;
    pcmQueue = new PcmChunkQueue();
    prerollTargetFrames = PREROLL_FRAMES;
    session = 0;
    switchPending = false;
    fetching = null;
    playedFrames = 0;
    seekOffsetMs = 0;
    fadeFramesLeft = 0;
    ffmpegDone = false;
    stalledSince = 0;
    nextFrameAt = 0;
    pump = null;
    notice = null;
    _volume = 100;
    _sfxVolume = 35;
    sfxMixer = new SfxMixer({
        getSfxVolume: () => this._sfxVolume,
        isMusicPumping: () => this.isMusicPumping(),
        getEncoder: () => this.encoder,
        getTs: () => this.ts,
    });
    volSaveTimer = null;
    speed = 1;
    pitchSemitones = 0;
    pitchFollowsSpeed = false;
    /** "off" | "one" | "all" */
    loopMode = "off";
    loudnessNorm = true;
    /** "off" | "dynaudnorm" | "r128" */
    loudnessMode = "r128";
    /** DSP preset id from DSP_PRESETS */
    dspPreset = "off";
    /** Voice activity ducking */
    duckingEnabled = true;
    duckLevel = 0.35;
    duckGain = 1;
    lastTalkAt = 0;
    /** Auto-pause after N minutes with 0 human listeners (0 = disabled) */
    idlePauseMinutes = 0;
    idleEmptySince = 0;
    autoPausedByIdle = false;
    idleCheckTimer = null;
    /** "auto" | "lossless" | "exhigh" | "standard" */
    qualityPref = "auto";
    bandwidthKbps = 2800; // Rolling EMA upstream bandwidth estimate (kbps)
    fairQueue = false;
    autoRadio = false;
    lastAction = null;
    consecutiveErrors = 0;

    // Background prefetch state for instant <0.2s skip & gapless transitions
    prefetch = new PrefetchManager({
        getNextTrack: () => this.queue[0],
        isActive: () => Boolean(this.current || this.switchPending),
        getSources: () => this.sources,
        resolveQuality: () => this.resolveEffectiveQuality(),
    });
    get prefetchState() { return this.prefetch.state; }
    set prefetchState(val) { this.prefetch.state = val; }
    descTimer = null;
    radioReconnects = 0;
    radioReconnectTimer = null;
    radioStartedAt = 0;
    ffmpegExitCode = null;
    ffmpegStderr = "";
    streamRecoveries = 0;
    lastRecoveryPosMs = -1;

    constructor(ts, config, sources = musicSources) {
        this.ts = ts;
        this.config = config;
        this.sources = sources;
        this.nowPlayingNotifier = new NowPlayingNotifier(ts);
        const previousOnConnected = ts.onConnected;
        ts.onConnected = () => {
            previousOnConnected?.();
            this.updateNowPlayingNickname(true);
            this.scheduleDescriptionUpdate(true);
        };
        const configuredVolume = Number(config?.volume);
        if (Number.isFinite(configuredVolume)) {
            this._volume = Math.max(0, Math.min(100, Math.round(configuredVolume)));
        }
        const configuredSfxVol = Number(config?.sfxVolume);
        if (Number.isFinite(configuredSfxVol)) {
            this._sfxVolume = Math.max(0, Math.min(100, Math.round(configuredSfxVol)));
        }
        const configuredSpeed = Number(config?.speed);
        if (Number.isFinite(configuredSpeed)) {
            this.speed = Math.min(SPEED_MAX, Math.max(SPEED_MIN, configuredSpeed));
        }
        const configuredPitch = Number(config?.pitchSemitones);
        if (Number.isFinite(configuredPitch)) {
            this.pitchSemitones = Math.min(PITCH_MAX, Math.max(PITCH_MIN, configuredPitch));
        }
        this.pitchFollowsSpeed = config?.pitchFollowsSpeed === true;
        if (typeof config?.loudnessNorm === "boolean") {
            this.loudnessNorm = config.loudnessNorm;
        }
        if (config?.loudnessMode !== undefined) {
            this.loudnessMode = normalizeLoudnessMode(config.loudnessMode, this.loudnessNorm);
            this.loudnessNorm = this.loudnessMode !== "off";
        } else {
            this.loudnessMode = this.loudnessNorm ? "r128" : "off";
        }
        if (config?.dspPreset !== undefined) {
            this.dspPreset = normalizeDspPreset(config.dspPreset);
        }
        if (typeof config?.duckingEnabled === "boolean") {
            this.duckingEnabled = config.duckingEnabled;
        }
        const cfgDuckLevel = Number(config?.duckLevel);
        if (Number.isFinite(cfgDuckLevel) && cfgDuckLevel >= 0.05 && cfgDuckLevel <= 1) {
            this.duckLevel = cfgDuckLevel;
        }
        const cfgIdleMin = Number(config?.idlePauseMinutes);
        if (Number.isFinite(cfgIdleMin) && cfgIdleMin >= 0) {
            this.idlePauseMinutes = Math.min(120, Math.round(cfgIdleMin));
        }
        const prevOnRemoteVoice = ts.onRemoteVoice;
        ts.onRemoteVoice = (ev) => {
            prevOnRemoteVoice?.(ev);
            this.lastTalkAt = Date.now();
        };
        this.startIdleMonitor();
        if (["auto", "lossless", "exhigh", "standard"].includes(config?.qualityPref)) {
            this.qualityPref = config.qualityPref;
        }
        if (typeof config?.fairQueue === "boolean") {
            this.fairQueue = config.fairQueue;
        }
        if (typeof config?.autoRadio === "boolean") {
            this.autoRadio = config.autoRadio;
        }
        console.log(`Opus 编码：${SAMPLE_RATE}Hz 双声道 ${this.encoder.getBitrate()}bps HARD-CBR+FEC(c=10,l=1%)，音量 ${this._volume}%，响度 ${this.loudnessMode}，DSP ${this.dspPreset}，人声闪避 ${this.duckingEnabled ? Math.round(this.duckLevel * 100) + "%" : "关"}，音质 ${this.qualityPref}`);
        this.restoreQueue();
        this.restoreHistory();
    }

    get volume() {
        return this._volume;
    }

    set volume(val) {
        const next = Math.max(0, Math.min(100, Math.round(Number(val))));
        if (!Number.isFinite(next)) return;
        this._volume = next;
        if (this.config) {
            this.config.volume = next;
            if (this.volSaveTimer) clearTimeout(this.volSaveTimer);
            this.volSaveTimer = setTimeout(() => {
                this.volSaveTimer = null;
                try { saveConfig(this.config); } catch {}
            }, 200);
            this.volSaveTimer.unref?.();
        }
    }

    setVolume(val) {
        const next = Math.max(0, Math.min(100, Math.round(Number(val))));
        if (!Number.isFinite(next)) throw new Error("音量无效");
        this.volume = next;
        this.scheduleDescriptionUpdate();
        return this._volume;
    }

    get sfxVolume() {
        return this._sfxVolume;
    }

    setSfxVolume(val) {
        const next = Math.max(0, Math.min(100, Math.round(Number(val))));
        if (!Number.isFinite(next)) throw new Error("音效音量无效");
        this._sfxVolume = next;
        if (this.config) {
            this.config.sfxVolume = next;
            try { saveConfig(this.config); } catch {}
        }
        return this._sfxVolume;
    }

    playSfx(clipId, opts) { return this.sfxMixer.playClip(clipId, opts); }
    playPcmBuffer(pcm, opts) { return this.sfxMixer.playPcm(pcm, opts); }
    evictSfxCache(clipId) { this.sfxMixer.evict(clipId); }
    stopAllSfx() { return this.sfxMixer.stopAll(); }
    mixSfxInto(baseFrame) { return this.sfxMixer.mixInto(baseFrame); }
    isMusicPumping() {
        return Boolean(this.pump && this.current && !this.paused && this.prerollTargetFrames === 0);
    }

    restoreHistory() { this.recentHistory = loadHistoryFile(); }
    persistHistory() { saveHistoryFile(this.recentHistory); }
    recordPlayHistory(track) { this.recentHistory = appendHistoryEntry(this.recentHistory, track); }
    clearHistory() {
        const n = this.recentHistory.length;
        this.recentHistory = [];
        this.persistHistory();
        this.scheduleDescriptionUpdate();
        return n;
    }

    currentPositionMs() {
        if (!this.current) return 0;
        const rate = this.current.isLive ? 1 : this.speed;
        const pos = this.seekOffsetMs + Math.round(this.playedFrames * FRAME_MS * rate);
        const dur = Number(this.current.durationMs || 0);
        return dur > 0 ? Math.min(pos, dur) : pos;
    }

    restoreQueue() {
        const saved = loadQueueFile();
        if (saved.length > 0) {
            this.queue = saved;
            if (!hasResumeFile()) {
                this.notice = `已恢复上次的队列（${saved.length} 首），发 !skip 开始播放`;
            }
        }
    }

    async restoreResumeState() {
        try {
            const saved = consumeResumeFile();
            const track = saved?.track;
            if (!track || track.id === undefined) return false;
            if (Date.now() - Number(saved.savedAt || 0) > 12 * 3600 * 1000) return false;
            if (this.current || this.switchPending) return false;
            const seekMs = !track.isLive && Number(saved.positionMs) > 2000 ? Math.round(Number(saved.positionMs)) : 0;
            this.paused = false;
            await this.startTrack(track, { seekMs });
            if (saved.paused && this.current) this.pause();
            console.log(`已恢复重启前播放：「${track.name}」@${Math.round(seekMs / 1000)}s${saved.paused ? " (暂停)" : ""}`);
            return true;
        } catch (err) {
            console.warn(`恢复播放状态失败: ${err.message}`);
            return false;
        }
    }

    persistQueue() {
        saveQueueFile(this.queue);
        this.scheduleDescriptionUpdate();
        this.schedulePrefetch();
    }

    recordAction(user, text) {
        if (!text) return;
        this.lastAction = {
            user: String(user || "").trim().slice(0, 20),
            text: String(text).trim().slice(0, 80),
            at: Date.now(),
        };
    }

    updateBandwidthSample(bytes, durationMs) {
        if (bytes < 32 * 1024 || durationMs < 150) return;
        const sampleKbps = Math.round((bytes * 8) / durationMs); // bytes*8 / ms = kbps
        if (!Number.isFinite(sampleKbps) || sampleKbps <= 0) return;
        const clamped = Math.max(64, Math.min(50_000, sampleKbps));
        this.bandwidthKbps = Math.round(this.bandwidthKbps * 0.65 + clamped * 0.35);
    }

    resolveEffectiveQuality() {
        return computeEffectiveQuality({
            qualityPref: this.qualityPref,
            bandwidthKbps: this.bandwidthKbps,
            channelCodec: this.ts.getCurrentChannelCodec?.(),
            channelName: this.ts.currentChannelName,
        });
    }

    setQualityPref(pref) { return applyQualityPref(this, pref); }
    setFairQueue(enabled) { return applySimpleFlag(this, "fairQueue", enabled); }
    setAutoRadio(enabled) { return applySimpleFlag(this, "autoRadio", enabled); }

    async switchCurrentSource(altTrack, { keepPosition = true } = {}) {
        if (!altTrack || altTrack.id === undefined) throw new Error("无效的替换音源");
        const prev = this.current ?? this.fetching ?? this.seekingTrack;
        const posMs = keepPosition && prev && !prev.isLive ? this.currentPositionMs() : 0;
        const nextTrack = {
            ...altTrack,
            requestedBy: prev?.requestedBy || altTrack.requestedBy || "",
        };
        const wasPaused = this.paused;
        this.stopCurrent();
        this.seekingTrack = nextTrack;
        this.seekOffsetMs = posMs;
        await this.startTrack(nextTrack, { seekMs: posMs, isSeek: true, allowDirectUrl: true });
        if (wasPaused && this.current) this.pause();
        return this.current || nextTrack;
    }

    status() { return buildPlayerStatus(this, { DSP_PRESETS, LOUDNESS_MODES, DUCK_HOLD_MS }); }

    scheduleDescriptionUpdate(immediate = false) { return scheduleBotDescription(this, immediate); }

    clearPrefetch(keepFilePath = null) { this.prefetch.clear(keepFilePath); }
    schedulePrefetch(delayMs = 1800) { this.prefetch.schedule(delayMs); }

    // ---- Seek / Speed / Pitch / Loudness ----
    async restartCurrent(seekMs = null, { isSeek = true } = {}) {
        const track = this.current ?? this.fetching ?? this.seekingTrack;
        if (!track) return false;
        const targetSeek = seekMs !== null ? Math.max(0, seekMs) : this.currentPositionMs();
        const wasPaused = this.paused;
        const keepTempFile = this.activeTempFile;
        this.seekingTrack = track;
        this.seekOffsetMs = targetSeek;
        // Reuse local cached temp file if currently playing from prefetch cache!
        if (keepTempFile && existsSync(keepTempFile)) {
            this.activeTempFile = null; // Prevent stopCurrent from deleting it
            const quality = track.sourceQuality || null;
            this.stopCurrent(false);
            this.seekingTrack = null;
            this.current = track;
            this.activeTempFile = keepTempFile;
            const source = await this.sources.openCachedFile(keepTempFile, quality);
            this.startFfmpeg(source, this.session, targetSeek);
            this.updateNowPlayingNickname(true);
            if (wasPaused) this.pause();
            return true;
        }
        // Fast Range seek via direct URL (0.25s!) with automatic fallback to piped stream
        this.stopCurrent(false);
        this.seekingTrack = track;
        this.seekOffsetMs = targetSeek;
        await this.startTrack(track, { seekMs: targetSeek, isSeek, allowDirectUrl: true });
        if (wasPaused && this.current) this.pause();
        return true;
    }

    async seek(targetMs) {
        const track = this.current ?? this.fetching ?? this.seekingTrack;
        if (!track) throw new Error("当前没有正在播放的歌曲");
        if (track.isLive) throw new Error("调频电台直播不支持拖动进度");
        const dur = Number(track.durationMs || 0);
        const clamped = dur > 0 ? Math.max(0, Math.min(Math.max(0, dur - 1500), targetMs)) : Math.max(0, targetMs);
        this.streamRecoveries = 0;
        this.lastRecoveryPosMs = -1;
        await this.restartCurrent(clamped, { isSeek: true });
        return clamped;
    }

    setSpeed(value) { return applySpeed(this, value); }
    setPitchMode(followSpeed, semitones = 0) { return applyPitchMode(this, followSpeed, semitones); }
    setLoudnessNorm(enabled) { return applyLoudnessMode(this, enabled ? "r128" : "off"); }
    setLoudnessMode(mode) { return applyLoudnessMode(this, mode); }
    setDspPreset(preset) { return applyDspPreset(this, preset); }
    setDucking(opts) { return applyDucking(this, opts); }
    setIdlePauseMinutes(minutes) { return applyIdlePauseMinutes(this, minutes); }

    startIdleMonitor() { return startPlayerIdleMonitor(this); }
    setLoopMode(mode) { return applyLoopMode(this, mode); }

    // ---- Queue Operations ----
    insertFair(track) { return insertFairIntoQueue(this.queue, track, this.fairQueue); }
    async enqueue(track) {
        this.insertFair(track);
        this.persistQueue();
        if (!this.current && !this.switchPending) await this.playNext();
    }
    reorderQueue(fromIdx, toIdx) {
        const item = reorderQueueItems(this.queue, fromIdx, toIdx);
        if (item) this.persistQueue();
        return item;
    }
    async insertNext(track) {
        this.queue.unshift(track);
        this.persistQueue();
        if (!this.current && !this.switchPending) await this.playNext();
    }
    moveToTop(index) {
        const item = moveQueueItemToTop(this.queue, index);
        if (item) this.persistQueue();
        return item;
    }
    async jumpTo(index) {
        if (index < 0 || index >= this.queue.length) throw new Error(`队列只有 ${this.queue.length} 首`);
        const [target] = this.queue.splice(index, 1);
        this.queue.unshift(target);
        this.persistQueue();
        this.consecutiveErrors = 0;
        await this.playNext({ manual: true });
        return target;
    }
    async enqueueMany(tracks) {
        const committed = this.enqueueManyIfFits(tracks);
        if (committed.startPromise) await committed.startPromise;
    }
    enqueueManyIfFits(tracks, maxQueue = Number.POSITIVE_INFINITY) {
        const r = computeEnqueueMany(this.queue, tracks, maxQueue, !this.current && !this.switchPending);
        if (!r.accepted) return r;
        this.persistQueue();
        const startPromise = r.addedCount > 0 && !this.current && !this.switchPending ? this.playNext() : null;
        return { ...r, startPromise };
    }
    remove(index, id) {
        const item = removeQueueItem(this.queue, index, id);
        if (item) this.persistQueue();
        return item;
    }
    removeRange(startIdx, endIdx) {
        const removed = removeQueueRange(this.queue, startIdx, endIdx);
        if (removed.length) this.persistQueue();
        return removed;
    }
    clearQueue() {
        const count = this.queue.length;
        this.queue = [];
        this.clearPrefetch();
        this.persistQueue();
        return count;
    }
    shuffle() {
        shuffleQueueItems(this.queue);
        this.persistQueue();
    }

    async skip() {
        this.consecutiveErrors = 0;
        await this.playNext({ manual: true });
    }

    async previous() {
        const prev = this.history.pop();
        if (!prev) {
            this.notice = "没有上一首了";
            return null;
        }
        if (this.current) {
            this.queue.unshift(this.current);
        }
        this.queue.unshift(prev);
        this.stopCurrent();
        this.consecutiveErrors = 0;
        await this.playNext({ manual: true });
        return prev;
    }

    pause() {
        if (this.current) {
            this.paused = true;
            this.updateNowPlayingNickname(true);
            this.scheduleDescriptionUpdate();
        }
    }

    resume() {
        this.paused = false;
        this.fadeFramesLeft = FADE_IN_FRAMES;
        this.nextFrameAt = performance.now();
        this.updateNowPlayingNickname(true);
        this.scheduleDescriptionUpdate();
    }

    startRadio(rawStation, requester = "") { return startRadioStation(this, rawStation, requester); }
    stopRadio() { return stopRadioStation(this); }
    zapRadio(delta = 1, requester = "") { return zapRadioStation(this, delta, requester); }

    shutdown() {
        if (this.idleCheckTimer) {
            clearInterval(this.idleCheckTimer);
            this.idleCheckTimer = null;
        }
        if (this.volSaveTimer) {
            clearTimeout(this.volSaveTimer);
            this.volSaveTimer = null;
            if (this.config) try { saveConfig(this.config); } catch {}
        }
        const inFlight = this.current ?? this.fetching ?? this.seekingTrack;
        saveResumeFile(inFlight ? {
            track: inFlight,
            positionMs: this.currentPositionMs(),
            paused: Boolean(this.paused),
            savedAt: Date.now(),
        } : null);
        this.sfxMixer.stopAll();
        this.persistQueue();
        flushStats(true);
        this.clearPrefetch();
        this.stopCurrent();
    }

    stopAll() {
        this.queue = [];
        this.clearPrefetch();
        this.persistQueue();
        this.notice = null;
        this.paused = false;
        this.stopCurrent();
        void this.ts.clearAvatar().catch(() => {});
        void this.ts.setNowPlaying(null).catch(() => {});
        this.scheduleDescriptionUpdate(true);
    }

    async playNext({ manual = false } = {}) {
        const finishedTrack = this.current;
        if (finishedTrack && !finishedTrack.isLive) {
            if (!manual && this.loopMode === "one") {
                // Single-track repeat: reuse local cached file if present for instant zero-gap repeat!
                await this.restartCurrent(0);
                return;
            }
            this.history.push(finishedTrack);
            if (this.history.length > HISTORY_MAX) this.history.shift();
            if (this.loopMode === "all") {
                this.queue.push(finishedTrack);
            }
        }
        this.stopCurrent();
        this.paused = false;
        const track = this.queue.shift();
        this.persistQueue();
        if (!track) {
            if (!manual && this.autoRadio && finishedTrack && !finishedTrack.isLive) {
                try {
                    const nextAuto = await getSimilarNextTrack(finishedTrack, this.recentHistory);
                    if (nextAuto) {
                        nextAuto.requestedBy = "相似续播";
                        this.notice = `♾ 相似续播：${nextAuto.name} - ${nextAuto.artist}`;
                        await this.startTrack(nextAuto, { seekMs: 0 });
                        return;
                    }
                } catch (err) {
                    console.warn(`相似续播获取失败: ${err.message}`);
                }
            }
            void this.ts.clearAvatar().catch(() => {});
            void this.ts.setNowPlaying(null).catch(() => {});
            this.scheduleDescriptionUpdate(true);
            return;
        }
        await this.startTrack(track, { seekMs: 0, pushHistory: false });
    }

    async startTrack(track, { seekMs = 0, isSeek = false, allowDirectUrl = true } = {}) {
        const session = this.session;
        this.switchPending = true;
        this.fetching = track;
        this.updateTrackNickname(track, seekMs, false, true);

        let source;
        const controller = new AbortController();
        this.sourceController = controller;
        const key = trackCacheKey(track);

        try {
            // Check instant prefetch hit FIRST! (~50ms switch!)
            if (!track.isLive && this.prefetchState && this.prefetchState.key === key && this.prefetchState.filePath && existsSync(this.prefetchState.filePath)) {
                const pf = this.prefetchState;
                this.prefetchState = null;
                if (pf.resolvedSource) track.resolvedSource = pf.resolvedSource;
                source = await this.sources.openCachedFile(pf.filePath, pf.quality);
                console.log(`⚡ 秒切命中预取缓存：「${track.name}」[${sourceShortLabel(track)}]`);
            } else {
                const onMetadata = track.isLive ? (meta) => {
                    if (session !== this.session || !this.current || !this.current.isLive) return;
                    if (meta?.streamTitle && this.current.liveTitle !== meta.streamTitle) {
                        this.current.liveTitle = meta.streamTitle;
                        this.updateNowPlayingNickname(true);
                        this.scheduleDescriptionUpdate();
                        console.log(`📻 [${this.current.name}] 正在播出: ${meta.streamTitle}`);
                    }
                } : undefined;
                const effQ = this.resolveEffectiveQuality();
                source = await this.sources.openAudio(track, {
                    signal: controller.signal,
                    onMetadata,
                    seekMs,
                    allowDirectUrl,
                    qualityPref: effQ.level,
                });
            }
        } catch (err) {
            if (session !== this.session) return;
            this.switchPending = false;
            this.fetching = null;
            const message = err?.message || err?.body?.message || err?.body?.msg || "获取音源失败";
            if (track.isLive) {
                console.error(`电台「${track.name}」连接失败: ${message}`);
                this.notice = `电台「${track.name}」连接失败：${message}`;
                this.scheduleDescriptionUpdate(true);
                throw new Error(message);
            }
            if (isSeek) {
                // Never wipe out playback on a transient seek failure — fall back cleanly to 0s or report notice
                console.error(`进度跳转失败(${track.name} @${Math.round(seekMs / 1000)}s): ${message}`);
                this.notice = `跳转失败(${message})，尝试重新加载`;
                this.seekingTrack = null;
                this.scheduleDescriptionUpdate(true);
                return;
            }
            this.consecutiveErrors++;
            console.error(`「${track.name}」${message}（连续失败 ${this.consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}）`);
            this.notice = `「${track.name}」${message}，已跳过`;
            if (this.consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
                this.notice = `连续 ${MAX_CONSECUTIVE_ERRORS} 首获取音源失败，已暂停自动切歌`;
                this.scheduleDescriptionUpdate(true);
                return;
            }
            return this.playNext();
        }

        if (session !== this.session) {
            this.disposeSource(source);
            return;
        }

        this.consecutiveErrors = 0;
        if (!isSeek) {
            this.streamRecoveries = 0;
            this.lastRecoveryPosMs = -1;
        }
        this.switchPending = false;
        this.fetching = null;
        this.seekingTrack = null;
        this.notice = null;
        this.current = track;
        this.radioStartedAt = track.isLive ? Date.now() : 0;
        if (source.quality) track.sourceQuality = source.quality;
        if (source.bitrateKbps) track.bitrateKbps = source.bitrateKbps;
        if (source.format) track.sourceFormat = source.format;
        if (source.resolvedSource) track.resolvedSource = source.resolvedSource;
        this.activeTempFile = source.tempFilePath || null;

        this.startFfmpeg(source, session, seekMs);
        if (!isSeek) {
            this.recordPlayHistory(track);
            void this.updateCover(track);
        }
        this.updateNowPlayingNickname(true);
        this.scheduleDescriptionUpdate(true);
        if (!track.isLive) this.schedulePrefetch(1500);
        console.log(`${track.isLive ? "📻" : "▶"} [${sourceShortLabel(track)}] ${track.name} - ${track.artist}${seekMs > 0 ? ` @${Math.round(seekMs / 1000)}s${source.kind === "url" ? " (Range快跳)" : ""}` : ""}`);
    }

    handleLiveDisconnect(session, reason) { return handleRadioDisconnect(this, session, reason); }
    recoverTrackStream(session, reason) { return recoverEndedStream(this, session, reason); }

    disposeSource(source) { disposeAudioSource(source); }

    updateCover(track) { return updateBotCover(this, track); }

    startFfmpeg(source, session, seekMs = 0) {
        if (this.pump) {
            clearInterval(this.pump);
            this.pump = null;
        }
        this.ffmpeg?.kill("SIGKILL");
        this.download?.destroy();
        try { this.sourceProc?.kill("SIGKILL"); } catch {}
        this.sourceProc = null;
        this.prebuffer?.destroy();
        this.pcmQueue.clear();
        this.playedFrames = 0;
        this.seekOffsetMs = Math.max(0, Number(seekMs) || 0);
        this.fadeFramesLeft = FADE_IN_FRAMES;
        this.ffmpegDone = false;
        this.ffmpegExitCode = null;
        this.ffmpegStderr = "";
        this.stalledSince = 0;

        const fileSource = source.kind === "file";
        const urlSource = source.kind === "url";
        const isLive = Boolean(source.isLive || this.current?.isLive);
        const args = buildFfmpegArgs(source, {
            isLive,
            seekOffsetMs: this.seekOffsetMs,
            speed: this.speed,
            pitchSemitones: this.pitchSemitones,
            pitchFollowsSpeed: this.pitchFollowsSpeed,
            loudnessMode: this.loudnessMode,
            dspPreset: this.dspPreset,
        });
        const spawnOpts = fileSource
            ? { stdio: ["pipe", "pipe", "pipe", source.handle.fd] }
            : (urlSource && source.useProxy
                ? { env: { ...process.env, http_proxy: YT_PROXY, https_proxy: YT_PROXY } }
                : undefined);
        const ff = spawn(ffmpegPath, args, spawnOpts);
        this.ffmpeg = ff;
        ff.stdin.on("error", () => {});
        ff.stderr?.on("data", (chunk) => {
            if (session !== this.session) return;
            this.ffmpegStderr = (this.ffmpegStderr + chunk.toString("utf8")).slice(-600);
        });
        const attached = pipeSourceIntoFfmpeg(source, ff, (b, ms) => this.updateBandwidthSample(b, ms));
        this.download = attached.download;
        this.sourceProc = attached.sourceProc;
        this.prebuffer = attached.prebuffer;

        ff.stdout.on("data", (chunk) => {
            if (session !== this.session) return;
            this.pcmQueue.push(chunk);
            if (this.pcmQueue.byteLength > PCM_FRAME_BYTES * 250) {
                ff.stdout.pause();
            }
        });
        ff.on("close", (code) => {
            if (session !== this.session) return;
            this.ffmpegExitCode = code;
            // If a direct HTTP Range URL seek exited immediately with 0 PCM bytes (e.g. expired YT/Bili URL / 403),
            // invalidate cache and transparently retry with piped stream so playback NEVER dies!
            if (urlSource && this.playedFrames === 0 && this.pcmQueue.byteLength === 0 && this.current) {
                const retryTrack = this.current;
                const retrySeek = this.seekOffsetMs;
                const errHint = this.ffmpegStderr.trim() ? ` | ${this.ffmpegStderr.trim().replace(/\s+/g, " ").slice(-160)}` : "";
                console.warn(`Range直连跳转失败(code=${code})，自动切回管道流续播：「${retryTrack.name}」@${Math.round(retrySeek / 1000)}s${errHint}`);
                this.sources.invalidateDirectCache?.(retryTrack);
                this.stopCurrent(false);
                this.seekingTrack = retryTrack;
                this.seekOffsetMs = retrySeek;
                void this.startTrack(retryTrack, { seekMs: retrySeek, isSeek: true, allowDirectUrl: false });
                return;
            }
            this.ffmpegDone = true;
        });
        ff.on("error", (err) => {
            if (session !== this.session) return;
            console.error(`ffmpeg 错误: ${err.message}`);
            this.ffmpegDone = true;
        });
        this.nextFrameAt = performance.now();
        this.prerollTargetFrames = PREROLL_FRAMES;
        this.pump = setInterval(() => this.tick(session), PUMP_INTERVAL_MS);
    }

    tick(session) {
        if (session !== this.session) return;
        const now = performance.now();
        if (this.paused) {
            this.nextFrameAt = now;
            return;
        }
        // Universal PCM preroll / refill jitter cushion (200ms on start/seek, 100ms on transient underrun)
        if (this.prerollTargetFrames > 0) {
            if (this.pcmQueue.byteLength >= PCM_FRAME_BYTES * this.prerollTargetFrames || this.ffmpegDone) {
                this.prerollTargetFrames = 0;
                this.nextFrameAt = now;
                this.stalledSince = 0;
            } else {
                if (this.stalledSince === 0) this.stalledSince = now;
                else {
                    const stallLimit = this.current?.isLive
                        ? 16_000
                        : (this.playedFrames === 0 && this.seekOffsetMs > 0 ? 45_000 : STALL_TIMEOUT_MS);
                    if (now - this.stalledSince > stallLimit) {
                        if (this.current?.isLive) {
                            this.handleLiveDisconnect(session, "缓冲超时");
                            return;
                        }
                        if (this.recoverTrackStream(session, `音频流缓冲超时 ${stallLimit / 1000}s`)) {
                            return;
                        }
                        const name = this.current?.name ?? "";
                        console.error(`「${name}」音频流缓冲超时 ${stallLimit / 1000}s，跳到下一首`);
                        this.notice = `「${name}」网络卡住，已自动跳到下一首`;
                        void this.playNext();
                        return;
                    }
                }
                return;
            }
        }
        // Smooth drift realignment if event loop hiccupped >80ms so we never dump a packet burst into TS3/KCP
        if (now - this.nextFrameAt > 80) {
            this.nextFrameAt = now;
        }
        let sentThisTick = 0;
        while (now >= this.nextFrameAt && sentThisTick < 2) {
            const rawFrame = this.pcmQueue.readFrame(PCM_FRAME_BYTES);
            if (rawFrame) {
                const musicPcm = this.applyGainAndFade(rawFrame);
                const pcm = this.mixSfxInto(musicPcm);
                const encoded = this.encoder.encode(pcm);
                if (encoded.length <= OPUS_MAX_FRAME_BYTES) {
                    this.ts.sendOpusFrame(encoded);
                }
                this.playedFrames++;
                sentThisTick++;
                if (this.current?.isLive && this.playedFrames === 1500 && this.radioReconnects > 0) {
                    this.radioReconnects = 0; // Stable live playback >30s resets reconnect counter
                } else if (this.current && !this.current.isLive && this.playedFrames >= STABLE_PLAYBACK_FRAMES && this.streamRecoveries > 0) {
                    this.streamRecoveries = 0;
                    this.lastRecoveryPosMs = -1;
                }
                if (this.pcmQueue.byteLength < PCM_FRAME_BYTES * 120) {
                    this.ffmpeg?.stdout?.resume();
                }
                if (this.playedFrames % NICKNAME_PROGRESS_FRAMES === 0) {
                    this.updateNowPlayingNickname();
                }
                this.nextFrameAt += FRAME_MS;
                this.stalledSince = 0;
            } else if (this.ffmpegDone) {
                if (this.current?.isLive) {
                    this.handleLiveDisconnect(session, "音频流中断");
                    return;
                }
                if (this.recoverTrackStream(session, `音频流提前结束(code=${this.ffmpegExitCode ?? "?"})`)) {
                    return;
                }
                void this.playNext();
                return;
            } else {
                // Transient upstream hiccup: pause smoothly for 100ms refill instead of machine-gunning stutter frames
                this.prerollTargetFrames = REFILL_FRAMES;
                this.fadeFramesLeft = Math.max(this.fadeFramesLeft, 2);
                this.stalledSince = now;
                this.ffmpeg?.stdout?.resume();
                return;
            }
        }
    }

    /** Perceptual volume curve + voice-activity ducking + smooth 120ms start/resume fade-in. */
    applyGainAndFade(pcm) {
        const isTalking = this.duckingEnabled && (Date.now() - this.lastTalkAt < DUCK_HOLD_MS);
        this.duckGain = this.duckingEnabled
            ? computeDuckGain({ currentGain: this.duckGain, isTalking, duckLevel: this.duckLevel })
            : 1;
        const fadeFrames = this.fadeFramesLeft;
        if (fadeFrames > 0) this.fadeFramesLeft--;
        return applyGainDuckFade(pcm, {
            volume: this.volume,
            duckGain: this.duckGain,
            fadeFramesLeft: fadeFrames,
            fadeTotalFrames: FADE_IN_FRAMES,
        });
    }

    updateNowPlayingNickname(force = false) {
        if (!this.current) return;
        this.updateTrackNickname(this.current, this.currentPositionMs(), this.paused, force);
    }
    updateTrackNickname(track, elapsedMs, paused, force = false) {
        return updateBotTrackNickname(this, track, elapsedMs, paused, force);
    }

    stopCurrent(deleteTemp = true) {
        this.session++;
        if (this.radioReconnectTimer) {
            clearTimeout(this.radioReconnectTimer);
            this.radioReconnectTimer = null;
        }
        this.sourceController?.abort();
        this.sourceController = null;
        this.switchPending = false;
        this.fetching = null;
        if (this.pump) {
            clearInterval(this.pump);
            this.pump = null;
        }
        this.download?.destroy();
        this.download = null;
        try { this.sourceProc?.kill("SIGKILL"); } catch {}
        this.sourceProc = null;
        this.prebuffer?.destroy();
        this.prebuffer = null;
        this.ffmpeg?.kill("SIGKILL");
        this.ffmpeg = null;
        if (deleteTemp && this.activeTempFile) {
            try { unlinkSync(this.activeTempFile); } catch {}
            this.activeTempFile = null;
        }
        this.current = null;
        this.seekingTrack = null;
        this.pcmQueue.clear();
        this.prerollTargetFrames = PREROLL_FRAMES;
        this.playedFrames = 0;
        this.seekOffsetMs = 0;
        this.nowPlayingNotifier.reset();
    }
}
