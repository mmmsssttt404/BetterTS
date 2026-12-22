import { $, el, req, fmtMs, coverSrc } from './api.js';
import { state, watch, elapsed, seek, currentKey } from './store.js';
import { tickLyrics } from './lyrics.js';
import { btn, icon, cover, hint, pressed, sourceName, toast, post, modal, closeModal } from './components.js';
import { applyCoverTheme } from './theme-color.js';

export const zap = delta => post('/api/radio/zap', { delta });
export const toggleAuto = () => post('/api/autoradio', { enabled: !state.autoRadio });
export function togglePlay() {
  if (state.current) post(state.paused ? '/api/resume' : '/api/pause');
  else if (state.queue.length) post('/api/jump', { index: 0 });
  else toast('请先点一首歌或选择电台');
}

function initTimeline() {
  const rail = $('scrub'), fill = $('fill'), label = $('position');
  let pointer = null, preview = 0, lastSecond = -1, lastPosition = -1;
  const duration = () => state.current?.durationMs || 0;
  const jump = pos => seek(pos).catch(error => toast(error.message));
  const cancel = () => {
    pointer = null;
    rail.classList.remove('dragging');
  };
  function move(event) {
    if (pointer !== event.pointerId) return;
    const rect = rail.getBoundingClientRect();
    preview = Math.round(duration() * Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)));
  }
  let rafId = 0, tickTimer = 0;
  function renderTick(pos) {
    if (pos !== lastPosition) {
      lastPosition = pos;
      if (!state.current?.isLive) {
        const ratio = duration() ? pos / duration() : 0;
        fill.style.transform = `scaleX(${ratio.toFixed(4)})`;
      }
      const sec = Math.floor(pos / 1000);
      if (sec !== lastSecond) {
        label.textContent = fmtMs(pos);
        rail.setAttribute('aria-valuenow', sec);
        lastSecond = sec;
      }
    }
    if (!$('lyrics').hidden) tickLyrics(pos);
  }
  function stopClock() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    if (tickTimer) { clearTimeout(tickTimer); tickTimer = 0; }
  }
  // Demand-driven clock: 0Hz when paused/idle/hidden, 1Hz on footer bar, rAF only while dragging or lyrics are open!
  function scheduleClock() {
    stopClock();
    const pos = pointer === null ? elapsed() : preview;
    renderTick(pos);
    if (document.hidden) return;
    const running = Boolean(state.current && !state.paused);
    const needSmooth = pointer !== null || (running && !$('lyrics').hidden);
    if (needSmooth) {
      const loop = () => {
        rafId = 0;
        if (document.hidden) return;
        const p = pointer === null ? elapsed() : preview;
        renderTick(p);
        if (pointer !== null || (state.current && !state.paused && !$('lyrics').hidden)) {
          rafId = requestAnimationFrame(loop);
        }
      };
      rafId = requestAnimationFrame(loop);
    } else if (running && !state.current.isLive) {
      const msInSec = pos % 1000;
      const wait = Math.max(200, Math.min(1000, Math.round((1000 - msInSec) / (state.speed || 1))));
      tickTimer = setTimeout(scheduleClock, wait);
    } else if (running && state.current.isLive) {
      tickTimer = setTimeout(scheduleClock, 1000);
    }
  }
  rail.onpointerdown = event => {
    if (pointer !== null || !duration() || state.current.isLive || event.button !== 0) return;
    pointer = event.pointerId;
    rail.setPointerCapture(pointer);
    rail.classList.add('dragging');
    move(event);
    scheduleClock();
  };
  rail.onpointermove = move;
  rail.onpointerup = event => {
    if (event.pointerId !== pointer) return;
    move(event);
    cancel();
    scheduleClock();
    jump(preview);
  };
  rail.onlostpointercapture = rail.onpointercancel = () => { cancel(); scheduleClock(); };
  rail.onkeydown = event => {
    if (!duration() || state.current.isLive) return;
    if (['ArrowLeft', 'ArrowRight'].includes(event.key)) {
      event.preventDefault();
      jump(elapsed() + (event.key === 'ArrowLeft' ? -5000 : 5000));
    }
  };
  watch('currentKey', () => { cancel(); scheduleClock(); });
  watch('controlsSig', scheduleClock);
  watch('metadata', ({ current: t }) => {
    rail.classList.toggle('streaming', !!t?.isLive);
    rail.setAttribute('aria-disabled', !!t?.isLive || !duration());
    rail.setAttribute('aria-valuemax', Math.floor(duration() / 1000));
    $('duration').textContent = t?.isLive ? 'LIVE' : duration() ? fmtMs(duration()) : '--:--';
    lastPosition = -1;
    scheduleClock();
  });
  document.addEventListener('visibilitychange', scheduleClock);
  // Wake rAF immediately whenever the full-screen lyrics sheet opens/closes.
  const lyricsEl = $('lyrics');
  if (lyricsEl && 'MutationObserver' in window) {
    new MutationObserver(scheduleClock).observe(lyricsEl, { attributes: true, attributeFilter: ['hidden'] });
  }
  scheduleClock();
}

