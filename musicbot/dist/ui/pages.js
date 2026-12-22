import { $, el, req, ago, coverSrc } from './api.js';
import { state, watch } from './store.js';
import { btn, action, cover, hint, modal, closeModal, post, pressed, textForm, toast } from './components.js';
import { toggleAuto, togglePlay } from './player-bar.js';
import { toggleLyrics } from './lyrics.js';
import { initRadio } from './radio.js';
import { initSearch } from './search.js';
import { actions, play, renderTable } from './tracks.js';

let page = 'home', favorite, radio, hubMod = null, hubPromise = null, hubCtrl = null, adminCtrl = null, adminPromise = null, detailVersion = 0;

function ensureAdmin() {
  if (adminCtrl) return Promise.resolve({ showAdminPage: () => adminCtrl.show() });
  if (!adminPromise) {
    adminPromise = import('./admin.js').then(mod => {
      adminCtrl = mod.initAdmin(go, () => {
        if (hubCtrl?.reload) hubCtrl.reload();
      });
      return { showAdminPage: () => adminCtrl.show() };
    }).catch(err => {
      adminPromise = null;
      toast('加载管理后台失败：' + (err?.message || err));
      throw err;
    });
  }
  return adminPromise;
}

function ensureHub() {
  if (hubMod) return Promise.resolve(hubMod);
  if (!hubPromise) {
    hubPromise = import('./hub.js').then(mod => {
      hubMod = mod;
      hubCtrl = mod.initHub(go);
      return mod;
    }).catch(err => {
      hubPromise = null;
      toast('加载模块失败：' + (err?.message || err));
      throw err;
    });
  }
  return hubPromise;
}

export function dispatchSfxHotkey(event) {
  if (!hubMod) return false;
  return hubMod.handleSfxHotkey(event);
}
const positions = new Map();
const tools = (...items) => el('div', { class: 'tools' }, items);
const heading = (...items) => el('div', { class: 'between' }, items);

function highlight() {
  for (const item of document.querySelectorAll('nav button[data-page]')) {
    item.classList.toggle('active', item.dataset.page === page && (!item.dataset.list || item.dataset.list === favorite));
  }
}
export function drawer(open) {
  $('shade').hidden = !open;
  $('sidebar').classList.toggle('open', open);
  $('menu').setAttribute('aria-expanded', open);
}
function go(name) {
  drawer(false);
  if (!$('lyrics').hidden) toggleLyrics(false);
  if (page === name && !name.endsWith('-detail') && name !== 'discover-pl') return;
  positions.set(page, $('content').scrollTop);
  $(page).hidden = true;
  page = name;
  $(page).hidden = false;
  highlight();
  if (page === 'queue' && queueDirty) queueTable();
  if (page === 'history' && historyDirty) historyTable();
  if (page === 'home' || page === 'radio') radio.sync();
  if (page === 'sfx' || page === 'tts' || page === 'screen' || page === 'stats') {
    const targetPage = page;
    void ensureHub().then(mod => {
      if (page === targetPage) mod.showHubPage(targetPage);
    }).catch(() => {});
  }
  if (page === 'admin') {
    void ensureAdmin().then(mod => {
      if (page === 'admin') mod.showAdminPage();
    }).catch(() => {});
  }
  hubCtrl?.onPageChange(page);
  $('content').scrollTop = positions.get(page) || 0;
}

async function importList(params, body) {
  toast('正在导入歌单…');
  if (await post('/api/playlist/import', { shuffle: false, ...params })) {
    if (body) closeModal(body);
    go('queue');
  }
}
function openImport() {
  drawer(false);
  const input = el('input', { placeholder: '歌单链接或 ID', required: true });
  const source = el('select', { 'aria-label': '歌单来源' },
    Object.entries({ wy: '网易云 / YouTube', kw: '酷我', tx: 'QQ 音乐', mg: '咪咕', kg: '酷狗' })
      .map(([value, label]) => el('option', { value }, label)));
  const form = el('form', { class: 'stack' }, [source, input, tools(
    el('button', { class: 'primary' }, '顺序导入'), el('button', { value: 'shuffle' }, '乱序导入'))]);
  const body = modal('导入在线歌单', form, el('p', {}, '也可以在搜歌页选择「找歌单」，按关键词搜索并导入。'));
  input.focus();
  form.onsubmit = async event => {
    event.preventDefault();
    form.inert = true;
    await importList({ input: input.value.trim(), source: source.value, shuffle: event.submitter?.value === 'shuffle' }, body);
    form.inert = false;
  };
}
function savePlaylist(pl) {
  textForm('存为频道歌单', pl?.name.slice(0, 32) || '频道歌单', '保存', name => {
    if (state.favorites.some(f => f.name === name) && !confirm(`覆盖已有歌单「${name}」？`)) return;
    return post('/api/favorites/save', { name, tracks: pl?.tracks });
  });
}

