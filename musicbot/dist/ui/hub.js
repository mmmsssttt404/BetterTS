import { $, el, req } from './api.js';
import { state, watch } from './store.js';
import { btn, hint, modal, closeModal, post, toast } from './components.js';

const DEFAULT_TTS_PRESETS = [
  '欢迎来到语音频道！',
  '准备好了就开始吧',
  '来首轻松点的歌',
  '稍等我五分钟，马上到',
];

const DEFAULT_VOICES = [
  { id: 'edge', name: 'Edge 语音', desc: '微软神经语音，开箱即用' },
  { id: 'local', name: '本地 GPT-SoVITS', desc: '需配置本地 TTS 端点' },
  { id: 'fish', name: 'Fish Audio', desc: '需配置 Fish API 密钥与音色 ID' },
];

const DEFAULT_SFX_CATEGORIES = [
  { id: 'general', name: '通用' },
  { id: 'funny', name: '搞笑' },
  { id: 'gaming', name: '游戏' },
  { id: 'music', name: '音乐' },
  { id: 'custom', name: '自定义' },
];

const ROOM_WORDS = ['lobby', 'room', 'voice', 'game', 'watch', 'chill', 'team'];

let sfxData = {
  clips: [],
  categories: DEFAULT_SFX_CATEGORIES,
  sfxVolume: 35,
  entrances: { enabled: true, cooldownSec: 600, rules: {} },
  members: [],
  voices: DEFAULT_VOICES,
  defaultVoice: 'edge',
  speakbotEnabled: false,
};
let activeCategory = 'all';
let hubInfo = {
  screegoUrl: '',
  voices: DEFAULT_VOICES,
  ttsPresets: DEFAULT_TTS_PRESETS,
  defaultVoice: 'edge',
  speakbot: { enabled: false, connected: false, model: 'edge' },
};
let selectedVoice = 'edge';
let ttsRaw = false;
let ttsDraft = '';
let navGo = () => {};
let screenApi = null;
let statsScope = 'week';
let statsData = null;
let sfxVolumeTimer;
let hubLoaded = false;

function makeRoomSlug() {
  const word = ROOM_WORDS[Math.floor(Math.random() * ROOM_WORDS.length)];
  const num = Math.floor(1000 + Math.random() * 9000);
  return `ts-${word}-${num}`;
}

function fmtDur(ms) {
  const sec = Math.max(0.1, (Number(ms) || 0) / 1000);
  return sec >= 10 ? sec.toFixed(0) + 's' : sec.toFixed(1) + 's';
}

function clipNameById(id) {
  const found = sfxData.clips.find(c => c.id === id);
  return found ? `${found.emoji} ${found.name}` : id ? '已删除音效' : '无音效';
}

function voiceLabel(id) {
  const list = hubInfo.voices?.length ? hubInfo.voices : sfxData.voices || DEFAULT_VOICES;
  return list.find(v => v.id === id)?.name || id || list[0]?.name || 'Edge 语音';
}

async function copyText(text, label = '链接') {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const area = el('textarea', { value: text, class: 'clip-tmp' });
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    toast(`已复制${label}`);
  } catch {
    toast(`请手动复制：${text}`);
  }
}

async function loadSfxData(render = true) {
  try {
    const { data } = await req('/api/sfx/list');
    sfxData = data;
    if (typeof data.sfxVolume === 'number') {
      const slider = $('sfx-volume');
      const out = $('sfx-vol-out');
      if (slider && document.activeElement !== slider) slider.value = data.sfxVolume;
      if (out) out.textContent = data.sfxVolume + '%';
    }
    if (render && !$('sfx').hidden) renderSfxPage();
    screenApi?.refreshQuickSfx();
  } catch (error) {
    if (render && !$('sfx').hidden) {
      $('sfx').replaceChildren(hint(error.message), btn('重试', () => loadSfxData(true)));
    }
  }
}

async function loadHubInfo(render = true) {
  try {
    const { data } = await req('/api/hub/info');
    hubInfo = data;
    screenApi?.updateConfig(data);
    if (!hubLoaded && data.speakbot?.model) selectedVoice = data.speakbot.model;
    hubLoaded = true;
    if (render && !$('tts').hidden) renderTtsPage();
  } catch (error) {
    if (render && !$('tts').hidden) {
      toast(error.message);
    }
  }
}

