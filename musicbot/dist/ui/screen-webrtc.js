// Pure WebRTC tuning, SDP codec/bitrate hints, candidate classification, room slugs & snapshot helpers.
import { toast } from './components.js';

export const DEFAULT_PRESETS = [
  { room: 'lobby', label: '大厅', emoji: '🛋️' },
  { room: 'game-1', label: '游戏 1 房', emoji: '🎮' },
  { room: 'game-2', label: '游戏 2 房', emoji: '🎧' },
  { room: 'watch', label: '观影 / 直播', emoji: '🍿' },
];

export const QUALITY_PRESETS = {
  '720p30': { label: '流畅 720p 30fps', width: 1280, height: 720, frameRate: 30, minBitrateKbps: 600, startBitrateKbps: 1800, maxBitrate: 2_500_000, hint: 'motion' },
  '1080p30': { label: '高清 1080p 30fps', width: 1920, height: 1080, frameRate: 30, minBitrateKbps: 1200, startBitrateKbps: 3500, maxBitrate: 5_500_000, hint: 'motion' },
  '1080p60': { label: '丝滑 1080p 60fps', width: 1920, height: 1080, frameRate: 60, minBitrateKbps: 1800, startBitrateKbps: 5000, maxBitrate: 9_000_000, hint: 'motion' },
  'detail': { label: '原画 文本/代码清晰', width: 2560, height: 1440, frameRate: 30, minBitrateKbps: 2000, startBitrateKbps: 6000, maxBitrate: 12_000_000, hint: 'detail' },
};

export const QUICK_SFX_IDS = [];

export const FALLBACK_ICE = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.miwifi.com:3478' },
];

export function normalizeSlug(raw) {
  return String(raw || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
}

export function makeRoomSlug() {
  const words = ['lobby', 'room', 'voice', 'game', 'watch', 'chill', 'team'];
  return `${words[Math.floor(Math.random() * words.length)]}-${Math.floor(1000 + Math.random() * 9000)}`;
}

export function preferStereoOpus(sdp) {
  if (!sdp || !sdp.includes('a=fmtp:')) return sdp;
  const match = sdp.match(/a=rtpmap:(\d+) opus\/48000\/2/i);
  if (!match) return sdp;
  const pt = match[1];
  const re = new RegExp(`(a=fmtp:${pt} )([^\r\n]+)`, 'i');
  if (!re.test(sdp)) return sdp;
  return sdp.replace(re, (_, prefix, params) => {
    let next = params;
    if (!/stereo=/i.test(next)) next += ';stereo=1';
    if (!/sprop-stereo=/i.test(next)) next += ';sprop-stereo=1';
    if (!/maxaveragebitrate=/i.test(next)) next += ';maxaveragebitrate=128000';
    return prefix + next;
  });
}

// Moonlight/GCC-style instant-sharp startup bitrate + hard video ceiling on m=video.
export function tuneSdp(sdp, qKey) {
  if (!sdp) return sdp;
  let out = preferStereoOpus(sdp);
  const preset = QUALITY_PRESETS[qKey] || QUALITY_PRESETS['1080p60'];
  const maxKbps = Math.round(preset.maxBitrate / 1000);
  const minKbps = preset.minBitrateKbps || 800;
  const startKbps = preset.startBitrateKbps || 3500;

  const sections = out.split(/(?=m=)/);
  return sections.map(sec => {
    if (!sec.startsWith('m=video')) return sec;
    let s = sec;
    // Set b=AS on video section if missing
    if (!/\r?\nb=AS:/i.test(s)) {
      s = s.replace(/(c=IN[^\r\n]+\r?\n)/i, `$1b=AS:${maxKbps}\r\n`);
    }
    // Inject Google GCC startup bitrate hints on H264/AV1/VP9/VP8 fmtp lines (skip RTX/RED/FEC)
    const videoPts = [];
    const rtpRe = /a=rtpmap:(\d+) (H264|AV1|VP9|VP8)\/\d+/gi;
    let m;
    while ((m = rtpRe.exec(s)) !== null) videoPts.push(m[1]);
    for (const pt of videoPts) {
      const fRe = new RegExp(`(a=fmtp:${pt} )([^\r\n]+)`, 'i');
      if (fRe.test(s)) {
        s = s.replace(fRe, (_, prefix, params) => {
          let p = params.replace(/;?x-google-(?:min|max|start)-bitrate=\d+/gi, '');
          p += `;x-google-min-bitrate=${minKbps};x-google-start-bitrate=${startKbps};x-google-max-bitrate=${maxKbps}`;
          return prefix + p;
        });
      }
    }
    return s;
  }).join('');
}

// Prefer hardware-accelerated low-latency video codecs (H.264 > AV1 > VP9 > VP8) while keeping RTX/RED/FlexFEC/ULPFEC!
export function preferLowLatencyVideoCodecs(pc) {
  if (!pc?.getTransceivers || !RTCRtpSender?.getCapabilities) return;
  try {
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps?.codecs?.length) return;
    const rank = c => {
      const mime = String(c.mimeType || '').toLowerCase();
      if (mime === 'video/h264') {
        return /packetization-mode=1/i.test(c.sdpFmtpLine || '') ? 0 : 1;
      }
      if (mime === 'video/av1') return 2;
      if (mime === 'video/vp9') return 3;
      if (mime === 'video/vp8') return 4;
      if (mime === 'video/flexfec-03' || mime === 'video/red' || mime === 'video/ulpfec' || mime === 'video/rtx') return 5;
      return 6;
    };
    const sorted = [...caps.codecs].sort((a, b) => rank(a) - rank(b));
    for (const tr of pc.getTransceivers()) {
      if (tr.receiver?.track?.kind === 'video' || tr.sender?.track?.kind === 'video') {
        if (typeof tr.setCodecPreferences === 'function') tr.setCodecPreferences(sorted);
      }
    }
  } catch {}
}

