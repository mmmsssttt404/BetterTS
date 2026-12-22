// Native TeamSpeak channel chat UX: multi-source search with pagination & insert-next, direct URL/BV play,
// full queue control (jump/top/del/clear/loop/shuffle/seek), persistent favorites, and BBCode cards.
import { searchAlbums as searchNeteaseAlbums, albumDetails as neteaseAlbumDetails, songDetail as neteaseSongDetail } from "./netease.js";
import { searchMulti } from "./song-search.js";
import { detectDirectInput, resolveDirectMedia } from "./ytdlp-source.js";
import { SPEED_MIN, SPEED_MAX, PITCH_MIN, PITCH_MAX, sourceShortLabel } from "./player.js";
import { searchPlaylists as searchOnlinePlaylists, loadPlaylist as loadOnlinePlaylist } from "./online-playlists.js";
import { createChannelPlaylists } from "./channel-playlists.js";
import { navidrome } from "./navidrome-library.js";
import { favorites, DEFAULT_FAV_NAME } from "./favorites.js";
import { PRESET_STATIONS, findPresetStation, searchRadioStations, toRadioTrack } from "./radio-source.js";
import { QUEUE_MAX, COOLDOWN_MS, SEARCH_RESULT_LIMIT, QUEUE_PAGE_SIZE, SEARCH_SELECTION_TTL_MS, SEARCH_FIELD_MAX_BYTES, SEARCH_REPLY_MAX_BYTES, PLAYLIST_SOURCE_ALIASES, PLAYLIST_SOURCE_LABELS, SEARCH_SOURCE_ALIASES, SEARCH_SOURCE_NAMES, MUSIC_SKIP_TARGETS, ALIASES, WEB_UI_CARD, HELP_TEXT, parseCommand, formatDuration, parseSeekArg, parseSelectionAction, truncateUtf8, tsEscapedBytes, formatTrackLabel, formatSearchOption, formatAlbumOption, formatPlaylistOption, isPlaylistReference, shuffledCopy, pickBestForDirectPlay } from "./chat-format.js";
export { WEB_UI_CARD, parseCommand } from "./chat-format.js";

export class ChatCommands {
    player;
    ts;
    searchAlbumCandidates;
    loadAlbum;
    loadPlaylist;
    searchPlaylistCandidates;
    channelPlaylists;
    localLibrary;
    random;
    lastCommandAt = new Map();
    activeSearchRequests = new Map();
    latestSearchTokens = new Map();
    pendingSearches = new Map();

    constructor(player, ts, options = {}) {
        this.player = player;
        this.ts = ts;
        this.searchAlbumCandidates = options.searchAlbums ?? searchNeteaseAlbums;
        this.loadAlbum = options.loadAlbum ?? neteaseAlbumDetails;
        this.loadPlaylist = options.loadPlaylist ?? loadOnlinePlaylist;
        this.searchPlaylistCandidates = options.searchPlaylists ?? searchOnlinePlaylists;
        this.channelPlaylists = options.channelPlaylists ?? createChannelPlaylists(ts);
        this.localLibrary = options.localLibrary ?? navidrome;
        this.random = options.random ?? Math.random;
    }

    async handle(msg) {
        const text = String(msg?.text ?? "").trim();
        const uid = msg.invokerUID || String(msg.invokerID);
        const requester = msg.invokerName || "";

        // 1. Check active selection / pagination replies ("1", "1!", "t1", "n", "p")
        const sel = parseSelectionAction(text);
        if (sel && this.pendingSearches.has(uid)) {
            const pending = this.pendingSearches.get(uid);
            console.log(`聊天选歌 [${requester}] ${text}`);
            try {
                const reply = sel.kind === "page"
                    ? await this.paginateSearch(uid, pending, sel.delta)
                    : await this.selectSearchResult(uid, sel.index, sel.insertTop, msg, requester);
                if (reply) await this.ts.reply(msg, reply);
            } catch (err) {
                console.error(`选歌失败: ${err.message}`);
                await this.ts.reply(msg, `操作失败：${err.message}`).catch(() => {});
            }
            return;
        }

        // 2. Parse !command
        const cmd = parseCommand(text);
        if (!cmd) {
            // TS6/TS3 convenience: private chat (targetMode === 1) accepts plain song name, URL, or quick web-ui keyword without "!"
            if (Number(msg?.targetMode) === 1 && text && !text.startsWith("!") && !text.startsWith("！") && !this.onCooldown(uid)) {
                if (/^(?:网页|web|ui|点歌台|打开|链接|link|地址|网址|入口|url|菜单|menu|面板)$/i.test(text)) {
                    await this.ts.reply(msg, WEB_UI_CARD).catch(() => {});
                    return;
                }
                console.log(`私聊直搜 [${requester}] ${text}`);
                try {
                    const direct = detectDirectInput(text);
                    const reply = direct
                        ? await this.playDirectOrSearch(text, { insertTop: false, requester })
                        : await this.searchSongs(uid, text, "auto", 1);
                    if (reply) await this.ts.reply(msg, reply);
                } catch (err) {
                    console.error(`私聊搜歌失败: ${err.message}`);
                    await this.ts.reply(msg, `失败：${err.message}`).catch(() => {});
                }
            }
            return;
        }
        if (this.onCooldown(uid)) return;
        console.log(`聊天指令 [${requester}] ${text}`);
        try {
            const reply = await this.execute(cmd, uid, msg, requester);
            if (reply) await this.ts.reply(msg, reply);
        } catch (err) {
            console.error(`指令执行失败: ${err.message}`);
            await this.ts.reply(msg, `失败：${err.message}`).catch(() => {});
        }
    }