function flashPad(id) {
  const pad = $('sfx')?.querySelector(`[data-clip-id="${CSS.escape(id)}"]`);
  if (!pad) return;
  pad.classList.remove('firing');
  void pad.offsetWidth;
  pad.classList.add('firing');
  setTimeout(() => pad.classList.remove('firing'), 520);
}

async function playClipById(id) {
  flashPad(id);
  const res = await post('/api/sfx/play', { id });
  return Boolean(res);
}

export function handleSfxHotkey(event) {
  if (!sfxData.clips.length || !event.key || event.key.length !== 1) return false;
  const key = event.key.toLowerCase();
  const clip = sfxData.clips.find(c => (c.hotkey || '').toLowerCase() === key);
  if (!clip) return false;
  void playClipById(clip.id);
  return true;
}

function sfxCategories() {
  return sfxData.categories?.length ? sfxData.categories : DEFAULT_SFX_CATEGORIES;
}

function categoryName(id) {
  return sfxCategories().find(c => c.id === id)?.name || id || '通用';
}

function categoryShort(id) {
  return categoryName(id);
}

function openEditClipModal(clip) {
  const name = el('input', { value: clip.name, maxLength: 24, required: true, placeholder: '音效名称' });
  const emoji = el('input', { value: clip.emoji || '🔊', maxLength: 4, placeholder: '图标 Emoji' });
  const category = el('select', { 'aria-label': '分类' },
    sfxCategories().map(cat => el('option', { value: cat.id, selected: cat.id === clip.category }, cat.name)));
  const hotkey = el('input', { value: clip.hotkey || '', maxLength: 1, placeholder: '单键快捷键（0-9 / A-Z，可留空）' });
  const volOut = el('output', {}, (clip.volume ?? 100) + '%');
  const vol = el('input', {
    type: 'range', min: 10, max: 150, value: clip.volume ?? 100,
    oninput: () => { volOut.textContent = vol.value + '%'; },
  });
  const saveBtn = el('button', { class: 'primary' }, '保存修改');
  const delBtn = btn('删除音效', async () => {
    if (!confirm(`删除音效「${clip.name}」？`)) return;
    if (await post('/api/sfx/delete', { id: clip.id })) {
      closeModal(body);
      await loadSfxData(true);
    }
  }, 'danger');
  const form = el('form', { class: 'stack' }, [
    el('label', { class: 'field' }, [el('small', {}, '名称'), name]),
    el('label', { class: 'field' }, [el('small', {}, '分类'), category]),
    el('div', { class: 'hub-grid-2' }, [
      el('label', { class: 'field' }, [el('small', {}, '图标 Emoji'), emoji]),
      el('label', { class: 'field' }, [el('small', {}, '快捷键（单键）'), hotkey]),
    ]),
    el('label', { class: 'field' }, [el('div', { class: 'between' }, [el('small', {}, '单条音量增益'), volOut]), vol]),
    el('div', { class: 'between' }, [delBtn, saveBtn]),
  ]);
  const body = modal(`编辑音效 · ${clip.name}`, form);
  form.onsubmit = async event => {
    event.preventDefault();
    saveBtn.disabled = true;
    const res = await post('/api/sfx/update', {
      id: clip.id,
      name: name.value.trim(),
      category: category.value,
      emoji: emoji.value.trim() || '🔊',
      hotkey: hotkey.value.trim(),
      volume: Number(vol.value),
    });
    saveBtn.disabled = false;
    if (res) {
      closeModal(body);
      await loadSfxData(true);
    }
  };
}