// Moonlight-style minimal receiver jitter buffer (0s on clean direct IPv6/Tailscale; gently lifted on loss spikes).
export function applyReceiverJitterTarget(receiver, targetSec = 0) {
  if (!receiver) return;
  try {
    if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = targetSec;
  } catch {}
  try {
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = Math.round(targetSec * 1000);
  } catch {}
}

export function classifyCandidatePair(pair, statsMap) {
  if (!pair) return { label: '连接中…', cls: 'pending', rttMs: null };
  const remote = statsMap.get(pair.remoteCandidateId);
  const local = statsMap.get(pair.localCandidateId);
  const addr = String(remote?.address || remote?.ip || '');
  const ltype = local?.candidateType || '';
  const rtype = remote?.candidateType || '';
  const rttMs = Number.isFinite(pair.currentRoundTripTime) ? Math.round(pair.currentRoundTripTime * 1000) : null;
  if (ltype === 'relay' || rtype === 'relay') return { label: '中继', cls: 'relay', rttMs };
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(addr) || /^fd7a:115c:a1e0:/i.test(addr)) {
    return { label: 'Tailscale 直连', cls: 'direct', rttMs };
  }
  if (addr.includes(':') && !/^fe80:/i.test(addr)) return { label: 'IPv6 直连', cls: 'direct', rttMs };
  if (/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(addr)) return { label: '局域网直连', cls: 'direct', rttMs };
  return { label: 'P2P 直连', cls: 'direct', rttMs };
}

export function captureSnapshot(video, name) {
  if (!video || !video.videoWidth) { toast('画面尚未就绪'); return; }
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d').drawImage(video, 0, 0);
  const link = document.createElement('a');
  link.download = `ts-screen-${name}-${Date.now()}.png`;
  link.href = canvas.toDataURL('image/png');
  link.click();
  toast('已保存截图');
}