    onCooldown(uid) {
        const now = Date.now();
        const last = this.lastCommandAt.get(uid) ?? 0;
        if (now - last < COOLDOWN_MS) return true;
        this.lastCommandAt.set(uid, now);
        return false;
    }

    markLatestSearch(uid, token) {
        this.latestSearchTokens.set(uid, token);
    }

    isLatestSearch(uid, token) {
        return this.latestSearchTokens.get(uid) === token;
    }

    setPendingSearch(uid, tracks, token, type = "track", meta = {}) {
        this.clearPendingSearch(uid);
        const expiresAt = Date.now() + SEARCH_SELECTION_TTL_MS;
        const pending = { type, tracks, expiresAt, token, timer: null, ...meta };
        this.pendingSearches.set(uid, pending);
        pending.timer = setTimeout(() => {
            if (this.pendingSearches.get(uid) === pending) this.pendingSearches.delete(uid);
        }, SEARCH_SELECTION_TTL_MS);
        pending.timer.unref?.();
    }

    clearPendingSearch(uid) {
        const p = this.pendingSearches.get(uid);
        if (p?.timer) clearTimeout(p.timer);
        this.pendingSearches.delete(uid);
    }

    async execute(cmd, uid, msg, requester) {
        switch (cmd.action) {
            case "play": return this.playDirectOrSearch(cmd.arg, { insertTop: false, requester });
            case "top": return this.handleTop(cmd.arg, requester);
            case "search": return this.searchSongs(uid, cmd.arg, cmd.searchSource || "auto", 1);
            case "navSearch": return this.searchSongs(uid, cmd.arg, "local", 1);
            case "albumSearch": return this.searchAlbums(uid, cmd.arg, cmd.albumSource === "navidrome");
            case "playlist":
                if (cmd.playlistSource === "navidrome") {
                    return this.searchPlaylists(uid, cmd.arg, cmd.playlistMode, "navidrome");
                }
                if (cmd.playlistFile || (!cmd.playlistSearch && cmd.playlistSource === "all" && /\.lxmc$/iu.test(cmd.arg))) {
                    return this.searchChannelFiles(uid, cmd.arg, cmd.playlistMode, msg);
                }
                if (!cmd.playlistSearch && isPlaylistReference(cmd.arg)) {
                    return this.importPlaylist(uid, cmd.arg, cmd.playlistMode, cmd.playlistSource === "all" ? "wy" : cmd.playlistSource, requester);
                }
                return this.searchPlaylists(uid, cmd.arg, cmd.playlistMode, cmd.playlistSource);
            case "skip": return this.skip();
            case "previous": return this.previous();
            case "pause": return this.pause();
            case "resume": return this.resume();
            case "queue": return this.queueSummary(cmd.arg);
            case "jump": return this.jump(cmd.arg);
            case "del": return this.removeTracks(cmd.arg);
            case "clear": return this.clearQueue();
            case "loop": return this.setLoop(cmd.arg);
            case "shuffle": return this.shuffleQueue();
            case "seek": return this.seekTrack(cmd.arg);
            case "fav": return this.addFavorite(cmd.arg);
            case "saveFav": return this.saveCurrentAsFav(cmd.arg);
            case "myFav": return this.listOrPlayFav(cmd.arg, requester);
            case "delFav": return this.deleteFav(cmd.arg);
            case "norm": return this.toggleNorm(cmd.arg);
            case "fm": return this.handleFm(uid, cmd.arg, requester);
            case "come": {
                const moved = await this.ts.moveToUser(msg.invokerID, msg.invokerUID);
                return `已切换到频道「${moved.channelName || moved.channelId}」并记住该频道`;
            }
            case "volume": return this.setVolume(cmd.arg);
            case "speed": return this.setSpeed(cmd.arg);
            case "pitch": return this.setPitch(cmd.arg);
            case "webui": return WEB_UI_CARD;
            case "help": return HELP_TEXT;
        }
    }

