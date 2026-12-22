import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

const CONFIG_PATH = process.env.TS3AIBOT_CONFIG ?? "/etc/ts3aibot/config.json";
const CREDENTIALS_PATH = process.env.TS3AIBOT_CREDENTIALS ?? "/etc/ts3aibot/credentials.json";
const THINKING_MODES = new Set(["enabled", "disabled"]);

export function loadSettings() {
  const fileConfig = JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  const config = { ...fileConfig };
  if (process.env.TS_SERVER_HOST) config.serverHost = process.env.TS_SERVER_HOST.trim();
  if (process.env.TS_SERVER_PORT) config.serverPort = Number(process.env.TS_SERVER_PORT);
  if (process.env.TS_SERVER_PASSWORD !== undefined) config.serverPassword = process.env.TS_SERVER_PASSWORD;
  if (process.env.TS_DEFAULT_CHANNEL !== undefined) config.defaultChannel = process.env.TS_DEFAULT_CHANNEL;
  if (process.env.AIBOT_NICKNAME) config.nickname = process.env.AIBOT_NICKNAME.trim();
  if (process.env.SPEAKBOT_URL) config.ttsEndpoint = `${process.env.SPEAKBOT_URL.replace(/\/+$/, "")}/speak`;
  if (process.env.SPEAKBOT_TOKEN) config.ttsToken = process.env.SPEAKBOT_TOKEN;
  const credentials = (() => {
    try { return JSON.parse(readFileSync(CREDENTIALS_PATH, "utf8")); } catch { return {}; }
  })();

  for (const key of [
    "serverHost",
    "nickname",
    "baseUrl",
    "chatCompletionsPath",
    "model",
    "thinking",
    "instructions",
    "ttsEndpoint",
    "ttsToken",
  ]) {
    requireString(config, key);
  }
  for (const key of ["serverPassword", "defaultChannel", "defaultChannelPassword", "avatarPath"]) {
    requireOptionalString(config, key);
  }

  requireInteger(config, "serverPort", 1, 65535);
  requireInteger(config, "maxQuestionLength", 1, 4000);
  requireInteger(config, "maxQueueLength", 1, 100);
  requireInteger(config, "maxOutputTokens", 64, 10000);
  requireInteger(config, "maxAnswerChars", 100, 10000);
  requireInteger(config, "replyChunkChars", 100, 900);
  requireInteger(config, "cooldownMs", 0, 60000);
  requireInteger(config, "requestTimeoutMs", 5000, 300000);
  requireInteger(config, "ttsRequestTimeoutMs", 1000, 30000);
  validatePetConfig(config.pet);

  if (!THINKING_MODES.has(config.thinking)) {
    throw new Error("配置项thinking必须是enabled或disabled");
  }

  const base = new URL(config.baseUrl);
  const endpoint = new URL(config.chatCompletionsPath, `${base.origin}/`).toString();
  const ttsEndpoint = validateTtsEndpoint(config.ttsEndpoint);
  const rawKey = String(process.env.DEEPSEEK_API_KEY || credentials.DEEPSEEK_API_KEY || "").trim();
  const keyMissing = !rawKey || /^(?:sk-CHANGE_ME|CHANGE_ME|YOUR_)/i.test(rawKey);

  return {
    config: Object.freeze({ ...config, endpoint, ttsEndpoint }),
    apiKey: keyMissing ? "" : rawKey,
    standby: keyMissing,
  };
}

