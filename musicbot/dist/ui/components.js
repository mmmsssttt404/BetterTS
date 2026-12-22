import { $, el, req, coverSrc } from './api.js';

const paths = {
  home: 'M3 10 12 3l9 7v10H15v-7H9v7H3Z',
  search: 'M18 10a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0Zm-2 6 5 5',
  radio: 'M5 5a10 10 0 0 0 0 14M19 5a10 10 0 0 1 0 14M8 8a6 6 0 0 0 0 8m8-8a6 6 0 0 1 0 8M14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 6v6l4 2',
  disc: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0ZM6 11q1-4 5-5m2 12q4-1 5-5',
  queue: 'M3 5h18M3 11h11M3 17h8m5-3 6 3.5-6 3.5Z',
  import: 'M4 14v6h16v-6m-8 1V3m-5 7 5 5 5-5',
  download: 'M2 17V4h20v13ZM8 21h8m-4-4v4m0-14v7m-3-3 3 3 3-3',
  plus: 'M5 12h14M12 5v14', close: 'M6 6l12 12M6 18 18 6', down: 'M5 9l7 7 7-7',
  pin: 'M12 22S4 15 4 10a8 8 0 1 1 16 0c0 5-8 12-8 12ZM15 10a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  person: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0',
  moon: 'M21 14A9 9 0 0 1 10 3a9.2 9.2 0 1 0 11 11Z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 1 1 10 0ZM12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1',
  menu: 'M3 6h18M3 12h18M3 18h18',
  heart: 'M12 21 4 13C-2 6 7 0 12 7c5-7 14-1 8 6Z',
  play: 'M6 4v16l14-8Z', pause: 'M6 4h4v16H6Zm8 0h4v16h-4Z',
  previous: 'M19 5 8 12l11 7ZM5 5v14', next: 'M5 5v14l11-7ZM19 5v14',
  loop: 'M3 11V9q0-3 3-3h14l-3-3m3 3-3 3m4 4v2q0 3-3 3H4l3 3m-3-3 3-3',
  shuffle: 'M3 6h2c6 0 8 12 13 12h3l-3-3m3 3-3 3M3 18h2q2 0 5-4M14 9q2-3 4-3h3l-3-3m3 3-3 3',
  infinity: 'M12 12C0-6-2 30 12 12S24 30 12 12Z',
  volume: 'M3 9h4l5-4v14l-5-4H3ZM16 8q4 4 0 8m3-11q6 7 0 14',
  fx: 'M5 3v9m0 4v5M12 3v4m0 4v10M19 3v11m0 4v3M2 14h6m1-5h6m1 7h6',
  up: 'M5 11l7-7 7 7M12 4v16', insert: 'M4 4h16M4 10h9m-9 6h6m8-5v10m-5-5h10',
  sfx: 'M4 4h6v6H4ZM14 4h6v6h-6ZM4 14h6v6H4ZM14 14h6v6h-6Z',
  mic: 'M12 2a3 3 0 0 1 3 3v7a3 3 0 0 1-6 0V5a3 3 0 0 1 3-3ZM5 11a7 7 0 0 0 14 0m-7 7v4m-4 0h8',
  screen: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Zm5 16h8m-4-4v4m-2-10 2-2 2 2m-2-2v5',
  chart: 'M4 20h16M7 16v-5m5 5V7m5 9v-3',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.4 7.4 0 0 0-.1-1.2l2-1.5-2-3.4-2.4 1a7.4 7.4 0 0 0-2-1.2L14.5 3h-5l-.4 2.7a7.4 7.4 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.5a7.4 7.4 0 0 0 0 2.4l-2 1.5 2 3.4 2.4-1a7.4 7.4 0 0 0 2 1.2l.4 2.7h5l.4-2.7a7.4 7.4 0 0 0 2-1.2l2.4 1 2-3.4-2-1.5c.1-.4.1-.8.1-1.2Z',
};
export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', paths[name]);
  if (['play', 'pause', 'next', 'previous'].includes(name)) path.setAttribute('fill', 'currentColor');
  svg.append(path);
  return svg;
}
export const btn = (label, onclick, cls = '', title) =>
  el('button', { type: 'button', class: cls, title, onclick }, label);
export const action = (name, label, onclick) => btn(icon(name), onclick, 'icon ' + name, label);
export const hint = text => el('p', { class: 'empty' }, text);
export function pressed(node, enabled) { node.setAttribute('aria-pressed', !!enabled); }

export function cover(track, cls = 'cover') {
  const box = el('span', { class: cls }, track?.isLive ? 'FM' : '♪');
  const src = coverSrc(track);
  if (src) box.replaceChildren(el('img', {
    loading: 'lazy', decoding: 'async', alt: '', src,
    onerror: () => { box.textContent = '♪'; },
  }));
  return box;
}
export function sourceName(t) {
  let src = t.resolvedSource || t.source || 'wy';
  if (t.isLive) return 'LIVE';
  if (src === 'musicdl') return /migu/i.test(t.mdlSource || t.resolvedFallbackId || t.id) ? '咪咕' : '酷我';
  if (src === 'lazy') src = t.originSource || '歌单';
  return ({ netease: '网易云', wy: '网易云', kw: '酷我', mg: '咪咕', tx: 'QQ', kg: '酷狗',
    bilibili: 'B站', youtube: 'YouTube', yinyun: '综合', navidrome: '本地' })[src] || src;
}

let timeout;
export function toast(message) {
  if (!message) return;
  const node = $('toast');
  ($('modal').open ? $('modal') : document.body).append(node);
  node.textContent = message;
  node.hidden = false;
  clearTimeout(timeout);
  timeout = setTimeout(() => { node.hidden = true; }, 2450);
}
export async function post(path, body = {}) {
  try {
    const response = await req(path, body);
    toast(response.message);
    return response;
  } catch (error) { toast(error.message); }
}

// Replace the inner container per opening so late results stay detached.
export function modal(title, ...children) {
  const body = el('div', { class: 'stack' }, children);
  $('modal-title').textContent = title;
  $('modal-body').replaceChildren(body);
  $('modal').showModal();
  return body;
}
export function closeModal(body) {
  if (!body || body.isConnected) {
    document.body.append($('toast'));
    $('modal').close();
    $('modal-body').replaceChildren();
  }
}
export function textForm(title, initial, label, submit, maxLength = 32) {
  const input = el('input', { value: initial, maxLength, required: true, placeholder: title });
  const button = el('button', { class: 'primary' }, label);
  const form = el('form', { class: 'stack' }, [input, button]);
  const body = modal(title, form);
  input.select();
  form.onsubmit = async event => {
    event.preventDefault();
    if (!input.value.trim()) return;
    button.disabled = true;
    if (await submit(input.value.trim())) closeModal(body);
    button.disabled = false;
  };
}
