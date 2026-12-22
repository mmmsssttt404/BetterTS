// Preset Chinese & global FM radio catalog, station normalizer, and persistent favorites.
import { join } from "node:path";
import { dataDir } from "./config.js";
import { readJsonSafe, writeJsonAtomic } from "./state-store.js";

const RADIO_FAV_FILE = join(dataDir, "saved-radio.json");

export const RADIO_CATEGORIES = [
    { id: "all", label: "精选全部" },
    { id: "hifi", label: "FLAC无损/零广告" },
    { id: "music", label: "华语流行" },
    { id: "chill", label: "氛围/赛博/爵士" },
    { id: "news", label: "央广/港台资讯" },
    { id: "acg", label: "日韩/欧美" },
];

// Curated audiophile-first FM stations (true ~1000kbps CD-quality FLAC + 192k-320k HiFi + verified Chinese FM).
// Sorted with highest-bitrate FLAC & HiFi stations first; every single preset audited live on native FFmpeg 7.1.6.
export const PRESET_STATIONS = [
    // ---- FLAC 无损 / 零广告发烧名台 (CD音质 ~1000kbps FLAC & 192k HiFi AAC) ----
    {
        id: "fm:rp-main",
        name: "Radio Paradise 主精选台",
        freq: "FLAC 无损",
        category: "hifi",
        subtitle: "CD级真无损 FLAC (~1000k) · 零广告独立/民谣/摇滚 · 实时歌名",
        streamUrl: "https://stream.radioparadise.com/flac",
        rpChan: 0,
        codec: "FLAC",
        bitrate: 1000,
        lossless: true,
        useProxy: true,
        tags: ["flac", "无损", "radioparadise", "hifi", "无广告"],
    },
    {
        id: "fm:rp-mellow",
        name: "Radio Paradise 舒缓 Mellow",
        freq: "FLAC 无损",
        category: "hifi",
        subtitle: "CD级真无损 FLAC (~1000k) · 零广告轻柔氛围 · 实时歌名",
        streamUrl: "https://stream.radioparadise.com/mellow-flac",
        rpChan: 1,
        codec: "FLAC",
        bitrate: 1000,
        lossless: true,
        useProxy: true,
        tags: ["flac", "无损", "mellow", "舒缓", "放松"],
    },
    {
        id: "fm:rp-rock",
        name: "Radio Paradise 摇滚 Rock",
        freq: "FLAC 无损",
        category: "hifi",
        subtitle: "CD级真无损 FLAC (~1000k) · 零广告经典/现代摇滚 · 实时歌名",
        streamUrl: "https://stream.radioparadise.com/rock-flac",
        rpChan: 2,
        codec: "FLAC",
        bitrate: 1000,
        lossless: true,
        useProxy: true,
        tags: ["flac", "无损", "rock", "摇滚", "欧美"],
    },
    {
        id: "fm:rp-global",
        name: "Radio Paradise 环球 Global",
        freq: "FLAC 无损",
        category: "hifi",
        subtitle: "CD级真无损 FLAC (~1000k) · 零广告世界音乐 · 实时歌名",
        streamUrl: "https://stream.radioparadise.com/global-flac",
        rpChan: 3,
        codec: "FLAC",
        bitrate: 1000,
        lossless: true,
        useProxy: true,
        tags: ["flac", "无损", "global", "世界音乐"],
    },
    {
        id: "fm:rondo-flac",
        name: "Rondo Classic 芬兰古典",
        freq: "FLAC 无损",
        category: "hifi",
        subtitle: "CD级真无损 FLAC (~1000k) · 北欧高解析古典交响",
        streamUrl: "https://iradio.fi/klasu.flac",
        codec: "FLAC",
        bitrate: 1000,
        lossless: true,
        useProxy: true,
        tags: ["flac", "无损", "古典", "classical", "交响"],
    },
    {
        id: "fm:fip-hifi",
        name: "FIP France 法国传奇主台",
        freq: "192k HiFi",
        category: "hifi",
        subtitle: "法国国家广播 192k AAC · 零广告神级人工选曲",
        streamUrl: "https://icecast.radiofrance.fr/fip-hifi.aac",
        codec: "AAC",
        bitrate: 192,
        useProxy: true,
        tags: ["fip", "法国", "hifi", "无广告"],
    },
    {
        id: "fm:fip-pop",
        name: "FIP Pop 流行精选",
        freq: "192k HiFi",
        category: "hifi",
        subtitle: "法国国家广播 192k AAC · 零广告独立流行",
        streamUrl: "https://icecast.radiofrance.fr/fippop-hifi.aac",
        codec: "AAC",
        bitrate: 192,
        useProxy: true,
        tags: ["fip", "pop", "独立流行"],
    },
    {
        id: "fm:fip-rock",
        name: "FIP Rock 摇滚精选",
        freq: "192k HiFi",
        category: "hifi",
        subtitle: "法国国家广播 192k AAC · 零广告经典/车库/独立摇滚",
        streamUrl: "https://icecast.radiofrance.fr/fiprock-hifi.aac",
        codec: "AAC",
        bitrate: 192,
        useProxy: true,
        tags: ["fip", "rock", "摇滚"],
    },
    {
        id: "fm:fip-groove",
        name: "FIP Groove 律动/Funk",
        freq: "192k HiFi",
        category: "hifi",
        subtitle: "法国国家广播 192k AAC · Soul / Funk / R&B / Hip-Hop",
        streamUrl: "https://icecast.radiofrance.fr/fipgroove-hifi.aac",
        codec: "AAC",
        bitrate: 192,
        useProxy: true,
        tags: ["fip", "groove", "funk", "rnb"],
    },
    {
        id: "fm:swiss-pop",
        name: "Radio Swiss Pop 瑞士流行",
        freq: "零广告国家台",
        category: "hifi",
        subtitle: "瑞士国家广播欧美流行精选 · 实时歌名",
        streamUrl: "https://stream.srg-ssr.ch/m/rsp/aacp_96",
        codec: "AAC+",
        bitrate: 96,
        useProxy: true,
        tags: ["swiss", "瑞士", "pop", "欧美", "无广告"],
    },

    // ---- 华语流行 / 经典 ----
    {
        id: "fm:cnr-music",
        name: "CNR-3 音乐之声 MusicRadio",
        freq: "FM 90.0 · 200k",
        category: "music",
        subtitle: "央广 200k AAC-LC 高码率 · 华语流行热歌",
        streamUrl: "https://ngcdn001.cnr.cn/live/yyzs/index.m3u8",
        codec: "HLS",
        bitrate: 200,
        useProxy: false,
        tags: ["央广", "华语", "流行", "musicradio"],
    },
    {
        id: "fm:taipei-fm",
        name: "台北广播电台 FM93.1",
        freq: "320k AAC",
        category: "music",
        subtitle: "台北官方超高码率华语流行与城市音乐",
        streamUrl: "https://stream.ginnet.cloud/live0130lo-yfyo/_definst_/fm/playlist.m3u8",
        codec: "HLS",
        bitrate: 320,
        useProxy: true,
        tags: ["台北", "台湾", "华语", "93.1"],
    },
    {
        id: "fm:asiafm-sky",
        name: "AsiaFM 亚洲天空台",
        freq: "192k AAC+",
        category: "music",
        subtitle: "高码率华语/港台精选 · 实时中文歌名",
        streamUrl: "http://funradio.cn:8000/funradio",
        codec: "AAC+",
        bitrate: 192,
        useProxy: false,
        tags: ["亚洲音乐", "华语", "港台", "192k"],
    },
    {
        id: "fm:cctv15",
        name: "CCTV-15 音乐频道伴音",
        freq: "160k AAC",
        category: "music",
        subtitle: "中央广播电视总台 160k 高清音乐伴音",
        streamUrl: "https://piccpndali.v.myalicdn.com/audio/cctv15_2.m3u8",
        codec: "HLS",
        bitrate: 160,
        useProxy: false,
        tags: ["央视", "cctv", "音乐"],
    },
    {
        id: "fm:bigb-apop",
        name: "Big B Radio 亚洲流行",
        freq: "128k MP3",
        category: "music",
        subtitle: "华语 / 日韩亚洲流行热单 · 实时歌名",
        streamUrl: "https://antares.dribbcast.com/proxy/apop?mp=/s",
        codec: "MP3",
        bitrate: 128,
        useProxy: true,
        tags: ["亚洲", "流行", "华语", "jpop", "kpop"],
    },
    {
        id: "fm:asiafm-hd",
        name: "AsiaFM HD 亚洲音乐台",
        freq: "96k AAC+",
        category: "music",
        subtitle: "24小时华语新歌热榜 · 实时中文歌名",
        streamUrl: "http://asiafm.hk:8000/asiahd",
        codec: "AAC+",
        bitrate: 96,
        useProxy: false,
        tags: ["亚洲音乐", "港台", "华语", "asiafm"],
    },
    {
        id: "fm:asiafm-gold",
        name: "AsiaFM 亚洲经典金曲台",
        freq: "96k AAC+",
        category: "music",
        subtitle: "80/90/00年代华语经典 · 实时中文歌名",
        streamUrl: "http://goldfm.cn:8000/goldfm",
        codec: "AAC+",
        bitrate: 96,
        useProxy: false,
        tags: ["经典", "老歌", "怀旧", "goldfm"],
    },
    {
        id: "fm:js-pop",
        name: "江苏经典流行音乐广播",
        freq: "FM 97.5",
        category: "music",
        subtitle: "经典华语流行 · 极速专线",
        streamUrl: "http://lzlive.vojs.cn/2wtSfrS/92/live.m3u8",
        codec: "HLS",
        bitrate: 80,
        useProxy: false,
        tags: ["江苏", "经典", "流行", "97.5"],
    },
    {
        id: "fm:rthk-2",
        name: "RTHK 香港电台第二台",
        freq: "粤语流行",
        category: "music",
        subtitle: "香港官方流行音乐台 · 粤语/华语热歌",
        streamUrl: "https://rthkradio2-live.akamaized.net/hls/live/2040078/radio2/index_64_a.m3u8",
        codec: "HLS",
        bitrate: 64,
        useProxy: true,
        tags: ["香港", "rthk", "粤语", "流行"],
    },

    // ---- 专注 / 赛博合成波 / 爵士 / 古典 ----
    {
        id: "fm:nightride",
        name: "Nightride FM 赛博合成波",
        freq: "320k MP3",
        category: "chill",
        subtitle: "320k 全球第一 Synthwave / 赛博朋克 · 实时歌名",
        streamUrl: "https://stream.nightride.fm/nightride.mp3",
        codec: "MP3",
        bitrate: 320,
        useProxy: true,
        tags: ["synthwave", "cyberpunk", "赛博", "320k", "游戏"],
    },
    {
        id: "fm:nightride-chill",
        name: "Nightride Chillsynth",
        freq: "320k MP3",
        category: "chill",
        subtitle: "320k 深夜驾驶 / 舒缓氛围合成波 · 实时歌名",
        streamUrl: "https://stream.nightride.fm/chillsynth.mp3",
        codec: "MP3",
        bitrate: 320,
        useProxy: true,
        tags: ["chillsynth", "synthwave", "深夜", "氛围"],
    },
    {
        id: "fm:fip-electro",
        name: "FIP Electro 电子音乐",
        freq: "192k HiFi",
        category: "chill",
        subtitle: "法国国家广播 192k AAC · 零广告 House / 电音",
        streamUrl: "https://icecast.radiofrance.fr/fipelectro-hifi.aac",
        codec: "AAC",
        bitrate: 192,
        useProxy: true,
        tags: ["electro", "电音", "house", "fip"],
    },
    {
        id: "fm:fip-jazz",
        name: "FIP Jazz 巴黎爵士",
        freq: "192k HiFi",
        category: "chill",
        subtitle: "法国国家广播 192k AAC · 零广告纯爵士",
        streamUrl: "https://icecast.radiofrance.fr/fipjazz-hifi.aac",
        codec: "AAC",
        bitrate: 192,
        useProxy: true,
        tags: ["fip", "jazz", "爵士"],
    },
    {
        id: "fm:lofi-247",
        name: "Lofi 24/7 学习专注",
        freq: "128k MP3",
        category: "chill",
        subtitle: "24小时 Chillhop · 敲代码/写论文背景音 · 实时歌名",
        streamUrl: "http://usa9.fastcast4u.com/proxy/jamz?mp=/1",
        codec: "MP3",
        bitrate: 128,
        useProxy: true,
        tags: ["lofi", "学习", "专注", "chill"],
    },
    {
        id: "fm:jazzgroove",
        name: "The Jazz Groove 爵士酒廊",
        freq: "128k MP3",
        category: "chill",
        subtitle: "慵懒纯爵士 · 咖啡馆氛围 · 实时歌名",
        streamUrl: "http://east-mp3-128.streamthejazzgroove.com",
        codec: "MP3",
        bitrate: 128,
        useProxy: true,
        tags: ["jazz", "爵士", "氛围", "酒廊"],
    },
    {
        id: "fm:classic-fm",
        name: "Classic FM 英国古典",
        freq: "128k MP3",
        category: "chill",
        subtitle: "英国最受欢迎古典音乐广播 · 实时曲目",
        streamUrl: "https://media-ice.musicradio.com/ClassicFMMP3",
        codec: "MP3",
        bitrate: 128,
        useProxy: true,
        tags: ["classical", "古典", "英国"],
    },
    {
        id: "fm:swiss-jazz",
        name: "Radio Swiss Jazz 瑞士爵士",
        freq: "零广告爵士",
        category: "chill",
        subtitle: "瑞士国家广播经典爵士 · 实时歌名",
        streamUrl: "https://stream.srg-ssr.ch/m/rsj/aacp_96",
        codec: "AAC+",
        bitrate: 96,
        useProxy: true,
        tags: ["jazz", "爵士", "swiss", "咖啡"],
    },
    {
        id: "fm:swiss-classic",
        name: "Radio Swiss Classic 瑞士古典",
        freq: "零广告古典",
        category: "chill",
        subtitle: "瑞士国家广播交响与室内乐 · 实时曲目",
        streamUrl: "https://stream.srg-ssr.ch/m/rsc_de/aacp_96",
        codec: "AAC+",
        bitrate: 96,
        useProxy: true,
        tags: ["classical", "古典", "交响", "钢琴"],
    },
    {
        id: "fm:rthk-4",
        name: "RTHK 香港电台第四台 (古典)",
        freq: "香港古典",
        category: "chill",
        subtitle: "香港唯一全天候美乐古典台",
        streamUrl: "https://rthkradio4-live.akamaized.net/hls/live/2040080/radio4/index_64_a.m3u8",
        codec: "HLS",
        bitrate: 64,
        useProxy: true,
        tags: ["香港", "rthk", "古典", "钢琴"],
    },

    // ---- 央广 / 港台新闻与谈话 ----
    {
        id: "fm:cnr-1",
        name: "CNR-1 中国之声",
        freq: "FM 106.1 · 200k",
        category: "news",
        subtitle: "中央人民广播电台 200k 高清新闻综合",
        streamUrl: "http://ngcdn001.cnr.cn/live/zgzs/index.m3u8",
        codec: "HLS",
        bitrate: 200,
        useProxy: false,
        tags: ["央广", "中国之声", "新闻", "106.1"],
    },
    {
        id: "fm:cnr-2",
        name: "CNR-2 经济之声",
        freq: "FM 96.6 · 200k",
        category: "news",
        subtitle: "央广财经新闻与商业资讯",
        streamUrl: "http://ngcdn002.cnr.cn/live/jjzs/index.m3u8",
        codec: "HLS",
        bitrate: 200,
        useProxy: false,
        tags: ["央广", "财经", "经济之声"],
    },
    {
        id: "fm:cctv13",
        name: "CCTV-13 新闻频道伴音",
        freq: "160k AAC",
        category: "news",
        subtitle: "央视 24 小时新闻高清伴音",
        streamUrl: "https://piccpndali.v.myalicdn.com/audio/cctv13_2.m3u8",
        codec: "HLS",
        bitrate: 160,
        useProxy: false,
        tags: ["央视", "新闻", "cctv13"],
    },
    {
        id: "fm:cri-905",
        name: "CRI 环球资讯广播",
        freq: "FM 90.5",
        category: "news",
        subtitle: "国际新闻与全球热点",
        streamUrl: "http://sk.cri.cn/905.m3u8",
        codec: "HLS",
        bitrate: 128,
        useProxy: false,
        tags: ["环球资讯", "国际", "新闻", "90.5"],
    },
    {
        id: "fm:cri-hyhq",
        name: "CRI 中文环球广播",
        freq: "华语环球",
        category: "news",
        subtitle: "中国国际广播电台华语环球",
        streamUrl: "http://sk.cri.cn/hyhq.m3u8",
        codec: "HLS",
        bitrate: 128,
        useProxy: false,
        tags: ["中文环球", "cri", "资讯"],
    },
    {
        id: "fm:rthk-1",
        name: "RTHK 香港电台第一台",
        freq: "香港资讯",
        category: "news",
        subtitle: "香港粤语新闻、财经与时事",
        streamUrl: "https://rthkradio1-live.akamaized.net/hls/live/2035313/radio1/index_64_a.m3u8",
        codec: "HLS",
        bitrate: 64,
        useProxy: true,
        tags: ["香港", "rthk", "粤语", "新闻"],
    },
    {
        id: "fm:rthk-pth",
        name: "RTHK 香港普通话台",
        freq: "香港普通话",
        category: "news",
        subtitle: "香港电台普通话资讯与音乐",
        streamUrl: "https://rthkradiopth-live.akamaized.net/hls/live/2040082/radiopth/master.m3u8",
        codec: "HLS",
        bitrate: 70,
        useProxy: true,
        tags: ["香港", "rthk", "普通话"],
    },
    {
        id: "fm:ifeng",
        name: "凤凰资讯台伴音",
        freq: "实时资讯",
        category: "news",
        subtitle: "凤凰卫视资讯频道直播伴音",
        streamUrl: "http://playtv-live.ifeng.com/live/06OLEEWQKN4_audio.m3u8",
        codec: "HLS",
        bitrate: 64,
        useProxy: false,
        tags: ["凤凰", "新闻", "资讯"],
    },
    {
        id: "fm:js-story",
        name: "江苏故事广播",
        freq: "评书故事",
        category: "news",
        subtitle: "评书、相声与有声故事",
        streamUrl: "http://lzlive.vojs.cn/rWjyus9/92/live.m3u8",
        codec: "HLS",
        bitrate: 80,
        useProxy: false,
        tags: ["故事", "评书", "谈话"],
    },

    // ---- 日韩 ACG & 欧美 ----
    {
        id: "fm:listen-jpop",
        name: "LISTEN.moe J-Pop / ACG",
        freq: "192k OGG",
        category: "acg",
        subtitle: "开源社区高音质日系流行与动漫神曲",
        streamUrl: "https://listen.moe/stream",
        codec: "OGG",
        bitrate: 192,
        useProxy: true,
        tags: ["jpop", "acg", "日语", "动漫"],
    },
    {
        id: "fm:listen-kpop",
        name: "LISTEN.moe K-Pop",
        freq: "192k OGG",
        category: "acg",
        subtitle: "24小时高音质韩流流行精选",
        streamUrl: "https://listen.moe/kpop/stream",
        codec: "OGG",
        bitrate: 192,
        useProxy: true,
        tags: ["kpop", "韩语", "韩流"],
    },
    {
        id: "fm:hndt-grammy",
        name: "格莱美欧美流行音乐台",
        freq: "128k AAC",
        category: "acg",
        subtitle: "Billboard / 格莱美流行金曲（国内直连）",
        streamUrl: "http://play-radio-stream3.hndt.com/now/yorSd1X2/chunklist.m3u8",
        codec: "HLS",
        bitrate: 128,
        useProxy: false,
        tags: ["欧美", "格莱美", "流行"],
    },
    {
        id: "fm:bbc-world",
        name: "BBC World Service",
        freq: "128k MP3",
        category: "acg",
        subtitle: "BBC 全球英语新闻广播（练听力神器）",
        streamUrl: "https://stream.live.vc.bbcmedia.co.uk/bbc_world_service",
        codec: "MP3",
        bitrate: 128,
        useProxy: true,
        tags: ["bbc", "英语", "新闻", "听力"],
    },
];

