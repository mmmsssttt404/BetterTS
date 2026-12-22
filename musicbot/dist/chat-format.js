// TeamSpeak chat command constants, aliases, argument parsers, and UTF-8 safe BBCode formatters.
import { sourceShortLabel } from "./player.js";

export const QUEUE_MAX = 500;
export const COOLDOWN_MS = 800;
export const SEARCH_RESULT_LIMIT = 8;
export const QUEUE_PAGE_SIZE = 10;
export const SEARCH_SELECTION_TTL_MS = 180_000;
export const SEARCH_FIELD_MAX_BYTES = 48;
export const SEARCH_REPLY_MAX_BYTES = 980;

export const PLAYLIST_SOURCE_ALIASES = new Map([
    ["落雪", "all"], ["lx", "all"], ["all", "all"], ["全部", "all"],
    ["qq", "tx"], ["qq音乐", "tx"], ["tx", "tx"],
    ["酷我", "kw"], ["kw", "kw"],
    ["酷狗", "kg"], ["kg", "kg"],
    ["网易", "wy"], ["网易云", "wy"], ["wy", "wy"],
    ["咪咕", "mg"], ["mg", "mg"],
    ["本地", "navidrome"], ["nav", "navidrome"], ["navidrome", "navidrome"], ["曲库", "navidrome"],
]);
export const PLAYLIST_SOURCE_LABELS = {
    tx: "QQ", kw: "酷我", kg: "酷狗", wy: "网易", mg: "咪咕", navidrome: "本地", "channel-file": "文件",
};
export const SEARCH_SOURCE_ALIASES = new Map([
    ["b", "bili"], ["bili", "bili"], ["b站", "bili"], ["bilibili", "bili"],
    ["yt", "yt"], ["youtube", "yt"], ["油管", "yt"],
    ["wy", "wy"], ["网易", "wy"], ["网易云", "wy"],
    ["kw", "kw"], ["酷我", "kw"], ["kuwo", "kw"],
    ["mg", "mg"], ["咪咕", "mg"], ["migu", "mg"],
    ["mdl", "mdl"], ["无损", "mdl"],
    ["yy", "yy"], ["综合", "yy"], ["音云", "yy"],
    ["all", "all"], ["全部", "all"], ["全网", "all"],
    ["本地", "local"], ["nav", "local"], ["曲库", "local"],
]);
export const SEARCH_SOURCE_NAMES = {
    auto: "网易+酷我+B站", all: "全网聚合", wy: "网易云", kw: "酷我无损", mg: "咪咕", mdl: "酷我+咪咕", bili: "B站", yt: "YouTube", yy: "综合", local: "本地曲库",
};
export const MUSIC_SKIP_TARGETS = new Set(["music", "song", "音乐", "歌曲", "点歌"]);

export const ALIASES = [
    ["navidrome", "navSearch"], ["nav", "navSearch"], ["本地", "navSearch"], ["曲库", "navSearch"],
    ["playlist", "playlist"], ["歌单", "playlist"],
    ["sb", "searchBili"], ["sy", "searchYt"],
    ["search", "search"], ["搜", "search"], ["s", "search"],
    ["top", "top"], ["插队", "top"], ["置顶", "top"],
    ["add", "play"], ["play", "play"], ["dg", "play"], ["点歌", "play"], ["p", "play"],
    ["album", "albumSearch"], ["专辑", "albumSearch"],
    ["jump", "jump"], ["跳播", "jump"], ["j", "jump"],
    ["del", "del"], ["rm", "del"], ["删", "del"], ["删除", "del"],
    ["clear", "clear"], ["清空", "clear"],
    ["loop", "loop"], ["repeat", "loop"], ["循环", "loop"],
    ["shuffle", "shuffle"], ["乱序", "shuffle"], ["打乱", "shuffle"],
    ["seek", "seek"], ["进度", "seek"], ["空降", "seek"],
    ["fav", "fav"], ["收藏", "fav"],
    ["save", "saveFav"], ["存歌单", "saveFav"],
    ["unfav", "delFav"], ["删歌单", "delFav"],
    ["my", "myFav"], ["我的歌单", "myFav"],
    ["norm", "norm"], ["均衡", "norm"],
    ["fm", "fm"], ["radio", "fm"], ["电台", "fm"], ["调频", "fm"],
    ["come", "come"], ["join", "come"], ["过来", "come"],
    ["skip", "skip"], ["next", "skip"], ["下一首", "skip"], ["跳过", "skip"],
    ["prev", "previous"], ["上一首", "previous"],
    ["pause", "pause"], ["暂停", "pause"],
    ["resume", "resume"], ["继续", "resume"],
    ["list", "queue"], ["queue", "queue"], ["队列", "queue"], ["q", "queue"],
    ["vol", "volume"], ["volume", "volume"], ["音量", "volume"],
    ["speed", "speed"], ["倍速", "speed"],
    ["pitch", "pitch"], ["声调", "pitch"], ["音调", "pitch"],
    ["ui", "webui"], ["web", "webui"], ["网页", "webui"], ["点歌台", "webui"],
    ["link", "webui"], ["url", "webui"], ["地址", "webui"], ["网址", "webui"], ["入口", "webui"],
    ["help", "help"], ["帮助", "help"], ["指令", "help"], ["h", "help"],
];