function playlistCard(pl, hero = false) {
  const open = () => detail(pl.id, false);
  const fab = action('play', '播放全部', () => importList({ id: pl.id, source: 'wy' }));
  const main = btn([
    cover(pl), el('div', { class: 'card-text' }, [
      hero && el('small', {}, [pl.badge, pl.updateFrequency].filter(Boolean).join(' · ')),
      el('b', {}, pl.name), el('p', {}, pl.description || pl.tag),
      el('small', { class: 'plays' }, '▶ ' + pl.playCount),
    ]),
  ], open, 'card-main', pl.name);
  return el('article', { class: hero ? 'chart' : 'record' }, [main, fab]);
}
function shelf({ title, subtitle, items }) {
  const row = el('div', { class: 'shelf' }, items.map(item => playlistCard(item)));
  const scroll = dir => row.scrollBy({ left: dir * row.clientWidth * 0.85, behavior: 'smooth' });
  return el('section', {}, [
    heading(el('h2', {}, [title, el('small', {}, subtitle)]), el('div', { class: 'group' }, [
      btn('‹', () => scroll(-1), 'icon', '向左滚动'), btn('›', () => scroll(1), 'icon', '向右滚动'),
    ])), row,
  ]);
}
function songs(tracks) {
  return el('div', { class: 'songs' }, tracks.map(t => el('article', {}, [
    btn([cover(t), el('span', { class: 'info' }, [
      el('b', {}, t.name), el('small', {}, t.artist), t.reason && el('em', { title: t.reason }, t.reason),
    ])], () => play(t), 'group', t.name),
    el('div', { class: 'group' }, actions(t, false)),
  ])));
}
async function discover(refresh = false) {
  const root = $('discovery');
  const previous = root.querySelector('button');
  if (previous) previous.disabled = true;
  try {
    const { data } = await req('/api/discover' + (refresh ? '?refresh=1' : ''));
    const taste = data.forYou || {};
    const top = el('section', { class: 'taste' }, [
      heading(el('h1', {}, ['猜你喜欢', el('small', {}, '频道口味推荐')]), btn('↻ 换一批', () => discover(true), 'refresh')),
      tools(el('p', {}, taste.subtitle || '听过和收藏的歌曲会帮助生成推荐'), ...(taste.basedOn || []).map(x => el('em', {}, x))),
      songs(taste.tracks || []),
    ]);
    root.replaceChildren(top);
    if (taste.playlists?.length) root.append(shelf({ title: '合你口味的歌单', items: taste.playlists }));
    if (data.hero?.length) root.append(el('section', {}, [
      el('h2', {}, '热门榜单'), el('div', { class: 'charts' }, data.hero.map(pl => playlistCard(pl, true))),
    ]));
    for (const row of data.shelves || []) if (row.items?.length) root.append(shelf(row));
    if (data.hotTracks?.length) root.append(el('section', {}, [el('h2', {}, '今日热歌速递'), songs(data.hotTracks)]));
  } catch (error) {
    if (previous) { previous.disabled = false; toast(error.message); }
    else root.replaceChildren(hint(error.message), btn('重试', () => discover(true)));
  }
}

async function detail(id, saved, updating = false) {
  const version = ++detailVersion;
  const target = saved ? 'fav-detail' : 'discover-pl';
  const root = saved ? $('fav-detail') : $('editorial');
  if (!updating) {
    if (saved) favorite = id;
    go(target);
    root.replaceChildren(hint('正在加载歌单…'));
    $('content').scrollTop = 0;
  }
  try {
    const path = saved ? '/api/favorites/detail?name=' : '/api/discover/playlist?id=';
    const { data: pl } = await req(path + encodeURIComponent(id));
    if (version !== detailVersion) return;
    const name = pl.name;
    const load = async shuffle => {
      if (!saved) return importList({ id: pl.id, source: 'wy', shuffle });
      if (await post('/api/favorites/play', { name, shuffle })) go('queue');
    };
    const remove = async index => {
      if (await post('/api/favorites/remove-track', { name, index }) && version === detailVersion) detail(name, true, true);
    };
    const erase = async () => {
      if (confirm(`删除歌单「${name}」？`) && await post('/api/favorites/delete', { name })) go('queue');
    };
    const meta = [pl.creator, pl.tracks.length + ' 首', pl.playCount && '播放 ' + pl.playCount, ...(pl.tags || [])];
    const head = el('div', { class: 'detail' }, [
      !saved && cover(pl), el('div', {}, [
        el('h1', {}, name), el('small', {}, meta.filter(Boolean).join(' · ')),
        pl.description && el('p', {}, pl.description),
        tools(btn('▶ 播放全部', () => load(false), 'primary'), btn('乱序播放', () => load(true)),
          saved ? btn('删除歌单', erase) : btn('存为频道歌单', () => savePlaylist(pl))),
      ]),
    ]);
    const table = el('div');
    renderTable(table, pl.tracks, '', '', saved ? remove : undefined);
    root.replaceChildren(head, table);
  } catch (error) { if (version === detailVersion) root.replaceChildren(hint(error.message)); }
}