const DOMESTIC_HOST_RE = /\.(cn|hk|tw)$|cnr\.cn|cri\.cn|xmcdn\.com|ximalaya\.com|vojs\.cn|hndt\.com|ifeng\.com|myalicdn\.com|qtfm\.cn|qingting\.fm|fm891\.net|goldfm\.cn|funradio\.cn|asiafm\.hk|ajmide\.com/i;

export function isRadioId(value) {
    return typeof value === "string" && value.startsWith("fm:");
}

export function shouldUseProxyForUrl(rawUrl) {
    try {
        const host = new URL(rawUrl).hostname.toLowerCase();
        if (host === "127.0.0.1" || host === "localhost" || host.startsWith("100.") || host.startsWith("192.168.")) return false;
        return !DOMESTIC_HOST_RE.test(host);
    } catch {
        return false;
    }
}

export function toRadioTrack(st, requester = "") {
    const url = String(st.streamUrl || st.url_resolved || st.url || "").trim();
    const id = st.id || `fm:custom:${Buffer.from(url).toString("base64url").slice(0, 24)}`;
    return {
        id,
        source: "radio",
        resolvedSource: "radio",
        isLive: true,
        name: String(st.name || "FM 调频电台").trim(),
        artist: String(st.freq || st.subtitle || st.country || "FM 调频直播").trim(),
        album: String(st.subtitle || (Array.isArray(st.tags) ? st.tags.slice(0, 3).join(" / ") : st.tags) || "调频广播").trim(),
        freq: String(st.freq || (st.bitrate ? `${st.bitrate}k ${st.codec || ""}`.trim() : st.codec || "FM")).trim(),
        subtitle: String(st.subtitle || "").trim(),
        category: st.category || "custom",
        streamUrl: url,
        codec: String(st.codec || "").trim(),
        bitrate: Number(st.bitrate || 0) || 0,
        lossless: Boolean(st.lossless || String(st.codec || "").toUpperCase() === "FLAC"),
        rpChan: typeof st.rpChan === "number" ? st.rpChan : undefined,
        useProxy: typeof st.useProxy === "boolean" ? st.useProxy : shouldUseProxyForUrl(url),
        coverUrl: String(st.coverUrl || st.favicon || "").trim(),
        durationMs: 0,
        liveTitle: "",
        requestedBy: requester || st.requestedBy || "",
    };
}

