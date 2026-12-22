// Native multi-stream WebRTC screen-sharing theater (Discord Watch Party x Tencent Meeting style).
// Zero iframe, zero extra login, direct browser-to-browser IPv6 / Tailscale / LAN media with real-time stats.
import { $, el, nickname } from './api.js';
import { state, watch } from './store.js';
import { btn, modal, closeModal, post, toast } from './components.js';
import {
  DEFAULT_PRESETS, QUALITY_PRESETS, QUICK_SFX_IDS, FALLBACK_ICE,
  normalizeSlug, makeRoomSlug, preferStereoOpus, tuneSdp,
  preferLowLatencyVideoCodecs, applyReceiverJitterTarget, classifyCandidatePair,
  captureSnapshot, pollPeerStats as pollPeerStatsBase,
} from './screen-webrtc.js';
import { renderEmptyLobby as renderEmptyLobbyView, renderQuickSfx as renderQuickSfxView, openCustomRoomModal as openCustomRoomModalView } from './screen-tiles.js';

let ws = null;
let wsRetryTimer = null;
let selfId = '';
let iceServers = FALLBACK_ICE;
let roomPresets = DEFAULT_PRESETS;
let screegoBaseUrl = '';

let activeRoom = 'lobby';
let activeLabel = '大厅';
let joined = false;
let currentPage = 'home';
let mounted = false;
let stageReady = false;
let pipForced = false;
let pipPos = null;
let slotEl = null;
let resizeObs = null;
let rafId = 0;

let layout = 'grid'; // 'grid' | 'focus'
let focusedId = '';  // 'local' | peerId
let showStats = true;
let shareQuality = '1080p60';
let shareAudio = true;

let localStream = null;
let localSharingSince = 0;
let peers = new Map();      // peerId -> { id, name, sharing, streamTitle, audio, quality, pc, stream, stats, prevBytes, prevTs, pathLabel, failed, polite, makingOffer, ignoreOffer, volume, muted }
let serverRooms = [];       // live rtcRooms from SSE
let tileNodes = new Map();  // streamKey ('local' | peerId) -> { card, video, badge, statBox, volSlider, muteBtn }
let statsTimer = null;

let navGo = () => {};
let getClipsFn = () => [];
let playClipFn = () => {};
let copyFn = () => {};

function myDisplayName() {
  return (nickname || '成员').trim().slice(0, 20) || '成员';
}

