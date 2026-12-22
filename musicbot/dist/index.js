import { loadConfig } from "./config.js";
import { TSClient } from "./ts-client.js";
import { Player } from "./player.js";
import { startAPI } from "./api.js";
import { startMusicUI } from "./music-ui.js";
import { ChatCommands, WEB_UI_CARD } from "./chat-commands.js";
import {
    recordSeenUser,
    matchEntranceRule,
    getEntranceTtsPcm,
    precacheEntranceSpeech,
    speakViaBot,
} from "./soundboard.js";
import { recordOnlineTick, maybeAutoPostWeeklyReport, flushStats, isBotNickname } from "./stats.js";
import { getDefaultTtsVoice } from "./site-settings.js";

const config = loadConfig();
const ts = new TSClient(config);
const player = new Player(ts, config);
const chat = new ChatCommands(player, ts);
const lastPokeReplyAt = new Map();
ts.onTextMessage = (msg) => void chat.handle(msg);
ts.onPoke = (ev) => {
    const key = ev.invokerUID || String(ev.invokerID);
    const now = Date.now();
    if (now - (lastPokeReplyAt.get(key) || 0) < 1500) return;
    lastPokeReplyAt.set(key, now);
    console.log(`收到戳一戳 [${ev.invokerName}]，私聊推送点歌台直达链接`);
    void ts.sendPrivateMessage(ev.invokerID, WEB_UI_CARD).catch((err) => {
        console.error(`戳一戳回复失败: ${err.message}`);
    });
};
ts.onHumanJoined = (info) => {
    if (isBotNickname(info.nickname)) return;
    recordSeenUser(info);
    const timer = setTimeout(() => {
        console.log(`欢迎新成员 [${info.nickname}]，私聊推送点歌台入口`);
        void ts.sendPrivateMessage(info.clid, WEB_UI_CARD).catch(() => {});
    }, 900);
    timer.unref?.();
};

ts.onHumanEntrance = (info) => {
    if (isBotNickname(info.nickname)) return;
    recordSeenUser(info);
    const timer = setTimeout(() => {
        const rule = matchEntranceRule(info.uid);
        if (!rule) return;
        if (rule.sfxId) {
            try {
                player.playSfx(rule.sfxId);
                console.log(`进房音效 [${info.nickname}] -> ${rule.sfxId}`);
            } catch (err) {
                console.warn(`进房音效失败: ${err.message}`);
            }
        }
        if (rule.ttsText) {
            const spokenName = String(info.nickname || rule.nickname || "贵宾").replace(/_/g, " ").trim();
            const spoken = rule.ttsText.replace(/\{name\}/g, spokenName);
            const cachedPcm = getEntranceTtsPcm(rule, info.nickname);
            const delayMs = rule.sfxId ? 900 : 0;
            const ttsTimer = setTimeout(() => {
                if (cachedPcm) {
                    player.playPcmBuffer(cachedPcm, { id: `ent_${rule.uid}`, name: `欢迎 ${info.nickname}` });
                    console.log(`进房欢迎语音秒播(预缓存) [${info.nickname}]`);
                } else {
                    const targetVoice = rule.ttsVoice || getDefaultTtsVoice();
                    void speakViaBot({ text: spoken, speaker: "欢迎", voice: targetVoice, raw: true }).catch((err) => {
                        console.warn(`进房欢迎语音失败: ${err.message}`);
                    });
                    if (targetVoice === "local") {
                        void precacheEntranceSpeech(rule.uid).catch(() => {});
                    }
                }
            }, delayMs);
            ttsTimer.unref?.();
        }
    }, 700);
    timer.unref?.();
};

// Track real human online duration every 30s (excluding bots & ServerQuery).
const statsTimer = setInterval(() => {
    if (ts.connected) recordOnlineTick(ts.clients.values(), 30_000);
}, 30_000);
statsTimer.unref?.();

// Optional Monday 09:00 UTC+8 auto weekly card.
const weeklyTimer = setInterval(() => {
    void maybeAutoPostWeeklyReport(ts).catch(() => {});
}, 60_000);
weeklyTimer.unref?.();

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

startAPI(config, ts, player);
startMusicUI(config, ts, player);

let resumeTriggered = false;
const resumeWait = setInterval(() => {
    if (resumeTriggered) {
        clearInterval(resumeWait);
        return;
    }
    if (ts.connected && ts.currentChannelId) {
        resumeTriggered = true;
        clearInterval(resumeWait);
        void player.restoreResumeState();
    }
}, 400);
resumeWait.unref?.();

await ts.start();

async function shutdown() {
    console.log("正在退出…");
    flushStats(true);
    player.shutdown();
    await ts.stop();
    process.exit(0);
}
