import { req } from './api.js';

export let state = { queue: [], favorites: [], radioFavorites: [], recentHistory: [], screenRooms: [], rtcRooms: [], role: 'admin', requireAuth: false, publicUiUrl: '', screegoUrl: '', serverGeneration: 'unknown' };
export let sessionMeta = { role: 'admin', requireAuth: false, publicUiUrl: '', screegoUrl: '', serverGeneration: 'unknown' };
export function setSessionMeta(meta = {}) {
  sessionMeta = { ...sessionMeta, ...meta };
  state = { ...state, ...meta };
}
export let currentKey = '';
const listeners = new Map();
const signatures = {};
export function watch(slice, listener) {
  if (!listeners.has(slice)) listeners.set(slice, new Set());
  listeners.get(slice).add(listener);
}

const sig = JSON.stringify;
function fingerprints(s) {
  const t = s.current;
  return {
    currentKey: t ? sig([t.source, t.id, t.isLive, t.isLive && t.liveTitle]) : '',
    metadata: sig([t, s.notice]),
    queueSig: sig(s.queue),
    favSig: sig(s.favorites),
    radioSig: sig(s.radioFavorites),
    screenSig: sig([s.screenRooms, s.rtcRooms]),
    historySig: sig([s.historyCount, s.recentHistory]),
    controlsSig: sig([s.playing, s.paused, s.speed, s.pitchSemitones, s.pitchFollowsSpeed,
      s.volume, s.sfxVolume, s.loopMode, s.loudnessNorm, s.loudnessMode, s.dspPreset,
      s.duckingEnabled, s.duckLevel, s.duckingActive, s.idlePauseMinutes, s.autoPausedByIdle,
      s.fairQueue, s.autoRadio, s.prefetchReady, s.qualityPref, s.effectiveQuality, s.bandwidthKbps]),
    channelSig: sig([s.connected, s.channelId, s.channelName, s.nickname, s.channelCodec, s.serverGeneration]),
    actionSig: sig(s.lastAction),
  };
}

// Shared monotonic clock. A seek can briefly overlap an old server snapshot.
let anchor = 0, at = 0, rate = 0, lockedUntil = 0, seekToken = 0;
export let liveStart = 0;
export function elapsed(now = performance.now()) {
  const pos = anchor + (now - at) * rate;
  return Math.max(0, Math.min(pos, state.current?.durationMs || Infinity));
}

export function update(next) {
  const keys = fingerprints(next);
  const now = performance.now();
  const changed = keys.currentKey !== currentKey;
  if (changed) {
    seekToken++;
    lockedUntil = 0;
    // ICY provides no song timestamp. Start at the observed title change.
    liveStart = next.current?.isLive ? next.positionMs || 0 : 0;
  }
  const estimate = elapsed(now);
  const measured = Number(next.positionMs) || 0;
  const drift = measured - estimate;
  const running = next.current && !next.paused;
  if (now < lockedUntil) anchor = estimate;
  else if (!changed && running && rate && Math.abs(drift) < 180) anchor = estimate + drift * 0.12;
  else anchor = measured;
  rate = running ? (next.current.isLive ? 1 : next.speed || 1) : 0;
  at = now;
  state = next;
  currentKey = keys.currentKey;
  for (const [key, value] of Object.entries(keys)) {
    if (key in signatures && signatures[key] === value) continue;
    const first = !(key in signatures);
    signatures[key] = value;
    for (const listener of listeners.get(key) || []) listener(next, first);
  }
}

export async function seek(ms) {
  const t = state.current;
  if (!t || t.isLive || !Number.isFinite(ms)) return;
  const token = ++seekToken;
  const previous = elapsed();
  const positionMs = Math.max(0, Math.round(Math.min(ms, t.durationMs ? t.durationMs - 1500 : Infinity)));
  at = performance.now();
  anchor = positionMs;
  lockedUntil = at + 2200;
  try {
    await req('/api/seek', { positionMs });
  } catch (error) {
    if (token === seekToken) {
      lockedUntil = 0;
      anchor = previous;
      at = performance.now();
    }
    throw error;
  }
}