function wsUrl() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws/rtc`;
}

function sendWs(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try { ws.send(JSON.stringify(obj)); } catch {}
  }
}

function roomInfo(slug) {
  return serverRooms.find(r => r.room === slug) || null;
}

function activeStreamEntries() {
  const out = [];
  if (localStream) {
    out.push({
      key: 'local',
      isLocal: true,
      name: `${myDisplayName()}（我）`,
      audio: localStream.getAudioTracks().length > 0,
      quality: QUALITY_PRESETS[shareQuality]?.label || shareQuality,
      stream: localStream,
      pathLabel: '本地预览',
      pathCls: 'direct',
      failed: false,
    });
  }
  for (const p of peers.values()) {
    if (p.sharing || (p.stream && p.stream.getVideoTracks().length > 0)) {
      out.push({
        key: p.id,
        isLocal: false,
        peer: p,
        name: p.name || '成员',
        audio: Boolean(p.audio || (p.stream && p.stream.getAudioTracks().length > 0)),
        quality: p.quality || '',
        stream: p.stream || null,
        pathLabel: p.failed ? '穿透失败' : (p.pathLabel || '连接中…'),
        pathCls: p.failed ? 'warn' : (p.pathCls || 'pending'),
        failed: Boolean(p.failed),
      });
    }
  }
  return out;
}

function hasAnyStream() {
  return Boolean(localStream) || Array.from(peers.values()).some(p => p.sharing || p.stream?.getVideoTracks().length);
}

// ---- WebRTC Peer Management ----
function createPeerObj(info) {
  return {
    id: info.id,
    name: info.name || '成员',
    sharing: Boolean(info.sharing),
    streamTitle: info.streamTitle || '',
    audio: Boolean(info.audio),
    quality: info.quality || '1080p60',
    pc: null,
    stream: null,
    polite: selfId < info.id,
    makingOffer: false,
    ignoreOffer: false,
    senders: [],
    volume: 100,
    muted: false,
    failed: false,
    pathLabel: '连接中…',
    pathCls: 'pending',
    prevBytes: 0,
    prevTs: 0,
    prevPacketsRecv: 0,
    prevPacketsLost: 0,
    codecName: '',
    jbMs: null,
    jitterSec: 0,
    throttled: false,
  };
}

function ensurePeerConnection(peer) {
  if (peer.pc) return peer.pc;
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  peer.pc = pc;

  if (localStream) {
    for (const track of localStream.getTracks()) {
      const sender = pc.addTrack(track, localStream);
      peer.senders.push(sender);
      if (track.kind === 'video') void applyVideoSenderQuality(sender, shareQuality);
    }
    preferLowLatencyVideoCodecs(pc);
  }

  pc.onicecandidate = ev => {
    if (ev.candidate) {
      sendWs({ type: 'signal', to: peer.id, payload: { candidate: ev.candidate } });
    }
  };

  pc.oniceconnectionstatechange = () => {
    const st = pc.iceConnectionState;
    if (st === 'failed') {
      peer.failed = true;
      peer.pathLabel = '穿透失败';
      peer.pathCls = 'warn';
      updateTileBadges(peer.id);
      toast(`与「${peer.name}」直连失败，可开启 Tailscale/IPv6 或点「备用 Screego」`);
    } else if (st === 'connected' || st === 'completed') {
      peer.failed = false;
      void pollPeerStatsBase(peer, updateTileBadges);
    }
  };

  pc.ontrack = ev => {
    if (ev.receiver && ev.track.kind === 'video') {
      applyReceiverJitterTarget(ev.receiver, peer.jitterSec || 0);
      preferLowLatencyVideoCodecs(pc);
    }
    const remoteStream = ev.streams?.[0] || new MediaStream([ev.track]);
    peer.stream = remoteStream;
    ev.track.onended = () => {
      if (peer.stream && peer.stream.getVideoTracks().every(t => t.readyState === 'ended')) {
        peer.stream = null;
        renderTiles();
      }
    };
    renderTiles();
    syncStageMode();
  };

  pc.onnegotiationneeded = async () => {
    try {
      peer.makingOffer = true;
      preferLowLatencyVideoCodecs(pc);
      const offer = await pc.createOffer();
      offer.sdp = tuneSdp(offer.sdp, shareQuality);
      await pc.setLocalDescription(offer);
      sendWs({ type: 'signal', to: peer.id, payload: { description: pc.localDescription } });
    } catch {}
    finally { peer.makingOffer = false; }
  };

  return pc;
}

async function applyVideoSenderQuality(sender, qKey, scale = 1) {
  const preset = QUALITY_PRESETS[qKey] || QUALITY_PRESETS['1080p60'];
  try {
    const params = sender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = Math.round(preset.maxBitrate * scale);
    params.encodings[0].maxFramerate = preset.frameRate;
    params.encodings[0].priority = 'high';
    params.encodings[0].networkPriority = 'high';
    params.degradationPreference = preset.hint === 'detail' ? 'maintain-resolution' : 'maintain-framerate';
    await sender.setParameters(params);
  } catch {}
}

async function handleSignal(fromId, payload) {
  let peer = peers.get(fromId);
  if (!peer) return;
  const pc = ensurePeerConnection(peer);
  try {
    if (payload.description) {
      const desc = payload.description;
      const offerCollision = desc.type === 'offer' && (peer.makingOffer || pc.signalingState !== 'stable');
      peer.ignoreOffer = !peer.polite && offerCollision;
      if (peer.ignoreOffer) return;
      await pc.setRemoteDescription(desc);
      if (desc.type === 'offer') {
        preferLowLatencyVideoCodecs(pc);
        const answer = await pc.createAnswer();
        answer.sdp = tuneSdp(answer.sdp, shareQuality);
        await pc.setLocalDescription(answer);
        sendWs({ type: 'signal', to: peer.id, payload: { description: pc.localDescription } });
      }
    } else if (payload.candidate) {
      try {
        await pc.addIceCandidate(payload.candidate);
      } catch (err) {
        if (!peer.ignoreOffer) console.warn('ICE error', err);
      }
    }
  } catch (err) {
    console.warn('RTC signal error', err);
  }
}

function attachLocalTracksToPeers() {
  if (!localStream) return;
  for (const peer of peers.values()) {
    const pc = ensurePeerConnection(peer);
    for (const s of peer.senders) {
      try { pc.removeTrack(s); } catch {}
    }
    peer.senders = [];
    for (const track of localStream.getTracks()) {
      const sender = pc.addTrack(track, localStream);
      peer.senders.push(sender);
      if (track.kind === 'video') void applyVideoSenderQuality(sender, shareQuality);
    }
  }
}

function detachLocalTracksFromPeers() {
  for (const peer of peers.values()) {
    if (!peer.pc) continue;
    for (const s of peer.senders) {
      try { peer.pc.removeTrack(s); } catch {}
    }
    peer.senders = [];
  }
}

function closePeer(peerId) {
  const peer = peers.get(peerId);
  if (!peer) return;
  try { peer.pc?.close(); } catch {}
  peers.delete(peerId);
  if (focusedId === peerId) focusedId = '';
  removeTile(peerId);
}

function closeAllPeers() {
  for (const pid of Array.from(peers.keys())) closePeer(pid);
}

// ---- WebSocket Signaling ----
function connectWs(roomSlug) {
  clearTimeout(wsRetryTimer);
  if (ws) {
    try { ws.onclose = null; ws.close(); } catch {}
    ws = null;
  }
  closeAllPeers();
  activeRoom = normalizeSlug(roomSlug) || 'lobby';
  const preset = roomPresets.find(p => p.room === activeRoom);
  activeLabel = preset?.label || activeRoom;
  joined = false;

  const sock = new WebSocket(wsUrl());
  ws = sock;

  sock.onopen = () => {
    sendWs({ type: 'join', room: activeRoom, name: myDisplayName() });
  };

  sock.onmessage = ev => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'room-state') {
      selfId = msg.selfId;
      if (Array.isArray(msg.iceServers) && msg.iceServers.length) iceServers = msg.iceServers;
      joined = true;
      closeAllPeers();
      for (const info of msg.peers || []) {
        const p = createPeerObj(info);
        peers.set(p.id, p);
        if (p.sharing || localStream) ensurePeerConnection(p);
      }
      if (localStream) {
        attachLocalTracksToPeers();
        sendWs({
          type: 'share-state',
          sharing: true,
          streamTitle: `${myDisplayName()} 的屏幕`,
          audio: localStream.getAudioTracks().length > 0,
          quality: shareQuality,
        });
      }
      renderChrome();
      renderTiles();
      syncStageMode();
    } else if (msg.type === 'peer-joined') {
      const p = createPeerObj(msg.peer);
      peers.set(p.id, p);
      if (localStream) ensurePeerConnection(p);
      renderChrome();
      renderTiles();
    } else if (msg.type === 'peer-updated') {
      const existing = peers.get(msg.peer.id);
      if (existing) {
        const wasSharing = existing.sharing;
        existing.name = msg.peer.name || existing.name;
        existing.sharing = Boolean(msg.peer.sharing);
        existing.audio = Boolean(msg.peer.audio);
        existing.quality = msg.peer.quality || existing.quality;
        if (!existing.sharing && wasSharing) {
          existing.stream = null;
          if (focusedId === existing.id) focusedId = '';
        }
        renderChrome();
        renderTiles();
        syncStageMode();
      }
    } else if (msg.type === 'peer-left') {
      closePeer(msg.peerId);
      renderChrome();
      renderTiles();
      syncStageMode();
    } else if (msg.type === 'signal') {
      void handleSignal(msg.from, msg.payload);
    } else if (msg.type === 'error') {
      toast(msg.error || '共享房间出错');
    }
  };

  sock.onclose = () => {
    if (ws !== sock) return;
    joined = false;
    renderChrome();
    wsRetryTimer = setTimeout(() => {
      if (mounted && !document.hidden && (currentPage === 'screen' || hasAnyStream())) connectWs(activeRoom);
    }, 3000);
  };
}

// ---- Start / Stop Screen Share ----
async function startSharing() {
  if (!window.isSecureContext || !navigator.mediaDevices?.getDisplayMedia) {
    toast('当前是内网 HTTP 入口，浏览器禁用屏幕采集，请点顶部按钮切换到 HTTPS 入口');
    return;
  }
  const preset = QUALITY_PRESETS[shareQuality] || QUALITY_PRESETS['1080p60'];
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({
      video: {
        width: { ideal: preset.width, max: preset.width },
        height: { ideal: preset.height, max: preset.height },
        frameRate: { ideal: preset.frameRate, max: preset.frameRate },
      },
      audio: shareAudio ? {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
      } : false,
    });
    const vTrack = stream.getVideoTracks()[0];
    if (vTrack) {
      if ('contentHint' in vTrack) vTrack.contentHint = preset.hint;
      vTrack.onended = () => stopSharing();
    }
    if (localStream) stopSharing(false);
    localStream = stream;
    localSharingSince = Date.now();
    if (!joined) connectWs(activeRoom);
    else {
      attachLocalTracksToPeers();
      sendWs({
        type: 'share-state',
        sharing: true,
        streamTitle: `${myDisplayName()} 的屏幕`,
        audio: stream.getAudioTracks().length > 0,
        quality: shareQuality,
      });
    }
    toast(stream.getAudioTracks().length > 0 ? '已开始屏幕共享（含系统/游戏声音）' : '已开始屏幕共享（未勾选音频）');
    renderChrome();
    renderTiles();
    syncStageMode();
  } catch (err) {
    if (err?.name !== 'NotAllowedError') toast('启动屏幕共享失败：' + (err?.message || err));
  }
}

function stopSharing(notify = true) {
  if (!localStream) return;
  for (const t of localStream.getTracks()) {
    try { t.stop(); } catch {}
  }
  localStream = null;
  localSharingSince = 0;
  detachLocalTracksFromPeers();
  if (focusedId === 'local') focusedId = '';
  removeTile('local');
  if (notify) {
    sendWs({ type: 'share-state', sharing: false, audio: false });
    toast('已停止屏幕共享');
  }
  renderChrome();
  renderTiles();
  syncStageMode();
}

async function switchQualityLive(qKey) {
  shareQuality = qKey;
  if (!localStream) return;
  const preset = QUALITY_PRESETS[qKey] || QUALITY_PRESETS['1080p60'];
  const vTrack = localStream.getVideoTracks()[0];
  if (vTrack) {
    if ('contentHint' in vTrack) vTrack.contentHint = preset.hint;
    try {
      await vTrack.applyConstraints({
        width: { ideal: preset.width, max: preset.width },
        height: { ideal: preset.height, max: preset.height },
        frameRate: { ideal: preset.frameRate, max: preset.frameRate },
      });
    } catch {}
  }
  for (const p of peers.values()) {
    for (const s of p.senders) {
      if (s.track?.kind === 'video') void applyVideoSenderQuality(s, qKey);
    }
  }
  sendWs({
    type: 'share-state',
    sharing: true,
    streamTitle: `${myDisplayName()} 的屏幕`,
    audio: localStream.getAudioTracks().length > 0,
    quality: shareQuality,
  });
  toast(`已切换至 ${preset.label}`);
}

function syncStatsLoop() {
  const needed = hasAnyStream() && !document.hidden;
  if (!needed && statsTimer) {
    clearInterval(statsTimer);
    statsTimer = null;
    return;
  }
  if (!needed || statsTimer) return;
  statsTimer = setInterval(() => {
    if (!hasAnyStream() || document.hidden) {
      syncStatsLoop();
      return;
    }
    for (const p of peers.values()) {
      if (p.pc) void pollPeerStats(p);
    }
    if (localStream) {
      const vt = localStream.getVideoTracks()[0];
      const st = vt?.getSettings?.();
      const tn = tileNodes.get('local');
      if (tn?.statBox && st) {
        tn.statBox.textContent = `${st.width || '—'}×${st.height || '—'}${st.frameRate ? `@${Math.round(st.frameRate)}` : ''} · 本地发送`;
        tn.statBox.hidden = !showStats;
      }
    }
  }, 1500);
}

function startStatsLoop() {
  syncStatsLoop();
}

function updateTileBadges(key) {
  const tn = tileNodes.get(key);
  if (!tn) return;
  if (key === 'local') {
    if (tn.statBox) tn.statBox.hidden = !showStats;
    return;
  }
  const p = peers.get(key);
  if (!p) return;
  if (tn.badge) {
    tn.badge.textContent = p.pathLabel || '连接中…';
    tn.badge.className = `rtc-path ${p.pathCls || 'pending'}`;
  }
  if (tn.statBox) {
    tn.statBox.textContent = p.statsText || p.pathLabel || '连接中…';
    tn.statBox.hidden = !showStats;
  }
}

function removeTile(key) {
  const tn = tileNodes.get(key);
  if (tn?.card) tn.card.remove();
  tileNodes.delete(key);
}

function buildOrUpdateTile(entry) {
  let tn = tileNodes.get(entry.key);
  if (!tn) {
    const video = el('video', {
      autoplay: true,
      playsInline: true,
      muted: entry.isLocal,
      class: 'rtc-video',
    });
    const badge = el('span', { class: `rtc-path ${entry.pathCls}` }, entry.pathLabel);
    const statBox = el('div', { class: 'rtc-stats', hidden: !showStats }, entry.isLocal ? '本地预览' : '连接中…');
    const audioTag = el('span', { class: 'rtc-audio-tag', hidden: !entry.audio }, '🔊');

    const topBar = el('div', { class: 'rtc-tile-top' }, [
      el('div', { class: 'group' }, [
        el('i', { class: 'live-dot' }),
        el('b', {}, entry.name),
        audioTag,
        badge,
      ]),
      statBox,
    ]);

    const volSlider = !entry.isLocal ? el('input', {
      type: 'range', min: 0, max: 100, value: 100, class: 'rtc-vol', 'aria-label': '单路音量',
      oninput: () => {
        const v = Number(volSlider.value) / 100;
        video.volume = v;
        if (entry.peer) {
          entry.peer.volume = Number(volSlider.value);
          entry.peer.muted = v === 0;
        }
        video.muted = v === 0;
      },
    }) : null;
    const muteBtn = !entry.isLocal ? btn('🔊', () => {
      video.muted = !video.muted;
      if (entry.peer) entry.peer.muted = video.muted;
      muteBtn.textContent = video.muted ? '🔇' : '🔊';
    }, 'tile-btn', '静音/取消静音') : null;

    const focusBtn = btn('聚焦', () => {
      if (layout === 'focus' && focusedId === entry.key) {
        layout = 'grid';
      } else {
        layout = 'focus';
        focusedId = entry.key;
      }
      renderChrome();
      renderTiles();
    }, 'tile-btn');

    const pipBtn = document.pictureInPictureEnabled ? btn('画中画', async () => {
      try {
        if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
        else await video.requestPictureInPicture();
      } catch (err) { toast('画中画不可用：' + (err?.message || '')); }
    }, 'tile-btn', '浏览器原生置顶画中画') : null;

    const snapBtn = btn('截图', () => captureSnapshot(video, entry.name), 'tile-btn', '保存 PNG 截图');
    const fsBtn = btn('全屏', () => {
      if (card.requestFullscreen) void card.requestFullscreen().catch(() => {});
    }, 'tile-btn', '全屏观看');

    const ctrlBar = el('div', { class: 'rtc-tile-ctrls' }, [
      el('div', { class: 'group' }, [muteBtn, volSlider].filter(Boolean)),
      el('div', { class: 'group' }, [focusBtn, pipBtn, snapBtn, fsBtn].filter(Boolean)),
    ]);

    const card = el('div', { class: 'rtc-tile', 'data-stream-key': entry.key }, [video, topBar, ctrlBar]);
    video.ondblclick = () => {
      layout = layout === 'focus' && focusedId === entry.key ? 'grid' : 'focus';
      focusedId = entry.key;
      renderChrome();
      renderTiles();
    };
    tn = { card, video, badge, statBox, audioTag, focusBtn };
    tileNodes.set(entry.key, tn);
  }
  if (tn.video.srcObject !== entry.stream) {
    tn.video.srcObject = entry.stream || null;
  }
  if (entry.isLocal) tn.video.muted = true;
  tn.audioTag.hidden = !entry.audio;
  tn.statBox.hidden = !showStats;
  tn.focusBtn.textContent = layout === 'focus' && focusedId === entry.key ? '宫格' : '聚焦';
  if (!entry.isLocal) {
    tn.badge.textContent = entry.pathLabel;
    tn.badge.className = `rtc-path ${entry.pathCls}`;
  }
  return tn.card;
}

// ---- Persistent Stage (Zero-Reload Docked <-> Draggable Floating PiP) ----
function ensureStage() {
  const stage = $('screen-stage');
  if (stageReady || !stage) return stage;
  stageReady = true;

  const pipTitle = el('b', { id: 'pip-title' }, activeLabel);
  const pipHead = el('div', { class: 'pip-head' }, [
    el('span', { class: 'pip-dot' }),
    pipTitle,
    el('div', { class: 'group pip-actions' }, [
      btn('大屏', () => {
        pipForced = false;
        navGo('screen');
        syncStageMode();
      }),
      btn('×', () => {
        pipForced = false;
        stopSharing();
        closeAllPeers();
        renderTiles();
        syncStageMode();
      }, 'icon pip-close', '收起小窗'),
    ]),
  ]);

  let drag = null;
  pipHead.addEventListener('pointerdown', e => {
    if (!stage.classList.contains('pip') || e.target.closest('button')) return;
    const rect = stage.getBoundingClientRect();
    drag = { dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    pipHead.setPointerCapture(e.pointerId);
  });
  pipHead.addEventListener('pointermove', e => {
    if (!drag || !stage.classList.contains('pip')) return;
    const w = stage.offsetWidth || 396;
    const h = stage.offsetHeight || 262;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, e.clientX - drag.dx));
    const top = Math.max(8, Math.min(window.innerHeight - h - 8, e.clientY - drag.dy));
    pipPos = { left, top };
    stage.style.left = left + 'px';
    stage.style.top = top + 'px';
    stage.style.right = 'auto';
    stage.style.bottom = 'auto';
  });
  pipHead.addEventListener('pointerup', () => { drag = null; });
  pipHead.addEventListener('pointercancel', () => { drag = null; });

  const gridBox = el('div', { id: 'rtc-grid', class: 'rtc-grid count-0' });
  stage.replaceChildren(pipHead, gridBox);
  startStatsLoop();
  return stage;
}

let lastDockRect = '';
function positionDockedStage() {
  const stage = $('screen-stage');
  if (!stage || !slotEl || !stage.classList.contains('docked') || document.hidden) return;
  const r = slotEl.getBoundingClientRect();
  if (r.width < 10 || r.height < 10) return;
  const l = Math.round(r.left), t = Math.round(r.top), w = Math.round(r.width), h = Math.round(r.height);
  const key = `${l},${t},${w},${h}`;
  if (key === lastDockRect) return;
  lastDockRect = key;
  stage.style.left = l + 'px';
  stage.style.top = t + 'px';
  stage.style.width = w + 'px';
  stage.style.height = h + 'px';
  stage.style.right = 'auto';
  stage.style.bottom = 'auto';
}

function scheduleDockSync() {
  cancelAnimationFrame(rafId);
  rafId = requestAnimationFrame(positionDockedStage);
}

function syncStageMode() {
  const stage = $('screen-stage');
  if (!stage || !stageReady) return;
  const titleNode = $('pip-title');
  if (titleNode) titleNode.textContent = `${activeLabel} · ${activeStreamEntries().length} 路`;

  const hasStreams = hasAnyStream();
  const onPage = currentPage === 'screen';

  if (onPage && !pipForced && hasStreams) {
    stage.hidden = false;
    stage.classList.remove('pip');
    stage.classList.add('docked');
    scheduleDockSync();
  } else if (hasStreams && (!onPage || pipForced)) {
    stage.hidden = false;
    stage.classList.remove('docked');
    stage.classList.add('pip');
    stage.style.width = '';
    stage.style.height = '';
    if (pipPos) {
      stage.style.left = pipPos.left + 'px';
      stage.style.top = pipPos.top + 'px';
      stage.style.right = 'auto';
      stage.style.bottom = 'auto';
    } else {
      stage.style.left = 'auto';
      stage.style.top = 'auto';
      stage.style.right = '20px';
      stage.style.bottom = '106px';
    }
    lastDockRect = '';
  } else {
    lastDockRect = '';
    stage.hidden = true;
    stage.classList.remove('docked', 'pip');
  }
  syncStatsLoop();
  const emptyBox = $('screen-slot-empty');
  if (emptyBox) emptyBox.hidden = hasStreams && !pipForced;
}

function renderTiles() {
  const stage = ensureStage();
  const grid = $('rtc-grid');
  if (!grid || !stage) return;
  const entries = activeStreamEntries();
  const keepKeys = new Set(entries.map(e => e.key));
  for (const k of Array.from(tileNodes.keys())) {
    if (!keepKeys.has(k)) removeTile(k);
  }
  if (!entries.length) {
    grid.className = 'rtc-grid count-0';
    grid.replaceChildren();
    renderEmptyLobby();
    syncStageMode();
    return;
  }
  if (layout === 'focus' && (!focusedId || !keepKeys.has(focusedId))) {
    focusedId = entries[0].key;
  }
  if (layout === 'focus' && entries.length > 1) {
    const main = entries.find(e => e.key === focusedId) || entries[0];
    const rest = entries.filter(e => e.key !== main.key);
    grid.className = 'rtc-grid mode-focus';
    const mainCard = buildOrUpdateTile(main);
    mainCard.classList.add('is-main');
    const strip = el('div', { class: 'rtc-strip' }, rest.map(e => {
      const c = buildOrUpdateTile(e);
      c.classList.remove('is-main');
      return c;
    }));
    grid.replaceChildren(mainCard, strip);
  } else {
    grid.className = `rtc-grid count-${Math.min(entries.length, 6)}`;
    grid.replaceChildren(...entries.map(e => {
      const c = buildOrUpdateTile(e);
      c.classList.remove('is-main');
      return c;
    }));
  }
  syncStageMode();
}

function renderEmptyLobby() {
  return renderEmptyLobbyView({
    activeLabel,
    activeRoom,
    startSharing,
    screegoBaseUrl,
    isPipForced: () => pipForced,
    clearPipForced: () => { pipForced = false; },
    hasAnyStream,
    syncStageMode,
    renderChrome,
    myDisplayName,
    peers,
  });
}
function renderQuickSfx() {
  return renderQuickSfxView({ getClipsFn, playClipFn, navGo });
}
function openCustomRoomModal() {
  return openCustomRoomModalView({ activeRoom, connectWs, makeRoomSlug, renderChrome });
}

function renderChrome() {
  const pillsBox = $('screen-pills');
  const liveBox = $('screen-live-banner');
  const barBox = $('screen-bar');
  if (!pillsBox || !liveBox || !barBox) return;

  const isPreset = roomPresets.some(p => p.room === activeRoom);
  pillsBox.replaceChildren(...[
    ...roomPresets.map(p => {
      const info = roomInfo(p.room);
      const selected = p.room === activeRoom;
      const countText = info?.sharerCount ? ` ${info.sharerCount}路` : (info?.viewers ? ` ${info.viewers}人` : '');
      return btn([
        info?.sharerCount ? el('i', { class: 'live-dot' }) : null,
        el('span', {}, `${p.emoji} ${p.label}${countText}`),
      ].filter(Boolean), () => {
        if (p.room !== activeRoom) connectWs(p.room);
      }, `room-pill${selected ? ' active' : ''}${info?.sharerCount ? ' live' : ''}`);
    }),
    !isPreset ? btn(`# ${activeLabel}`, () => {}, 'room-pill active') : null,
    btn('+ 自定义', openCustomRoomModal, 'room-pill ghost'),
  ].filter(Boolean));

  const liveSharers = serverRooms.filter(r => r.sharerCount > 0 && r.room !== activeRoom);
  if (liveSharers.length) {
    liveBox.hidden = false;
    liveBox.replaceChildren(...liveSharers.slice(0, 3).map(r =>
      el('div', { class: 'live-item' }, [
        el('div', { class: 'group' }, [
          el('i', { class: 'live-dot' }),
          el('b', {}, `${r.label} 正在共享 ${r.sharerCount} 路画面`),
          el('small', {}, r.sharers.map(s => s.name).join('、')),
        ]),
        btn('一键观战', () => connectWs(r.room), 'primary mini-btn'),
      ])));
  } else {
    liveBox.hidden = true;
    liveBox.replaceChildren();
  }

  const qualitySel = el('select', {
    class: 'rtc-select', 'aria-label': '共享画质',
    onchange: () => void switchQualityLive(qualitySel.value),
  }, Object.entries(QUALITY_PRESETS).map(([k, v]) => el('option', { value: k, selected: k === shareQuality }, v.label)));

  const audioCheck = el('input', {
    type: 'checkbox', checked: shareAudio,
    onchange: () => { shareAudio = audioCheck.checked; },
  });

  const shareBtn = localStream
    ? btn('停止共享', () => stopSharing(), 'danger mini-btn')
    : btn('发起屏幕共享', () => void startSharing(), 'primary mini-btn');

  const count = activeStreamEntries().length;
  barBox.replaceChildren(
    el('div', { class: 'tools rtc-bar-left' }, [
      shareBtn,
      qualitySel,
      el('label', { class: 'group switch-label' }, [audioCheck, '共享游戏/系统声音']),
      el('small', { class: 'rtc-conn-pill' }, joined ? `已入房 · ${peers.size + 1} 人${count ? ` · ${count} 路` : ''}` : '信令连接中…'),
    ]),
    el('div', { class: 'tools' }, [
      btn(layout === 'focus' ? '切回宫格' : '主讲聚焦', () => {
        layout = layout === 'focus' ? 'grid' : 'focus';
        renderChrome();
        renderTiles();
      }, 'mini-btn'),
      btn(showStats ? '隐藏统计' : '网络统计', () => {
        showStats = !showStats;
        for (const k of tileNodes.keys()) updateTileBadges(k);
        renderChrome();
      }, 'mini-btn'),
      btn('发到 TS', () => post('/api/hub/screen/announce', { room: activeRoom, label: activeLabel, notifyTs: true }), 'mini-btn'),
      hasAnyStream() ? btn(pipForced ? '还原大屏' : '悬浮小窗', () => {
        pipForced = !pipForced;
        renderChrome();
        syncStageMode();
      }, 'mini-btn') : null,
      btn('复制链接', () => copyFn(location.origin + '/', '点歌台共享入口'), 'mini-btn'),
      screegoBaseUrl ? btn('备用 Screego', () => window.open(`${screegoBaseUrl}?room=${encodeURIComponent(activeRoom)}`, '_blank', 'noopener,noreferrer'), 'mini-btn') : null,
    ].filter(Boolean)),
  );
  if (!hasAnyStream()) renderEmptyLobby();
}

