// 控制 API：只绑本机回环，供面板代理调用。Bearer Token 鉴权。
import { createServer } from "node:http";
import { playlist, lyrics, qrStart, qrCheck, profile, logout } from "./netease.js";
import { search } from "./song-search.js";
import { saveConfig } from "./config.js";
import { SPEED_MIN, SPEED_MAX, PITCH_MIN, PITCH_MAX } from "./player.js";
import { parseLxPlaylist, resolveLxPlaylist } from "./lx-playlist.js";
import { createChannelPlaylists } from "./channel-playlists.js";
import { navidrome } from "./navidrome-library.js";
import { musicSources, normalizeMusicId, musicSourceForId } from "./music-sources.js";
// 昵称上限 20 字符:TS 全名上限 30,给「♪歌名」留出空间
const NICKNAME_BASE_MAX = 20;
const QUEUE_MAX = 500;
const DEFAULT_BODY_MAX_BYTES = 64 * 1024;
const LX_BODY_MAX_BYTES = 2 * 1024 * 1024;
const LX_COMPRESSED_MAX_BYTES = 1024 * 1024;
const LX_UNCOMPRESSED_MAX_BYTES = 8 * 1024 * 1024;
const LX_FILE_TRACK_MAX = 5000;
const LX_LIST_TRACK_MAX = 500;
class HttpError extends Error {
    constructor(statusCode, message) {
        super(message);
        this.statusCode = statusCode;
    }
}
function shuffleCopy(tracks, random = Math.random) {
    const shuffled = [...tracks];
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const value = Number(random());
        const bounded = Number.isFinite(value) ? Math.min(0.999999999999, Math.max(0, value)) : 0;
        const j = Math.floor(bounded * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    return shuffled;
}
function normalizePlaylistMode(value, shuffle = false) {
    if (shuffle === true || value === "shuffle" || value === "random" || value === "乱序") {
        return "shuffle";
    }
    if (value === undefined || value === null || value === "" || value === "ordered" || value === "sequential" || value === "order" || value === "顺序") {
        return "ordered";
    }
    throw new HttpError(400, "播放模式需为顺序或乱序");
}
function requestClosed(req, res) {
    return req.aborted === true || res.destroyed === true || res.writableEnded === true;
}
async function enqueueImportedBatch(player, tracks) {
    if (!Array.isArray(tracks) || tracks.length === 0) {
        throw new HttpError(400, "歌单为空或没有可播放的歌曲");
    }
    const result = await player.enqueueManyIfFits(tracks, QUEUE_MAX);
    if (!result?.accepted) {
        const available = Math.max(0, Number(result?.available) || 0);
        throw new HttpError(409, `队列只剩${available}个位置，整单未加入`);
    }
    if (result.startPromise) {
        await result.startPromise;
    }
    return result;
}
function decodeLxFile(fileName, contentBase64) {
    const name = String(fileName ?? "").trim();
    const encoded = String(contentBase64 ?? "");
    if (!name || !encoded) {
        throw new HttpError(400, "缺少落雪歌单文件");
    }
    if (!/\.(?:lxmc|json)$/iu.test(name)) {
        throw new HttpError(400, "只支持.lxmc或.json落雪歌单文件");
    }
    if (encoded.length > Math.ceil(LX_COMPRESSED_MAX_BYTES / 3) * 4 + 4
        || encoded.length % 4 !== 0
        || !/^[A-Za-z0-9+/]*={0,2}$/.test(encoded)) {
        throw new HttpError(400, "落雪歌单文件编码无效或文件过大");
    }
    const input = Buffer.from(encoded, "base64");
    if (input.length === 0 || input.length > LX_COMPRESSED_MAX_BYTES) {
        throw new HttpError(400, "落雪歌单文件为空或超过1MiB上限");
    }
    return { name, input };
}
async function parseLxRequest(payload) {
    const { name, input } = decodeLxFile(payload?.fileName, payload?.contentBase64);
    try {
        return await parseLxPlaylist(input, {
            filename: name,
            maxCompressedBytes: LX_COMPRESSED_MAX_BYTES,
            maxUncompressedBytes: LX_UNCOMPRESSED_MAX_BYTES,
            maxTracks: LX_FILE_TRACK_MAX,
            maxLists: 100,
            maxFieldBytes: 512,
        });
    }
    catch (err) {
        throw new HttpError(400, `无法读取落雪歌单：${err instanceof Error ? err.message : "文件格式错误"}`);
    }
}
function selectLxList(parsed, rawIndex) {
    const index = rawIndex === undefined ? 0 : Number(rawIndex);
    if (!Number.isInteger(index) || index < 0 || index >= parsed.lists.length) {
        throw new HttpError(400, "请选择有效的落雪歌单");
    }
    const list = parsed.lists[index];
    if (!Array.isArray(list?.tracks) || list.tracks.length === 0) {
        throw new HttpError(400, "所选落雪歌单为空");
    }
    if (list.tracks.length > LX_LIST_TRACK_MAX) {
        throw new HttpError(400, `单张歌单最多导入${LX_LIST_TRACK_MAX}首`);
    }
    return list;
}
export function createApiHandler({
    config,
    ts,
    player,
    loadPlaylist = playlist,
    searchTracks = search,
    random = Math.random,
    maxBodyBytes = DEFAULT_BODY_MAX_BYTES,
    lxBodyMaxBytes = LX_BODY_MAX_BYTES,
} = {}) {
    const channelPlaylists = createChannelPlaylists(ts);
    async function handle(req, res) {
        try {
            if (req.headers.authorization !== `Bearer ${config.apiToken}`) {
                return send(res, 401, { success: false, error: "未授权" });
            }
            const route = `${req.method} ${req.url?.split("?")[0]}`;
            switch (route) {
            case "GET /navidrome/status":
                return send(res, 200, { success: true, data: await navidrome.status() });
            case "GET /playlist/channel-files": {
                const result = await channelPlaylists.findFiles({ targetMode: 2 });
                return send(res, 200, { success: true, data: { files: result.playlists.map(file => ({ name: file.name, path: file.id })) } });
            }
            case "POST /playlist/channel/inspect": {
                const payload = await body(req, maxBodyBytes);
                if (typeof payload.fileName !== "string" || !/\.(?:lxmc|json)$/iu.test(payload.fileName)) {
                    throw new HttpError(400, "请提供频道根目录的.lxmc或.json文件名");
                }
                const result = await channelPlaylists.findFiles({ targetMode: 2 }, payload.fileName);
                const inspected = await channelPlaylists.inspectFile(result.playlists[0], { targetMode: 2 });
                return send(res, 200, { success: true, data: {
                    listCount: inspected.totalLists,
                    lists: inspected.playlists.map(list => ({ index: Number(list.id), name: list.name, trackCount: list.trackCount })),
                } });
            }
            case "GET /status":
                return send(res, 200, {
                    success: true,
                    data: {
                        connected: ts.connected,
                        connectFailures: ts.connectFailures,
                        nickname: config.nickname,
                        serverPasswordSet: config.serverPassword !== "",
                        ...player.status(),
                    },
                });
            case "POST /nickname": {
                const { name } = await body(req, maxBodyBytes);
                const trimmed = String(name ?? "").trim();
                if (!trimmed || [...trimmed].length > NICKNAME_BASE_MAX) {
                    return send(res, 400, { success: false, error: `昵称需为 1-${NICKNAME_BASE_MAX} 个字符` });
                }
                config.nickname = trimmed;
                // 在线则立即改名(播放中带歌名),离线则下次连接生效;先应用再落盘
                await ts.setNowPlaying(player.status().current?.name ?? null);
                saveConfig(config);
                return send(res, 200, { success: true, data: { message: `机器人已改名「${trimmed}」` } });
            }
            case "POST /serverpassword": {
                // TS 服务器的连接密码。守护循环每次重连现读 config，保存后下一轮重试（≤5s）即生效
                const { password } = await body(req, maxBodyBytes);
                const pw = String(password ?? "");
                if (pw.length > 128) {
                    return send(res, 400, { success: false, error: "密码过长" });
                }
                config.serverPassword = pw;
                saveConfig(config);
                return send(res, 200, {
                    success: true,
                    data: { message: pw ? "已保存服务器密码，机器人稍后自动重连" : "已清除服务器密码" },
                });
            }
            case "POST /search": {
                const { keyword, page } = await body(req, maxBodyBytes);
                if (!keyword)
                    return send(res, 400, { success: false, error: "缺少关键词" });
                const pageNum = Math.max(1, Math.floor(Number(page) || 1));
                const result = await searchTracks(String(keyword), pageNum);
                return send(res, 200, {
                    success: true,
                    data: { songs: result.tracks, page: pageNum, hasMore: result.hasMore },
                });
            }
            case "POST /play": {
                const { id, name, artist, durationMs } = await body(req, maxBodyBytes);
                if (!id || !name)
                    return send(res, 400, { success: false, error: "缺少歌曲信息" });
                const trackId = normalizeMusicId(id);
                await player.enqueue({ id: trackId, source: musicSourceForId(trackId), name: String(name), artist: String(artist ?? ""), durationMs: Number(durationMs ?? 0) });
                const after = player.status();
                if (!after.playing && after.queue.length === 0) {
                    throw new HttpError(502, after.notice || "未能获取可播放的音源，请稍后重试");
                }
                return send(res, 200, { success: true, data: { message: "已加入队列" } });
            }
            case "POST /playlist": {
                const { idOrUrl, shuffle, mode: rawMode } = await body(req, maxBodyBytes);
                if (!idOrUrl)
                    return send(res, 400, { success: false, error: "缺少歌单链接或 ID" });
                const mode = normalizePlaylistMode(rawMode, shuffle);
                const pl = await loadPlaylist(String(idOrUrl));
                if (requestClosed(req, res))
                    return;
                const tracks = mode === "shuffle" ? shuffleCopy(pl.tracks, random) : [...pl.tracks];
                const enqueue = await enqueueImportedBatch(player, tracks);
                return send(res, 200, {
                    success: true,
                    data: {
                        message: `已${mode === "shuffle" ? "乱序" : "顺序"}加入歌单「${pl.name}」共${tracks.length}首`,
                        name: pl.name,
                        added: tracks.length,
                        mode,
                        startsImmediately: enqueue.startsImmediately === true,
                    },
                });
            }
            case "POST /playlist/lx/inspect": {
                const payload = await body(req, lxBodyMaxBytes);
                const parsed = await parseLxRequest(payload);
                return send(res, 200, {
                    success: true,
                    data: {
                        lists: parsed.lists.map((list, index) => ({
                            index,
                            name: list.name,
                            trackCount: list.tracks.length,
                        })),
                    },
                });
            }
            case "POST /playlist/lx": {
                const payload = await body(req, lxBodyMaxBytes);
                const parsed = await parseLxRequest(payload);
                const list = selectLxList(parsed, payload.listIndex);
                const mode = normalizePlaylistMode(payload.mode);
                const resolved = await resolveLxPlaylist(list, {
                    mode: mode === "shuffle" ? "shuffle" : "ordered",
                    searchTracks,
                    rng: random,
                });
                if (requestClosed(req, res))
                    return;
                const enqueue = await enqueueImportedBatch(player, resolved.tracks);
                const skipped = Array.isArray(resolved.skipped) ? resolved.skipped.length : 0;
                return send(res, 200, {
                    success: true,
                    data: {
                        message: `已${mode === "shuffle" ? "乱序" : "顺序"}导入「${list.name}」${resolved.tracks.length}首${skipped > 0 ? `，跳过${skipped}首` : ""}`,
                        name: list.name,
                        added: resolved.tracks.length,
                        skipped,
                        mode,
                        startsImmediately: enqueue.startsImmediately === true,
                    },
                });
            }
            case "POST /remove": {
                const { index, id } = await body(req, maxBodyBytes);
                const removed = player.remove(Number(index), normalizeMusicId(id));
                if (!removed)
                    return send(res, 404, { success: false, error: "这首歌已不在队列中" });
                return send(res, 200, { success: true, data: { message: `已移除「${removed.name}」` } });
            }
            case "POST /lyrics": {
                const { id } = await body(req, maxBodyBytes);
                if (!id)
                    return send(res, 400, { success: false, error: "缺少歌曲 ID" });
                return send(res, 200, { success: true, data: { lrc: await musicSources.lyrics(normalizeMusicId(id)) } });
            }
            case "POST /shuffle":
                player.shuffle();
                return send(res, 200, { success: true, data: { message: "队列已打乱" } });
            case "POST /skip":
                await player.skip();
                return send(res, 200, { success: true, data: { message: "已切到下一首" } });
            case "POST /previous":
                await player.previous();
                return send(res, 200, { success: true, data: { message: "已回到上一首" } });
            case "POST /pause":
                player.pause();
                return send(res, 200, { success: true, data: { message: "已暂停" } });
            case "POST /resume":
                player.resume();
                return send(res, 200, { success: true, data: { message: "继续播放" } });
            case "POST /stop":
                player.stopAll();
                return send(res, 200, { success: true, data: { message: "已停止" } });
            case "POST /volume": {
                const { value } = await body(req, maxBodyBytes);
                const vol = Math.max(0, Math.min(100, Number(value)));
                if (Number.isNaN(vol))
                    return send(res, 400, { success: false, error: "音量需为 0-100" });
                player.volume = vol;
                return send(res, 200, { success: true, data: { volume: vol } });
            }
            case "POST /speed": {
                const { value } = await body(req, maxBodyBytes);
                const speed = Number(value);
                if (!Number.isFinite(speed) || speed < SPEED_MIN || speed > SPEED_MAX) {
                    return send(res, 400, { success: false, error: `倍速需为${SPEED_MIN}-${SPEED_MAX}之间的数字` });
                }
                const restarted = await player.setSpeed(speed);
                return send(res, 200, {
                    success: true,
                    data: { speed: player.status().speed, restarted },
                });
            }
            case "POST /pitch": {
                const { value, followSpeed } = await body(req, maxBodyBytes);
                if (followSpeed === true || ["on", "follow"].includes(String(value ?? "").toLowerCase())) {
                    const restarted = await player.setPitchMode(true);
                    return send(res, 200, { success: true, data: { pitchFollowsSpeed: true, restarted } });
                }
                const semitones = Number(value);
                if (!Number.isFinite(semitones) || semitones < PITCH_MIN || semitones > PITCH_MAX) {
                    return send(res, 400, { success: false, error: `声调需为${PITCH_MIN}-${PITCH_MAX}半音，或设置followSpeed=true` });
                }
                const restarted = await player.setPitchMode(false, semitones);
                return send(res, 200, {
                    success: true,
                    data: { pitchSemitones: player.status().pitchSemitones, pitchFollowsSpeed: false, restarted },
                });
            }
            case "POST /netease/qr/start":
                return send(res, 200, { success: true, data: await qrStart() });
            case "POST /netease/qr/check": {
                const { key } = await body(req, maxBodyBytes);
                if (!key)
                    return send(res, 400, { success: false, error: "缺少 key" });
                return send(res, 200, { success: true, data: await qrCheck(String(key)) });
            }
            case "GET /netease/profile":
                return send(res, 200, { success: true, data: await profile() });
            case "POST /netease/logout":
                logout();
                return send(res, 200, { success: true, data: { message: "已退出网易云账号" } });
            default:
                return send(res, 404, { success: false, error: "未知接口" });
            }
        }
        catch (err) {
            const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
            return send(res, statusCode, {
                success: false,
                error: err instanceof Error ? err.message : "请求失败",
            });
        }
    }
    return handle;
}
export function startAPI(config, ts, player) {
    const handle = createApiHandler({ config, ts, player });
    const server = createServer((req, res) => {
        void handle(req, res);
    });
    server.listen(config.apiPort, "127.0.0.1", () => {
        console.log(`控制 API: http://127.0.0.1:${config.apiPort}`);
    });
}
function send(res, status, payload) {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(payload));
}
async function body(req, maxBytes = DEFAULT_BODY_MAX_BYTES) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buffer.length;
        if (total > maxBytes) {
            throw new HttpError(413, `请求体过大，上限${maxBytes}字节`);
        }
        chunks.push(buffer);
    }
    if (chunks.length === 0)
        return {};
    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    catch {
        throw new HttpError(400, "请求体不是有效JSON");
    }
}
