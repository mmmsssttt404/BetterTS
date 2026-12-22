import { $, el, req, storage, connectSSE, identify, nickname } from './api.js';
import { state, sessionMeta, setSessionMeta, watch, update } from './store.js';
import { icon, btn, hint, modal, closeModal, post, textForm, toast } from './components.js';
import { initPlayer, togglePlay } from './player-bar.js';
import { initLyrics, toggleLyrics } from './lyrics.js';
import { initPages, drawer, dispatchSfxHotkey } from './pages.js';

for (const node of document.querySelectorAll('[data-icon]')) node.prepend(icon(node.dataset.icon));
$('close').onclick = () => closeModal();
$('modal').onclick = event => {
  if (event.target !== $('modal')) return;
  const r = $('modal').getBoundingClientRect();
  if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) closeModal();
};
$('modal').oncancel = () => closeModal();

function theme(value) {
  const dark = value === 'dark';
  document.documentElement.dataset.theme = value;
  document.querySelector('meta[name="theme-color"]').content = dark ? '#18181c' : '#ed3049';
  $('theme').replaceChildren(icon(dark ? 'sun' : 'moon'), dark ? '浅色模式' : '深色模式');
  $('theme').onclick = () => {
    const next = dark ? 'light' : 'dark';
    storage.set('ts_music_theme', next);
    theme(next);
  };
}
theme(document.documentElement.dataset.theme);

function initInstall() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
  const install = $('install');
  if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) {
    install.hidden = true;
    return;
  }
  let prompt;
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    prompt = event;
    install.replaceChildren(icon('download'), '一键安装');
  });
  window.addEventListener('appinstalled', () => {
    install.hidden = true;
    toast('已安装到桌面');
  });
  install.onclick = async () => {
    if (prompt) {
      const event = prompt;
      prompt = null;
      await event.prompt();
      if ((await event.userChoice).outcome === 'accepted') install.hidden = true;
      return;
    }
    const ua = navigator.userAgent;
    const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
    const safari = /Safari/.test(ua) && !/Chrome|Chromium|Edg/.test(ua);
    const guide = ios ? '在 Safari 中点分享按钮，再选择「添加到主屏幕」。'
      : safari ? '在 Safari 菜单栏选择「文件」→「添加到程序坞…」。'
      : /Edg/.test(ua) ? '在 Edge 菜单中选择「应用」→「将此站点作为应用安装」。'
      : '在 Chrome 地址栏点击安装图标，或在菜单的「投放、保存和分享」中选择安装应用。';
    const body = modal('安装应用', el('img', { src: '/icon-192.png', width: 72, alt: '' }), el('p', {}, guide));
    if (!window.isSecureContext) body.append(el('p', {}, '请通过你部署的 HTTPS 入口访问以启用一键安装。'));
  };
}

async function channels() {
  const password = el('input', { type: 'password', placeholder: '频道密码（选填）', autocomplete: 'off' });
  const list = el('div', {}, hint('读取频道列表…'));
  const body = modal('切换 TS 频道', el('p', {}, '重连后将自动返回所选频道。'), password, list);
  try {
    const { data } = await req('/api/channels');
    list.replaceChildren(...data.channels.map(channel => {
      const title = (channel.parentId && channel.parentId !== '0' ? '↳ ' : '') + channel.name;
      const badge = el('em', { class: channel.isMusicCodec ? '' : 'amber' }, channel.codecName);
      return btn([el('b', {}, title), badge, channel.current && '当前'], async () => {
        if (await post('/api/channel/move', { channelId: channel.id, password: password.value })) closeModal(body);
      }, 'choice group');
    }));
    if (!data.channels.length) list.append(hint('还没有可用频道'));
  } catch (error) { list.replaceChildren(hint(error.message)); }
}
$('warning').onclick = $('channel').onclick = channels;
let streaming = false;
function connection(online) {
  streaming = online;
  const connected = online && state.connected;
  $('connection').classList.toggle('online', !!connected);
  $('connection').title = connected ? '实时同步中' : online ? 'TS 未连接' : '正在连接…';
}
watch('channelSig', s => {
  connection(streaming);
  $('bot-title').textContent = s.nickname || '点歌台';
  if (s.siteTitle || sessionMeta.siteTitle) document.title = s.siteTitle || sessionMeta.siteTitle;
  $('channel-name').textContent = s.channelName || '频道';
  $('warning').hidden = !s.channelCodec || s.channelCodec.isMusicCodec;
  $('warning').title = s.channelCodec?.codecName || '';
  const gen = s.serverGeneration || sessionMeta.serverGeneration || 'unknown';
  $('server-gen').hidden = gen === 'unknown';
  $('server-gen').textContent = gen.toUpperCase();
  const role = sessionMeta.role || s.role || '';
  $('role-badge').hidden = !role || (!sessionMeta.requireAuth && role === 'admin' && !sessionMeta.publicProxy);
  $('role-badge').textContent = role === 'admin' ? '管理员' : '成员';
  $('logout').hidden = !(sessionMeta.requireAuth || sessionMeta.publicProxy || role === 'admin');
});
watch('actionSig', ({ lastAction: action }, first) => {
  if (!first && action?.user && action.user !== nickname) toast(action.user + ' ' + action.text);
});

