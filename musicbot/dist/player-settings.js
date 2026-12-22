// Player audio/behavior preference mutators with validation and persistent config writes.
import { saveConfig } from "./config.js";
import { normalizeDspPreset, normalizeLoudnessMode } from "./audio-dsp.js";

export const SPEED_MIN = 0.01;
export const SPEED_MAX = 16;
export const PITCH_MIN = -12;
export const PITCH_MAX = 12;

export function persistPlayerConfig(player) {
    if (player.config) {
        try { saveConfig(player.config); } catch {}
    }
}

export async function applyQualityPref(player, pref) {
    const p = String(pref || "auto").toLowerCase();
    if (!["auto", "lossless", "exhigh", "standard"].includes(p)) {
        throw new Error("音质选项请选 auto / lossless / exhigh / standard");
    }
    const changed = player.qualityPref !== p;
    player.qualityPref = p;
    if (player.config) player.config.qualityPref = p;
    persistPlayerConfig(player);
    player.clearPrefetch();
    player.scheduleDescriptionUpdate();
    if (changed && player.current && !player.current.isLive) await player.restartCurrent();
    return { qualityPref: player.qualityPref, effectiveQuality: player.resolveEffectiveQuality() };
}

export function applySimpleFlag(player, prop, enabled, { describe = true } = {}) {
    player[prop] = Boolean(enabled);
    if (player.config) player.config[prop] = player[prop];
    persistPlayerConfig(player);
    if (describe) player.scheduleDescriptionUpdate();
    return player[prop];
}

export async function applySpeed(player, value) {
    const speed = Number(value);
    if (!Number.isFinite(speed) || speed < SPEED_MIN || speed > SPEED_MAX) {
        throw new Error(`倍速需为${SPEED_MIN}-${SPEED_MAX}之间的数字`);
    }
    const normalized = Math.round(speed * 100) / 100;
    const changed = normalized !== player.speed;
    player.speed = normalized;
    if (player.config) player.config.speed = normalized;
    persistPlayerConfig(player);
    player.scheduleDescriptionUpdate();
    if (!changed) return false;
    return player.restartCurrent();
}

export async function applyPitchMode(player, followSpeed, semitones = 0) {
    const pitch = Number(semitones);
    if (!followSpeed && (!Number.isFinite(pitch) || pitch < PITCH_MIN || pitch > PITCH_MAX)) {
        throw new Error(`声调需为${PITCH_MIN}-${PITCH_MAX}半音`);
    }
    const normalized = followSpeed ? 0 : Math.round(pitch * 10) / 10;
    const changed = player.pitchFollowsSpeed !== followSpeed || player.pitchSemitones !== normalized;
    player.pitchFollowsSpeed = followSpeed;
    player.pitchSemitones = normalized;
    if (player.config) {
        player.config.pitchFollowsSpeed = followSpeed;
        player.config.pitchSemitones = normalized;
    }
    persistPlayerConfig(player);
    if (!changed) return false;
    return player.restartCurrent();
}

export async function applyLoudnessMode(player, mode) {
    const next = normalizeLoudnessMode(mode, false);
    const changed = player.loudnessMode !== next;
    player.loudnessMode = next;
    player.loudnessNorm = next !== "off";
    if (player.config) {
        player.config.loudnessMode = next;
        player.config.loudnessNorm = player.loudnessNorm;
    }
    persistPlayerConfig(player);
    if (changed && player.current && !player.current.isLive) await player.restartCurrent();
    return player.loudnessMode;
}

export async function applyDspPreset(player, preset) {
    const next = normalizeDspPreset(preset);
    const changed = player.dspPreset !== next;
    player.dspPreset = next;
    if (player.config) player.config.dspPreset = next;
    persistPlayerConfig(player);
    player.scheduleDescriptionUpdate();
    if (changed && player.current && !player.current.isLive) await player.restartCurrent();
    return player.dspPreset;
}

export function applyDucking(player, { enabled, level } = {}) {
    if (enabled !== undefined) player.duckingEnabled = Boolean(enabled);
    if (level !== undefined) {
        const num = Number(level);
        if (!Number.isFinite(num) || num < 0.05 || num > 1) {
            throw new Error("闪避音量比例需在 0.05–1.0 之间");
        }
        player.duckLevel = Math.round(num * 100) / 100;
    }
    if (!player.duckingEnabled) player.duckGain = 1;
    if (player.config) {
        player.config.duckingEnabled = player.duckingEnabled;
        player.config.duckLevel = player.duckLevel;
    }
    persistPlayerConfig(player);
    return { duckingEnabled: player.duckingEnabled, duckLevel: player.duckLevel };
}

export function applyIdlePauseMinutes(player, minutes) {
    const m = Number(minutes);
    if (!Number.isFinite(m) || m < 0 || m > 120) {
        throw new Error("无人自动暂停时长需在 0–120 分钟之间（0 表示关闭）");
    }
    player.idlePauseMinutes = Math.round(m);
    player.idleEmptySince = 0;
    if (player.config) player.config.idlePauseMinutes = player.idlePauseMinutes;
    persistPlayerConfig(player);
    return player.idlePauseMinutes;
}

export function applyLoopMode(player, mode) {
    if (!["off", "one", "all"].includes(mode)) {
        throw new Error("循环模式请选 off / one / all");
    }
    player.loopMode = mode;
    player.scheduleDescriptionUpdate();
    return player.loopMode;
}

export function startPlayerIdleMonitor(player) {
    if (player.idleCheckTimer) return;
    player.idleCheckTimer = setInterval(() => {
        if (player.idlePauseMinutes <= 0 || !player.ts.connected || !player.current) {
            player.idleEmptySince = 0;
            return;
        }
        const listeners = player.ts.getHumanListenerCount?.() ?? 0;
        if (listeners > 0) {
            player.idleEmptySince = 0;
            if (player.autoPausedByIdle && player.paused) {
                player.autoPausedByIdle = false;
                player.resume();
            }
            return;
        }
        if (!player.paused) {
            if (player.idleEmptySince === 0) player.idleEmptySince = Date.now();
            else if (Date.now() - player.idleEmptySince >= player.idlePauseMinutes * 60_000) {
                player.autoPausedByIdle = true;
                player.pause();
                player.notice = `频道已连续 ${player.idlePauseMinutes} 分钟无人，已自动暂停省流`;
                console.log(player.notice);
            }
        }
    }, 15_000);
    player.idleCheckTimer.unref?.();
}