function initVolume() {
  const slider = $('volume');
  let dragging = false, pending = false, timer, sequence = 0;
  function draw(value) {
    slider.value = value;
    $('vol').textContent = value;
  }
  function sync() {
    if (!dragging && !pending) draw(state.volume);
  }
  slider.onpointerdown = () => { dragging = true; };
  slider.onpointerup = slider.onpointercancel = slider.onlostpointercapture = () => {
    dragging = false;
    sync();
  };
  slider.oninput = () => {
    const value = Number(slider.value);
    draw(value);
    pending = true;
    const seq = ++sequence;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const result = await post('/api/volume', { value });
      if (sequence !== seq) return;
      pending = false;
      if (!dragging) draw(result?.data.volume ?? state.volume);
    }, 150);
  };
  watch('controlsSig', sync);
  const compact = matchMedia('(max-width: 1120px)');
  function place() { $(compact.matches ? 'mobile-volume' : 'volume-box').append($('volume-label')); }
  compact.addEventListener('change', place);
  place();
}

function formatSource(t) {
  if (!t) return '音质';
  const parts = [sourceName(t)];
  const quality = t.sourceQuality || (t.lossless ? 'FLAC 无损' : '');
  if (quality) parts.push(quality);
  const format = t.sourceFormat || t.ext || t.codec;
  if (format && !quality.toLowerCase().includes(format.toLowerCase())) parts.push(format.toUpperCase());
  const kbps = t.bitrateKbps || t.bitrate;
  if (kbps && !quality.includes(String(kbps))) parts.push(kbps + 'k');
  return parts.join(' · ');
}

async function alternatives() {
  const key = currentKey;
  const keep = el('input', { type: 'checkbox', checked: true });
  const list = el('div', {}, hint('正在查找其他版本…'));
  const body = modal('换音源', el('label', {}, [keep, ' 保留当前进度']), list);
  try {
    const { data } = await req('/api/sources/alternatives');
    list.replaceChildren(...data.items.map(track => btn([
      el('b', {}, track.name),
      el('small', {}, [track.artist, sourceName(track), track.qualityHint,
        track.durationMs ? fmtMs(track.durationMs) : '--:--'].filter(Boolean).join(' · ')),
    ], async () => {
      if (key !== currentKey || String(data.currentId) !== String(state.current?.id)) {
        closeModal(body);
        return toast('播放的歌曲已变化，请重新选择');
      }
      list.inert = true;
      if (await post('/api/sources/switch', { track, keepPosition: keep.checked })) closeModal(body);
      list.inert = false;
    }, 'choice')));
    if (!data.items.length) list.append(hint('暂未找到其他版本'));
  } catch (error) { list.replaceChildren(hint(error.message)); }
}