export function showScreenPage() {
  currentPage = 'screen';
  const root = $('screen');
  if (mounted) {
    renderChrome();
    renderQuickSfx();
    renderTiles();
    if (!joined) connectWs(activeRoom);
    return;
  }
  mounted = true;
  ensureStage();

  const publicUiHint = state.publicUiUrl ? `（${state.publicUiUrl}）` : '';
  const httpNotice = !window.isSecureContext
    ? el('div', { class: 'screen-https-banner' }, [
        el('span', {}, '当前是内网 HTTP 入口：可直接多路观看共享；浏览器要求 HTTPS 才能发起本机屏幕/声音共享，请切到 HTTPS 域名入口开播${publicUiHint}。'),
      ])
    : null;

  slotEl = el('div', { class: 'screen-slot' }, [
    el('div', { id: 'screen-slot-empty', class: 'screen-slot-empty stack' }),
  ]);

  const shell = el('div', { class: 'screen-shell' }, [
    el('div', { id: 'screen-pills', class: 'room-pills' }),
    el('div', { id: 'screen-live-banner', class: 'live-banner', hidden: true }),
    el('div', { id: 'screen-bar', class: 'screen-bar' }),
    httpNotice,
    slotEl,
    el('div', { id: 'screen-sfx-dock', class: 'screen-sfx-dock' }),
  ].filter(Boolean));

  root.replaceChildren(shell);
  if (window.ResizeObserver) {
    resizeObs = new ResizeObserver(scheduleDockSync);
    resizeObs.observe(slotEl);
    resizeObs.observe($('content'));
  }
  $('content').addEventListener('scroll', scheduleDockSync, { passive: true });
  window.addEventListener('resize', scheduleDockSync, { passive: true });

  document.addEventListener('visibilitychange', () => {
    syncStatsLoop();
    if (!document.hidden && mounted && !joined && (currentPage === 'screen' || hasAnyStream())) {
      connectWs(activeRoom);
    }
  });
  const firstLive = serverRooms.find(r => r.sharerCount > 0);
  const startRoom = firstLive
    ? firstLive.room
    : (roomPresets.find(p => p.label === state.channelName)?.room || roomPresets[0].room);
  connectWs(startRoom);
  renderChrome();
  renderQuickSfx();
  renderTiles();
}

export function initScreen({ go, getClips, playClip, copyText }) {
  navGo = go;
  getClipsFn = getClips;
  playClipFn = playClip;
  copyFn = copyText;
  watch('screenSig', s => {
    if (Array.isArray(s.rtcRooms)) {
      serverRooms = s.rtcRooms;
      if (mounted) renderChrome();
    }
  });
  return {
    updateConfig(data) {
      if (data.screegoUrl) screegoBaseUrl = data.screegoUrl.replace(/\/+$/, '/');
      if (Array.isArray(data.screenPresets) && data.screenPresets.length) roomPresets = data.screenPresets;
      if (Array.isArray(data.rtcRooms)) serverRooms = data.rtcRooms;
      if (Array.isArray(data.iceServers) && data.iceServers.length) iceServers = data.iceServers;
      if (mounted) renderChrome();
    },
    refreshQuickSfx() {
      if (mounted) renderQuickSfx();
    },
    onPageChange(name) {
      currentPage = name;
      syncStageMode();
    },
  };
}