const PUBLIC_UI_URL = (process.env.MUSIC_UI_PUBLIC_URL || "").replace(/\/+$/, "");
const LAN_SHORT_URL = process.env.MUSIC_UI_SHORT_URL || "http://127.0.0.1:3311";
const MAGIC_PUBLIC_URL = PUBLIC_UI_URL
    ? (process.env.MUSIC_UI_PASS
        ? `${PUBLIC_UI_URL}/?pass=${encodeURIComponent(process.env.MUSIC_UI_PASS)}`
        : `${PUBLIC_UI_URL}/`)
    : LAN_SHORT_URL;

export const WEB_UI_CARD = [
    `点歌（内网直连）：${LAN_SHORT_URL}`,
    `点歌（公网免密）：[url=${MAGIC_PUBLIC_URL}]点击打开网页点歌台[/url]`,
    "提示：右键机器人「戳一下」随时获取链接；网页右上角「安装桌面版」可固定到任务栏/Dock。",
].join("\n");

export const HELP_TEXT = [
    "点歌机器人快捷指令（网易云 / 酷我无损 / 咪咕 / B站 / YouTube / 本地）",
    `点歌（内网直连）：${LAN_SHORT_URL} | 公网免密：[url=${MAGIC_PUBLIC_URL}]点击打开点歌台[/url]`,
    "[color=#4fc3f7]▸ 聊天框点歌与搜歌（TS6 双击机器人私聊直接发歌名即可搜歌！）[/color]",
    "• !p 歌名 / BV号 / B站或YT或网易链接：智能多源点歌（自动优先酷我无损/网易完整版）",
    "• !search 歌名（简写 !s）：网易+酷我+B站并行搜8首（指定源：!s kw / mg / b / yt / wy / all / 本地）",
    "  选歌回复：数字=入队 | 数字!(如 1!)=插队 | n/p=翻页",
    "• !top 歌名/链接/队列序号：插队到下一首播",
    "[color=#81c784]▸ 队列与播放控制[/color]",
    "• !q [页码] 完整队列 | !j 序号 跳播 | !skip / !prev 切歌 | !del 3 或 3-8 | !clear 清空",
    "• !loop one/all/off 循环 | !shuffle 打乱 | !seek 1:30 或 +30 | !pause / !resume",
    "• !vol 0-100 | !speed 0.5-2 | !pitch -12..+12 | !norm on/off 响度均衡",
    "[color=#ffb74d]▸ 调频广播 FM 与歌单收藏[/color]",
    "• !fm [电台名/关键词/流链接] 收听国内外调频台 | !fm next/prev 换台 | !fm stop 停台",
    "• !fav [歌单名] 收藏当前歌 | !save 歌单名 存整队 | !my [歌单名] [乱序] 播放收藏",
    "• !歌单 [乱序] [qq/酷我/咪咕/网易/本地/文件] 关键词或链接 | !album 专辑名",
    "[color=#b0bec5]多机器人：!skip 全局跳过 | !skip music / !skip speak / !skip ask[/color]",
].join("\n");

