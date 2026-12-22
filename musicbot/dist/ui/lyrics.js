import { $, el, req, storage, fmtMs, coverSrc } from './api.js';
import { currentKey, state, liveStart, seek, watch } from './store.js';
import { btn, cover, hint, modal, closeModal, post, pressed, toast } from './components.js';

function parseLrc(raw = '') {
  const out = [];
  const offset = Number(raw.match(/\[offset:([+-]?\d+)\]/i)?.[1] || 0);
  const stamp = /\[(\d+):(\d+(?:[.:]\d+)?)\]/g;
  for (const row of raw.split(/\r?\n/)) {
    const text = row.replace(stamp, '').trim();
    if (!text) continue;
    for (const [, m, s] of row.matchAll(stamp)) {
      out.push({ start: Math.round((+m * 60 + Number(s.replace(':', '.'))) * 1000) - offset, text });
    }
  }
  return out.sort((a, b) => a.start - b.start);
}

function parseYrc(raw = '') {
  const out = [];
  for (const row of raw.split(/\r?\n/)) {
    const header = row.match(/^\s*\[(\d+),(\d+)\]/);
    if (!header) continue;
    const words = [];
    for (const [, start, duration, text] of row.matchAll(/\((\d+),(\d+),-?\d+\)(.*?)(?=\(\d+,\d+,-?\d+\)|$)/g)) {
      if (text) words.push({ start: +start, duration: +duration || 1, text });
    }
    if (words.length) out.push({ start: +header[1], words });
  }
  return out.sort((a, b) => a.start - b.start);
}

// Translations often follow the LRC timestamps even when karaoke starts
// a fraction earlier. Pair by nearest time, avoiding duplicate matches.
function align(lines, aux, field) {
  if (!lines.length) return;
  let i = 0;
  for (const line of aux) {
    while (i + 1 < lines.length && lines[i + 1].start <= line.start) i++;
    const dist = j => Math.abs(lines[j].start - line.start);
    const j = lines[i + 1] && dist(i + 1) < dist(i) ? i + 1 : i;
    if (lines[j] && dist(j) <= 1200 && !lines[j][field]) lines[j][field] = line.text;
  }
}
export function parseLyrics(data) {
  let lines = parseYrc(data.yrc || '');
  if (!lines.length) lines = parseLrc(data.lrc || '');
  align(lines, parseLrc(data.tlyric || ''), 'translation');
  align(lines, parseLrc(data.romalrc || ''), 'romaji');
  // Some providers supply untimed companion lines in the original order.
  for (const [field, raw] of [['translation', data.tlyric], ['romaji', data.romalrc]]) {
    if (!raw || lines.some(line => line[field])) continue;
    const parts = raw.split(/\r?\n/).map(text => text.trim()).filter(Boolean);
    if (parts.length === lines.length && !/\[\d+:/.test(raw)) {
      lines.forEach((line, i) => { line[field] = parts[i]; });
    }
  }
  return lines;
}

let lines = [], active = -1, offset = 0, manualUntil = 0, recenter = false;
let request;
const offsetKey = () => 'ts_music_offset:' + state.current.id;
let prefersStill;

function center() {
  const line = lines[active]?.node;
  if (!line || $('lyrics').hidden) return;
  const box = $('lines');
  box.scrollTo({
    top: line.offsetTop - (box.clientHeight - line.offsetHeight) * 0.46,
    behavior: prefersStill.matches ? 'instant' : 'smooth',
  });
}

function sweep(line, time) {
  if (!line?.words) return;
  for (const word of line.words) {
    const progress = Math.round(1000 * Math.max(0, Math.min(1, (time - word.start) / word.duration)));
    if (progress === word.last) continue;
    word.last = progress;
    word.node.style.setProperty('--p', progress / 10 + '%');
  }
}

export function tickLyrics(position) {
  if ($('lyrics').hidden || !lines.length) return;
  const time = position - liveStart + offset;
  let lo = 0, hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].start <= time) lo = mid + 1;
    else hi = mid;
  }
  const index = lo - 1;
  if (index !== active) {
    for (const i of [active - 1, active, active + 1]) lines[i]?.node.classList.remove('near', 'active');
    active = index;
    lines[index]?.node.classList.add('active');
    lines[index - 1]?.node.classList.add('near');
    lines[index + 1]?.node.classList.add('near');
    recenter = true;
  }
  if (recenter && performance.now() > manualUntil) {
    recenter = false;
    center();
  }
  sweep(lines[index], time);
}

function lineNode(line) {
  const live = state.current.isLive;
  const node = line.node = el(live ? 'div' : 'button', { class: 'line' });
  if (!live) node.onclick = () => {
    manualUntil = 0;
    recenter = true;
    seek(line.start - offset).catch(error => toast(error.message));
  };
  if (line.words) {
    for (const word of line.words) {
      word.node = el('span', { class: 'word' }, word.text);
      node.append(word.node);
    }
  } else node.append(line.text);
  for (const key of ['translation', 'romaji']) {
    if (line[key]) node.append(el('small', { class: key }, line[key]));
  }
  return node;
}