function openUploadModal(file) {
  if (!file) return;
  if (file.size > 5 * 1024 * 1024) {
    toast('单个音效不能超过 5 MB');
    return;
  }
  const baseName = file.name.replace(/\.[^.]+$/, '').slice(0, 24) || '自定义音效';
  const defaultCat = activeCategory !== 'all' ? activeCategory : 'custom';
  const name = el('input', { value: baseName, maxLength: 24, required: true, placeholder: '显示名称' });
  const category = el('select', { 'aria-label': '分类' },
    sfxCategories().map(cat => el('option', { value: cat.id, selected: cat.id === defaultCat }, cat.name)));
  const emoji = el('input', { value: '🎵', maxLength: 4, placeholder: '图标 Emoji' });
  const hotkey = el('input', { value: '', maxLength: 1, placeholder: '快捷键（选填，单键）' });
  const submit = el('button', { class: 'primary' }, '转码并添加');
  const form = el('form', { class: 'stack' }, [
    el('p', {}, `文件：${file.name}（${(file.size / 1024).toFixed(0)} KB，超出 12 秒将自动截断并均衡响度）`),
    el('label', { class: 'field' }, [el('small', {}, '音效名称'), name]),
    el('label', { class: 'field' }, [el('small', {}, '放入分类'), category]),
    el('div', { class: 'hub-grid-2' }, [
      el('label', { class: 'field' }, [el('small', {}, '图标 Emoji'), emoji]),
      el('label', { class: 'field' }, [el('small', {}, '快捷键（0-9 / A-Z）'), hotkey]),
    ]),
    submit,
  ]);
  const body = modal('上传自定义音效', form);
  name.select();
  form.onsubmit = event => {
    event.preventDefault();
    submit.disabled = true;
    submit.textContent = '转码中…';
    const reader = new FileReader();
    reader.onerror = () => {
      toast('读取文件失败');
      submit.disabled = false;
      submit.textContent = '转码并添加';
    };
    reader.onload = async () => {
      const res = await post('/api/sfx/upload', {
        name: name.value.trim(),
        category: category.value,
        emoji: emoji.value.trim() || '🔊',
        hotkey: hotkey.value.trim(),
        filename: file.name,
        dataBase64: String(reader.result || ''),
      });
      submit.disabled = false;
      submit.textContent = '转码并添加';
      if (res) {
        closeModal(body);
        await loadSfxData(true);
      }
    };
    reader.readAsDataURL(file);
  };
}

