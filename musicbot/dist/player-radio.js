// Live FM radio session helpers and premature-EOF stream recovery for Player.
import { PRESET_STATIONS, radioFavorites, toRadioTrack } from "./radio-source.js";

const PREMATURE_EOF_GAP_MS = 15_000;
const MAX_STREAM_RECOVERIES = 4;

export async function startRadioStation(player, rawStation, requester = "") {
    const track = toRadioTrack(rawStation, requester);
    if (!/^https?:\/\//i.test(track.streamUrl)) throw new Error("无效的 FM 电台地址");
    player.stopCurrent();
    player.paused = false;
    player.radioReconnects = 0;
    player.notice = null;
    await player.startTrack(track, { seekMs: 0 });
    return track;
}

export function stopRadioStation(player) {
    if (!player.current?.isLive && !player.fetching?.isLive) return false;
    player.paused = false;
    player.notice = null;
    player.stopCurrent();
    void player.ts.clearAvatar().catch(() => {});
    void player.ts.setNowPlaying(null).catch(() => {});
    player.scheduleDescriptionUpdate(true);
    return true;
}

export async function zapRadioStation(player, delta = 1, requester = "") {
    const favs = radioFavorites.list();
    const seen = new Set(PRESET_STATIONS.map((s) => s.id));
    const ring = [...PRESET_STATIONS, ...favs.filter((s) => !seen.has(s.id))];
    if (!ring.length) throw new Error("没有可用的电台列表");
    const curId = player.current?.isLive ? player.current.id : null;
    const idx = curId ? ring.findIndex((s) => s.id === curId) : -1;
    const nextIdx = idx < 0 ? 0 : (idx + (delta >= 0 ? 1 : -1) + ring.length) % ring.length;
    return startRadioStation(player, ring[nextIdx], requester);
}

export function handleRadioDisconnect(player, session, reason) {
    if (session !== player.session || !player.current?.isLive) return;
    const station = player.current;
    if (player.radioReconnects >= 6) {
        console.error(`📻 电台「${station.name}」${reason}，重连 6 次均失败，已停止播放`);
        player.notice = `电台「${station.name}」连接断开，请稍后重试或换台`;
        player.stopCurrent();
        void player.ts.setNowPlaying(null).catch(() => {});
        player.scheduleDescriptionUpdate(true);
        return;
    }
    const delays = [1200, 2400, 4800, 8000, 8000, 8000];
    const delayMs = delays[player.radioReconnects++] || 8000;
    console.warn(`📻 电台「${station.name}」${reason}，${(delayMs / 1000).toFixed(1)}s 后自动重连 (${player.radioReconnects}/6)…`);
    player.stopCurrent();
    player.notice = `电台「${station.name}」信号波动，正在自动重连…`;
    player.scheduleDescriptionUpdate(true);
    player.radioReconnectTimer = setTimeout(() => {
        player.radioReconnectTimer = null;
        void player.startTrack(station, { seekMs: 0 }).catch((e) => {
            console.error(`📻 重连失败(${station.name}): ${e.message}`);
        });
    }, delayMs);
    player.radioReconnectTimer.unref?.();
}

export function recoverEndedStream(player, session, reason) {
    if (session !== player.session || !player.current || player.current.isLive) return false;
    const track = player.current;
    const dur = Number(track.durationMs || 0);
    const posMs = player.currentPositionMs();
    if (dur <= 0 || dur - posMs <= PREMATURE_EOF_GAP_MS) return false;
    const progressed = player.lastRecoveryPosMs < 0 ? Infinity : Math.abs(posMs - player.lastRecoveryPosMs);
    const limit = progressed < 3000 ? 2 : MAX_STREAM_RECOVERIES;
    if (player.streamRecoveries >= limit) {
        console.warn(`「${track.name}」在 @${Math.round(posMs / 1000)}s/${Math.round(dur / 1000)}s 连续中断已达上限(${player.streamRecoveries}/${limit})，切到下一首`);
        return false;
    }
    player.streamRecoveries++;
    player.lastRecoveryPosMs = posMs;
    const errHint = player.ffmpegStderr.trim() ? ` | ${player.ffmpegStderr.trim().replace(/\s+/g, " ").slice(-160)}` : "";
    console.warn(`「${track.name}」${reason} @${Math.round(posMs / 1000)}s/${Math.round(dur / 1000)}s，自动刷新直链续播 (${player.streamRecoveries}/${limit})${errHint}`);
    player.notice = `音频流波动，正在从 ${Math.floor(posMs / 60000)}:${String(Math.floor(posMs / 1000) % 60).padStart(2, "0")} 自动续播…`;
    player.scheduleDescriptionUpdate(true);
    player.sources.invalidateDirectCache?.(track);
    const wasPaused = player.paused;
    player.stopCurrent(true);
    player.seekingTrack = track;
    player.seekOffsetMs = posMs;
    void player.startTrack(track, { seekMs: posMs, isSeek: true, allowDirectUrl: true }).then(() => {
        if (wasPaused && player.current) player.pause();
    }).catch(() => {});
    return true;
}
