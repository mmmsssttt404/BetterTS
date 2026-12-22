// Lightweight Canvas album-art palette extractor (YesPlayMusic / Cider ambient glow).
// Zero external dependencies; works cleanly against same-origin /api/cover proxy images.
const DEFAULT_PRIMARY = '232, 46, 72';
const DEFAULT_SECONDARY = '112, 92, 236';

let lastUrl = '';
const cache = new Map();

function applyVars(primary, secondary) {
  const root = document.documentElement.style;
  root.setProperty('--art-rgb', primary);
  root.setProperty('--art2-rgb', secondary);
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h /= 6;
  }
  return [h * 360, s, l];
}

function extractPalette(img) {
  const size = 24;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, size, size);
  const { data } = ctx.getImageData(0, 0, size, size);

  const buckets = new Map();
  for (let i = 0; i < data.length; i += 4) {
    const a = data[i + 3];
    if (a < 180) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const [h, s, l] = rgbToHsl(r, g, b);
    if (l < 0.14 || l > 0.88) continue;
    const key = Math.floor(h / 24);
    const weight = 0.25 + s * 2.2 * (1 - Math.abs(l - 0.5));
    const cur = buckets.get(key) || { w: 0, r: 0, g: 0, b: 0 };
    cur.w += weight;
    cur.r += r * weight;
    cur.g += g * weight;
    cur.b += b * weight;
    buckets.set(key, cur);
  }
  const ranked = [...buckets.entries()]
    .sort((a, b) => b[1].w - a[1].w)
    .map(([, v]) => `${Math.round(v.r / v.w)}, ${Math.round(v.g / v.w)}, ${Math.round(v.b / v.w)}`);

  return {
    primary: ranked[0] || DEFAULT_PRIMARY,
    secondary: ranked[1] || ranked[0] || DEFAULT_SECONDARY,
  };
}

export function applyCoverTheme(url) {
  const target = String(url || '').trim();
  if (target === lastUrl) return;
  lastUrl = target;
  if (!target) {
    applyVars(DEFAULT_PRIMARY, DEFAULT_SECONDARY);
    return;
  }
  if (cache.has(target)) {
    const p = cache.get(target);
    applyVars(p.primary, p.secondary);
    return;
  }
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.decoding = 'async';
  img.onload = () => {
    try {
      const palette = extractPalette(img);
      if (cache.size >= 40) cache.delete(cache.keys().next().value);
      cache.set(target, palette);
      if (lastUrl === target) applyVars(palette.primary, palette.secondary);
    } catch {
      if (lastUrl === target) applyVars(DEFAULT_PRIMARY, DEFAULT_SECONDARY);
    }
  };
  img.onerror = () => {
    if (lastUrl === target) applyVars(DEFAULT_PRIMARY, DEFAULT_SECONDARY);
  };
  img.src = target;
}