function buildEntranceSection() {
  const cfg = sfxData.entrances || { enabled: true, cooldownSec: 600, rules: {} };
  const members = sfxData.members || [];
  const voices = sfxData.voices?.length ? sfxData.voices : DEFAULT_VOICES;

  const enableBox = el('input', { type: 'checkbox', checked: cfg.enabled !== false });
  const cooldownInput = el('input', {
    type: 'number', min: 0, max: 86400, value: cfg.cooldownSec ?? 600,
    class: 'cooldown-input', 'aria-label': '冷却秒数',
  });
  const saveCfgBtn = btn('保存设置', async () => {
    const res = await post('/api/entrances/settings', {
      enabled: enableBox.checked,
      cooldownSec: Number(cooldownInput.value) || 0,
    });
    if (res) await loadSfxData(true);
  });

  const memberSelect = el('select', { 'aria-label': '选择成员' }, [
    el('option', { value: '' }, '选择已有成员…'),
    ...members.map(m => el('option', { value: m.uid }, `${m.nickname || '未命名'} (${m.uid.slice(0, 8)}…)`)),
    el('option', { value: '__custom__' }, '手动填写其他 UID…'),
  ]);
  const uidInput = el('input', { placeholder: '成员 UID（选上方自动填充）', required: true });
  const nickInput = el('input', { placeholder: '昵称备注（{name} 将替换为此值）', maxLength: 30 });
  const groupedSfx = sfxCategories()
    .map(cat => {
      const items = sfxData.clips.filter(c => c.category === cat.id);
      return items.length ? el('optgroup', { label: cat.name }, items.map(c => el('option', { value: c.id }, `${c.emoji} ${c.name}`))) : null;
    })
    .filter(Boolean);
  const sfxSelect = el('select', { 'aria-label': '出场音效' }, [
    el('option', { value: '' }, '不播放出场音效'),
    ...groupedSfx,
  ]);
  const voiceSelect = el('select', { 'aria-label': '欢迎语音音色' },
    voices.map(v => el('option', { value: v.id }, `${v.name}`)));
  const ttsInput = el('input', { placeholder: '欢迎语，如：欢迎 {name} 大佬莅临频道！', maxLength: 80 });

  memberSelect.onchange = () => {
    const val = memberSelect.value;
    if (val && val !== '__custom__') {
      const m = members.find(x => x.uid === val);
      uidInput.value = val;
      if (m?.nickname) nickInput.value = m.nickname;
    } else if (val === '__custom__') {
      uidInput.value = '';
      uidInput.focus();
    }
  };

  const form = el('form', { class: 'hub-card stack' }, [
    el('div', { class: 'hub-grid-2' }, [
      el('label', { class: 'field' }, [el('small', {}, '成员'), memberSelect]),
      el('label', { class: 'field' }, [el('small', {}, '昵称备注'), nickInput]),
    ]),
    el('label', { class: 'field' }, [el('small', {}, '成员 UID'), uidInput]),
    el('div', { class: 'hub-grid-2' }, [
      el('label', { class: 'field' }, [el('small', {}, '出场音效（走双轨混音）'), sfxSelect]),
      el('label', { class: 'field' }, [el('small', {}, '欢迎语音音色（走 TTS 服务）'), voiceSelect]),
    ]),
    el('label', { class: 'field' }, [el('small', {}, '专属欢迎词（选填，支持 {name} 占位符）'), ttsInput]),
    el('div', { class: 'tools' }, [
      el('button', { class: 'primary', type: 'submit' }, '保存进房特效'),
      btn('试听效果', () => post('/api/entrances/test', {
        uid: uidInput.value.trim(),
        sfxId: sfxSelect.value,
        ttsText: ttsInput.value.trim(),
        ttsVoice: voiceSelect.value,
        nickname: nickInput.value.trim() || '朋友',
      })),
    ]),
  ]);

  form.onsubmit = async event => {
    event.preventDefault();
    const res = await post('/api/entrances/rule', {
      uid: uidInput.value.trim(),
      nickname: nickInput.value.trim(),
      sfxId: sfxSelect.value,
      ttsText: ttsInput.value.trim(),
      ttsVoice: voiceSelect.value,
      enabled: true,
    });
    if (res) await loadSfxData(true);
  };

  const rules = Object.values(cfg.rules || {});
  const list = el('div', { class: 'entrance-list' }, rules.length ? rules.map(rule => {
    return el('div', { class: 'entrance-row' }, [
      el('div', { class: 'info' }, [
        el('div', { class: 'group' }, [
          el('b', {}, rule.nickname || '未命名成员'),
          el('small', {}, rule.uid.slice(0, 10) + '…'),
          rule.sfxId && el('em', {}, clipNameById(rule.sfxId)),
          rule.ttsText && el('em', { class: 'badge-soft' }, voiceLabel(rule.ttsVoice)),
          rule.ttsText && (rule.ttsVoice || sfxData.defaultVoice || 'edge') === 'local' && (
            rule.ttsCached
              ? el('em', { class: 'cache-ok' }, `⚡ 秒播已缓存 ${rule.ttsCachedMs ? fmtDur(rule.ttsCachedMs) : ''}`)
              : el('em', { class: 'amber' }, '待合成缓存')
          ),
        ]),
        el('p', {}, rule.ttsText ? `“${rule.ttsText}”` : '仅播放出场音效'),
      ]),
      el('div', { class: 'group' }, [
        btn('试听', () => post('/api/entrances/test', {
          uid: rule.uid,
          sfxId: rule.sfxId,
          ttsText: rule.ttsText,
          ttsVoice: rule.ttsVoice,
          nickname: rule.nickname || '朋友',
        })),
        rule.ttsText && (rule.ttsVoice || sfxData.defaultVoice || 'edge') === 'local' && btn(rule.ttsCached ? '重合成' : '预合成', async () => {
          toast(`正在预合成「${rule.nickname || rule.uid}」…`);
          if (await post('/api/entrances/precache', { uid: rule.uid })) await loadSfxData(true);
        }),
        btn('编辑', () => {
          memberSelect.value = members.some(m => m.uid === rule.uid) ? rule.uid : '__custom__';
          uidInput.value = rule.uid;
          nickInput.value = rule.nickname || '';
          sfxSelect.value = rule.sfxId || '';
          voiceSelect.value = rule.ttsVoice || sfxData.defaultVoice || 'edge';
          ttsInput.value = rule.ttsText || '';
          form.scrollIntoView({ behavior: 'smooth', block: 'center' });
          ttsInput.focus();
        }),
        btn('删除', async () => {
          if (!confirm(`删除「${rule.nickname || rule.uid}」的进房特效？`)) return;
          if (await post('/api/entrances/delete', { uid: rule.uid })) await loadSfxData(true);
        }),
      ]),
    ]);
  }) : [el('p', { class: 'empty' }, '还没有配置成员进房特效，选个熟人试试看吧。')]);

  return el('section', { class: 'hub-block stack' }, [
    el('div', { class: 'between' }, [
      el('div', {}, [
        el('h2', {}, ['进房专属欢迎语音 / 出场音效', el('small', {}, '防重连冷却 · 无需多塞机器人')]),
        !sfxData.speakbotEnabled && el('small', { class: 'amber' }, 'TTS 服务接口未连接：出场音效可用，欢迎语音暂不可用'),
      ]),
      el('div', { class: 'tools' }, [
        el('label', { class: 'group switch-label' }, [enableBox, '启用进房特效']),
        el('label', { class: 'group switch-label' }, [el('small', {}, '冷却(秒)'), cooldownInput]),
        btn('全部预合成', async () => {
          toast('正在批量预合成所有本地 TTS 欢迎语…');
          if (await post('/api/entrances/precache', { all: true })) await loadSfxData(true);
        }),
        saveCfgBtn,
      ]),
    ]),
    form,
    list,
  ]);
}

