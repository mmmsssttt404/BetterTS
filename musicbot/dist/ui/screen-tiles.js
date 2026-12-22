// Empty lobby card, quick SFX dock, and custom room modal for screen theater.
import { $, el } from './api.js';
import { btn, modal, closeModal, toast } from './components.js';
import { QUICK_SFX_IDS, normalizeSlug } from './screen-webrtc.js';

export function renderEmptyLobby(ctx) {
  const { activeLabel, activeRoom, startSharing, screegoBaseUrl, isPipForced, clearPipForced, hasAnyStream, syncStageMode, renderChrome, myDisplayName, peers } = ctx;
  const box = $('screen-slot-empty');
  if (!box) return;
  if (isPipForced() && hasAnyStream()) {
    box.replaceChildren(
      el('b', {}, '多路画面已悬浮在右下角小窗'),
      el('p', {}, '切去音效台或搜歌时小窗会一直跟着。'),
      btn('还原到大屏', () => { clearPipForced(); syncStageMode(); renderChrome(); }, 'primary'),
    );
    return;
  }
  const peerNames = [myDisplayName() + '（我）', ...Array.from(peers.values()).map(p => p.name)];
  const actions = [btn('发起屏幕共享', () => void startSharing(), 'primary')];
  if (screegoBaseUrl) {
    actions.push(btn('备用 Screego 网页', () => window.open(`${screegoBaseUrl}?room=${encodeURIComponent(activeRoom)}`, '_blank', 'noopener,noreferrer')));
  }
  box.replaceChildren(
    el('div', { class: 'lobby-icon' }, '📺'),
    el('b', { class: 'lobby-title' }, `${activeLabel} · 等待画面共享`),
    el('p', {}, '原生 WebRTC 多路同屏：IPv6 / Tailscale 之间视频与游戏声音完全直连，切换成员秒切观战。'),
    el('div', { class: 'lobby-peers' }, peerNames.map(n => el('span', { class: 'lobby-peer' }, n))),
    el('div', { class: 'tools' }, actions),
  );
}

export function renderQuickSfx(ctx) {
  const { getClipsFn, playClipFn, navGo } = ctx;
  const dock = $('screen-sfx-dock');
  if (!dock) return;
  const clips = getClipsFn() || [];
  const chosen = [];
  for (const id of QUICK_SFX_IDS) {
    const f = clips.find(c => c.id === id);
    if (f) chosen.push(f);
  }
  if (chosen.length < 8) {
    for (const c of clips) {
      if (chosen.length >= 10) break;
      if (!chosen.includes(c)) chosen.push(c);
    }
  }
  dock.replaceChildren(
    el('small', { class: 'dock-label' }, '快捷音效'),
    el('div', { class: 'dock-chips' }, chosen.map(c =>
      btn([el('span', {}, c.emoji || '🔊'), el('span', {}, c.name)], () => playClipFn(c.id), 'dock-chip', c.hotkey ? `快捷键 ${c.hotkey.toUpperCase()}` : c.name))),
    btn('更多音效 →', () => navGo('sfx'), 'dock-more'),
  );
}

export function openCustomRoomModal(ctx) {
  const { activeRoom, connectWs, makeRoomSlug, renderChrome } = ctx;
  const input = el('input', { value: activeRoom, maxLength: 40, required: true, placeholder: '字母/数字/横线，如 squad-2026' });
  const submit = el('button', { class: 'primary' }, '进入房间');
  const form = el('form', { class: 'stack' }, [
    el('label', { class: 'field' }, [el('small', {}, '房间号'), input]),
    el('div', { class: 'tools' }, [btn('随机生成', () => { input.value = makeRoomSlug(); }), submit]),
  ]);
  const body = modal('进入自定义共享房间', form);
  input.select();
  form.onsubmit = e => {
    e.preventDefault();
    const slug = normalizeSlug(input.value);
    if (!slug) { toast('房间号只能包含字母、数字、- 和 _'); return; }
    closeModal(body);
    connectWs(slug);
    renderChrome();
  };
}