function sidebar({ favorites }) {
  const items = favorites.map(({ name, count }) => {
    const item = btn([el('span', {}, '♫'), el('b', {}, name), el('small', {}, count)], () => detail(name, true), '', name);
    item.dataset.page = 'fav-detail';
    item.dataset.list = name;
    return item;
  });
  $('favorites').replaceChildren(...(items.length ? items : [el('small', {}, '点击 ♡ 收藏歌曲')]));
  highlight();
}

let queueDirty = true, historyDirty = true;
let historyVersion = 0, history = [];
function drawHistory() {
  renderTable($('played'), history, 'history', $('history-filter').value);
}
function historyTable() {
  const version = ++historyVersion;
  const { recentHistory, historyCount } = state;
  historyDirty = false;
  if (historyCount > recentHistory.length) {
    // Keep the full table in place while fetching beyond the SSE window.
    if (!history.length) {
      history = recentHistory;
      drawHistory();
    }
    req('/api/history').then(({ data }) => {
      if (version !== historyVersion) return;
      history = data.items;
      drawHistory();
    }).catch(error => {
      if (version !== historyVersion) return;
      historyDirty = true;
      history = recentHistory;
      drawHistory();
      toast(error.message);
    });
  } else {
    history = recentHistory;
    drawHistory();
  }
}
function queueTable() {
  queueDirty = false;
  renderTable($('queued'), state.queue, 'queue', $('queue-filter').value);
}
function queueStatus(s) {
  $('queue-status').textContent = s.queue.length + ' 首' + (s.prefetchReady ? ' · 已预取下一首' : '');
}
let heroEls = null;
let heroCoverSrc = '';
let heroModeKey = '';

function ensureHomeHero() {
  const root = $('home-hero');
  if (!root || heroEls) return heroEls;
  const coverBox = el('div', { class: 'hero-cover-wrap' }, cover(null, 'cover hero-cover'));
  const pill = el('span', { class: 'hero-pill' }, '频道待命');
  const reqNode = el('small', { class: 'hero-req', hidden: true });
  const titleNode = el('h2', { class: 'hero-title' }, '今晚想听点什么？');
  const subNode = el('p', { class: 'hero-sub' }, '搜歌、调频 FM 或从下方每日精选中挑一首直接开播。');
  const primaryBtn = btn('去搜歌', () => {}, 'primary');
  const secondBtn = btn('听调频 FM', () => {});
  const thirdBtn = btn('同步歌词', () => toggleLyrics(true));
  thirdBtn.hidden = true;
  const actionsBox = el('div', { class: 'tools hero-actions' }, [primaryBtn, secondBtn, thirdBtn]);
  const nowCard = el('div', { class: 'hero-now' }, [
    coverBox,
    el('div', { class: 'hero-meta' }, [
      el('div', { class: 'group' }, [pill, reqNode]),
      titleNode,
      subNode,
      actionsBox,
    ]),
  ]);

  const screenDesc = el('small', {}, 'IPv6 / Tailscale 原生多路同看');
  const screenBadge = el('em', { class: 'bento-live', hidden: true }, 'LIVE');
  const tile = (emoji, title, descNode, onclick, badgeNode = null) =>
    btn([
      el('span', { class: 'bento-ico' }, emoji),
      el('span', { class: 'bento-txt' }, [
        el('span', { class: 'group' }, [el('b', {}, title), badgeNode]),
        descNode,
      ]),
    ], onclick, 'bento-tile');

  const hubCard = el('div', { class: 'hero-hub' }, [
    tile('🎭', '音效台', el('small', {}, '双轨混音 · 快捷键触发'), () => go('sfx')),
    tile('📺', '屏幕共享', screenDesc, () => go('screen'), screenBadge),
    tile('🎙', '语音朗读', el('small', {}, '多音色网页语音播报'), () => go('tts')),
    tile('📊', '频道周报', el('small', {}, '在线时长 · 听歌 · 活跃榜'), () => go('stats')),
  ]);

  root.replaceChildren(el('div', { class: 'home-bento' }, [nowCard, hubCard]));
  heroEls = { coverBox, pill, reqNode, titleNode, subNode, primaryBtn, secondBtn, thirdBtn, screenDesc, screenBadge };
  return heroEls;
}