    // ---- Direct URL/BV or Smart Multi-Source Play ----
    async resolveAndEnqueueDirect(input, { insertTop = false, requester = "" } = {}) {
        const direct = detectDirectInput(input);
        if (!direct) return null;

        if (direct.kind === "netease-song") {
            const track = await neteaseSongDetail(direct.songId);
            track.requestedBy = requester;
            return this.commitSingleTrack(track, insertTop);
        }
        const resolved = await resolveDirectMedia(direct);
        if (!resolved?.tracks?.length) throw new Error("该链接没有可播放的音频");
        const tracks = resolved.tracks.map((t) => ({ ...t, requestedBy: requester }));
        if (tracks.length === 1) {
            return this.commitSingleTrack(tracks[0], insertTop);
        }
        const res = this.player.enqueueManyIfFits(tracks, QUEUE_MAX);
        if (!res.accepted) return `队列已满（上限 ${QUEUE_MAX} 首）`;
        if (res.startPromise) await res.startPromise;
        return `已导入「${resolved.playlistName || "链接合集"}」共 ${res.addedCount} 首${res.droppedCount ? `（队列满截断 ${res.droppedCount} 首）` : ""}`;
    }

    async commitSingleTrack(track, insertTop) {
        const before = this.player.status();
        const wasLiveFm = Boolean(before.current?.isLive);
        const wasIdle = !before.playing && !this.player.switchPending;
        if (wasLiveFm) {
            this.player.queue.unshift(track);
            this.player.persistQueue();
            await this.player.skip();
            return `[b]▶ 已切出调频，正在播放[/b] ${formatTrackLabel(track)}`;
        }
        if (insertTop) await this.player.insertNext(track);
        else await this.player.enqueue(track);
        const after = this.player.status();
        const label = formatTrackLabel(track);
        if (wasIdle && !after.playing && after.queue.length === 0) {
            return `播放失败：${after.notice || "未找到可用完整音源"}`;
        }
        if (wasIdle) return `[b]▶ 正在播放[/b] ${label}`;
        if (insertTop) return `[b]⏫ 已插队到第 1 位[/b]：${label}`;
        return `已加入队列第 ${after.queue.length} 位：${label}`;
    }

    // ---- FM Radio Tuner (!fm / !radio / !电台 / !调频) ----
    async handleFm(uid, rawArg, requester = "") {
        const arg = String(rawArg ?? "").trim();
        const lower = arg.toLowerCase();
        if (["stop", "off", "关", "停止", "退出"].includes(lower)) {
            return this.player.stopRadio() ? "📻 已停止调频电台" : "当前没有在收听电台";
        }
        if (["next", "下", "下一台", "换台"].includes(lower)) {
            const st = await this.player.zapRadio(1, requester);
            return `[b]📻 已换台[/b] ${st.name} [${st.freq}]`;
        }
        if (["prev", "上", "上一台"].includes(lower)) {
            const st = await this.player.zapRadio(-1, requester);
            return `[b]📻 已换台[/b] ${st.name} [${st.freq}]`;
        }
        // Direct custom radio URL (.m3u8 / .mp3 / .aac / .pls / Icecast)
        if (/^https?:\/\/\S+/i.test(arg)) {
            const url = arg.match(/^https?:\/\/\S+/i)[0];
            const customName = arg.slice(url.length).trim() || "自定义调频电台";
            const st = await this.player.startRadio(toRadioTrack({ name: customName, streamUrl: url }, requester), requester);
            return `[b]📻 正在收听[/b] ${st.name}`;
        }
        const token = {};
        this.markLatestSearch(uid, token);
        if (!arg) {
            const featured = PRESET_STATIONS.slice(0, 10);
            this.setPendingSearch(uid, featured, token, "radio");
            const lines = [
                "[b]📻 精选调频电台（发数字直接开听，或 !fm 关键词搜全球 45,000+ 台）：[/b]",
                ...featured.map((s, i) => `[b]${i + 1}.[/b] ${s.name} [color=#888][${s.freq}][/color]`),
                "更多指令：!fm next 换台 | !fm stop 停台 | !fm 爵士/lofi/bbc/广东 搜全球台",
            ];
            return lines.join("\n");
        }
        // 1. Match presets & saved favorites first
        const presetHit = findPresetStation(arg);
        if (presetHit && !Array.isArray(presetHit)) {
            const st = await this.player.startRadio(presetHit, requester);
            return `[b]📻 正在收听[/b] ${st.name} [${st.freq}]`;
        }
        if (Array.isArray(presetHit) && presetHit.length === 1) {
            const st = await this.player.startRadio(presetHit[0], requester);
            return `[b]📻 正在收听[/b] ${st.name} [${st.freq}]`;
        }
        if (Array.isArray(presetHit) && presetHit.length > 1) {
            const list = presetHit.slice(0, 8);
            this.setPendingSearch(uid, list, token, "radio");
            return [
                `[b]📻 匹配到以下精选台（发数字收听）：[/b]`,
                ...list.map((s, i) => `[b]${i + 1}.[/b] ${s.name} [${s.freq}]`),
            ].join("\n");
        }
        // 2. Fallback to global Radio Browser directory (45,000+ live stations!)
        const globalHits = await searchRadioStations({ q: arg, limit: 8 });
        if (!globalHits.length) {
            // Try tag search too (e.g., !fm lofi / !fm jazz / !fm classical)
            const tagHits = await searchRadioStations({ tag: arg, limit: 8 });
            if (!tagHits.length) return `未找到电台「${arg}」，发 !fm 查看精选台`;
            this.setPendingSearch(uid, tagHits, token, "radio");
            return [
                `[b]📻 全球电台「${arg}」（发数字收听）：[/b]`,
                ...tagHits.map((s, i) => `[b]${i + 1}.[/b] ${truncateUtf8(s.name, 42)} [${s.freq}]`),
            ].join("\n");
        }
        this.setPendingSearch(uid, globalHits, token, "radio");
        return [
            `[b]📻 全球电台「${arg}」（发数字收听）：[/b]`,
            ...globalHits.map((s, i) => `[b]${i + 1}.[/b] ${truncateUtf8(s.name, 42)} [${s.freq}]`),
        ].join("\n");
    }