function renderSfxPage() {
  const root = $('sfx');
  const volValue = Number.isFinite(Number(state.sfxVolume)) ? state.sfxVolume : (sfxData.sfxVolume ?? 35);
  const volOut = el('output', { id: 'sfx-vol-out' }, volValue + '%');
  const volSlider = el('input', {
    id: 'sfx-volume', type: 'range', min: 0, max: 100, value: volValue, 'aria-label': '音效音量',
    oninput: () => {
      volOut.textContent = volSlider.value + '%';
      clearTimeout(sfxVolumeTimer);
      sfxVolumeTimer = setTimeout(() => post('/api/sfx/volume', { value: Number(volSlider.value) }), 160);
    },
  });

  const fileInput = el('input', {
    type: 'file', hidden: true,
    accept: '.mp3,.wav,.ogg,.m4a,.aac,.flac,.webm,.opus,audio/*',
    onchange: () => {
      if (fileInput.files?.[0]) openUploadModal(fileInput.files[0]);
      fileInput.value = '';
    },
  });
  const dropZone = el('div', {
    class: 'sfx-drop',
    tabIndex: 0,
    role: 'button',
    onclick: () => fileInput.click(),
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fileInput.click(); } },
  }, [
    fileInput,
    el('b', {}, '拖拽音频到此处上传，或点击选择文件'),
    el('small', {}, '支持 mp3 / wav / ogg / m4a / flac · 最大 5 MB · 自动截断 12s 并均衡响度'),
  ]);
  dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('over'); });
  dropZone.addEventListener('dragleave', () => dropZone.classList.remove('over'));
  dropZone.addEventListener('drop', e => {
    e.preventDefault();
    dropZone.classList.remove('over');
    if (e.dataTransfer?.files?.[0]) openUploadModal(e.dataTransfer.files[0]);
  });

  const cats = sfxCategories();
  const countByCat = new Map();
  for (const c of sfxData.clips) countByCat.set(c.category, (countByCat.get(c.category) || 0) + 1);
  const tabs = el('div', { class: 'tabs sfx-tabs', role: 'tablist' }, [
    btn([el('span', {}, '全部'), el('small', { class: 'tab-count' }, sfxData.clips.length)], () => {
      activeCategory = 'all';
      renderSfxPage();
    }, activeCategory === 'all' ? 'active' : ''),
    ...cats.map(cat => btn([
      el('span', {}, cat.name),
      el('small', { class: 'tab-count' }, countByCat.get(cat.id) || 0),
    ], () => {
      activeCategory = cat.id;
      renderSfxPage();
    }, activeCategory === cat.id ? 'active' : '')),
  ]);

  const visibleClips = activeCategory === 'all'
    ? sfxData.clips
    : sfxData.clips.filter(c => c.category === activeCategory);

  const grid = el('div', { class: 'sfx-grid' }, visibleClips.length ? visibleClips.map(clip => {
    const meta = [fmtDur(clip.durationMs), activeCategory === 'all' && categoryShort(clip.category)].filter(Boolean).join(' · ');
    const pad = el('div', { class: 'sfx-pad', 'data-clip-id': clip.id }, [
      el('button', {
        type: 'button',
        class: 'sfx-trigger',
        title: `播放「${clip.name}」${clip.hotkey ? `（快捷键 ${clip.hotkey.toUpperCase()}）` : ''}`,
        onclick: () => playClipById(clip.id),
      }, [
        clip.hotkey && el('kbd', {}, clip.hotkey.toUpperCase()),
        el('span', { class: 'sfx-emoji' }, clip.emoji || '🔊'),
        el('b', {}, clip.name),
        el('small', {}, meta),
      ]),
      btn('编辑', () => openEditClipModal(clip), 'sfx-edit', '编辑音效'),
    ]);
    return pad;
  }) : [hint(activeCategory === 'all' ? '暂无音效，拖一个音频文件进来试试。' : `「${categoryName(activeCategory)}」分类下暂无音效，拖入音频上传即可加入。`)]);

  root.replaceChildren(
    el('div', { class: 'between' }, [
      el('h1', {}, ['音效台', el('small', {}, '双轨混音直叠背景音乐，无需多塞机器人')]),
      el('div', { class: 'tools sfx-bar' }, [
        el('label', { class: 'group sfx-vol-wrap' }, [el('small', {}, '音效音量'), volSlider, volOut]),
        btn('停止音效', () => post('/api/sfx/stop')),
        btn('↻ 刷新', () => loadSfxData(true)),
      ]),
    ]),
    el('p', {}, '按键盘绑定键（如 1–0，非输入框状态）可在任意页面边听歌边触发音效；音量与背景音乐独立保存。'),
    tabs,
    grid,
    dropZone,
    buildEntranceSection(),
  );
}