function renderHomeHero() {
  const h = ensureHomeHero();
  if (!h) return;
  const t = state.current;
  const playing = Boolean(t && !state.paused);
  const liveRooms = (state.rtcRooms || []).filter(r => r.sharerCount > 0);
  const sharers = liveRooms.reduce((sum, r) => sum + (r.sharerCount || 0), 0);

  // Only replace the cover <img> when the actual image URL changes (prevents decode flash!)
  const nextCover = coverSrc(t) || '';
  if (nextCover !== heroCoverSrc) {
    heroCoverSrc = nextCover;
    h.coverBox.replaceChildren(cover(t, 'cover hero-cover'));
  }

  h.pill.className = `hero-pill${playing ? ' live' : ''}`;
  h.pill.textContent = playing ? '正在播放' : t ? '已暂停' : '频道待命';
  h.reqNode.hidden = !t?.requestedBy;
  h.reqNode.textContent = t?.requestedBy ? `@${t.requestedBy}` : '';
  h.titleNode.textContent = t?.name || '今晚想听点什么？';
  h.subNode.textContent = t ? (t.liveTitle || t.artist || t.freq || 'TeamSpeak 立体声点歌') : '搜歌、调频 FM 或从下方每日精选中挑一首直接开播。';

  if (t) {
    h.primaryBtn.textContent = playing ? '暂停' : '继续播放';
    h.primaryBtn.onclick = togglePlay;
    h.secondBtn.textContent = '下一首';
    h.secondBtn.onclick = () => post(t.isLive ? '/api/radio/zap' : '/api/skip', t.isLive ? { delta: 1 } : {});
    h.thirdBtn.hidden = false;
  } else {
    h.primaryBtn.textContent = '去搜歌';
    h.primaryBtn.onclick = () => go('search');
    h.secondBtn.textContent = '听调频 FM';
    h.secondBtn.onclick = () => go('radio');
    h.thirdBtn.hidden = true;
  }
  h.screenDesc.textContent = sharers ? `${sharers} 路正在直连共享` : 'IPv6 / Tailscale 原生多路同看';
  h.screenBadge.hidden = !sharers;
  heroModeKey = `${Boolean(t)}:${playing}`;
}

export function initPages() {
  radio = initRadio(go);
  initSearch(go, importList);
  for (const b of document.querySelectorAll('[data-page]')) b.onclick = () => go(b.dataset.page);
  $('menu').onclick = () => drawer(true);
  $('shade').onclick = () => drawer(false);
  $('show-lyrics').addEventListener('click', () => drawer(false));
  $('import').onclick = $('queue-import').onclick = openImport;
  $('side-save').onclick = $('save').onclick = () => savePlaylist();
  $('queue-filter').oninput = queueTable;
  $('history-filter').oninput = drawHistory;
  $('fair').onclick = () => post('/api/queue/fair', { enabled: !state.fairQueue });
  $('auto').onclick = toggleAuto;
  $('shuffle').onclick = () => post('/api/shuffle');
  $('clear').onclick = () => { if (state.queue.length <= 3 || confirm('清空后续队列？')) post('/api/clear'); };
  $('clear-history').onclick = () => { if (confirm('清空全部播放历史？')) post('/api/history/clear'); };
  watch('queueSig', s => {
    queueDirty = true;
    $('queue-count').textContent = s.queue.length;
    queueStatus(s);
    if (page === 'queue') queueTable();
  });
  watch('historySig', s => {
    historyDirty = true;
    historyVersion++;
    $('history-count').textContent = s.historyCount;
    $('history-status').textContent = s.historyCount + ' 条记录';
    if (page === 'history') historyTable();
  });
  watch('controlsSig', s => {
    queueStatus(s);
    pressed($('fair'), s.fairQueue);
    pressed($('auto'), s.autoRadio);
  });
  watch('favSig', sidebar);
  watch('metadata', renderHomeHero);
  watch('controlsSig', s => {
    const key = `${Boolean(s.current)}:${Boolean(s.current && !s.paused)}`;
    if (key !== heroModeKey) renderHomeHero();
  });
  watch('screenSig', renderHomeHero);
  renderHomeHero();
  setInterval(() => {
    if (page !== 'history' || document.hidden) return;
    for (const time of $('played').querySelectorAll('time')) {
      const value = ago(+time.dataset.ts);
      if (time.textContent !== value) time.textContent = value;
    }
  }, 30000);
  return () => {
    discover();
    const idle = window.requestIdleCallback || (fn => setTimeout(fn, 600));
    idle(() => { radio.load(); });
    if (location.pathname === '/admin') go('admin');
  };
}