function qualityInfo(s) {
  $('effective').textContent = s.effectiveQuality?.label || '音质策略';
  $('reason').textContent = s.effectiveQuality?.reason || '';
  $('bandwidth').textContent = [s.channelCodec?.codecName, s.bandwidthKbps && `~${s.bandwidthKbps} kbps`].filter(Boolean).join(' · ');
  for (const item of $('levels').children) pressed(item, item.value === s.qualityPref);
}
let lastPlayingIcon = null;
let lastArtCover = null;
function renderControls(s) {
  const playing = Boolean(s.current && !s.paused);
  if (playing !== lastPlayingIcon) {
    lastPlayingIcon = playing;
    $('play').replaceChildren(icon(playing ? 'pause' : 'play'));
  }
  $('play').title = playing ? '暂停' : '播放';
  $('eq-bars')?.classList.toggle('playing', Boolean(playing));
  $('loop').title = { off: '顺序播放', one: '单曲循环', all: '列表循环' }[s.loopMode];
  $('loop').classList.toggle('one', s.loopMode === 'one');
  pressed($('loop'), s.loopMode !== 'off');
  pressed($('infinity'), s.autoRadio);
  $('speed').textContent = s.speed + '×';
  $('pitch').textContent = (s.pitchSemitones > 0 ? '+' : '') + s.pitchSemitones;
  pressed($('follow'), s.pitchFollowsSpeed);
  const isAdmin = s.role !== 'member';
  const loudMode = s.loudnessMode || (s.loudnessNorm ? 'r128' : 'off');
  for (const node of $('loudness-modes').children) {
    pressed(node, node.dataset.mode === loudMode);
    node.disabled = !isAdmin;
    node.title = isAdmin ? '' : '需要管理员口令';
  }
  const dspSel = $('dsp-preset');
  if (Array.isArray(s.dspPresets) && s.dspPresets.length && dspSel.options.length !== s.dspPresets.length) {
    dspSel.replaceChildren(...s.dspPresets.map(p => el('option', { value: p.id, title: p.desc || '' }, p.label)));
  }
  if (dspSel.options.length) dspSel.value = s.dspPreset || 'off';
  dspSel.disabled = !isAdmin;
  dspSel.title = isAdmin ? '切换实时音效预设' : '需要管理员口令';
  pressed($('duck-toggle'), Boolean(s.duckingEnabled));
  $('duck-toggle').textContent = s.duckingEnabled ? '开' : '关';
  $('duck-toggle').disabled = !isAdmin;
  $('duck-live').hidden = !s.duckingActive;
  const duckPct = Math.round((Number(s.duckLevel) || 0.35) * 100);
  $('duck-level').value = String(duckPct);
  $('duck-level').disabled = !isAdmin || !s.duckingEnabled;
  $('duck-level-out').textContent = duckPct + '%';
  $('idle-pause').value = String(Number(s.idlePauseMinutes) || 0);
  $('idle-pause').disabled = !isAdmin;
  $('fx-admin-hint').hidden = isAdmin;
  qualityInfo(s);
}

function buildOriginLink(track, posMs = 0) {
  if (!track || track.isLive) return null;
  const id = String(track.id ?? '');
  const sec = Math.max(0, Math.floor((Number(posMs) || 0) / 1000));
  if (/^bili:BV[0-9A-Za-z]{10}(?::\d+)?$/.test(id)) {
    const [, bvid, page] = id.split(':');
    const q = [];
    if (page && Number(page) > 1) q.push(`p=${encodeURIComponent(page)}`);
    if (sec >= 3) q.push(`t=${sec}`);
    return { url: `https://www.bilibili.com/video/${bvid}${q.length ? '?' + q.join('&') : ''}`, label: '↗ 原视频', title: '在 B站 打开原视频（自动跳到当前秒数）' };
  }
  if (/^yt:[A-Za-z0-9_-]{6,20}$/.test(id)) {
    const vid = id.slice(3);
    return { url: `https://www.youtube.com/watch?v=${encodeURIComponent(vid)}${sec >= 3 ? `&t=${sec}s` : ''}`, label: '↗ 原视频', title: '在 YouTube 打开原视频（自动跳到当前秒数）' };
  }
  if ((track.resolvedSource || track.source || 'netease') === 'netease' && /^\d+$/.test(id)) {
    return { url: `https://music.163.com/#/song?id=${encodeURIComponent(id)}`, label: '↗ 原曲', title: '在网易云音乐打开歌曲页' };
  }
  return null;
}