export function parseCommand(raw) {
    const text = String(raw ?? "").trim();
    if (!text.startsWith("!") && !text.startsWith("！")) return null;
    const body = text.slice(1).trim();
    const lower = body.toLowerCase();
    for (const [alias, action] of ALIASES) {
        if (!lower.startsWith(alias)) continue;
        const rest = body.slice(alias.length);
        if (/^[a-z]+$/.test(alias) && rest !== "" && !rest.startsWith(" ")) continue;
        let arg = rest.trim();
        if (action === "skip" && arg && !MUSIC_SKIP_TARGETS.has(arg.toLowerCase())) {
            return null;
        }
        if (action === "searchBili") return { action: "search", searchSource: "bili", arg };
        if (action === "searchYt") return { action: "search", searchSource: "yt", arg };
        if (action === "search") {
            let searchSource = "auto";
            const tok = arg.match(/^([^\s]+)\s+(.+)$/u);
            if (tok && SEARCH_SOURCE_ALIASES.has(tok[1].toLowerCase())) {
                searchSource = SEARCH_SOURCE_ALIASES.get(tok[1].toLowerCase());
                arg = tok[2].trim();
            }
            return { action: "search", searchSource, arg };
        }
        if (action === "albumSearch") {
            const local = arg.match(/^(?:本地|navidrome|nav|曲库)(?:\s+|$)/iu);
            if (local) return { action, arg: arg.slice(local[0].length).trim(), albumSource: "navidrome" };
        }
        if (action === "playlist") {
            let playlistMode = "ordered";
            let playlistSearch = false;
            let playlistSource = "all";
            let playlistFile = false;
            let sawMode = false;
            let sawSource = false;
            while (arg) {
                const token = arg.match(/^([^\s]+)(?:\s+|$)/u)?.[1] ?? "";
                if (!sawMode && /^(order(?:ed)?|sequential|seq|顺序|shuffle|random|rand|乱序|随机)$/iu.test(token)) {
                    playlistMode = /^(shuffle|random|rand|乱序|随机)$/iu.test(token) ? "shuffle" : "ordered";
                    sawMode = true;
                } else if (!sawSource && /^(?:file|文件)$/iu.test(token)) {
                    playlistFile = true;
                    sawSource = true;
                } else if (!sawSource && PLAYLIST_SOURCE_ALIASES.has(token.toLowerCase())) {
                    playlistSource = PLAYLIST_SOURCE_ALIASES.get(token.toLowerCase());
                    sawSource = true;
                } else {
                    break;
                }
                arg = arg.slice(token.length).trim();
            }
            const searchMatch = arg.match(/^(?:search|搜索)(?:\s+|$)/iu);
            if (searchMatch) {
                playlistSearch = true;
                arg = arg.slice(searchMatch[0].length).trim();
            }
            return { action, arg, playlistMode, playlistSearch, playlistSource, ...(playlistFile ? { playlistFile } : {}) };
        }
        return { action, arg };
    }
    return null;
}