export async function pollPeerStats(peer, onBadge) {
  if (!peer.pc || peer.pc.connectionState === 'closed') return;
  try {
    const report = await peer.pc.getStats();
    let activePair = null;
    let inboundVideo = null;
    let outboundVideo = null;
    report.forEach(s => {
      if (s.type === 'transport' && s.selectedCandidatePairId) {
        activePair = report.get(s.selectedCandidatePairId);
      }
      if (s.type === 'candidate-pair' && s.state === 'succeeded' && s.nominated && !activePair) {
        activePair = s;
      }
      if (s.type === 'inbound-rtp' && s.kind === 'video') inboundVideo = s;
      if (s.type === 'outbound-rtp' && s.kind === 'video') outboundVideo = s;
    });
    const path = classifyCandidatePair(activePair, report);
    peer.pathLabel = path.label;
    peer.pathCls = path.cls;

    const vStat = inboundVideo || outboundVideo;
    const now = performance.now();
    const bytes = vStat ? (vStat.bytesReceived ?? vStat.bytesSent ?? 0) : 0;
    let mbps = 0;
    if (peer.prevTs && now > peer.prevTs && bytes >= peer.prevBytes) {
      mbps = ((bytes - peer.prevBytes) * 8) / ((now - peer.prevTs) / 1000) / 1_000_000;
    }
    peer.prevBytes = bytes;
    peer.prevTs = now;

    const w = vStat?.frameWidth || 0;
    const h = vStat?.frameHeight || 0;
    const fps = vStat?.framesPerSecond ? Math.round(vStat.framesPerSecond) : 0;
    const codecStat = vStat?.codecId ? report.get(vStat.codecId) : null;
    const codecName = codecStat?.mimeType ? String(codecStat.mimeType).replace(/^video\//i, '').toUpperCase() : '';
    peer.codecName = codecName;

    // Interval packet loss (responsive to recent bursts, not diluted by lifetime counters)
    let lossPct = 0;
    if (inboundVideo) {
      const recv = inboundVideo.packetsReceived || 0;
      const lost = inboundVideo.packetsLost || 0;
      const dRecv = Math.max(0, recv - (peer.prevPacketsRecv || 0));
      const dLost = Math.max(0, lost - (peer.prevPacketsLost || 0));
      peer.prevPacketsRecv = recv;
      peer.prevPacketsLost = lost;
      if (dRecv + dLost > 0) lossPct = (dLost / (dRecv + dLost)) * 100;
      // Adaptive jitter buffer (Moonlight 0ms on clean direct links; 40ms cushion only during loss bursts)
      const nextJitter = lossPct > 3 ? 0.04 : (lossPct < 0.5 ? 0 : peer.jitterSec);
      if (nextJitter !== peer.jitterSec) {
        peer.jitterSec = nextJitter;
        for (const rx of peer.pc.getReceivers()) {
          if (rx.track?.kind === 'video') applyReceiverJitterTarget(rx, nextJitter);
        }
      }
      if (inboundVideo.jitterBufferEmittedCount > 0 && Number.isFinite(inboundVideo.jitterBufferDelay)) {
        peer.jbMs = Math.round((inboundVideo.jitterBufferDelay / inboundVideo.jitterBufferEmittedCount) * 1000);
      }
    }

    // Salsify-style outbound congestion headroom guard
    if (outboundVideo && peer.senders?.length) {
      const highStress = (path.rttMs != null && path.rttMs > 150) || (peer.throttled && path.rttMs != null && path.rttMs > 100);
      if (highStress !== peer.throttled) {
        peer.throttled = highStress;
        for (const s of peer.senders) {
          if (s.track?.kind === 'video') void applyVideoSenderQuality(s, shareQuality, highStress ? 0.65 : 1);
        }
      }
    }

    peer.statsText = [
      codecName,
      w && h ? `${w}×${h}${fps ? `@${fps}` : ''}` : '等待画面',
      mbps > 0 ? `${mbps.toFixed(2)} Mbps` : '',
      path.rttMs != null ? `RTT ${path.rttMs}ms` : '',
      peer.jbMs != null ? `JB ${peer.jbMs}ms` : '',
      inboundVideo ? `丢包 ${lossPct.toFixed(1)}%` : (peer.throttled ? '自适应降码' : ''),
    ].filter(Boolean).join(' · ');
    onBadge?.(peer.id);
  } catch {}
}