export function validatePetConfig(pet) {
  requireObject(pet, "pet");
  if (typeof pet.enabled !== "boolean") {
    throw new Error("配置项pet.enabled必须是布尔值");
  }
  requireSafeInteger(pet.commandCooldownMs, "pet.commandCooldownMs", 0);
  requireSafeInteger(pet.avatarRefreshMs, "pet.avatarRefreshMs", 1);
  requireNonemptyString(pet.databasePath, "pet.databasePath");
  if (!isAbsolute(pet.databasePath)) {
    throw new Error("电子宠物数据库路径必须使用绝对路径");
  }
  requireNonemptyString(pet.timeZone, "pet.timeZone");
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: pet.timeZone }).format();
  } catch {
    throw new Error("配置项pet.timeZone时区无效");
  }
  requireSafeInteger(pet.tickIntervalMs, "pet.tickIntervalMs", 1);

  requireObject(pet.satiety, "pet.satiety");
  for (const key of ["min", "max", "initial", "decayPerTick", "hungryThreshold"]) {
    requireSafeInteger(pet.satiety[key], `pet.satiety.${key}`);
  }
  requireRange(pet.satiety.min, pet.satiety.max, "饱食度");
  requireWithin(pet.satiety.initial, pet.satiety.min, pet.satiety.max, "初始饱食度");
  requireWithin(
    pet.satiety.hungryThreshold,
    pet.satiety.min,
    pet.satiety.max,
    "饥饿阈值",
  );
  if (pet.satiety.decayPerTick < 0) {
    throw new Error("饱食度衰减量必须大于或等于0");
  }

  requireObject(pet.mood, "pet.mood");
  for (const key of [
    "min",
    "max",
    "initial",
    "driftPerTick",
    "hungryPenaltyPerTick",
    "happyThreshold",
    "angryThreshold",
  ]) {
    requireSafeInteger(pet.mood[key], `pet.mood.${key}`);
  }
  requireRange(pet.mood.min, pet.mood.max, "心情");
  requireWithin(pet.mood.initial, pet.mood.min, pet.mood.max, "初始心情");
  requireWithin(pet.mood.happyThreshold, pet.mood.min, pet.mood.max, "开心阈值");
  requireWithin(pet.mood.angryThreshold, pet.mood.min, pet.mood.max, "生气阈值");
  if (pet.mood.angryThreshold >= pet.mood.happyThreshold) {
    throw new Error("生气阈值必须小于开心阈值");
  }
  if (pet.mood.driftPerTick < 0 || pet.mood.hungryPenaltyPerTick < 0) {
    throw new Error("心情变化量必须大于或等于0");
  }

  requireObject(pet.actions, "pet.actions");
  validateAction(pet.actions.feed, "feed", [
    "cooldownMs",
    "satietyGain",
    "moodGain",
    "affectionGain",
  ]);
  validateAction(pet.actions.pet, "pet", ["cooldownMs", "moodGain", "affectionGain"]);
  validateAction(pet.actions.play, "play", [
    "cooldownMs",
    "satietyCost",
    "moodGain",
    "affectionGain",
  ]);
  validateAction(pet.actions.checkin, "checkin", [
    "moodGain",
    "affectionGain",
    "rewardIntervalDays",
    "streakContinuationDays",
    "streakIncrement",
    "streakResetValue",
  ]);
  if (pet.actions.checkin.rewardIntervalDays < 1) {
    throw new Error("签到奖励间隔天数必须大于或等于1");
  }
  if (
    pet.actions.checkin.streakContinuationDays
    < pet.actions.checkin.rewardIntervalDays
  ) {
    throw new Error("签到连续窗口必须大于或等于奖励间隔");
  }
  if (pet.actions.checkin.streakIncrement < 1 || pet.actions.checkin.streakResetValue < 1) {
    throw new Error("签到连续增长值和重置值必须大于或等于1");
  }
  validateAction(pet.actions.conversation, "conversation", [
    "cooldownMs",
    "affectionGain",
  ]);

  requireObject(pet.sleep, "pet.sleep");
  requireSafeInteger(pet.sleep.startHour, "pet.sleep.startHour", 0);
  requireSafeInteger(pet.sleep.endHour, "pet.sleep.endHour", 0);
  if (pet.sleep.startHour > 23 || pet.sleep.endHour > 23) {
    throw new Error("睡眠小时必须位于0-23");
  }

  if (!Array.isArray(pet.bondLevels) || pet.bondLevels.length === 0) {
    throw new Error("配置项pet.bondLevels必须是非空数组");
  }
  let previousThreshold = -1;
  const bondNames = new Set();
  for (const level of pet.bondLevels) {
    requireObject(level, "pet.bondLevels成员");
    requireSafeInteger(level.minAffection, "羁绊阈值", 0);
    requireNonemptyString(level.name, "羁绊名称");
    if (level.minAffection <= previousThreshold) {
      throw new Error("羁绊阈值必须严格递增");
    }
    if (bondNames.has(level.name)) {
      throw new Error("羁绊名称必须保持唯一");
    }
    previousThreshold = level.minAffection;
    bondNames.add(level.name);
  }
  if (pet.bondLevels[0].minAffection !== 0) {
    throw new Error("首个羁绊阈值必须为0");
  }

  if (!Array.isArray(pet.achievements) || pet.achievements.length === 0) {
    throw new Error("配置项pet.achievements必须是非空数组");
  }
  const achievementKeys = new Set();
  const metrics = new Set([
    "affection",
    "conversations",
    "feeds",
    "interactions",
    "pets",
    "plays",
    "streak",
  ]);
  for (const achievement of pet.achievements) {
    requireObject(achievement, "pet.achievements成员");
    requireNonemptyString(achievement.key, "成就key");
    requireNonemptyString(achievement.name, "成就名称");
    requireNonemptyString(achievement.metric, "成就指标");
    requireSafeInteger(achievement.threshold, "成就阈值", 1);
    if (!/^[a-z0-9_]+$/u.test(achievement.key)) {
      throw new Error("成就key只能包含小写字母、数字和下划线");
    }
    if (!metrics.has(achievement.metric)) {
      throw new Error("成就指标无效");
    }
    if (achievementKeys.has(achievement.key)) {
      throw new Error("成就key必须保持唯一");
    }
    achievementKeys.add(achievement.key);
  }

  requireObject(pet.avatarPaths, "pet.avatarPaths");
  for (const state of ["normal", "happy", "hungry", "angry", "sleeping"]) {
    const avatarPath = pet.avatarPaths[state];
    if (avatarPath === "" || avatarPath === undefined) {
      pet.avatarPaths[state] = "";
      continue;
    }
    requireNonemptyString(avatarPath, `pet.avatarPaths.${state}`);
    if (!isAbsolute(avatarPath)) {
      throw new Error("电子宠物头像路径必须使用绝对路径");
    }
  }
}