    async playDirectOrSearch(keyword, { insertTop = false, requester = "" } = {}) {
        if (!keyword) return insertTop ? "用法：!top 歌名/链接 或 !top 队列序号" : "用法：!p 歌名 / BV号 / B站或YT或网易链接";
        if (this.player.status().queue.length >= QUEUE_MAX) {
            return `队列已满（${QUEUE_MAX}首），先 !clear 或 !del 清理一下吧`;
        }
        // 1. Direct URL / BV / YouTube / Netease song link
        const directReply = await this.resolveAndEnqueueDirect(keyword, { insertTop, requester });
        if (directReply !== null) return directReply;

        // 2. Smart multi-source search (NetEase + Bilibili) and pick best playable original track
        const res = await searchMulti(keyword, { page: 1, limit: 8, source: "auto" });
        const tracks = res.tracks || [];
        if (!tracks.length) return `没搜到「${keyword}」，试试 !s yt ${keyword} 或直接贴 B站/YT 链接`;
        const pick = pickBestForDirectPlay(keyword, tracks) || tracks[0];
        pick.requestedBy = requester;
        return this.commitSingleTrack(pick, insertTop);
    }

    async handleTop(arg, requester) {
        const trimmed = String(arg ?? "").trim();
        if (!trimmed) return "用法：!top 歌名/链接（插队点歌），或 !top 序号（把队列第N首置顶）";
        if (/^\d+$/.test(trimmed)) {
            const idx = Number(trimmed) - 1;
            const moved = this.player.moveToTop(idx);
            if (!moved) return `队列里没有第 ${trimmed} 首（当前共 ${this.player.status().queue.length} 首）`;
            return `[b]⏫ 已将第 ${trimmed} 首置顶到下一首[/b]：${formatTrackLabel(moved)}`;
        }
        return this.playDirectOrSearch(trimmed, { insertTop: true, requester });
    }

    // ---- Multi-Source Search + Pagination ----
    async searchSongs(uid, keyword, source = "auto", page = 1) {
        if (!keyword && source !== "local") {
            return "用法：!s 歌名（默认网易+B站），或指定源 !s b 歌名 / !s yt 歌名 / !s wy 歌名 / !s all 歌名 / !s 本地 歌名";
        }
        const token = {};
        this.markLatestSearch(uid, token);
        this.clearPendingSearch(uid);

        const res = source === "local"
            ? await this.localLibrary.searchSongs(keyword, page, SEARCH_RESULT_LIMIT)
            : await searchMulti(keyword, { page, limit: SEARCH_RESULT_LIMIT, source });
        if (!this.isLatestSearch(uid, token)) return null;

        const tracks = (Array.isArray(res?.tracks) ? res.tracks : []).slice(0, SEARCH_RESULT_LIMIT);
        if (!tracks.length) {
            return page > 1
                ? `第 ${page} 页没有更多结果了`
                : `在【${SEARCH_SOURCE_NAMES[source] || source}】没搜到「${keyword}」，试试 !s all ${keyword}`;
        }

        const header = `[b]搜索「${truncateUtf8(keyword || "本地曲库", 28)}」[/b] [${SEARCH_SOURCE_NAMES[source] || source} · 第${page}页]`;
        const footer = `发数字入队 | 数字!(如1!)插队${res.hasMore ? " | n下一页" : ""}${page > 1 ? " | p上一页" : ""}`;
        let maxNameBytes = 38;
        let reply = [header, ...tracks.map((t, i) => formatSearchOption(t, i, maxNameBytes)), footer].join("\n");
        while (tsEscapedBytes(reply) > 920 && maxNameBytes >= 18) {
            maxNameBytes -= 6;
            reply = [header, ...tracks.map((t, i) => formatSearchOption(t, i, maxNameBytes)), footer].join("\n");
        }
        this.setPendingSearch(uid, tracks, token, "track", { keyword, searchSource: source, page, hasMore: res.hasMore });
        return reply;
    }

