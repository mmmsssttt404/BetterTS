import { $, el, req, storage } from './api.js';
import { btn, hint, post } from './components.js';
import { table, trackRow } from './tracks.js';

const sources = {
  auto: '智能', wy: '网易云', kw: '酷我无损', mg: '咪咕', bili: 'B站', yt: 'YouTube',
  all: '全网聚合', playlist: '找歌单', local: '本地曲库',
};
const direct = /https?:\/\/|^BV[a-z0-9]{10}\b|(?:youtube|bilibili|music\.163)\.com\/|youtu\.be\//i;
const historyKey = 'ts_music_hist';

function recent() {
  try {
    const items = JSON.parse(storage.get(historyKey));
    if (Array.isArray(items)) return items.filter(item => typeof item === 'string');
  } catch {}
  return [];
}

export function initSearch(go, importList) {
  const input = $('q'), pop = $('recent'), results = $('results'), banner = $('direct');
  let source = 'auto', debounce, observer, controller;

  function showRecent() {
    pop.hidden = !!input.value.trim();
    if (pop.hidden) return;
    const items = recent();
    pop.replaceChildren(el('div', { class: 'between' }, ['最近搜索', btn('清空', () => {
      storage.set(historyKey, '[]');
      showRecent();
    })]), el('div', { class: 'tools' }, items.length ? items.map(q => btn(q, () => {
      input.value = q;
      search();
    })) : '暂无搜索记录'));
  }
  function select(value) {
    source = value;
    for (const tab of $('sources').children) tab.classList.toggle('active', tab.value === source);
  }
  for (const [value, label] of Object.entries(sources)) {
    const tab = btn(label, () => { select(value); search(); });
    tab.value = value;
    $('sources').append(tab);
  }
  select(source);

  function search() {
    clearTimeout(debounce);
    const q = input.value.trim();
    pop.hidden = true;
    observer?.disconnect();
    controller?.abort();
    go('search');
    $('content').scrollTop = 0;
    banner.replaceChildren();
    if (!q && source !== 'local') {
      results.replaceChildren(hint('请输入关键词或歌曲链接'));
      return;
    }
    if (q && !direct.test(q)) storage.set(historyKey, JSON.stringify([q, ...recent().filter(v => v !== q)].slice(0, 12)));
    if (/music\.163\.com\/(?:#\/)?playlist\?/i.test(q)) {
      results.replaceChildren(btn('导入网易云歌单', () => importList({ input: q, source: 'wy' }), 'primary'));
      return;
    }
    if (direct.test(q)) {
      if (source === 'playlist') select('auto');
      banner.textContent = '正在解析歌曲或歌单链接…';
    }
    const src = source;
    const lists = src === 'playlist';
    const { node, body } = table(lists ? 'playlist' : '');
    const seen = new Set();
    const sentinel = el('div', { class: 'empty' });
    const { signal } = controller = new AbortController();
    results.replaceChildren(node, sentinel);
    let page = 0, loading = false, more = true;

    async function loadMore() {
      if (signal.aborted || loading || !more || $('search').hidden) return;
      loading = true;
      observer?.disconnect();
      sentinel.textContent = '正在检索…';
      try {
        const params = new URLSearchParams({ q, source: src, page: page + 1, limit: 20 });
        const { data } = await req('/api/search?' + params, undefined, signal);
        if (signal.aborted) return;
        page++;
        const items = (lists ? data.playlists : data.tracks) || [];
        if (page === 1 && (data.directKind || data.playlistName || direct.test(q))) {
          banner.textContent = data.playlistName || (data.directKind ? '已识别直达链接 · ' + data.directKind : '未识别为直达链接');
          if (items.length > 1 && !lists) banner.append(btn('全部加入队列', async () => {
            if (await post('/api/play', { tracks: items })) go('queue');
          }, 'primary'));
        }
        const fragment = document.createDocumentFragment();
        for (const item of items) {
          const key = `${item.source || 'wy'}:${item.id}`;
          if (seen.has(key)) continue;
          const add = shuffle => importList({ id: item.id, source: item.source, shuffle });
          fragment.append(trackRow(item, seen.size, lists ? 'playlist' : '', lists ? add : undefined));
          seen.add(key);
        }
        const added = fragment.childElementCount;
        body.append(fragment);
        more = !!data.hasMore && items.length > 0;
        sentinel.textContent = seen.size ? `已加载 ${seen.size} 条 ` : '没有匹配项，请尝试其他音源';
        if (more) {
          sentinel.append(btn('加载更多', loadMore));
          if (added) observer?.observe(sentinel);
        }
      } catch (error) {
        if (signal.aborted) return;
        if (!page) banner.replaceChildren();
        sentinel.replaceChildren(error.message, btn('重试', loadMore));
      } finally { loading = false; }
    }
    if ('IntersectionObserver' in window) {
      observer = new IntersectionObserver(entries => {
        if (entries.some(entry => entry.isIntersecting)) loadMore();
      }, { root: $('content'), rootMargin: '260px' });
    }
    loadMore();
  }

  $('search-form').onsubmit = event => { event.preventDefault(); search(); };
  input.onfocus = showRecent;
  input.oninput = event => {
    clearTimeout(debounce);
    showRecent();
    const q = input.value.trim();
    if (q && !event.isComposing && (!['yt', 'all'].includes(source) || direct.test(q))) {
      debounce = setTimeout(search, 500);
    }
  };
  input.onblur = () => clearTimeout(debounce);
  document.addEventListener('click', event => {
    if (!$('search-form').contains(event.target)) pop.hidden = true;
  });
}