export function initPlayer() {
  initTimeline();
  initVolume();
  const openOrigin = () => {
    const info = buildOriginLink(state.current, elapsed());
    if (info) window.open(info.url, '_blank', 'noopener,noreferrer');
  };
  watch('metadata', ({ current: t, notice }) => {
    const src = coverSrc(t) || '';
    if (src !== lastArtCover) {
      lastArtCover = src;
      $('art').replaceChildren(cover(t));
    }
    applyCoverTheme(src);
    $('title').textContent = t?.name || notice || '暂无播放';
    $('artist').textContent = t ? [t.liveTitle || t.freq || t.artist, t.requestedBy && '@' + t.requestedBy].filter(Boolean).join(' · ') : '选一首歌开始播放';
    $('quality').textContent = formatSource(t);
    $('resolved').textContent = t ? '当前音源 · ' + formatSource(t) : '音质设置';
    $('quality').title = formatSource(t) + ' · 设置音质';
    $('switch').hidden = !t || t.isLive;
    const orig = buildOriginLink(t);
    for (const id of ['origin', 'lyrics-origin']) {
      const btnNode = $(id);
      if (!btnNode) continue;
      btnNode.hidden = !orig;
      if (orig) {
        btnNode.textContent = orig.label;
        btnNode.title = orig.title;
      }
    }
    $('like').disabled = !t;
  });
  $('origin').onclick = openOrigin;
  $('lyrics-origin').onclick = openOrigin;
  watch('controlsSig', renderControls);
  watch('channelSig', qualityInfo);
  $('switch').onclick = alternatives;
  const levels = { auto: '智能选择', lossless: '无损 FLAC', exhigh: '极高 320k', standard: '标准 192k' };
  for (const [value, name] of Object.entries(levels)) {
    const item = btn(name, () => post('/api/quality', { value }));
    item.value = value;
    $('levels').append(item);
  }
  for (const id of ['quality', 'fx']) {
    const panel = $(id + '-panel');
    $(id).onclick = () => { panel.hidden = !panel.hidden; };
    document.addEventListener('click', e => {
      if (!panel.contains(e.target) && !$(id).contains(e.target)) panel.hidden = true;
    });
  }
  $('like').onclick = () => post(state.current?.isLive ? '/api/radio/fav' : '/api/favorites/add');
  $('play').onclick = togglePlay;
  $('previous').onclick = () => state.current?.isLive ? zap(-1) : post('/api/prev');
  $('next').onclick = () => state.current?.isLive ? zap(1) : post('/api/skip');
  $('infinity').onclick = toggleAuto;
  $('loop').onclick = () => post('/api/loop', { mode: { off: 'one', one: 'all', all: 'off' }[state.loopMode] });
  const speed = delta => post('/api/speed', { value: Math.max(0.01, Math.min(16, +(state.speed + delta).toFixed(2))) });
  const pitch = delta => post('/api/pitch', { value: Math.max(-12, Math.min(12, state.pitchSemitones + delta)) });
  $('slower').onclick = () => speed(-0.1);
  $('faster').onclick = () => speed(0.1);
  $('reset-speed').onclick = () => post('/api/speed', { value: 1 });
  $('lower').onclick = () => pitch(-1);
  $('higher').onclick = () => pitch(1);
  $('follow').onclick = () => post('/api/pitch', state.pitchFollowsSpeed ? { value: state.pitchSemitones } : { followSpeed: true });
  for (const node of $('loudness-modes').children) {
    node.onclick = () => post('/api/loudness', { mode: node.dataset.mode });
  }
  $('dsp-preset').onchange = e => post('/api/dsp', { preset: e.target.value });
  $('duck-toggle').onclick = () => post('/api/ducking', { enabled: !state.duckingEnabled });
  let duckTimer;
  $('duck-level').oninput = e => {
    const pct = Number(e.target.value) || 35;
    $('duck-level-out').textContent = pct + '%';
    clearTimeout(duckTimer);
    duckTimer = setTimeout(() => post('/api/ducking', { level: +(pct / 100).toFixed(2) }), 180);
  };
  $('idle-pause').onchange = e => post('/api/idle-pause', { minutes: Number(e.target.value) || 0 });
}
