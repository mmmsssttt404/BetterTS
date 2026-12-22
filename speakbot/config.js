import { readFileSync } from "node:fs";
import { isTtsModel, TTS_MODELS } from "./model-state.js";

const CONFIG_PATH = process.env.TS3SPEAKBOT_CONFIG ?? "/etc/ts3speakbot/config.json";

const DEFAULTS = Object.freeze({
  serverHost: "127.0.0.1",
  serverPort: 9987,
  nickname: "朗读助手",
  serverPassword: "",
  defaultChannel: "",
  defaultChannelPassword: "",
  avatarPath: "",
  localAvatarPath: "",
  edgeAvatarPath: "",
  fishAvatarPath: "",
  modelStatePath: "/var/lib/ts3speakbot/model.json",
  defaultTtsModel: "edge",
  edgeTtsPath: "/opt/ts3speakbot/venv/bin/edge-tts",
  fishApiKeyPath: "/etc/ts3speakbot/fish-api-key",
  fishProxyUrl: "",
  fishTtsEndpoint: "https://api.fish.audio/v1/tts",
  fishReferenceId: "",
  fishTtsModel: "s2-pro",
  voice: "zh-CN-XiaoxiaoNeural",
  rate: "+0%",
  volume: "+0%",
  pitch: "+0Hz",
  maxTextLength: 1200,
  maxQueueLength: 10,
  cooldownMs: 3000,
  ttsTimeoutMs: 60000,
  apiHost: "127.0.0.1",
  apiPort: 3320,
  apiToken: "",
  apiMaxTextLength: 2400,
});

export function loadConfig() {
  const fromFile = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  const config = { ...DEFAULTS, ...fromFile };
  if (process.env.TS_SERVER_HOST) config.serverHost = process.env.TS_SERVER_HOST.trim();
  if (process.env.TS_SERVER_PORT) config.serverPort = Number(process.env.TS_SERVER_PORT);
  if (process.env.TS_SERVER_PASSWORD !== undefined) config.serverPassword = process.env.TS_SERVER_PASSWORD;
  if (process.env.TS_DEFAULT_CHANNEL !== undefined) config.defaultChannel = process.env.TS_DEFAULT_CHANNEL;
  if (process.env.SPEAKBOT_NICKNAME) config.nickname = process.env.SPEAKBOT_NICKNAME.trim();
  if (process.env.SPEAKBOT_TOKEN) config.apiToken = process.env.SPEAKBOT_TOKEN;
  if (process.env.SPEAKBOT_API_HOST) config.apiHost = process.env.SPEAKBOT_API_HOST.trim();
  if (process.env.SPEAKBOT_API_PORT) config.apiPort = Number(process.env.SPEAKBOT_API_PORT);

  requireString(config, "serverHost");
  requireString(config, "nickname");
  requireOptionalString(config, "avatarPath");
  requireOptionalString(config, "localAvatarPath");
  requireOptionalString(config, "edgeAvatarPath");
  requireOptionalString(config, "fishAvatarPath");
  requireString(config, "modelStatePath");
  requireString(config, "defaultTtsModel");
  requireString(config, "edgeTtsPath");
  requireString(config, "fishApiKeyPath");
  requireOptionalString(config, "fishProxyUrl");
  requireString(config, "fishTtsEndpoint");
  requireOptionalString(config, "fishReferenceId");
  requireString(config, "fishTtsModel");
  requireString(config, "voice");
  requireString(config, "rate");
  requireString(config, "volume");
  requireString(config, "pitch");
  requireString(config, "apiHost");
  requireString(config, "apiToken");
  requireOptionalString(config, "serverPassword");
  requireOptionalString(config, "defaultChannel");
  requireOptionalString(config, "defaultChannelPassword");
  requireInteger(config, "serverPort", 1, 65535);
  requireInteger(config, "maxTextLength", 1, 2000);
  requireInteger(config, "maxQueueLength", 1, 100);
  requireInteger(config, "cooldownMs", 0, 60000);
  requireInteger(config, "ttsTimeoutMs", 5000, 300000);
  requireInteger(config, "apiPort", 1, 65535);
  requireInteger(config, "apiMaxTextLength", 1, 10000);

  const allowInternalHost = process.env.SPEAKBOT_ALLOW_INTERNAL_HOST === "1";
  if (!allowInternalHost && !isLoopbackHost(config.apiHost)) {
    throw new Error("配置项apiHost必须是本机回环地址（Docker内网请设SPEAKBOT_ALLOW_INTERNAL_HOST=1）");
  }
  if (!isTtsModel(config.defaultTtsModel)) {
    throw new Error(`配置项defaultTtsModel必须是${TTS_MODELS.join("、")}`);
  }
  requireServiceUrl(config.fishTtsEndpoint, "fishTtsEndpoint");
  if (config.fishProxyUrl !== "") {
    requireLoopbackUrl(config.fishProxyUrl, "fishProxyUrl");
  }

  return Object.freeze(config);
}

export function avatarPathForModel(config, model) {
  if (model === "local") {
    return config.localAvatarPath || config.avatarPath || "";
  }
  if (model === "edge") {
    return config.edgeAvatarPath || config.avatarPath || "";
  }
  if (model === "fish") {
    return config.fishAvatarPath || config.avatarPath || "";
  }
  throw new Error(`发声模型无效：${model}`);
}

function isLoopbackHost(host) {
  return host === "127.0.0.1" || host === "::1" || host === "[::1]" || host === "localhost";
}

function requireServiceUrl(value, key) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`配置项${key}必须是有效URL`);
  }
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHost(url.hostname))) {
    throw new Error(`配置项${key}必须使用HTTPS或本机回环HTTP`);
  }
}

function requireLoopbackUrl(value, key) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`配置项${key}必须是有效URL`);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !isLoopbackHost(url.hostname)) {
    throw new Error(`配置项${key}必须指向本机回环HTTP代理`);
  }
}

function requireString(config, key) {
  if (typeof config[key] !== "string" || config[key].trim() === "") {
    throw new Error(`配置项${key}必须是非空字符串`);
  }
}

function requireOptionalString(config, key) {
  if (typeof config[key] !== "string") {
    throw new Error(`配置项${key}必须是字符串`);
  }
}

function requireInteger(config, key, min, max) {
  const value = config[key];
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`配置项${key}必须是${min}-${max}之间的整数`);
  }
}
