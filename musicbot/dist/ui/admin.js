// Admin Console (/admin): overview, dynamic site/preset editor, audio defaults, channels/members, logs & maintenance.
import { $, el, req } from './api.js';
import { sessionMeta, setSessionMeta } from './store.js';
import { btn, hint, post, toast } from './components.js';

let activeTab = 'overview';
let overviewData = null;
let settingsData = null;
let clientsData = null;
let logsData = [];
let logLevel = 'all';
let navGo = () => {};
let onSettingsSaved = () => {};

function fmtUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d} 天 ${h} 小时`;
  if (h > 0) return `${h} 小时 ${m} 分钟`;
  return `${m} 分钟`;
}

function statusBadge(ok, okLabel = '已配置', offLabel = '未配置') {
  return el('span', { class: `status-pill ${ok ? 'ok' : 'warn'}` }, ok ? okLabel : offLabel);
}

function renderElevationGate(root, message = '') {
  const passInput = el('input', {
    type: 'password',
    placeholder: '输入管理员口令（MUSIC_UI_ADMIN_PASS）',
    autocomplete: 'current-password',
    required: true,
  });
  const submit = el('button', { class: 'primary', type: 'submit' }, '验证进入管理后台');
  const errEl = el('small', { class: 'amber', role: 'alert' }, message);
  const form = el('form', { class: 'hub-card stack admin-gate' }, [
    el('h2', {}, '需要管理员权限'),
    el('p', {}, '当前会话为普通成员角色。输入管理员口令即可解锁系统总览、站点预设、频道公告、日志与维护操作。'),
    passInput,
    el('div', { class: 'tools' }, [submit]),
    errEl,
  ]);
  form.onsubmit = async (e) => {
    e.preventDefault();
    submit.disabled = true;
    errEl.textContent = '';
    try {
      const res = await req('/api/auth/login', { pass: passInput.value });
      if (res.role !== 'admin') {
        errEl.textContent = '该口令不是管理员口令';
        return;
      }
      setSessionMeta({ role: 'admin' });
      toast('已切换为管理员权限');
      await loadAndRender();
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      submit.disabled = false;
    }
  };
  root.replaceChildren(
    el('div', { class: 'between' }, [el('h1', {}, ['管理后台', el('small', {}, '/admin')])]),
    form,
  );
}

function renderOverviewTab() {
  if (!overviewData) return hint('正在加载系统总览…');
  const { runtime, teamspeak: ts, security, integrations, counts } = overviewData;
  const wq = ts.webQuery || {};

  const kpis = el('div', { class: 'kpi-grid' }, [
    el('div', { class: 'hub-card kpi-card' }, [
      el('small', {}, 'TeamSpeak 状态'),
      el('b', {}, ts.connected ? '在线' : '离线'),
      el('small', {}, `${ts.serverGeneration.toUpperCase()} · ${ts.channelName || '未入频道'}`),
    ]),
    el('div', { class: 'hub-card kpi-card' }, [
      el('small', {}, '运行内存 / 时长'),
      el('b', {}, `${runtime.rssMb} MB`),
      el('small', {}, `已运行 ${fmtUptime(runtime.uptimeSec)}`),
    ]),
    el('div', { class: 'hub-card kpi-card' }, [
      el('small', {}, '听众 / 在线客户端'),
      el('b', {}, `${ts.humanListeners} / ${ts.onlineClients}`),
      el('small', {}, `队列 ${counts.queue} · 历史 ${counts.history}`),
    ]),
    el('div', { class: 'hub-card kpi-card' }, [
      el('small', {}, '素材与成员'),
      el('b', {}, `${counts.sfxClips} 音效`),
      el('small', {}, `${counts.members} 成员 · ${counts.entranceRules} 进房规则`),
    ]),
  ]);

  const secRows = [
    ['强制口令登录 (MUSIC_UI_REQUIRE_AUTH)', security.requireAuth, '已开启', '仅公网拦截'],
    ['成员口令 (MUSIC_UI_PASS)', security.hasMemberPass, '已设置', '未设置'],
    ['管理员隔离 (MUSIC_UI_ADMIN_PASS)', security.hasAdminPass, '双角色', '单口令'],
    ['URL 魔法链接 (ALLOW_URL_PASS)', !security.allowUrlPass, '已禁用(安全)', '已启用'],
  ].map(([label, good, okText, offText]) =>
    el('div', { class: 'admin-kv' }, [el('span', {}, label), statusBadge(good, okText, offText)]));

  const intRows = [
    ['TS 原生 WebQuery', wq.configured ? wq.reachable : false, wq.configured ? (wq.reachable ? '已连通' : '不可达') : '未配置', wq.configured ? '异常' : '未配置'],
    ['SpeakBot TTS 桥接', integrations.speakbotConfigured, '已配置', '未配置'],
    ['本地 GPT-SoVITS', integrations.localTtsConfigured, '已配置', '未配置'],
    ['Musicdl 伴生源', integrations.musicdlConfigured, '已配置', '未配置'],
    ['Navidrome 本地曲库', integrations.navidromeConfigured, '已配置', '未配置'],
    ['外网代理 (YT_PROXY)', integrations.ytProxyConfigured, '已配置', '直连'],
    ['Screego 备用共享', integrations.screegoConfigured, '已配置', '未配置'],
  ].map(([label, ok, okText, offText]) =>
    el('div', { class: 'admin-kv' }, [el('span', {}, label), statusBadge(ok, okText, offText)]));

  return el('div', { class: 'stack admin-stack' }, [
    kpis,
    el('div', { class: 'hub-grid-2' }, [
      el('div', { class: 'hub-card stack' }, [
        el('h2', { class: 'stat-card-title' }, '运行时与服务端'),
        el('div', { class: 'admin-kv' }, [el('span', {}, 'Node.js / 平台'), el('b', {}, `${runtime.nodeVersion} · ${runtime.platform}`)]),
        el('div', { class: 'admin-kv' }, [el('span', {}, 'Heap 已用'), el('b', {}, `${runtime.heapUsedMb} MB`)]),
        el('div', { class: 'admin-kv' }, [el('span', {}, '机器人昵称'), el('b', {}, ts.nickname || '—')]),
        el('div', { class: 'admin-kv' }, [el('span', {}, '服务端版本'), el('b', {}, ts.serverVersion || '—')]),
        wq.configured && el('div', { class: 'admin-kv' }, [
          el('span', {}, 'WebQuery 实例'),
          el('b', {}, wq.reachable ? `${wq.name || 'OK'} (${wq.clientsOnline} 在线)` : (wq.error || '连接失败')),
        ]),
        el('div', { class: 'tools' }, [
          btn('检测 WebQuery', async () => {
            try {
              const { data } = await req('/api/webquery/health');
              toast(data.configured ? `WebQuery 正常：${data.name || 'OK'}` : '未配置 TS_WEBQUERY_URL');
              await loadAndRender();
            } catch (e) { toast(e.message); }
          }),
          btn('↻ 刷新状态', () => void loadAndRender()),
        ]),
      ]),
      el('div', { class: 'hub-card stack' }, [
        el('h2', { class: 'stat-card-title' }, '安全态势'),
        ...secRows,
        el('small', {}, '口令与 API Key 仅通过环境变量 / Secret 文件注入，绝不落盘到前端配置。'),
      ]),
    ]),
    el('div', { class: 'hub-card stack' }, [
      el('h2', { class: 'stat-card-title' }, '外部集成与可选能力'),
      el('div', { class: 'admin-grid-2' }, intRows),
    ]),
  ]);
}

function makePresetEditor(title, columns, rows, onChange) {
  const listEl = el('div', { class: 'stack admin-rows' });
  const draw = () => {
    listEl.replaceChildren(...rows.map((row, idx) =>
      el('div', { class: 'admin-row' }, [
        ...columns.map(col => el('input', {
          value: row[col.key] || '',
          placeholder: col.placeholder,
          maxLength: col.maxLength || 48,
          oninput: (e) => { row[col.key] = e.target.value; },
        })),
        btn('删', () => { rows.splice(idx, 1); draw(); onChange(); }, 'danger'),
      ])));
  };
  draw();
  return el('div', { class: 'hub-card stack' }, [
    el('div', { class: 'between' }, [
      el('h2', { class: 'stat-card-title' }, title),
      btn('+ 新增一项', () => {
        const empty = {};
        for (const col of columns) empty[col.key] = '';
        rows.push(empty);
        draw();
        onChange();
      }),
    ]),
    listEl,
  ]);
}

function renderSettingsTab() {
  if (!settingsData) return hint('正在加载站点与预设配置…');
  const s = structuredClone(settingsData.settings);
  const eff = settingsData.effective || {};

  const siteTitle = el('input', { value: s.siteTitle || '', maxLength: 48, placeholder: 'BetterTS · TeamSpeak 音乐盒' });
  const botNick = el('input', { value: s.botNickname || eff.botNickname || '', maxLength: 30, placeholder: '点歌台 / MusicBot' });
  const botPattern = el('input', { value: s.botNamePattern || '', maxLength: 200, placeholder: '留空使用默认通用正则，如 ^(MusicBot|AIBot|TTSBot)' });
  const publicUrl = el('input', { value: s.publicUiUrl || '', placeholder: eff.publicUiUrl || 'https://music.example.com' });
  const shortUrl = el('input', { value: s.shortUiUrl || '', placeholder: eff.shortUiUrl || 'http://music.local' });
  const screegoUrl = el('input', { value: s.screegoUrl || '', placeholder: eff.screegoUrl || 'https://screen.example.com/' });
  const localTts = el('input', { value: s.localTtsEndpoint || '', placeholder: eff.localTtsEndpoint || 'http://127.0.0.1:9880/' });
  const defaultVoice = el('select', {}, (s.ttsVoices || []).map(v =>
    el('option', { value: v.id, selected: v.id === s.defaultTtsVoice }, `${v.name} (${v.id})`)));
  const ttsPresetsText = el('textarea', {
    rows: 4,
    value: (s.ttsPresets || []).join('\n'),
    placeholder: '每行一条快捷语录',
  });

  const screenRows = (s.screenPresets || []).map(x => ({ ...x }));
  const catRows = (s.sfxCategories || []).map(x => ({ ...x }));
  const voiceRows = (s.ttsVoices || []).map(x => ({ ...x }));

  const saveAll = async (e) => {
    e?.preventDefault();
    const res = await post('/api/admin/settings', {
      siteTitle: siteTitle.value.trim(),
      botNickname: botNick.value.trim(),
      botNamePattern: botPattern.value.trim(),
      publicUiUrl: publicUrl.value.trim(),
      shortUiUrl: shortUrl.value.trim(),
      screegoUrl: screegoUrl.value.trim(),
      localTtsEndpoint: localTts.value.trim(),
      defaultTtsVoice: defaultVoice.value,
      screenPresets: screenRows,
      sfxCategories: catRows,
      ttsVoices: voiceRows,
      ttsPresets: ttsPresetsText.value.split('\n').map(x => x.trim()).filter(Boolean),
    });
    if (res) {
      settingsData = { settings: res.data.settings, effective: eff };
      document.title = res.data.settings.siteTitle;
      setSessionMeta({
        siteTitle: res.data.settings.siteTitle,
        publicUiUrl: res.data.settings.publicUiUrl || eff.publicUiUrl || '',
        screegoUrl: res.data.settings.screegoUrl || eff.screegoUrl || '',
      });
      onSettingsSaved();
    }
  };

  return el('form', { class: 'stack admin-stack', onsubmit: saveAll }, [
    el('div', { class: 'hub-card stack' }, [
      el('h2', { class: 'stat-card-title' }, '基础品牌与入口地址'),
      el('div', { class: 'hub-grid-2' }, [
        el('label', { class: 'field' }, [el('small', {}, '站点标题'), siteTitle]),
        el('label', { class: 'field' }, [el('small', {}, '机器人昵称（重连生效）'), botNick]),
        el('label', { class: 'field' }, [el('small', {}, '公网访问 URL（覆盖环境变量）'), publicUrl]),
        el('label', { class: 'field' }, [el('small', {}, '内网短链 URL'), shortUrl]),
        el('label', { class: 'field' }, [el('small', {}, 'Screego 备用共享 URL'), screegoUrl]),
        el('label', { class: 'field' }, [el('small', {}, '本地 GPT-SoVITS 端点'), localTts]),
      ]),
      el('label', { class: 'field' }, [el('small', {}, '忽略机器人昵称正则（统计与无人暂停过滤）'), botPattern]),
    ]),
    makePresetEditor('屏幕共享预设房间', [
      { key: 'emoji', placeholder: '图标', maxLength: 4 },
      { key: 'room', placeholder: '房间 slug (如 lobby)', maxLength: 40 },
      { key: 'label', placeholder: '显示名称 (如 大厅)', maxLength: 24 },
    ], screenRows, () => {}),
    makePresetEditor('音效台分类', [
      { key: 'id', placeholder: '分类 ID (英文/数字)', maxLength: 24 },
      { key: 'name', placeholder: '分类名称', maxLength: 24 },
    ], catRows, () => {}),
    makePresetEditor('语音朗读音色槽位', [
      { key: 'id', placeholder: 'ID (edge/local/fish)', maxLength: 24 },
      { key: 'name', placeholder: '名称', maxLength: 24 },
      { key: 'desc', placeholder: '说明', maxLength: 60 },
    ], voiceRows, () => {}),
    el('div', { class: 'hub-card stack' }, [
      el('h2', { class: 'stat-card-title' }, '朗读默认设置与快捷语录'),
      el('label', { class: 'field' }, [el('small', {}, '默认音色'), defaultVoice]),
      el('label', { class: 'field' }, [el('small', {}, '快捷语录（每行一条）'), ttsPresetsText]),
    ]),
    el('div', { class: 'tools' }, [
      el('button', { class: 'primary', type: 'submit' }, '保存站点与预设'),
      btn('重置未保存更改', () => void loadAndRender()),
    ]),
  ]);
}

function renderAudioTab() {
  if (!overviewData) return hint('正在加载音频策略…');
  const a = overviewData.audio;
  const vol = el('input', { type: 'number', min: 0, max: 100, value: a.volume ?? 100 });
  const sfxVol = el('input', { type: 'number', min: 0, max: 100, value: a.sfxVolume ?? 35 });
  const loudness = el('select', {}, (a.loudnessModes || ['off', 'dynaudnorm', 'r128']).map(m =>
    el('option', { value: m, selected: m === a.loudnessMode }, m === 'off' ? '关闭' : m === 'dynaudnorm' ? '动态均衡 (dynaudnorm)' : 'EBU R128 自动响度')));
  const dsp = el('select', {}, (a.dspPresets || []).map(p =>
    el('option', { value: p.id, selected: p.id === a.dspPreset }, `${p.label}${p.desc ? ` · ${p.desc}` : ''}`)));
  const duckEnabled = el('input', { type: 'checkbox', checked: Boolean(a.duckingEnabled) });
  const duckLevel = el('input', { type: 'number', min: 15, max: 80, step: 5, value: Math.round((a.duckLevel ?? 0.35) * 100) });
  const idlePause = el('select', {}, [0, 5, 10, 15, 30, 60].map(m =>
    el('option', { value: String(m), selected: Number(a.idlePauseMinutes) === m }, m === 0 ? '关闭' : `${m} 分钟`)));
  const fairQueue = el('input', { type: 'checkbox', checked: Boolean(a.fairQueue) });
  const autoRadio = el('input', { type: 'checkbox', checked: Boolean(a.autoRadio) });

  const form = el('form', { class: 'hub-card stack admin-stack' }, [
    el('h2', { class: 'stat-card-title' }, '全局播放与混音默认策略'),
    el('div', { class: 'hub-grid-2' }, [
      el('label', { class: 'field' }, [el('small', {}, '音乐音量 (0–100)'), vol]),
      el('label', { class: 'field' }, [el('small', {}, '音效音量 (0–100)'), sfxVol]),
      el('label', { class: 'field' }, [el('small', {}, '响度均衡模式'), loudness]),
      el('label', { class: 'field' }, [el('small', {}, '实时 DSP 预设'), dsp]),
      el('label', { class: 'field' }, [el('small', {}, '人声闪避压低至 (%)'), duckLevel]),
      el('label', { class: 'field' }, [el('small', {}, '无人自动暂停'), idlePause]),
    ]),
    el('div', { class: 'tools' }, [
      el('label', { class: 'group switch-label' }, [duckEnabled, '启用人声闪避']),
      el('label', { class: 'group switch-label' }, [fairQueue, '启用公平轮排']),
      el('label', { class: 'group switch-label' }, [autoRadio, '启用相似续播']),
    ]),
    el('div', { class: 'tools' }, [el('button', { class: 'primary', type: 'submit' }, '应用并保存策略')]),
    el('small', {}, '提示：切换响度模式或 DSP 预设会短暂重建 FFmpeg 管道（约 0.5–1 秒）。'),
  ]);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const res = await post('/api/admin/audio-defaults', {
      volume: Number(vol.value),
      sfxVolume: Number(sfxVol.value),
      loudnessMode: loudness.value,
      dspPreset: dsp.value,
      duckingEnabled: duckEnabled.checked,
      duckLevel: Number(duckLevel.value) / 100,
      idlePauseMinutes: Number(idlePause.value),
      fairQueue: fairQueue.checked,
      autoRadio: autoRadio.checked,
    });
    if (res) await loadAndRender();
  };
  return form;
}

function renderChannelsTab() {
  if (!clientsData) return hint('正在读取频道与成员…');
  const chSelect = el('select', {}, (clientsData.channels || []).map(c =>
    el('option', { value: c.id, selected: String(c.id) === String(clientsData.currentChannelId) },
      `${c.parentId && c.parentId !== '0' ? '↳ ' : ''}${c.name} (${c.codecName})`)));
  const chPass = el('input', { type: 'password', placeholder: '频道密码（选填）', autocomplete: 'off' });
  const annInput = el('textarea', { rows: 2, maxLength: 600, placeholder: '向机器人当前所在频道发送公告…' });

  const onlineRows = (clientsData.clients || []).map(c =>
    el('div', { class: 'stat-row' }, [
      el('div', { class: 'info' }, [
        el('div', { class: 'group' }, [
          el('b', {}, c.nickname || '—'),
          c.isBot && el('em', {}, '机器人'),
          c.type !== 0 && el('em', {}, 'Query'),
        ]),
        el('small', {}, `${c.channelName || '未知频道'}${c.uid ? ` · ${c.uid.slice(0, 12)}…` : ''}`),
      ]),
    ]));

  const seenRows = (clientsData.seenMembers || []).slice(0, 40).map(m =>
    el('div', { class: 'stat-row' }, [
      el('div', { class: 'info' }, [
        el('b', {}, m.nickname || '未命名'),
        el('small', {}, `${m.uid.slice(0, 16)}… · 最近出现 ${new Date(m.lastSeen || 0).toLocaleString()}`),
      ]),
      btn('配置进房特效', () => navGo('sfx')),
    ]));

  return el('div', { class: 'stack admin-stack' }, [
    el('div', { class: 'hub-grid-2' }, [
      el('form', {
        class: 'hub-card stack',
        onsubmit: async (e) => {
          e.preventDefault();
          if (await post('/api/admin/ts/move', { channelId: chSelect.value, password: chPass.value })) {
            await loadAndRender();
          }
        },
      }, [
        el('h2', { class: 'stat-card-title' }, '切换机器人频道'),
        chSelect,
        chPass,
        el('button', { class: 'primary', type: 'submit' }, '移动并记住频道'),
      ]),
      el('form', {
        class: 'hub-card stack',
        onsubmit: async (e) => {
          e.preventDefault();
          if (await post('/api/admin/ts/broadcast', { text: annInput.value.trim() })) {
            annInput.value = '';
          }
        },
      }, [
        el('h2', { class: 'stat-card-title' }, '发送频道公告'),
        annInput,
        el('button', { class: 'primary', type: 'submit' }, '发送到当前频道'),
      ]),
    ]),
    el('div', { class: 'hub-grid-2' }, [
      el('div', { class: 'hub-card stack' }, [
        el('h2', { class: 'stat-card-title' }, `当前在线客户端 (${onlineRows.length})`),
        onlineRows.length ? el('div', { class: 'stat-list' }, onlineRows) : hint('暂无在线客户端'),
      ]),
      el('div', { class: 'hub-card stack' }, [
        el('h2', { class: 'stat-card-title' }, `历史成员记录 (${seenRows.length})`),
        seenRows.length ? el('div', { class: 'stat-list' }, seenRows) : hint('成员进房后自动记录'),
      ]),
    ]),
  ]);
}

function renderLogsTab() {
  const levelTabs = el('div', { class: 'tools' }, [
    ...[['all', '全部'], ['info', 'INFO'], ['warn', 'WARN'], ['error', 'ERROR']].map(([id, label]) =>
      btn(label, async () => { logLevel = id; await loadLogs(); drawAdmin(); }, logLevel === id ? 'primary' : '')),
    btn('↻ 刷新日志', async () => { await loadLogs(); drawAdmin(); }),
  ]);

  const maint = el('div', { class: 'hub-card stack' }, [
    el('h2', { class: 'stat-card-title' }, '快捷维护操作'),
    el('div', { class: 'tools' }, [
      btn('清理封面缓存', async () => { if (await post('/api/admin/maintenance', { action: 'clear_cover_cache' })) await loadAndRender(); }),
      btn('清理歌词缓存', async () => { if (await post('/api/admin/maintenance', { action: 'clear_lyrics_cache' })) await loadAndRender(); }),
      btn('重置进房冷却', () => post('/api/admin/maintenance', { action: 'clear_cooldowns' })),
      btn('清空队列', async () => { if (confirm('确认清空当前播放队列？')) await post('/api/admin/maintenance', { action: 'clear_queue' }); }, 'danger'),
      btn('清空播放历史', async () => { if (confirm('确认清空全部播放历史？')) await post('/api/admin/maintenance', { action: 'clear_history' }); }, 'danger'),
    ]),
  ]);

  const lines = logsData.length
    ? logsData.map(item => el('div', { class: `admin-log ${item.level}` }, [
      el('time', {}, new Date(item.ts).toLocaleTimeString()),
      el('span', { class: 'log-lvl' }, item.level.toUpperCase()),
      el('code', {}, item.message),
    ]))
    : [hint('暂无匹配日志')];

  return el('div', { class: 'stack admin-stack' }, [
    maint,
    el('div', { class: 'hub-card stack' }, [
      el('div', { class: 'between' }, [el('h2', { class: 'stat-card-title' }, '脱敏实时日志（最近 200 条）'), levelTabs]),
      el('div', { class: 'admin-logs' }, lines),
    ]),
  ]);
}

async function loadLogs() {
  const { data } = await req(`/api/admin/logs?limit=120&level=${encodeURIComponent(logLevel)}`);
  logsData = data.items || [];
}

function drawAdmin() {
  const root = $('admin');
  if (!root) return;
  if (sessionMeta.role !== 'admin') {
    renderElevationGate(root);
    return;
  }
  const tabs = [
    ['overview', '总览与状态'],
    ['settings', '站点与预设'],
    ['audio', '音频与策略'],
    ['channels', '频道与成员'],
    ['logs', '日志与维护'],
  ];
  const bar = el('div', { class: 'tabs sfx-tabs', role: 'tablist' }, tabs.map(([id, label]) =>
    btn(label, async () => {
      activeTab = id;
      if (id === 'logs') await loadLogs().catch(() => {});
      drawAdmin();
    }, activeTab === id ? 'active' : '')));

  let body;
  if (activeTab === 'overview') body = renderOverviewTab();
  else if (activeTab === 'settings') body = renderSettingsTab();
  else if (activeTab === 'audio') body = renderAudioTab();
  else if (activeTab === 'channels') body = renderChannelsTab();
  else body = renderLogsTab();

  root.replaceChildren(
    el('div', { class: 'between' }, [
      el('h1', {}, ['管理后台', el('small', {}, '系统监控 · 动态预设 · 策略维护')]),
      btn('返回点歌台', () => navGo('home')),
    ]),
    bar,
    body,
  );
}

async function loadAndRender() {
  const root = $('admin');
  if (!root) return;
  if (sessionMeta.role !== 'admin') {
    renderElevationGate(root);
    return;
  }
  try {
    const [ov, st, cl] = await Promise.all([
      req('/api/admin/overview'),
      req('/api/admin/settings'),
      req('/api/admin/ts/clients'),
    ]);
    overviewData = ov.data;
    settingsData = st.data;
    clientsData = cl.data;
    if (activeTab === 'logs') await loadLogs();
    drawAdmin();
  } catch (err) {
    if (err.status === 403 || /管理员/.test(err.message)) {
      renderElevationGate(root, err.message);
      return;
    }
    root.replaceChildren(hint(err.message), btn('重试', () => void loadAndRender()));
  }
}

export function initAdmin(goFn, reloadHubFn) {
  if (typeof goFn === 'function') navGo = goFn;
  if (typeof reloadHubFn === 'function') onSettingsSaved = reloadHubFn;
  return {
    show() {
      drawAdmin();
      void loadAndRender();
    },
  };
}
