import { $, el, fmtMs, ago } from './api.js';
import { action, btn, cover, hint, post, sourceName } from './components.js';

export function play(track, mode = 'now') {
  return track.isLive ? post('/api/radio/play', { station: track }) : post('/api/play', { track, mode });
}

export function actions(track, favorite = true) {
  const items = [action('play', '立即播放', () => play(track))];
  if (!track.isLive) items.push(
    action('insert', '插队到下一首', () => play(track, 'next')),
    action('plus', '加入队尾', () => play(track, 'queue')),
  );
  if (favorite) items.push(action('heart', '收藏', () =>
    track.isLive ? post('/api/radio/fav', { station: track }) : post('/api/favorites/add', { track })));
  return items;
}

function requester(name = '匿名') {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)) | 0;
  const badge = el('span', { class: 'requester', title: name }, name);
  badge.style.setProperty('--hue', Math.abs(hash) % 360);
  return badge;
}

let dragged;
function sortable(row, index) {
  row.draggable = true;
  row.ondragstart = event => {
    dragged = row;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', index);
    row.classList.add('moving');
  };
  row.ondragend = () => {
    dragged = null;
    row.classList.remove('moving');
    $('queued').querySelector('.target')?.classList.remove('target');
  };
  row.ondragover = event => {
    if (!dragged?.isConnected || dragged === row) return;
    event.preventDefault();
    row.classList.add('target');
  };
  row.ondragleave = event => {
    if (!row.contains(event.relatedTarget)) row.classList.remove('target');
  };
  row.ondrop = event => {
    event.preventDefault();
    row.classList.remove('target');
    if (dragged?.isConnected && dragged !== row) {
      post('/api/queue/reorder', { from: Number(event.dataTransfer.getData('text/plain')), to: index });
    }
  };
}

export function table(type = '') {
  const headings = ['#', type === 'playlist' ? '歌单名' : '曲目 / 歌手',
    ({ queue: '点歌人', history: '播放时间', playlist: '创建者' })[type] || '专辑',
    type === 'playlist' ? '曲数' : '时长', '操作'];
  const body = el('tbody');
  const node = el('table', { class: type }, [
    el('thead', {}, el('tr', {}, headings.map(text => el('th', {}, text)))), body,
  ]);
  return { node, body };
}

export function trackRow(track, index, type = '', extra) {
  const queued = type === 'queue';
  const playlist = type === 'playlist';
  const replay = () => queued ? post('/api/jump', { index }) : play(track);
  const row = el('tr');
  if (!playlist) row.ondblclick = e => { if (!e.target.closest('button')) replay(); };
  const name = el('b', { title: track.name }, track.name);
  const badges = [sourceName(track), track.lossless && 'SQ', track.noCopyright ? '无版权' : track.isVip && 'VIP'];
  const artist = playlist ? track.creator : track.freq || track.artist;
  const info = el('div', { class: 'info' }, [
    name, el('small', { title: artist }, [el('em', {}, badges.filter(Boolean).join(' · ')), artist || '未知']),
  ]);
  const cell = el('div', { class: 'group song-cell' }, [!queued && !playlist && cover(track), info]);
  let detail = playlist ? track.creator : track.album;
  let buttons;
  if (queued) {
    sortable(row, index);
    detail = requester(track.requestedBy || '匿名');
    buttons = [action('play', '立即跳播', replay), action('up', '置顶', () => post('/api/move', { index })),
      action('close', '移除', () => post('/api/remove', { index, id: track.id }))];
  } else if (playlist) {
    buttons = [btn('导入', () => extra(false), 'primary'), btn('乱序', () => extra(true))];
  } else {
    if (type === 'history') detail = el('time', { 'data-ts': track.playedAt }, ago(track.playedAt));
    buttons = actions(track, !extra);
    if (extra) buttons.push(action('close', '从歌单移除', () => extra(index)));
  }
  const length = playlist ? (track.trackCount || '?') + ' 首' : track.isLive ? 'LIVE' : track.durationMs ? fmtMs(track.durationMs) : '--:--';
  const cells = [String(index + 1).padStart(2, '0'), cell, detail || '—', length, el('div', { class: 'group' }, buttons)];
  row.append(...cells.map(value => el('td', {}, value)));
  return row;
}

export function renderTable(container, tracks, type = '', filter = '', remove) {
  const { node, body } = table(type);
  const query = filter.trim().toLowerCase();
  tracks.forEach((track, i) => {
    if (query && ![track.name, track.artist, track.album, track.requestedBy, track.freq].join(' ').toLowerCase().includes(query)) return;
    body.append(trackRow(track, i, type, remove));
  });
  container.replaceChildren(body.childElementCount ? node : hint(query ? '没有匹配项' : '暂无曲目'));
}