    async paginateSearch(uid, pending, delta) {
        if (pending.type !== "track") return "当前候选不支持翻页";
        const nextPage = Math.max(1, (pending.page || 1) + delta);
        if (delta > 0 && !pending.hasMore) return "已经是最后一页了";
        if (nextPage === pending.page) return "已经是第 1 页了";
        return this.searchSongs(uid, pending.keyword, pending.searchSource || "auto", nextPage);
    }

    async selectSearchResult(uid, num, insertTop, msg, requester) {
        const pending = this.pendingSearches.get(uid);
        if (!pending) return null;
        if (Date.now() >= pending.expiresAt) {
            this.clearPendingSearch(uid);
            return "候选已过期，请重新搜索";
        }
        if (num < 1 || num > pending.tracks.length) {
            return `请输入 1-${pending.tracks.length} 中的数字`;
        }
        if (pending.type === "album") return this.selectAlbumResult(uid, pending, num, requester);
        if (pending.type === "playlist") return this.selectPlaylistResult(uid, pending, num, msg, requester);
        if (pending.type === "radio") {
            const st = pending.tracks[num - 1];
            this.clearPendingSearch(uid);
            const playing = await this.player.startRadio(st, requester);
            return `[b]📻 正在收听[/b] ${playing.name} [${playing.freq || "FM"}]`;
        }

        const track = { ...pending.tracks[num - 1], requestedBy: requester };
        // Keep pending search alive briefly so user can even pick multiple songs or clear? Clear to prevent accidental double-pick!
        this.clearPendingSearch(uid);
        return this.commitSingleTrack(track, insertTop);
    }

    // ---- Albums & Playlists (Instant Lazy Import!) ----
    async searchAlbums(uid, keyword, local = false) {
        if (!keyword && !local) return "用法：!album 专辑名 或 !album 本地 专辑名";
        const token = {};
        this.markLatestSearch(uid, token);
        const res = await (local ? this.localLibrary.searchAlbums : this.searchAlbumCandidates)(keyword, 1, 6);
        if (!this.isLatestSearch(uid, token)) return null;
        const albums = (res?.albums || []).slice(0, 6);
        if (!albums.length) return `没搜到专辑「${keyword}」`;
        const lines = ["[b]找到以下专辑（发数字整张入队）：[/b]", ...albums.map(formatAlbumOption)];
        this.setPendingSearch(uid, albums, token, "album");
        return lines.join("\n");
    }

    async selectAlbumResult(uid, pending, num, requester) {
        const album = pending.tracks[num - 1];
        this.clearPendingSearch(uid);
        const details = await (album.source === "navidrome" ? this.localLibrary.getAlbum : this.loadAlbum)(album.id);
        const tracks = (details?.tracks || []).map((t) => ({ ...t, requestedBy: requester }));
        if (!tracks.length) return "专辑为空或无法访问";
        const res = this.player.enqueueManyIfFits(tracks, QUEUE_MAX);
        if (!res.accepted) return `队列已满（上限 ${QUEUE_MAX} 首）`;
        if (res.startPromise) await res.startPromise;
        return `已加入专辑「${details.name || album.name}」共 ${res.addedCount} 首`;
    }

    async searchPlaylists(uid, keyword, playlistMode = "ordered", playlistSource = "all") {
        if (!keyword && playlistSource !== "navidrome") {
            return "用法：!歌单 [乱序] [qq/酷我/咪咕/网易/本地/文件] 关键词或网易云链接";
        }
        const token = {};
        this.markLatestSearch(uid, token);
        const res = playlistSource === "navidrome"
            ? await this.localLibrary.searchPlaylists(keyword, 1, 6)
            : await this.searchPlaylistCandidates(keyword, 1, 6, playlistSource);
        if (!this.isLatestSearch(uid, token)) return null;
        const playlists = (res?.playlists || []).slice(0, 6);
        if (!playlists.length) return `没搜到歌单「${keyword}」`;
        const modeLabel = playlistMode === "shuffle" ? "乱序" : "顺序";
        const lines = [`[b]找到以下歌单（发数字按${modeLabel}秒导入队）：[/b]`, ...playlists.map((p, i) => formatPlaylistOption(p, i))];
        this.setPendingSearch(uid, playlists, token, "playlist", { playlistMode });
        return lines.join("\n");
    }

