import { $, el, req } from './api.js';
import { state, watch } from './store.js';
import { btn, hint, post, toast } from './components.js';
import { zap } from './player-bar.js';

function matches(a, b) {
  return a && ((a.id && a.id === b.id) || (a.streamUrl && a.streamUrl === b.streamUrl));
}
function grid(items, favorites) {
  return el('div', { class: 'stations' }, items.map(st => {
    const saved = favorites.find(item => matches(item, st));
    const current = state.current;
    const live = current?.isLive && matches(current, st);
    const listen = () => {
      toast('正在调频 · ' + st.name);
      post('/api/radio/play', { station: st });
    };
    const star = btn(saved ? '★' : '☆', () => saved
      ? post('/api/radio/unfav', { id: saved.id, url: saved.streamUrl })
      : post('/api/radio/fav', { station: st }), 'icon star', saved ? '取消收藏' : '收藏电台');
    const codec = st.lossless ? 'FLAC' : st.codec || (/\.m3u8/.test(st.streamUrl) ? 'HLS' : '');
    const badges = [codec, st.bitrate && st.bitrate + 'k'].filter(Boolean);
    return el('article', {
      class: 'station' + (live ? ' playing' : ''),
      onclick: event => { if (!event.target.closest('button')) listen(); },
    }, [
      el('div', { class: 'between' }, [el('em', {}, st.freq || 'FM'), star]),
      btn(st.name, listen, 'station-title', st.name),
      el('p', {}, live && current.liveTitle || st.subtitle || st.album || '调频直播'),
      el('div', { class: 'between' }, [el('small', {}, badges.join(' · ')), btn(live ? '收听中' : '▶ 收听', listen)]),
    ]);
  }));
}

export function initRadio(go) {
  let presets = [], initialFavorites = [], tab = 'all', found = [], query = 0;
  let searchMessage = '输入关键词或选择地区、流派，检索 Radio Browser 全球电台';
  const favorites = () => state.serverTime ? state.radioFavorites : initialFavorites;
  function render() {
    $('global').hidden = tab !== 'search';
    $('custom').hidden = tab !== 'custom';
    const items = tab === 'search' ? found : ['fav', 'custom'].includes(tab) ? favorites() :
      tab === 'all' ? presets : presets.filter(s => s.category === tab);
    $('stations').replaceChildren(items.length ? grid(items, favorites()) :
      hint(tab === 'search' ? searchMessage : '暂无电台，点击 ☆ 添加收藏'));
  }
  function strip() {
    const top = [
      ...presets.filter(s => s.lossless).slice(0, 2),
      ...presets.filter(s => !s.lossless && s.bitrate >= 320).slice(0, 2),
    ];
    if (!top.length) return;
    $('quick-radio').replaceChildren(
      el('div', { class: 'between' }, [el('h2', {}, 'HiFi FM · 随时畅听'), btn(`全部 ${presets.length} 个电台 ›`, () => go('radio'))]),
      grid(top, favorites()));
  }
  function sync() {
    if (!presets.length) return;
    if (!$('radio').hidden) render();
    if (!$('home').hidden) strip();
  }
  let wasLive = false;
  watch('radioSig', sync);
  watch('currentKey', ({ current: t }) => {
    $('live').hidden = $('on-air').hidden = !t?.isLive;
    if (t?.isLive) {
      $('station').textContent = [t.name, t.freq].filter(Boolean).join(' · ');
      $('broadcast').textContent = t.liveTitle ? '♪ ' + t.liveTitle : t.subtitle || '实时直播中';
    }
    if (t?.isLive || wasLive) sync();
    wasLive = !!t?.isLive;
  });

  async function load() {
    $('stations').replaceChildren(hint('正在加载电台…'));
    try {
      const { data } = await req('/api/radio/presets');
      presets = data.presets;
      initialFavorites = data.favorites;
      const categories = [...data.categories, { id: 'fav', label: '★ 收藏台' },
        { id: 'search', label: '全球搜台' }, { id: 'custom', label: '自定义流' }];
      $('categories').replaceChildren(...categories.map(({ id, label }) => {
        const button = btn(label, () => {
          tab = id;
          for (const b of $('categories').children) b.classList.toggle('active', b === button);
          render();
        });
        button.classList.toggle('active', id === tab);
        return button;
      }));
      sync();
    } catch (error) { $('stations').replaceChildren(hint(error.message), btn('重试', load)); }
  }
  async function search(params) {
    const id = ++query;
    found = [];
    searchMessage = '正在检索全球电台…';
    render();
    try {
      const { data } = await req('/api/radio/search?' + new URLSearchParams(params));
      if (query !== id) return;
      found = data.stations;
      searchMessage = '未找到电台，试试其他关键词';
    } catch (error) {
      if (query !== id) return;
      searchMessage = error.message;
    }
    if (tab === 'search') render();
  }
  $('station-search').onsubmit = event => {
    event.preventDefault();
    search({ q: $('station-q').value.trim() });
  };
  const countries = { CN: '中国大陆', HK: '中国香港', TW: '中国台湾', JP: '日本' };
  for (const [country, name] of Object.entries(countries)) $('chips').append(btn(name, () => search({ country })));
  for (const tag of ['lofi', 'jazz', 'classical', 'anime', 'pop', 'rock', 'ambient', 'news']) {
    $('chips').append(btn(tag, () => search({ tag })));
  }
  $('custom').onsubmit = event => {
    event.preventDefault();
    const name = $('station-name').value.trim() || '自定义 FM 电台';
    const url = $('stream').value.trim();
    if (event.submitter?.value === 'save') post('/api/radio/fav', { station: { name, streamUrl: url } });
    else post('/api/radio/play', { name, url });
  };
  $('zap-prev').onclick = () => zap(-1);
  $('zap-next').onclick = () => zap(1);
  $('stop').onclick = () => post('/api/radio/stop');
  $('radio-fav').onclick = () => post('/api/radio/fav');
  return { load, sync };
}