function renderTtsPage() {
  const root = $('tts');
  const sb = hubInfo.speakbot || {};
  const voices = hubInfo.voices?.length ? hubInfo.voices : DEFAULT_VOICES;
  const statusText = !sb.enabled ? '未配置接口'
    : !sb.connected ? '离线'
      : sb.busy ? `朗读中 · 排队 ${sb.queued || 0}`
        : '在线待命';
  const statusClass = sb.enabled && sb.connected ? 'status-pill ok' : 'status-pill warn';

  const voiceCards = el('div', { class: 'voice-grid' }, voices.map(v => {
    const isDefault = sb.model === v.id;
    const isSelected = selectedVoice === v.id;
    return el('div', { class: `voice-card${isSelected ? ' selected' : ''}` }, [
      el('button', {
        type: 'button',
        class: 'voice-main',
        onclick: () => {
          selectedVoice = v.id;
          renderTtsPage();
        },
      }, [
        el('div', { class: 'between' }, [
          el('b', {}, v.name),
          isDefault && el('em', {}, '默认'),
        ]),
        el('small', {}, v.desc || v.id),
      ]),
      !isDefault && btn('设为默认', async () => {
        if (await post('/api/hub/speakbot/model', { model: v.id })) {
          selectedVoice = v.id;
          await loadHubInfo(true);
        }
      }, 'voice-set'),
    ]);
  }));

  const text = el('textarea', {
    rows: 4, maxLength: 240, value: ttsDraft,
    placeholder: '输入想让语音助手播报给频道听的话…（Ctrl / Cmd + Enter 发送）',
    oninput: () => { ttsDraft = text.value; },
  });
  const rawCheck = el('input', {
    type: 'checkbox', checked: ttsRaw,
    onchange: () => { ttsRaw = rawCheck.checked; },
  });
  const sendBtn = el('button', { class: 'primary', type: 'submit', disabled: !sb.enabled }, '发送朗读');
  const form = el('form', { class: 'hub-card stack' }, [
    text,
    el('div', { class: 'between' }, [
      el('label', { class: 'group switch-label' }, [rawCheck, '不加“XX说”前缀']),
      el('div', { class: 'tools' }, [
        btn('跳过当前', () => post('/api/hub/speakbot/skip'), '', '跳过当前朗读'),
        sendBtn,
      ]),
    ]),
  ]);
  const submitSpeak = async () => {
    const content = text.value.trim();
    if (!content) {
      toast('先输入要朗读的内容');
      text.focus();
      return;
    }
    sendBtn.disabled = true;
    const res = await post('/api/hub/speak', {
      text: content,
      voice: selectedVoice,
      raw: rawCheck.checked,
    });
    sendBtn.disabled = !sb.enabled;
    if (res) {
      ttsDraft = '';
      text.value = '';
      void loadHubInfo(true);
    }
  };
  form.onsubmit = event => {
    event.preventDefault();
    void submitSpeak();
  };
  text.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault();
      void submitSpeak();
    }
  });

  const activePresets = hubInfo.ttsPresets?.length ? hubInfo.ttsPresets : DEFAULT_TTS_PRESETS;
  const presets = el('div', { class: 'tools' }, activePresets.map(line =>
    btn(line, () => {
      ttsDraft = line;
      text.value = line;
      text.focus();
    }, 'chip')));

  root.replaceChildren(
    el('div', { class: 'between' }, [
      el('h1', {}, ['语音朗读', el('small', {}, '网页发语音 · 多音色可选，可在管理后台自定义')]),
      el('div', { class: 'tools' }, [
        el('span', { class: statusClass }, statusText),
        btn('↻ 刷新状态', () => loadHubInfo(true)),
      ]),
    ]),
    voiceCards,
    form,
    el('section', { class: 'stack' }, [
      el('small', {}, '快捷语录（点击填入）'),
      presets,
    ]),
  );
}