// ---- Persistent Channel Favorite Radio Stations ----
function loadFavStore() {
    const parsed = readJsonSafe(RADIO_FAV_FILE, []);
    return Array.isArray(parsed) ? parsed : [];
}

function saveFavStore(list) {
    writeJsonAtomic(RADIO_FAV_FILE, list, { pretty: true });
}

export const radioFavorites = {
    list() {
        return loadFavStore();
    },
    add(rawStation) {
        const st = toRadioTrack(rawStation);
        if (!/^https?:\/\//i.test(st.streamUrl)) throw new Error("无效的电台流地址");
        const list = loadFavStore();
        const exists = list.findIndex((x) => x.id === st.id || x.streamUrl === st.streamUrl);
        if (exists >= 0) return { added: false, station: list[exists], count: list.length };
        if (list.length >= 60) throw new Error("收藏电台已达 60 个上限");
        const saved = {
            id: st.id,
            name: st.name,
            freq: st.freq,
            subtitle: st.subtitle || st.album,
            category: st.category || "fav",
            streamUrl: st.streamUrl,
            codec: st.codec,
            bitrate: st.bitrate,
            useProxy: st.useProxy,
            coverUrl: st.coverUrl,
        };
        list.unshift(saved);
        saveFavStore(list);
        return { added: true, station: saved, count: list.length };
    },
    remove(idOrUrl) {
        const key = String(idOrUrl || "").trim();
        const list = loadFavStore();
        const idx = list.findIndex((x) => x.id === key || x.streamUrl === key);
        if (idx < 0) return null;
        const [removed] = list.splice(idx, 1);
        saveFavStore(list);
        return { removed, count: list.length };
    },
};

export function findPresetStation(query) {
    const q = String(query || "").trim().toLowerCase();
    if (!q) return null;
    const all = [...PRESET_STATIONS, ...radioFavorites.list()];
    const exactId = all.find((s) => s.id.toLowerCase() === q);
    if (exactId) return exactId;
    const exactName = all.find((s) => s.name.toLowerCase() === q);
    if (exactName) return exactName;
    return all.filter((s) => {
        const hay = `${s.name} ${s.freq || ""} ${s.subtitle || ""} ${(s.tags || []).join(" ")}`.toLowerCase();
        return hay.includes(q);
    });
}