    async searchChannelFiles(uid, query, playlistMode, msg) {
        const token = {};
        this.markLatestSearch(uid, token);
        const result = await this.channelPlaylists.findFiles(msg, query, { isCurrent: () => this.isLatestSearch(uid, token) });
        if (!this.isLatestSearch(uid, token)) return null;
        const files = (result?.playlists || []).slice(0, 6);
        if (!files.length) return "当前频道根目录未找到 .lxmc/.json 歌单文件";
        this.setPendingSearch(uid, files, token, "playlist", { playlistMode });
        if (files.length === 1 && query) {
            return this.selectPlaylistResult(uid, this.pendingSearches.get(uid), 1, msg, msg.invokerName || "");
        }
        return ["[b]频道歌单文件（发数字选择）：[/b]", ...files.map((f, i) => `${i + 1}. [文件] ${f.name}`)].join("\n");
    }

    async selectPlaylistResult(uid, pending, num, msg, requester) {
        const candidate = pending.tracks[num - 1];
        if (candidate?.source === "channel-file") {
            const inspected = await this.channelPlaylists.inspectFile(candidate, msg, { isCurrent: () => this.isLatestSearch(uid, pending.token) });
            const lists = (inspected?.playlists || []).slice(0, 6);
            if (!lists.length) throw new Error("文件中没有非空歌单");
            if (lists.length === 1) {
                const details = await this.channelPlaylists.loadList(lists[0], msg, { isCurrent: () => this.isLatestSearch(uid, pending.token) });
                this.clearPendingSearch(uid);
                return this.commitPlaylistTracks(details, pending.playlistMode, requester);
            }
            this.setPendingSearch(uid, lists, pending.token, "playlist", { playlistMode: pending.playlistMode });
            return ["[b]文件内包含以下歌单（发数字导入）：[/b]", ...lists.map((l, i) => `${i + 1}. ${l.name} (${l.trackCount}首)`)].join("\n");
        }
        this.clearPendingSearch(uid);
        const details = candidate?.source === "channel-list"
            ? await this.channelPlaylists.loadList(candidate, msg)
            : candidate?.source === "navidrome"
                ? await this.localLibrary.getPlaylist(candidate.id)
                : await this.loadPlaylist(candidate.id, candidate.source ?? "wy");
        return this.commitPlaylistTracks(details, pending.playlistMode, requester);
    }

    async importPlaylist(uid, input, playlistMode, source, requester) {
        const details = await this.loadPlaylist(input, source);
        return this.commitPlaylistTracks(details, playlistMode, requester);
    }

    async commitPlaylistTracks(details, playlistMode, requester) {
        const raw = Array.isArray(details?.tracks) ? details.tracks : [];
        if (!raw.length) throw new Error("歌单为空或无法访问");
        const tagged = raw.map((t) => ({ ...t, requestedBy: requester }));
        const batch = playlistMode === "shuffle" ? shuffledCopy(tagged, this.random) : tagged;
        const res = this.player.enqueueManyIfFits(batch, QUEUE_MAX);
        if (!res.accepted) return `队列已满（上限 ${QUEUE_MAX} 首），先 !clear 再导入`;
        if (res.startPromise) await res.startPromise;
        const modeLabel = playlistMode === "shuffle" ? "乱序" : "顺序";
        const trunc = res.droppedCount ? `（队列容量有限，截取前 ${res.addedCount} 首）` : "";
        const lazyNote = batch.some((t) => t.source === "lazy") ? " · 跨平台曲目已启用边播边智能解析" : "";
        return `[b]已导入歌单「${details.name || "未命名歌单"}」[/b]：${res.addedCount}首（${modeLabel}）${trunc}${lazyNote}`;
    }

    // ---- Queue & Playback Controls ----
    queueSummary(arg) {
        const s = this.player.status();
        const page = Math.max(1, Math.floor(Number(arg) || 1));
        const totalPages = Math.max(1, Math.ceil(s.queue.length / QUEUE_PAGE_SIZE));
        const clampedPage = Math.min(page, totalPages);
        const loopLabel = s.loopMode === "one" ? "单曲循环" : s.loopMode === "all" ? "列表循环" : "顺序";
        const statusBar = `[color=#90a4ae]状态：${loopLabel} | 音量${s.volume}% | 倍速${s.speed}x | 均衡${s.loudnessNorm ? "开" : "关"}${s.prefetchReady ? " | ⚡下首已预取" : ""}[/color]`;

        const lines = [];
        if (s.current) {
            const pos = formatDuration(s.positionMs) || "0:00";
            const dur = formatDuration(s.current.durationMs);
            lines.push(`[b]${s.paused ? "⏸ 已暂停" : "▶ 正在播放"}[/b] ${formatTrackLabel(s.current, { showRequester: true })} [${pos}${dur ? "/" + dur : ""}]`);
        } else {
            lines.push("[b]当前没有正在播放的歌曲[/b]");
        }
        lines.push(statusBar);

        if (s.queue.length === 0) {
            lines.push("接下来队列为空，发 !p 歌名 或 !s 歌名 点歌");
            return lines.join("\n");
        }
        const start = (clampedPage - 1) * QUEUE_PAGE_SIZE;
        const slice = s.queue.slice(start, start + QUEUE_PAGE_SIZE);
        lines.push(`[b]接下来队列（共 ${s.queue.length} 首 · 第 ${clampedPage}/${totalPages} 页）：[/b]`);
        slice.forEach((t, i) => {
            lines.push(`[b]${start + i + 1}.[/b] ${formatTrackLabel(t, { showRequester: true })}`);
        });
        if (totalPages > 1) {
            lines.push(`[color=#90a4ae]翻页：!q ${clampedPage < totalPages ? clampedPage + 1 : 1} | 跳播：!j 序号 | 置顶：!top 序号 | 删歌：!del 序号[/color]`);
        }
        return lines.join("\n");
    }

