export const $ = id => document.getElementById(id);

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null) continue;
    if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2), value);
    else if (key === 'class') node.className = value;
    else if (key.startsWith('aria-') || key.startsWith('data-')) node.setAttribute(key, value);
    else node[key] = value;
  }
  for (const child of [children].flat()) {
    if (child != null && child !== false) node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

export const storage = {
  get(key) { try { return localStorage.getItem(key); } catch { return null; } },
  set(key, value) { try { localStorage.setItem(key, value); } catch {} },
};

export let nickname = storage.get('ts_music_nick') || '';
export function identify(name) {
  nickname = String(name || '').trim().slice(0, 20);
  storage.set('ts_music_nick', nickname);
}
function headers() {
  return { 'X-Music-User': encodeURIComponent(nickname.replace(/[\ud800-\udfff]/gu, '�')) };
}
function checkAuth(response, path) {
  if (response.status === 401 && path !== '/api/auth/login') {
    window.dispatchEvent(new Event('auth-required'));
  }
}

export async function req(path, body, signal) {
  const options = { headers: headers(), signal, cache: 'no-store' };
  if (body !== undefined) {
    options.method = 'POST';
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  checkAuth(response, path);
  const result = await response.json();
  if (!response.ok || !result.ok) {
    const err = new Error(result.error || result.message || '请求失败');
    err.status = response.status;
    throw err;
  }
  return result;
}

// Fetch streams allow the same identity header as JSON requests. The server
// emits one data line per snapshot, plus a comment heartbeat every 20s.
export function connectSSE(onState, onConnection) {
  let controller, retry, watchdog, delay = 1000;
  function disconnect() {
    clearTimeout(retry);
    clearTimeout(watchdog);
    controller?.abort();
    onConnection(false);
  }
  async function connect() {
    disconnect();
    const session = controller = new AbortController();
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => session.abort(), 45000);
    };
    arm();
    try {
      const response = await fetch('/events', {
        headers: { ...headers(), Accept: 'text/event-stream' },
        signal: session.signal, cache: 'no-store',
      });
      checkAuth(response, '/events');
      if (!response.ok) throw new Error(response.statusText);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let synced = false;
      while (session === controller) {
        const { value, done } = await reader.read();
        if (done || session.signal.aborted) break;
        arm();
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split(/\r?\n\r?\n/);
        buffer = frames.pop();
        for (const frame of frames) {
          if (!/^event: *state\r?$/m.test(frame)) continue;
          const json = frame.match(/^data: *(.*)$/m)?.[1];
          if (!json) continue;
          onState(JSON.parse(json));
          if (!synced) onConnection(true);
          synced = true;
          delay = 1000;
        }
      }
    } catch (error) {
      if (!session.signal.aborted) console.warn('实时同步中断', error);
    } finally {
      if (session === controller) {
        disconnect();
        // A proxy may drop streaming responses while JSON is still reachable.
        // Discard a late snapshot if a newer connection has already started.
        req('/api/status').then(({ data }) => {
          if (session === controller && data) onState(data);
        }).catch(() => {});
        retry = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 30000);
      }
    }
  }
  function recover() { if (!document.hidden) connect(); }
  document.addEventListener('visibilitychange', recover);
  window.addEventListener('online', recover);
  connect();
  return () => {
    disconnect();
    controller = null;
    document.removeEventListener('visibilitychange', recover);
    window.removeEventListener('online', recover);
  };
}

export function coverSrc(track) {
  if (!track || track.isLive) return '';
  if (track.coverUrl && !String(track.id).startsWith('mdl:')) {
    return '/api/cover?url=' + encodeURIComponent(track.coverUrl);
  }
  return track.id == null ? '' : '/api/cover?id=' + encodeURIComponent(track.id);
}
export function fmtMs(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000) || 0);
  const minutes = Math.floor(seconds / 60);
  const pad = n => String(n).padStart(2, '0');
  return (minutes >= 60 ? Math.floor(minutes / 60) + ':' + pad(minutes % 60) : minutes) + ':' + pad(seconds % 60);
}
export function ago(ts) {
  if (!ts) return '—';
  const minutes = Math.floor((Date.now() - ts) / 60000);
  if (minutes < 60) return minutes < 1 ? '刚刚' : minutes + '分钟前';
  const d = new Date(ts);
  const day = d.toDateString() === new Date().toDateString() ? '' : `${d.getMonth()+1}/${d.getDate()} `;
  return day + d.toTimeString().slice(0, 5);
}
