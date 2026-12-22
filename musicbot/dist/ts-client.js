// TS 语音客户端封装：身份持久化、频道/在线状态实时跟踪、频道记忆与自动回位、断线重连、语音发送、防重复改名、Bot实时信息卡。
import { Client, generateIdentity, identityFromString, sendTextMessage, clientMove } from "@honeybbq/teamspeak-client";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { join } from "node:path";
import { dataDir } from "./config.js";
import { TSChannelFiles } from "./ts-channel-files.js";
import { countHumanListeners, detectServerGeneration } from "./ts-compat.js";
import { writeJsonAtomic } from "./state-store.js";
import { isBotNicknameByConfig } from "./site-settings.js";

const IDENTITY_FILE = join(dataDir, "identity.txt");
const LAST_CHANNEL_FILE = join(dataDir, "last-channel.json");
const RECONNECT_DELAY_MS = 5000;
const OPUS_MUSIC_CODEC = 5;
const NICKNAME_MAX = 30;
const DESC_MAX_BYTES = 195;

function formatClock(durationMs) {
    const totalSeconds = Math.max(0, Math.floor(Number(durationMs) / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return hours > 0
        ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
        : `${minutes}:${String(seconds).padStart(2, "0")}`;
}

export function formatNowPlayingNickname(base, title, progress = null) {
    if (!title) {
        return [...base].slice(0, NICKNAME_MAX).join("");
    }
    const suffix = progress
        ? ` ${progress.paused ? "⏸" : ""}${formatClock(progress.positionMs)}/${formatClock(progress.durationMs)}`
        : "";
    const identity = [...`${base}♪${title}`];
    const suffixCharacters = [...suffix];
    const identityLimit = Math.max(0, NICKNAME_MAX - suffixCharacters.length);
    if (identity.length <= identityLimit) {
        return `${identity.join("")}${suffix}`;
    }
    const shortenedIdentity = identityLimit === 0
        ? []
        : [...identity.slice(0, Math.max(0, identityLimit - 1)), "…"];
    return `${shortenedIdentity.join("")}${suffix}`;
}

function escapeTs(value) {
    return String(value ?? "")
        .replace(/\\/g, "\\\\")
        .replace(/\//g, "\\/")
        .replace(/\|/g, "\\p")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t")
        .replace(/ /g, "\\s");
}

function unescapeTs(value) {
    return String(value ?? "").replace(/\\([\\\/psnrt])/g, (_, ch) => {
        switch (ch) {
            case "\\": return "\\";
            case "/": return "/";
            case "p": return "|";
            case "s": return " ";
            case "n": return "\n";
            case "r": return "\r";
            case "t": return "\t";
            default: return ch;
        }
    });
}

function parseTsParams(segment) {
    const out = {};
    for (const tok of segment.trim().split(" ")) {
        if (!tok) continue;
        const eq = tok.indexOf("=");
        if (eq > 0) out[tok.slice(0, eq)] = unescapeTs(tok.slice(eq + 1));
    }
    return out;
}

function truncateUtf8(value, maxBytes) {
    const text = String(value ?? "");
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    let bytes = 0;
    let out = "";
    for (const ch of text) {
        const b = Buffer.byteLength(ch, "utf8");
        if (bytes + b + 3 > maxBytes) break;
        bytes += b;
        out += ch;
    }
    return out + "…";
}

function loadIdentity() {
    if (existsSync(IDENTITY_FILE)) {
        return identityFromString(readFileSync(IDENTITY_FILE, "utf8").trim());
    }
    const identity = generateIdentity(8);
    writeFileSync(IDENTITY_FILE, identity.toString());
    return identity;
}

function loadLastChannel() {
    try {
        if (!existsSync(LAST_CHANNEL_FILE)) return null;
        const parsed = JSON.parse(readFileSync(LAST_CHANNEL_FILE, "utf8"));
        if (!parsed || !parsed.channelId) return null;
        const cid = BigInt(parsed.channelId);
        if (cid <= 0n) return null;
        return {
            channelId: cid,
            channelPath: String(parsed.channelPath || ""),
            channelName: String(parsed.channelName || ""),
        };
    } catch {
        return null;
    }
}

function saveLastChannel(channelId, channelPath = "", channelName = "") {
    try {
        const cid = BigInt(channelId);
        if (cid <= 0n) return;
        const prev = loadLastChannel();
        writeJsonAtomic(LAST_CHANNEL_FILE, {
            channelId: String(cid),
            channelPath: channelPath || (prev?.channelId === cid ? prev.channelPath : ""),
            channelName: channelName || (prev?.channelId === cid ? prev.channelName : ""),
            updatedAt: Date.now(),
        }, { pretty: true });
    } catch {}
}

export class TSClient {
    client = null;
    channelFiles = null;
    channelFileSessionId = 0;
    config;
    stopped = false;
    failures = 0;
    lastNickname = "";
    lastDescription = "";
    lastClientUpdateAt = 0;
    descRetryTimer = null;
    floodBlockedUntil = 0;
    currentChannelId = "";
    currentChannelName = "";
    serverVersion = "";
    serverGeneration = "unknown";
    lastRemoteVoiceAt = 0;
    /** Passive protocol-observed channel directory (no ServerQuery permission needed!). */
    channels = new Map(); // string cid -> { id, parentId, name, order }
    /** Passive protocol-observed online clients with true `ctid` channel IDs. */
    clients = new Map(); // number clid -> { id, nickname, uid, channelId, type }
    onTextMessage = null;
    onPoke = null;
    onHumanJoined = null;
    onHumanEntrance = null;
    onRemoteVoice = null;
    onConnected = null;
    onChannelChanged = null;
    readyForWelcomes = false;
    welcomeTimer = null;
    welcomedUids = new Map();

    constructor(config) {
        this.config = config;
    }

    get connected() {
        return this.client !== null;
    }

    get connectFailures() {
        return this.failures;
    }

    buildChannelMeta(cidStr) {
        const key = String(cidStr || "");
        const ch = this.channels.get(key);
        if (!ch) return { channelName: "", channelPath: "" };
        const parts = [];
        let cur = ch;
        const seen = new Set();
        while (cur && !seen.has(cur.id)) {
            seen.add(cur.id);
            parts.unshift(cur.name);
            cur = cur.parentId && cur.parentId !== "0" ? this.channels.get(cur.parentId) : null;
        }
        return { channelName: ch.name, channelPath: parts.join("/") };
    }

    updateSelfChannel(cidStr, persist = true) {
        const key = String(cidStr || "");
        if (!key || key === "0") return;
        const changed = this.currentChannelId !== key;
        this.currentChannelId = key;
        const { channelName, channelPath } = this.buildChannelMeta(key);
        if (channelName) this.currentChannelName = channelName;
        if (persist) saveLastChannel(key, channelPath, channelName);
        if (changed) this.onChannelChanged?.();
    }

    observeRawCommand(rawText) {
        if (!rawText) return;
        for (const rawLine of rawText.split(/\0|\r?\n/)) {
            const line = rawLine.trim();
            if (!line) continue;
            const sp = line.indexOf(" ");
            if (sp <= 0) continue;
            const cmd = line.slice(0, sp);
            const rest = line.slice(sp + 1);

            if (cmd === "initserver") {
                const p = parseTsParams(rest);
                if (p.virtualserver_version) {
                    this.serverVersion = p.virtualserver_version;
                    this.serverGeneration = detectServerGeneration(p.virtualserver_version);
                    console.log(`检测到服务端版本: ${this.serverVersion} (${this.serverGeneration.toUpperCase()})`);
                }
            } else if (cmd === "channellist" || cmd === "notifychannellist") {
                for (const seg of rest.split("|")) {
                    const p = parseTsParams(seg);
                    if (!p.cid) continue;
                    const prev = this.channels.get(p.cid);
                    this.channels.set(p.cid, {
                        id: p.cid,
                        parentId: p.cpid || p.pid || "0",
                        name: p.channel_name || `频道 ${p.cid}`,
                        order: Number(p.channel_order || 0),
                        codec: p.channel_codec !== undefined ? Number(p.channel_codec) : (prev?.codec ?? 4),
                        codecQuality: p.channel_codec_quality !== undefined ? Number(p.channel_codec_quality) : (prev?.codecQuality ?? 6),
                    });
                }
                if (this.currentChannelId) {
                    const { channelName, channelPath } = this.buildChannelMeta(this.currentChannelId);
                    if (channelName && channelName !== this.currentChannelName) {
                        this.currentChannelName = channelName;
                        saveLastChannel(this.currentChannelId, channelPath, channelName);
                        this.onChannelChanged?.();
                    }
                }
            } else if (cmd === "notifychannelcreated" || cmd === "notifychanneledited") {
                const p = parseTsParams(rest);
                if (p.cid) {
                    const prev = this.channels.get(p.cid) || { id: p.cid, parentId: "0", name: `频道 ${p.cid}`, order: 0, codec: 4, codecQuality: 6 };
                    this.channels.set(p.cid, {
                        id: p.cid,
                        parentId: p.cpid ?? p.pid ?? prev.parentId,
                        name: p.channel_name ?? prev.name,
                        order: p.channel_order !== undefined ? Number(p.channel_order) : prev.order,
                        codec: p.channel_codec !== undefined ? Number(p.channel_codec) : prev.codec,
                        codecQuality: p.channel_codec_quality !== undefined ? Number(p.channel_codec_quality) : prev.codecQuality,
                    });
                    if (p.cid === this.currentChannelId) {
                        this.updateSelfChannel(p.cid, true);
                    }
                }
            } else if (cmd === "notifychanneldeleted") {
                for (const seg of rest.split("|")) {
                    const p = parseTsParams(seg);
                    if (p.cid) this.channels.delete(p.cid);
                }
            } else if (cmd === "notifycliententerview") {
                // TS3 protocol puts shared `ctid` in the first segment of a `|`-separated batch
                let batchCtid = "";
                for (const seg of rest.split("|")) {
                    const p = parseTsParams(seg);
                    if (p.ctid) batchCtid = p.ctid;
                    const clid = Number(p.clid || 0);
                    const ctid = p.ctid || batchCtid || p.cid || "";
                    if (!clid) continue;
                    const isNewClient = !this.clients.has(clid);
                    this.clients.set(clid, {
                        id: clid,
                        nickname: p.client_nickname || "",
                        uid: p.client_unique_identifier || "",
                        channelId: ctid,
                        type: Number(p.client_type || 0),
                    });
                    if ((this.client && clid === this.client.clientID()) || p.client_nickname === this.config.nickname) {
                        if (ctid && ctid !== "0") {
                            this.currentChannelId = ctid;
                            const { channelName } = this.buildChannelMeta(ctid);
                            if (channelName) this.currentChannelName = channelName;
                        }
                    } else if (
                        this.readyForWelcomes
                        && isNewClient
                        && Number(p.client_type || 0) === 0
                        && !isBotNicknameByConfig(p.client_nickname)
                    ) {
                        const uid = p.client_unique_identifier || "";
                        const nick = p.client_nickname || "";
                        this.onHumanEntrance?.({ clid, nickname: nick, uid, channelId: ctid });
                        const last = uid ? (this.welcomedUids.get(uid) || 0) : 0;
                        if (!uid || Date.now() - last > 12 * 3600_000) {
                            if (uid) this.welcomedUids.set(uid, Date.now());
                            this.onHumanJoined?.({ clid, nickname: nick, uid, channelId: ctid });
                        }
                    }
                }
            } else if (cmd === "notifyclientmoved") {
                let batchCtid = "";
                for (const seg of rest.split("|")) {
                    const p = parseTsParams(seg);
                    if (p.ctid) batchCtid = p.ctid;
                    const clid = Number(p.clid || 0);
                    const ctid = p.ctid || batchCtid || "";
                    if (!clid || !ctid) continue;
                    const prev = this.clients.get(clid);
                    if (prev) prev.channelId = ctid;
                    if (this.client && clid === this.client.clientID()) {
                        this.updateSelfChannel(ctid, true);
                        console.log(`已记住点歌机器人频道：cid=${ctid}${this.currentChannelName ? `「${this.currentChannelName}」` : ""}`);
                    }
                }
            } else if (cmd === "notifyclientleftview") {
                for (const seg of rest.split("|")) {
                    const p = parseTsParams(seg);
                    const clid = Number(p.clid || 0);
                    if (clid) this.clients.delete(clid);
                }
            }
        }
    }

    async start() {
        this.stopped = false;
        while (!this.stopped) {
            try {
                await this.runSession();
            } catch (err) {
                this.failures++;
                console.error(`连接失败: ${err.message}，${RECONNECT_DELAY_MS / 1000}s 后重试`);
            }
            if (!this.stopped) {
                await sleep(RECONNECT_DELAY_MS);
            }
        }
    }

    async runSession() {
        const { serverHost, serverPort, nickname, defaultChannel, serverPassword } = this.config;
        const addr = `${serverHost}:${serverPort}`;
        this.channels.clear();
        this.clients.clear();
        this.currentChannelId = "";
        this.currentChannelName = "";

        const savedChannel = loadLastChannel();
        const initChannel = savedChannel?.channelPath || defaultChannel || "";
        const client = new Client(loadIdentity(), addr, nickname, {
            ...(initChannel ? { defaultChannel: initChannel } : {}),
            ...(serverPassword ? { serverPassword } : {}),
        });
        let channelFiles = null;
        const done = new Promise((resolve) => {
            client.on("disconnected", (err) => {
                channelFiles?.close();
                if (err) console.error(`与 TS 断开: ${err.message}`);
                resolve();
            });
        });
        client.on("textMessage", (msg) => {
            if (msg.invokerID === client.clientID()) return;
            this.onTextMessage?.(msg);
        });
        client.on("poked", (ev) => {
            if (ev.invokerID === client.clientID()) return;
            this.onPoke?.(ev);
        });
        client.on("clientMoved", (ev) => {
            if (ev.id !== client.clientID() || !ev.targetChannelID || ev.targetChannelID <= 0n) return;
            this.updateSelfChannel(String(ev.targetChannelID), true);
        });
        client.on("voiceData", (ev) => {
            try {
                const senderId = ev?.clientId ?? ev?.clientID ?? ev?.id;
                if (senderId !== undefined && Number(senderId) === client.clientID()) return;
                this.lastRemoteVoiceAt = Date.now();
                this.onRemoteVoice?.(ev);
            } catch {}
        });

        try {
            // connect() initializes client.handler synchronously before its first await;
            // wrap handler.onPacket immediately so we passively observe channellist & notifycliententerview!
            const connectPromise = client.connect();
            if (client.handler) {
                const origOnPacket = client.handler.onPacket;
                client.handler.onPacket = (pkt) => {
                    try {
                        const ptype = pkt.typeFlagged & 15;
                        if ((ptype === 2 || ptype === 3) && pkt.data?.length > 0) {
                            this.observeRawCommand(Buffer.from(pkt.data).toString("utf8"));
                        }
                    } catch {}
                    origOnPacket?.(pkt);
                };
            }
            await connectPromise;
            channelFiles = new TSChannelFiles(client, { host: serverHost, sessionId: ++this.channelFileSessionId });
            await client.waitConnected(AbortSignal.timeout(15_000));
            // Give TS3 ~250ms to finish streaming initial channellist + cliententerview notifications
            await sleep(250);
        } catch (err) {
            channelFiles?.close();
            await client.disconnect().catch(() => {});
            throw err;
        }

        this.failures = 0;
        this.client = client;
        this.channelFiles = channelFiles;
        this.lastNickname = nickname;
        this.lastDescription = "";

        // Sync self channel from observed cliententerview (true ctid!)
        const selfClient = this.clients.get(client.clientID());
        if (selfClient?.channelId) this.currentChannelId = selfClient.channelId;

        // Restore exact previous channel by ID (handles renamed channels, subchannels, and lobby fallback)
        try {
            const targetSaved = savedChannel?.channelId ? String(savedChannel.channelId) : "";
            if (targetSaved && this.currentChannelId !== targetSaved) {
                await clientMove(client, client.clientID(), BigInt(targetSaved));
                this.updateSelfChannel(targetSaved, true);
                console.log(`已自动回到上次频道 cid=${targetSaved}${this.currentChannelName ? `「${this.currentChannelName}」` : ""}`);
            } else if (!targetSaved && !defaultChannel) {
                // First-ever bootstrap with no saved channel: follow active human listeners if they are in one channel
                const isBotNick = (n) => isBotNicknameByConfig(n);
                const humanCids = [...new Set(
                    [...this.clients.values()]
                        .filter((c) => c.type === 0 && c.id !== client.clientID() && !isBotNick(c.nickname) && c.channelId && c.channelId !== "0")
                        .map((c) => c.channelId),
                )];
                if (humanCids.length === 1 && humanCids[0] !== this.currentChannelId) {
                    await clientMove(client, client.clientID(), BigInt(humanCids[0]));
                    this.updateSelfChannel(humanCids[0], true);
                    console.log(`首次自动跟随在线听众进入频道 cid=${humanCids[0]}「${this.currentChannelName}」`);
                } else if (this.currentChannelId) {
                    this.updateSelfChannel(this.currentChannelId, true);
                }
            } else if (this.currentChannelId) {
                this.updateSelfChannel(this.currentChannelId, true);
            }
        } catch (err) {
            console.warn(`恢复上次频道跳过: ${err.message}`);
            if (this.currentChannelId) this.updateSelfChannel(this.currentChannelId, true);
        }

        this.readyForWelcomes = false;
        if (this.welcomeTimer) clearTimeout(this.welcomeTimer);
        this.welcomeTimer = setTimeout(() => {
            this.welcomeTimer = null;
            this.readyForWelcomes = true;
        }, 1800);
        this.welcomeTimer.unref?.();
        this.onConnected?.();
        console.log(`已连接 ${addr}，昵称「${nickname}」，频道「${this.currentChannelName || this.currentChannelId}」(共${this.channels.size}个频道)`);
        await done;
        if (this.welcomeTimer) {
            clearTimeout(this.welcomeTimer);
            this.welcomeTimer = null;
        }
        this.readyForWelcomes = false;
        channelFiles.close();
        this.channelFiles = null;
        this.client = null;
        this.lastNickname = "";
        this.lastDescription = "";
    }

    getHumanListenerCount() {
        return countHumanListeners(this.clients.values(), {
            selfClientId: this.client?.clientID?.() ?? -1,
            channelId: this.currentChannelId,
        });
    }

    getCurrentChannelCodec() {
        const ch = this.channels.get(String(this.currentChannelId || ""));
        const codec = Number(ch?.codec ?? 5);
        const codecQuality = Number(ch?.codecQuality ?? 10);
        const isMusicCodec = codec === OPUS_MUSIC_CODEC;
        const codecName = codec === 5 ? "Opus Music 立体声" : codec === 4 ? "Opus Voice 单声道" : `Codec ${codec}`;
        return { codec, codecQuality, codecName, isMusicCodec };
    }

    async getChannels() {
        return [...this.channels.values()].map((c) => {
            const codec = Number(c.codec ?? 4);
            return {
                id: c.id,
                parentId: c.parentId,
                name: c.name,
                current: c.id === this.currentChannelId,
                codec,
                codecQuality: Number(c.codecQuality ?? 6),
                isMusicCodec: codec === OPUS_MUSIC_CODEC,
                codecName: codec === 5 ? "Opus Music" : codec === 4 ? "Opus Voice" : `Codec ${codec}`,
            };
        });
    }

    async moveToChannel(channelId, password = "") {
        if (!this.client) throw new Error("TeamSpeak 尚未连接");
        const cid = BigInt(channelId);
        if (cid <= 0n) throw new Error("频道编号无效");
        await clientMove(this.client, this.client.clientID(), cid, password || undefined);
        this.updateSelfChannel(String(cid), true);
        return { channelId: this.currentChannelId, channelName: this.currentChannelName };
    }

    async moveToUser(invokerId, invokerUid = "") {
        if (!this.client) throw new Error("TeamSpeak 尚未连接");
        const target = this.clients.get(Number(invokerId))
            || (invokerUid ? [...this.clients.values()].find((c) => c.uid === invokerUid) : null);
        if (!target || !target.channelId || target.channelId === "0") {
            throw new Error("未找到你当前所在的频道");
        }
        return this.moveToChannel(target.channelId);
    }

    getChannelFileContext(msg) {
        if (Number(msg?.targetMode) !== 2) {
            throw new Error("频道文件导入仅支持在频道聊天中使用");
        }
        if (!this.client || !this.channelFiles) throw new Error("TeamSpeak尚未连接，请稍后重试");
        return this.channelFiles.context();
    }

    async listChannelPlaylistFiles(context, options) {
        if (!this.channelFiles) throw new Error("TeamSpeak尚未连接，请稍后重试");
        return this.channelFiles.list(context, options);
    }

    async readChannelPlaylistFile(context, path, options) {
        if (!this.channelFiles) throw new Error("TeamSpeak尚未连接，请稍后重试");
        return this.channelFiles.read(context, path, options);
    }

    sendOpusFrame(frame) {
        if (!this.client) return;
        this.client.sendVoice(frame, OPUS_MUSIC_CODEC);
    }

    async sendPrivateMessage(clid, text) {
        const targetId = Number(clid);
        if (!this.client || !Number.isInteger(targetId) || targetId <= 0) return;
        await this.reply({ targetMode: 1, invokerID: targetId }, text);
    }

    async reply(to, text) {
        const client = this.client;
        if (!client) return;
        const target = to.targetMode === 1 ? to.invokerID : 0;
        const MAX_ESCAPED = 920;
        const lines = String(text ?? "").split("\n");
        let chunk = "";
        const chunks = [];
        for (const line of lines) {
            const candidate = chunk ? `${chunk}\n${line}` : line;
            if (Buffer.byteLength(escapeTs(candidate), "utf8") > MAX_ESCAPED && chunk) {
                chunks.push(chunk);
                chunk = line;
            } else {
                chunk = candidate;
            }
        }
        if (chunk) chunks.push(chunk);
        for (let i = 0; i < chunks.length; i++) {
            await sendTextMessage(client, to.targetMode, target, chunks[i]);
            if (i + 1 < chunks.length) await sleep(80);
        }
    }

    async setAvatar(image) {
        const client = this.client;
        if (!client || !image || !image.length) return;
        // TS3 server rejects avatars exceeding ~200KB with status=2565 (invalid size)
        if (image.length > 190 * 1024) return;
        const info = await client.fileTransferInitUpload(0n, "/avatar", "", BigInt(image.length), true);
        await client.uploadFileData(this.config.serverHost, info, Readable.from(image));
        const md5 = createHash("md5").update(image).digest("hex");
        if (Date.now() < this.floodBlockedUntil) return;
        this.lastClientUpdateAt = Date.now();
        await client.execCommand(`clientupdate client_flag_avatar=${md5}`);
    }

    async clearAvatar() {
        if (Date.now() < this.floodBlockedUntil) return;
        this.lastClientUpdateAt = Date.now();
        await this.client?.execCommand("clientupdate client_flag_avatar=");
    }

    async setNowPlaying(title, progress = null) {
        const client = this.client;
        if (!client) return;
        const now = Date.now();
        if (now < this.floodBlockedUntil) return;
        const base = this.config.nickname;
        const nick = formatNowPlayingNickname(base, title, progress);
        if (nick === this.lastNickname) return;
        // Space out clientupdate commands to stay comfortably below TS3 anti-flood ceiling
        if (now - this.lastClientUpdateAt < 1500) return;
        this.lastClientUpdateAt = now;
        try {
            await client.execCommand(`clientupdate client_nickname=${escapeTs(nick)}`);
            this.lastNickname = nick;
        } catch (err) {
            const msg = String(err?.message || "");
            if (msg.includes("id=513")) {
                this.lastNickname = nick;
                return;
            }
            if (msg.includes("id=524") || /flooding/i.test(msg)) {
                this.floodBlockedUntil = Date.now() + 18_000;
                return;
            }
            throw err;
        }
    }

    /** Update bot profile description (visible in TS right-hand info panel, <= 200 UTF-8 bytes). */
    async setDescription(text) {
        const client = this.client;
        if (!client) return;
        const safe = truncateUtf8(String(text ?? ""), DESC_MAX_BYTES);
        if (safe === this.lastDescription) return;
        const now = Date.now();
        const waitMs = Math.max(this.floodBlockedUntil - now, 1500 - (now - this.lastClientUpdateAt));
        if (waitMs > 0) {
            if (!this.descRetryTimer) {
                this.descRetryTimer = setTimeout(() => {
                    this.descRetryTimer = null;
                    void this.setDescription(safe);
                }, waitMs + 100);
                this.descRetryTimer.unref?.();
            }
            return;
        }
        this.lastClientUpdateAt = now;
        try {
            await client.execCommand(`clientupdate client_description=${escapeTs(safe)}`);
            this.lastDescription = safe;
        } catch (err) {
            const msg = String(err?.message || "");
            if (msg.includes("id=524") || /flooding/i.test(msg)) {
                this.floodBlockedUntil = Date.now() + 18_000;
            }
        }
    }

    async stop() {
        this.stopped = true;
        if (this.currentChannelId) {
            this.updateSelfChannel(this.currentChannelId, true);
        }
        this.channelFiles?.close();
        this.channelFiles = null;
        await this.client?.disconnect();
        this.client = null;
    }
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