document.addEventListener('keydown', event => {
  if (!$('gate').hidden || $('modal').open || event.isComposing) return;
  if (event.key === 'Escape') {
    const pops = document.querySelectorAll('.pop:not([hidden])');
    if (pops.length) pops.forEach(node => node.hidden = true);
    else if (!$('shade').hidden) drawer(false);
    else if (!$('lyrics').hidden) toggleLyrics(false);
    return;
  }
  const typing = event.target.matches('input,textarea,select') || event.target.isContentEditable;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k' || !typing && event.key === '/') {
    event.preventDefault();
    drawer(false);
    toggleLyrics(false);
    $('q').focus();
    $('q').select();
  } else if (!typing && event.code === 'Space' && !event.altKey && !event.metaKey && !event.ctrlKey) {
    event.preventDefault();
    if (!event.repeat) togglePlay();
  } else if (!typing && !event.altKey && !event.metaKey && !event.ctrlKey && !event.repeat && dispatchSfxHotkey(event)) {
    event.preventDefault();
  }
});

initInstall();
initLyrics();
initPlayer();
const loadPages = initPages();
let stop;
function setName(value) {
  identify(value);
  $('nickname').textContent = nickname || '设昵称';
  $('login-name').value = nickname;
}
function connect() {
  stop?.();
  stop = connectSSE(update, connection);
}
function enter() {
  $('gate').hidden = true;
  $('app').hidden = false;
  $('pass').value = '';
  connect();
  loadPages();
}
function lock() {
  stop?.();
  stop = null;
  closeModal();
  $('app').hidden = true;
  $('gate').hidden = false;
  $('pass').focus();
}
window.addEventListener('auth-required', lock);
$('identity').onclick = () => textForm('点歌昵称', nickname, '保存', async nickname => {
  const result = await post('/api/me', { nickname });
  if (!result) return false;
  setName(result.data.nickname);
  connect();
  return true;
}, 20);
$('logout').onclick = async () => {
  try { await req('/api/auth/logout', {}); } catch {}
  setSessionMeta({ role: 'member' });
  lock();
};
$('login').onsubmit = async event => {
  event.preventDefault();
  const button = $('login').querySelector('button');
  button.disabled = true;
  $('login-error').textContent = '';
  try {
    const result = await req('/api/auth/login', { pass: $('pass').value, nickname: $('login-name').value.trim() });
    setSessionMeta({ role: result.role || 'member' });
    setName(result.nickname);
    enter();
  } catch (error) { $('login-error').textContent = error.message; }
  finally { button.disabled = false; }
};

async function boot() {
  try {
    const { authed, role, requireAuth, publicProxy, siteTitle, publicUiUrl, screegoUrl, serverGeneration, userHint } = await req('/api/auth');
    setSessionMeta({ role: role || 'member', requireAuth: Boolean(requireAuth), publicProxy: Boolean(publicProxy), siteTitle: siteTitle || '', publicUiUrl: publicUiUrl || '', screegoUrl: screegoUrl || '', serverGeneration: serverGeneration || 'unknown' });
    if (siteTitle) document.title = siteTitle;
    setName(nickname || userHint?.savedName || userHint?.tsHost || '');
    if (authed) enter();
    else lock();
  } catch (error) {
    $('login-error').textContent = '暂时无法连接，正在重试…';
    $('gate').hidden = false;
    setTimeout(() => { if (!stop) boot(); }, 4000);
  }
}
boot();