export function formatDuration(durationMs) {
    const totalSeconds = Math.floor(Number(durationMs) / 1000);
    if (!Number.isFinite(totalSeconds) || totalSeconds <= 0) return "";
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = String(totalSeconds % 60).padStart(2, "0");
    return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

export function parseSeekArg(raw, currentPosMs) {
    const text = String(raw ?? "").trim();
    if (!text) return null;
    // Relative +30 / -15 / +1m30s
    const rel = text.match(/^([+-])\s*(\d+)(?:s|秒)?$/i);
    if (rel) {
        const delta = Number(rel[2]) * 1000 * (rel[1] === "-" ? -1 : 1);
        return Math.max(0, currentPosMs + delta);
    }
    // mm:ss or hh:mm:ss
    if (/^\d+(?::\d{1,2}){1,2}$/.test(text)) {
        const parts = text.split(":").map(Number);
        if (parts.length === 2) return (parts[0] * 60 + parts[1]) * 1000;
        return (parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000;
    }
    // Plain seconds
    if (/^\d+(?:s|秒)?$/i.test(text)) {
        return Number(text.replace(/[^\d]/g, "")) * 1000;
    }
    return null;
}

/** Parse selection reply: "1", "1!", "t1" (insert top), "n" (next page), "p" (prev page). */
export function parseSelectionAction(raw) {
    const text = String(raw ?? "").trim();
    if (/^(?:n|next|下一页)$/i.test(text)) return { kind: "page", delta: 1 };
    if (/^(?:p|prev|上一页)$/i.test(text)) return { kind: "page", delta: -1 };
    const topMatch = text.match(/^(?:(\d+)[!！]|(?:t|top)\s*(\d+))$/i);
    if (topMatch) return { kind: "pick", index: Number(topMatch[1] || topMatch[2]), insertTop: true };
    if (/^\d+$/.test(text)) return { kind: "pick", index: Number(text), insertTop: false };
    return null;
}

export function truncateUtf8(value, maxBytes) {
    const text = String(value ?? "");
    if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
    let bytes = 0;
    let output = "";
    for (const ch of text) {
        const b = Buffer.byteLength(ch, "utf8");
        if (bytes + b + 3 > maxBytes) break;
        bytes += b;
        output += ch;
    }
    return output + "…";
}

export function tsEscapedBytes(value) {
    const escaped = String(value ?? "")
        .replace(/\\/g, "\\\\")
        .replace(/\//g, "\\/")
        .replace(/\|/g, "\\p")
        .replace(/\n/g, "\\n")
        .replace(/\r/g, "\\r")
        .replace(/\t/g, "\\t")
        .replace(/ /g, "\\s");
    return Buffer.byteLength(escaped, "utf8");
}

export function formatTrackLabel(track, { showSource = true, showAlbum = false, showRequester = false, maxNameBytes = SEARCH_FIELD_MAX_BYTES } = {}) {
    const src = showSource ? `[${sourceShortLabel(track)}] ` : "";
    const name = truncateUtf8(track?.name || "未知歌曲", maxNameBytes);
    const artist = truncateUtf8(track?.artist || "未知", 24);
    const alb = showAlbum && track?.album && track.album !== "B站" && track.album !== "YouTube"
        ? ` · ${truncateUtf8(track.album, 18)}` : "";
    const dur = formatDuration(track?.durationMs);
    const durPart = dur ? ` (${dur})` : "";
    const flag = track?.noCopyright ? " [color=#ef5350][无版权][/color]"
        : track?.isVip ? " [color=#ffb74d][VIP][/color]" : "";
    const req = showRequester && track?.requestedBy ? ` @${truncateUtf8(track.requestedBy, 16)}` : "";
    return `${src}${name} - ${artist}${alb}${durPart}${flag}${req}`;
}

export function formatSearchOption(track, index, maxNameBytes = 38) {
    const src = sourceShortLabel(track);
    const color = src === "B站" ? "#fb7299" : src === "YT" ? "#ef5350" : src === "本地" ? "#81c784" : "#4fc3f7";
    return `[b]${index + 1}.[/b] [color=${color}][${src}][/color] ${formatTrackLabel(track, { showSource: false, showAlbum: maxNameBytes >= 30, maxNameBytes })}`;
}

export function formatAlbumOption(album, index) {
    const name = truncateUtf8(album?.name || "未知专辑", SEARCH_FIELD_MAX_BYTES);
    const artist = truncateUtf8(album?.artist || "未知", 28);
    const trackCount = Number.isInteger(album?.trackCount) && album.trackCount > 0 ? `${album.trackCount}首` : "";
    const year = Number.isFinite(album?.publishTime) && album.publishTime > 0 ? ` ${new Date(album.publishTime).getUTCFullYear()}` : "";
    return `[b]${index + 1}.[/b] ${name} - ${artist} (${trackCount}${year})`;
}

export function formatPlaylistOption(pl, index, fieldBytes = SEARCH_FIELD_MAX_BYTES) {
    const name = truncateUtf8(pl?.name || "未知歌单", fieldBytes);
    const creator = truncateUtf8(pl?.creator || "未知", 20);
    const cnt = Number.isInteger(pl?.trackCount) && pl.trackCount > 0 ? `${pl.trackCount}首` : "";
    const src = pl?.source ? `[${PLAYLIST_SOURCE_LABELS[pl.source] || pl.source}]` : "";
    return `[b]${index + 1}.[/b] ${src} ${name} - ${creator}${cnt ? ` (${cnt})` : ""}`;
}

export function isPlaylistReference(value) {
    const input = String(value ?? "").trim();
    return /^\d+$/u.test(input) || /[?&]id=\d+/iu.test(input);
}

export function shuffledCopy(tracks, random = Math.random) {
    const arr = [...tracks];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

export function pickBestForDirectPlay(keyword, tracks) {
    if (!Array.isArray(tracks) || !tracks.length) return null;
    const kw = String(keyword ?? "").normalize("NFKC").toLowerCase().trim();
    const tokens = kw.split(/\s+/).filter((t) => t.length > 0);
    const wantsCoverOrRemix = /翻唱|原唱|cover|dj|remix|伴奏|ktv|加速|降调|live|现场/i.test(kw);

    let best = tracks[0];
    let bestScore = -999;
    tracks.forEach((t, idx) => {
        const raw = `${t.name || ""} ${t.artist || ""}`.normalize("NFKC").toLowerCase();
        const nameLower = String(t.name || "").normalize("NFKC").toLowerCase().trim();
        const artistLower = String(t.artist || "").normalize("NFKC").toLowerCase().trim();
        let score = 20 - idx * 2;
        if (t.noCopyright) score -= 80;
        // Exact or near-exact studio title match
        if (nameLower === kw) score += 32;
        for (const tok of tokens) {
            if (nameLower.includes(tok)) score += 16;
            if (artistLower.includes(tok)) score += 26;
            else if (raw.includes(tok)) score += 10;
        }
        // Strongly penalize fake covers like "晴天 (原唱 周杰伦) - RyaVocal" unless requested
        if (!wantsCoverOrRemix) {
            if (/[\(（【\[]\s*原唱|翻唱|\bcover\b|\bdj\b|remix|伴奏|ktv|消音|加速版|0\.8x|鬼畜/i.test(raw)) {
                score -= 65;
            }
        }
        if (t.durationMs > 0 && t.durationMs < 60_000) score -= 25;
        // Prefer lossless studio musicdl (Kuwo FLAC / Migu 320k) and playable studio NetEase tracks
        if (t.source === "musicdl") score += t.lossless ? 22 : 15;
        if (t.source === "netease" && !t.noCopyright) score += 14;
        if (score > bestScore) {
            bestScore = score;
            best = t;
        }
    });
    return best;
}