function show(data, fallback) {
  lines = parseLyrics(data);
  active = -1;
  manualUntil = 0;
  $('provenance').textContent = data.source || '';
  $('translate').hidden = !lines.some(l => l.translation);
  $('romaji').hidden = !(data.hasRomaji || lines.some(l => l.romaji));
  $('timing').hidden = !lines.length;
  const box = $('lines');
  box.scrollTop = 0;
  if (lines.length) box.replaceChildren(...lines.map(lineNode));
  else {
    const text = data.plain || data.lrc || fallback || state.current?.liveTitle ||
      (state.current?.isLive ? '正在收听 ' + state.current.name : '暂无歌词，试试换歌词');
    box.replaceChildren(el('div', { class: 'plain' }, text));
  }
}

function adjust(delta) {
  offset = delta ? offset + delta : 0;
  storage.set(offsetKey(), offset);
  drawOffset();
}
function drawOffset() {
  $('offset').textContent = (offset > 0 ? '+' : '') + (offset / 1000).toFixed(1) + 's';
}

async function load({ current: track }) {
  request?.abort();
  $('choose-lyrics').disabled = !track;
  offset = track ? Number(storage.get(offsetKey())) || 0 : 0;
  drawOffset();
  show({}, track ? '正在匹配歌词…' : '暂无播放');
  if (!track) return;
  const session = request = new AbortController();
  const params = new URLSearchParams({ id: track.id });
  if (track.isLive) params.set('liveTitle', track.liveTitle || '');
  try {
    const { data } = await req('/api/lyrics?' + params, undefined, session.signal);
    if (!session.signal.aborted) show(data);
  } catch (error) {
    if (!session.signal.aborted) show({}, error.message);
  }
}

function choose() {
  const track = state.current;
  const input = el('input', { value: track.liveTitle || [track.name, track.artist].join(' ').trim(), required: true });
  const form = el('form', { class: 'tools' }, [input, el('button', { class: 'primary' }, '搜索')]);
  const list = el('div');
  const body = modal('换歌词', form, list);
  const key = currentKey;
  let version = 0;
  form.onsubmit = async event => {
    event.preventDefault();
    const id = ++version;
    list.replaceChildren(hint('正在搜索…'));
    try {
      const { data } = await req('/api/lyrics/search?q=' + encodeURIComponent(input.value.trim()));
      if (id !== version) return;
      list.replaceChildren(...data.items.map(item => btn([
        el('b', {}, item.title), el('small', {}, [item.artist, item.album, item.durationMs && fmtMs(item.durationMs), item.tag].filter(Boolean).join(' · ')),
      ], async () => {
        if (key !== currentKey) return toast('播放曲目已变化，请重新打开换歌词');
        list.inert = true;
        const result = await post('/api/lyrics/select', { track, provider: item.provider, id: item.id });
        list.inert = false;
        if (!result || key !== currentKey || id !== version) return;
        request?.abort();
        show(result.data);
        closeModal(body);
      }, 'choice')));
      if (!data.items.length) list.append(hint('没有匹配项，试试简化关键词'));
    } catch (error) { if (id === version) list.replaceChildren(hint(error.message)); }
  };
  form.requestSubmit();
}

export function toggleLyrics(open = $('lyrics').hidden) {
  $('lyrics').hidden = !open;
  $('content').inert = $('sidebar').inert = document.querySelector('header').inert = open;
  pressed($('expand'), open);
  if (open) {
    manualUntil = 0;
    recenter = true;
  }
}

export function initLyrics() {
  prefersStill = matchMedia('(prefers-reduced-motion: reduce)');
  function playback(s) {
    $('play-state').textContent = !s.current ? '' : s.paused ? '已暂停' : s.current.isLive ? 'FM · LIVE' :
      s.prefetchReady ? '播放中 · 已预取下一首' : '播放中';
    $('vinyl').classList.toggle('running', !!s.current && !s.paused);
  }
  watch('currentKey', load);
  watch('currentKey', playback);
  watch('metadata', ({ current: t }) => {
    $('song').textContent = t?.liveTitle || t?.name || '暂无播放';
    $('credits').textContent = t ? [t.isLive ? t.name : t.artist, t.freq || t.album,
      t.requestedBy && '@' + t.requestedBy].filter(Boolean).join(' · ') : '';
    $('vinyl').replaceChildren(cover(t));
    const src = coverSrc(t);
    $('ambient').style.backgroundImage = src ? `url("${src}")` : '';
  });
  watch('controlsSig', playback);
  $('vinyl').onclick = () => $('vinyl').classList.toggle('disc');
  $('earlier').onclick = () => adjust(-500);
  $('later').onclick = () => adjust(500);
  $('offset').onclick = () => adjust(0);
  $('choose-lyrics').onclick = choose;
  $('translate').textContent = '译';
  for (const id of ['translate', 'romaji']) {
    function set(enabled) {
      pressed($(id), enabled);
      $('lines').classList.toggle('hide-' + id, !enabled);
      recenter = true;
    }
    set(id === 'translate');
    $(id).onclick = () => set($(id).getAttribute('aria-pressed') !== 'true');
  }
  for (const id of ['expand', 'art', 'title', 'collapse', 'show-lyrics']) $(id).onclick = () => toggleLyrics();
  for (const type of ['wheel', 'touchmove', 'keydown']) {
    $('lines').addEventListener(type, () => {
      manualUntil = performance.now() + 4000;
      recenter = true;
    }, { passive: true });
  }
  window.addEventListener('resize', () => { recenter = true; });
}