function fmtDurationStats(ms) {
  const mins = Math.round(Number(ms || 0) / 60000);
  if (mins < 60) return mins + ' 分钟';
  return (mins / 60).toFixed(1) + ' 小时';
}

async function loadStatsData(render = true) {
  try {
    const { data } = await req('/api/stats?scope=' + encodeURIComponent(statsScope));
    statsData = data;
    if (render && !$('stats').hidden) renderStatsPage();
  } catch (error) {
    if (render && !$('stats').hidden) {
      $('stats').replaceChildren(hint(error.message), btn('重试', () => loadStatsData(true)));
    }
  }
}

function rankCard(title, items, rowRenderer, emptyText = '暂无记录') {
  return el('div', { class: 'hub-card stack stat-card' }, [
    el('h2', { class: 'stat-card-title' }, title),
    items.length
      ? el('div', { class: 'stat-list' }, items.map((item, idx) =>
        el('div', { class: 'stat-row' }, [
          el('span', { class: `stat-rank${idx < 3 ? ' top' : ''}` }, idx + 1),
          ...rowRenderer(item, idx),
        ])))
      : el('p', { class: 'stat-empty' }, emptyText),
  ]);
}

function renderStatsPage() {
  const root = $('stats');
  if (!statsData) {
    root.replaceChildren(
      el('div', { class: 'between' }, [el('h1', {}, ['频道周报', el('small', {}, '正在加载统计…')])]),
      hint('正在统计在线时长、点歌与音效数据…'),
    );
    return;
  }
  const d = statsData;
  const autoBox = el('input', {
    type: 'checkbox',
    checked: Boolean(d.autoWeeklyReport),
    onchange: async () => {
      if (await post('/api/stats/settings', { autoWeeklyReport: autoBox.checked })) {
        await loadStatsData(true);
      }
    },
  });

  const tabs = el('div', { class: 'tabs sfx-tabs', role: 'tablist' }, [
    btn('本周', () => { statsScope = 'week'; void loadStatsData(true); }, statsScope !== 'all' ? 'active' : ''),
    btn('累计总榜', () => { statsScope = 'all'; void loadStatsData(true); }, statsScope === 'all' ? 'active' : ''),
  ]);

  const topActive = d.onlineLeaders[0]?.nickname || d.topSfxUsers[0]?.name || d.topRequesters[0]?.name || '—';
  const kpis = el('div', { class: 'kpi-grid' }, [
    el('div', { class: 'hub-card kpi-card' }, [
      el('small', {}, '在线总时长'),
      el('b', {}, fmtDurationStats(d.totals.onlineMs)),
      el('small', {}, `当前 ${d.onlineNowCount || 0} 人在线`),
    ]),
    el('div', { class: 'hub-card kpi-card' }, [
      el('small', {}, '点歌 / 播放数'),
      el('b', {}, `${d.totals.songs} 首`),
      el('small', {}, d.label),
    ]),
    el('div', { class: 'hub-card kpi-card' }, [
      el('small', {}, '音效触发数'),
      el('b', {}, `${d.totals.sfx} 次`),
      el('small', {}, d.topSfx[0] ? `最火：${d.topSfx[0].emoji}${d.topSfx[0].name}` : '待触发'),
    ]),
    el('div', { class: 'hub-card kpi-card' }, [
      el('small', {}, '最活跃成员'),
      el('b', {}, topActive),
      el('small', {}, '实时排除机器人'),
    ]),
  ]);

  const boards = el('div', { class: 'hub-grid-2' }, [
    rankCard('在线时长榜', d.onlineLeaders, x => [
      el('div', { class: 'info' }, [
        el('div', { class: 'group' }, [
          x.online && el('i', { class: 'live-dot', title: '当前在线' }),
          el('b', {}, x.nickname),
        ]),
      ]),
      el('span', { class: 'stat-val' }, fmtDurationStats(x.ms)),
    ], '等大家开麦挂着语音，每 30 秒自动累计一次。'),
    rankCard('音效达人榜', d.topSfxUsers, x => [
      el('div', { class: 'info' }, [
        el('b', {}, x.name),
        x.topClipName && el('small', {}, `最爱 ${x.topClipEmoji}${x.topClipName} (${x.topClipCount}次)`),
      ]),
      el('span', { class: 'stat-val' }, `${x.count} 次`),
    ], '触发过音效后会按昵称自动上榜。'),
    rankCard('热门音效榜', d.topSfx, x => [
      el('div', { class: 'info' }, [
        el('b', {}, `${x.emoji} ${x.name}`),
        el('small', {}, categoryShort(x.category)),
      ]),
      el('span', { class: 'stat-val' }, `${x.count} 次`),
    ], '还没有触发过音效。'),
    rankCard('循环最多单曲', d.topSongs, x => [
      el('div', { class: 'info' }, [
        el('b', {}, x.name),
        el('small', {}, x.artist || '—'),
      ]),
      el('span', { class: 'stat-val' }, `${x.count} 次`),
    ], '播放新歌曲后自动记录。'),
    rankCard('点歌达人榜', d.topRequesters, x => [
      el('div', { class: 'info' }, [el('b', {}, x.name)]),
      el('span', { class: 'stat-val' }, `${x.count} 首`),
    ], '点歌时带昵称即可计入。'),
  ]);

  root.replaceChildren(
    el('div', { class: 'between' }, [
      el('h1', {}, ['频道周报', el('small', {}, '在线时长 · 听歌循环 · 音效统计')]),
      el('div', { class: 'tools' }, [
        el('label', { class: 'group switch-label' }, [autoBox, '周一 9:00 自动发周报']),
        btn('发到 TS 频道', () => post('/api/stats/post', { scope: statsScope }), 'primary'),
        btn('↻ 刷新', () => loadStatsData(true)),
      ]),
    ]),
    tabs,
    kpis,
    boards,
  );
}

