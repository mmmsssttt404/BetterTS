import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readJsonSafe, writeJsonAtomic } from "./state-store.js";
const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "data");
const CONFIG_FILE = join(DATA_DIR, "config.json");
const defaults = {
    serverHost: "127.0.0.1",
    serverPort: 9987,
    nickname: "点歌台",
    serverPassword: "",
    defaultChannel: "",
    apiPort: 3310,
    apiToken: "",
    speed: 1,
    pitchSemitones: 0,
    pitchFollowsSpeed: false,
    loudnessMode: "r128",
    dspPreset: "off",
    duckingEnabled: true,
    duckLevel: 0.35,
    idlePauseMinutes: 0,
};
export function applyEnvOverrides(base, env = process.env) {
    const out = { ...base };
    if (env.TS_SERVER_HOST) out.serverHost = String(env.TS_SERVER_HOST).trim();
    if (env.TS_SERVER_PORT) {
        const port = Number(env.TS_SERVER_PORT);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) out.serverPort = port;
    }
    if (env.TS_SERVER_PASSWORD !== undefined) out.serverPassword = String(env.TS_SERVER_PASSWORD);
    if (env.TS_DEFAULT_CHANNEL !== undefined) out.defaultChannel = String(env.TS_DEFAULT_CHANNEL);
    if (env.BOT_NICKNAME) out.nickname = String(env.BOT_NICKNAME).trim().slice(0, 30);
    if (env.MUSIC_API_PORT) {
        const port = Number(env.MUSIC_API_PORT);
        if (Number.isInteger(port) && port >= 1 && port <= 65535) out.apiPort = port;
    }
    if (env.MUSIC_API_TOKEN) out.apiToken = String(env.MUSIC_API_TOKEN);
    return out;
}

export function loadConfig() {
    const fromFile = readJsonSafe(CONFIG_FILE, {});
    const config = applyEnvOverrides({ ...defaults, ...fromFile }, process.env);
    if (!config.apiToken) {
        config.apiToken = randomBytes(24).toString("hex");
    }
    writeJsonAtomic(CONFIG_FILE, config, { pretty: true });
    return config;
}
/** 把当前配置落盘（改名、音质、音效、闪避等运行时修改后调用）。 */
export function saveConfig(config) {
    writeJsonAtomic(CONFIG_FILE, config, { pretty: true });
}
export const dataDir = DATA_DIR;