function validateTtsEndpoint(value) {
  const endpoint = new URL(value);
  const loopbackHosts = new Set(["127.0.0.1", "[::1]", "localhost"]);
  const allowInternal = process.env.ALLOW_INTERNAL_TTS_ENDPOINT === "1";
  if (endpoint.protocol !== "http:") {
    throw new Error("配置项ttsEndpoint必须使用HTTP协议");
  }
  if (!allowInternal && !loopbackHosts.has(endpoint.hostname)) {
    throw new Error("配置项ttsEndpoint必须使用本机HTTP回环地址（Docker内网请设ALLOW_INTERNAL_TTS_ENDPOINT=1）");
  }
  return endpoint.toString();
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

function requireObject(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`配置项${label}必须是对象`);
  }
}

function requireNonemptyString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`配置项${label}必须是非空字符串`);
  }
}

function requireSafeInteger(value, label, min = Number.MIN_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`配置项${label}必须是大于或等于${min}的安全整数`);
  }
}

function requireRange(min, max, label) {
  if (min >= max) {
    throw new Error(`${label}最小值必须小于最大值`);
  }
}

function requireWithin(value, min, max, label) {
  if (value < min || value > max) {
    throw new Error(`${label}必须位于${min}-${max}`);
  }
}

function validateAction(action, name, keys) {
  requireObject(action, `pet.actions.${name}`);
  for (const key of keys) {
    requireSafeInteger(action[key], `pet.actions.${name}.${key}`, 0);
  }
}