let screenPromise = null;
let screenMod = null;

function ensureScreen() {
  if (screenMod) return Promise.resolve(screenMod);
  if (!screenPromise) {
    screenPromise = import('./screen.js').then(mod => {
      screenMod = mod;
      screenApi = mod.initScreen({
        go: navGo,
        getClips: () => sfxData.clips,
        playClip: playClipById,
        copyText,
      });
      if (hubLoaded) screenApi.updateConfig(hubInfo);
      return mod;
    }).catch(err => {
      screenPromise = null;
      toast('加载屏幕共享模块失败：' + (err?.message || err));
      throw err;
    });
  }
  return screenPromise;
}

export function showHubPage(name) {
  screenApi?.onPageChange(name);
  if (name === 'sfx') {
    renderSfxPage();
    void loadSfxData(true);
  } else if (name === 'tts') {
    renderTtsPage();
    void loadHubInfo(true);
  } else if (name === 'screen') {
    void ensureScreen().then(mod => {
      if (!$('screen').hidden) mod.showScreenPage();
      void loadHubInfo(false);
    }).catch(() => {});
  } else if (name === 'stats') {
    renderStatsPage();
    void loadStatsData(true);
  }
}

export function initHub(goFn) {
  if (typeof goFn === 'function') navGo = goFn;
  watch('controlsSig', s => {
    if (typeof s.sfxVolume !== 'number') return;
    sfxData.sfxVolume = s.sfxVolume;
    const slider = $('sfx-volume');
    const out = $('sfx-vol-out');
    if (slider && document.activeElement !== slider) slider.value = s.sfxVolume;
    if (out) out.textContent = s.sfxVolume + '%';
  });
  return {
    load() {
      void loadSfxData(false);
      void loadHubInfo(false);
    },
    reload() {
      hubLoaded = false;
      void loadSfxData(true);
      void loadHubInfo(true);
    },
    onPageChange(name) {
      screenApi?.onPageChange(name);
    },
  };
}