    async skip() {
        const prevName = this.player.status().current?.name;
        await this.player.skip();
        const after = this.player.status();
        if (after.current) {
            return `⏭ 已切歌 → [b]${formatTrackLabel(after.current)}[/b]`;
        }
        return prevName ? `已跳过「${prevName}」，队列已播完` : "队列已经空了";
    }

    async previous() {
        const prev = await this.player.previous();
        const after = this.player.status();
        if (!prev) return "没有上一首了";
        return after.current ? `⏮ 回到上一首：[b]${formatTrackLabel(after.current)}[/b]` : "已尝试回到上一首";
    }

    async jump(arg) {
        if (!/^\d+$/.test(String(arg ?? "").trim())) {
            return "用法：!j 队列序号（例如 !j 5 直接跳播第5首）";
        }
        const num = Number(arg);
        await this.player.jumpTo(num - 1);
        const after = this.player.status();
        return after.current ? `⏭ 已跳播第 ${num} 首：[b]${formatTrackLabel(after.current)}[/b]` : "跳播失败";
    }

    removeTracks(arg) {
        const text = String(arg ?? "").trim();
        const range = text.match(/^(\d+)\s*[-~到]\s*(\d+)$/);
        if (range) {
            const removed = this.player.removeRange(Number(range[1]) - 1, Number(range[2]) - 1);
            if (!removed.length) return "未删除任何歌曲，请检查序号范围";
            return `已从队列移除第 ${range[1]}-${range[2]} 首（共 ${removed.length} 首）`;
        }
        if (/^\d+$/.test(text)) {
            const removed = this.player.remove(Number(text) - 1);
            if (!removed) return `队列中没有第 ${text} 首`;
            return `已移除第 ${text} 首：${removed.name}`;
        }
        return "用法：!del 3（删第3首）或 !del 3-8（删区间）";
    }

    clearQueue() {
        const n = this.player.clearQueue();
        return n > 0 ? `已清空后续队列（移除 ${n} 首，当前歌曲不受影响）` : "后续队列本来就是空的";
    }

    setLoop(arg) {
        const raw = String(arg ?? "").trim().toLowerCase();
        if (!raw) {
            const cycle = { off: "one", one: "all", all: "off" };
            const next = this.player.setLoopMode(cycle[this.player.loopMode] || "one");
            const names = { off: "顺序播放（关闭循环）", one: "单曲循环", all: "列表循环" };
            return `循环模式已切换为：[b]${names[next]}[/b]`;
        }
        const map = { one: "one", single: "one", "1": "one", 单曲: "one", all: "all", list: "all", 列表: "all", off: "off", none: "off", "0": "off", 关: "off", 关闭: "off" };
        const mode = map[raw];
        if (!mode) return "用法：!loop one（单曲） / !loop all（列表） / !loop off（关闭）";
        this.player.setLoopMode(mode);
        const names = { off: "顺序播放（关闭循环）", one: "单曲循环", all: "列表循环" };
        return `循环模式已设为：[b]${names[mode]}[/b]`;
    }

    shuffleQueue() {
        const n = this.player.status().queue.length;
        if (n < 2) return "队列不足 2 首，无需打乱";
        this.player.shuffle();
        return `已将队列中 ${n} 首歌曲随机打乱`;
    }

    async seekTrack(arg) {
        const s = this.player.status();
        if (!s.current) return "当前没有正在播放的歌曲";
        const target = parseSeekArg(arg, s.positionMs);
        if (target === null) return "用法：!seek 1:30 或 !seek +30 或 !seek -15";
        const actual = await this.player.seek(target);
        return `⏩ 已跳转至 ${formatDuration(actual) || "0:00"}`;
    }

    // ---- Saved Channel Favorites ----
    addFavorite(arg) {
        const cur = this.player.status().current;
        if (!cur) return "当前没有正在播放的歌曲可收藏";
        const res = favorites.addTrack(arg || DEFAULT_FAV_NAME, cur);
        return res.added
            ? `⭐ 已收藏「${cur.name}」到歌单【${res.name}】（共 ${res.count} 首）`
            : `「${cur.name}」已在歌单【${res.name}】中了`;
    }

    saveCurrentAsFav(arg) {
        const name = String(arg ?? "").trim();
        if (!name) return "用法：!save 歌单名（保存当前播放+整个队列）";
        const s = this.player.status();
        const tracks = [...(s.current ? [s.current] : []), ...s.queue];
        if (!tracks.length) return "当前没有歌曲可保存";
        const res = favorites.saveList(name, tracks);
        return `💾 已保存歌单【${res.name}】（共 ${res.count} 首），随时发「!my ${res.name}」播放`;
    }

    async listOrPlayFav(arg, requester) {
        const trimmed = String(arg ?? "").trim();
        if (!trimmed) {
            const list = favorites.list();
            if (!list.length) return "还没有保存的歌单。播放时发「!fav」收藏单曲，或发「!save 歌单名」保存整队";
            const lines = ["[b]频道已保存的歌单（发 !my 歌单名 [乱序] 播放）：[/b]"];
            list.forEach((item, i) => lines.push(`${i + 1}. 【${item.name}】(${item.count}首)`));
            return lines.join("\n");
        }
        let shuffle = false;
        let query = trimmed;
        if (/\s+(?:乱序|随机|shuffle|random)$/i.test(query)) {
            shuffle = true;
            query = query.replace(/\s+(?:乱序|随机|shuffle|random)$/i, "").trim();
        } else if (/^(?:乱序|随机|shuffle|random)\s+/i.test(query)) {
            shuffle = true;
            query = query.replace(/^(?:乱序|随机|shuffle|random)\s+/i, "").trim();
        }
        const found = favorites.get(query);
        if (!found || !found.tracks.length) return `未找到已保存的歌单「${query}」，发 !my 查看列表`;
        return this.commitPlaylistTracks({ name: found.name, tracks: found.tracks }, shuffle ? "shuffle" : "ordered", requester);
    }

    deleteFav(arg) {
        const name = String(arg ?? "").trim();
        if (!name) return "用法：!unfav 歌单名";
        const removed = favorites.removeList(name);
        return removed ? `已删除保存的歌单【${removed.name}】（原含 ${removed.count} 首）` : `未找到歌单「${name}」`;
    }

    async toggleNorm(arg) {
        const raw = String(arg ?? "").trim().toLowerCase();
        const next = raw === "off" || raw === "0" || raw === "关" ? false
            : raw === "on" || raw === "1" || raw === "开" ? true
                : !this.player.loudnessNorm;
        await this.player.setLoudnessNorm(next);
        return `响度均衡已${next ? "开启（自动拉平各平台音量差）" : "关闭（原始动态）"}`;
    }

    pause() {
        if (!this.player.status().current) return "当前没有在播放";
        this.player.pause();
        return "⏸ 已暂停";
    }

    resume() {
        if (!this.player.status().current) return "当前没有在播放";
        this.player.resume();
        return "▶ 继续播放";
    }

    setVolume(arg) {
        if (!arg) return `当前音量 ${this.player.status().volume}%`;
        const val = Number(arg);
        if (!Number.isFinite(val) || val < 0 || val > 100) return "音量需为 0-100 之间的数字";
        const vol = this.player.setVolume(val);
        return `🔊 音量已设为 ${vol}%（已自动记住）`;
    }

    async setSpeed(arg) {
        if (!arg) return `当前倍速 ${this.player.status().speed}x`;
        const val = Number(arg);
        if (!Number.isFinite(val) || val < SPEED_MIN || val > SPEED_MAX) return `倍速需为 ${SPEED_MIN}-${SPEED_MAX}`;
        await this.player.setSpeed(val);
        return `倍速已设为 ${this.player.status().speed}x（原地续播）`;
    }

    async setPitch(arg) {
        const raw = String(arg ?? "").trim().toLowerCase();
        if (!raw) {
            const s = this.player.status();
            return s.pitchFollowsSpeed ? "当前声调：随倍速变化" : `当前声调：${s.pitchSemitones >= 0 ? "+" : ""}${s.pitchSemitones} 半音`;
        }
        if (["on", "follow", "开"].includes(raw)) {
            await this.player.setPitchMode(true);
            return "声调已设为：随倍速变化（原地续播）";
        }
        if (["off", "reset", "关"].includes(raw)) {
            await this.player.setPitchMode(false, 0);
            return "声调已恢复原调（原地续播）";
        }
        const val = Number(raw);
        if (!Number.isFinite(val) || val < PITCH_MIN || val > PITCH_MAX) return `声调需为 ${PITCH_MIN} 到 +${PITCH_MAX} 半音`;
        await this.player.setPitchMode(false, val);
        return `声调已设为 ${val >= 0 ? "+" : ""}${val} 半音（原地续播）`;
    }
}
