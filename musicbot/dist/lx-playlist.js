import { gunzipSync } from "node:zlib";

const GZIP_ID1 = 0x1f;
const GZIP_ID2 = 0x8b;
const ONLINE_SOURCES = new Set(["kw", "kg", "tx", "wy", "mg"]);
const RESOLVABLE_SEARCH_SOURCES = new Set(["kw", "kg", "tx", "mg"]);

const DEFAULT_MAX_COMPRESSED_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_TRACKS = 500;
const DEFAULT_MAX_LISTS = 100;
const DEFAULT_MAX_FIELD_BYTES = 512;
const DEFAULT_MAX_JSON_DEPTH = 24;
const DEFAULT_MAX_JSON_NODES = 100_000;
const DEFAULT_MAX_COMPRESSION_RATIO = 200;
const DEFAULT_SEARCH_CONCURRENCY = 4;
const MAX_CROSS_SOURCE_DURATION_DELTA_MS = 8_000;

function positiveInteger(value, fallback, name) {
    const number = value ?? fallback;
    if (!Number.isSafeInteger(number) || number <= 0) {
        throw new Error(`${name}必须是正整数`);
    }
    return number;
}

function toInputBuffer(input) {
    if (Buffer.isBuffer(input)) {
        return input;
    }
    if (input instanceof Uint8Array) {
        return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    }
    if (input instanceof ArrayBuffer) {
        return Buffer.from(input);
    }
    if (typeof input === "string") {
        return Buffer.from(input, "utf8");
    }
    throw new Error("LX歌单内容必须是Buffer、Uint8Array、ArrayBuffer或字符串");
}

function isGzip(buffer) {
    return buffer.length >= 2 && buffer[0] === GZIP_ID1 && buffer[1] === GZIP_ID2;
}

function decodeUtf8(buffer) {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buffer);
    }
    catch {
        throw new Error("LX歌单不是有效的UTF-8文本");
    }
}

function decodeInput(buffer, filename, limits) {
    const lowerName = String(filename ?? "").toLowerCase();
    const expectsGzip = lowerName.endsWith(".lxmc") || lowerName.endsWith(".bin");
    const expectsJson = lowerName.endsWith(".json");
    const gzip = isGzip(buffer);

    if (expectsGzip && !gzip) {
        throw new Error("LXMC文件缺少gzip魔数，文件格式无效");
    }
    if (expectsJson && gzip) {
        throw new Error("JSON文件不能包含gzip数据");
    }

    if (!gzip) {
        if (buffer.length > limits.maxUncompressedBytes) {
            throw new Error("JSON数据大小超过解压后大小上限");
        }
        return decodeUtf8(buffer);
    }

    let output;
    try {
        output = gunzipSync(buffer, { maxOutputLength: limits.maxUncompressedBytes });
    }
    catch (error) {
        if (error?.code === "ERR_BUFFER_TOO_LARGE"
            || /larger than|output length|buffer too large/i.test(String(error?.message ?? ""))) {
            throw new Error("gzip解压后的数据大小超过上限");
        }
        throw new Error("gzip文件损坏或无法解压");
    }
    if (output.length > limits.maxUncompressedBytes) {
        throw new Error("gzip解压后的数据大小超过上限");
    }
    if (buffer.length > 0 && output.length / buffer.length > limits.maxCompressionRatio) {
        throw new Error("gzip解压比例超过安全上限");
    }
    return decodeUtf8(output);
}

function parseJson(text) {
    let value;
    try {
        value = JSON.parse(text);
    }
    catch {
        throw new Error("LX歌单JSON格式损坏");
    }

    // 兼容桌面端v1.14.0曾产生的双重JSON序列化文件，只额外解析一层。
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        }
        catch {
            throw new Error("LX歌单双重JSON格式损坏");
        }
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("LX歌单JSON顶层结构无效");
    }
    return value;
}

function assertJsonComplexity(root, limits) {
    const stack = [{ value: root, depth: 0 }];
    let nodes = 0;
    while (stack.length > 0) {
        const { value, depth } = stack.pop();
        if (!value || typeof value !== "object") {
            continue;
        }
        nodes += 1;
        if (nodes > limits.maxJsonNodes) {
            throw new Error("LX歌单JSON节点数超过安全上限");
        }
        if (depth > limits.maxJsonDepth) {
            throw new Error("LX歌单JSON深度超过安全上限");
        }
        for (const child of Object.values(value)) {
            if (child && typeof child === "object") {
                stack.push({ value: child, depth: depth + 1 });
            }
        }
    }
}

function objectValue(value, label) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`${label}结构无效`);
    }
    return value;
}

function utf8Bytes(value) {
    return Buffer.byteLength(value, "utf8");
}

function stringField(value, label, limits, { allowEmpty = false, optional = false } = {}) {
    if (value == null && optional) {
        return undefined;
    }
    if (typeof value !== "string") {
        throw new Error(`${label}字段类型无效`);
    }
    if (!allowEmpty && value.length === 0) {
        throw new Error(`${label}字段不能为空`);
    }
    if (utf8Bytes(value) > limits.maxFieldBytes) {
        throw new Error(`${label}字段长度超过上限`);
    }
    return value;
}

function songIdField(value, label, limits) {
    if (typeof value === "number") {
        if (!Number.isSafeInteger(value) || value <= 0) {
            throw new Error(`${label}字段无效`);
        }
        return value;
    }
    return stringField(value, label, limits);
}

function sanitizeSourceListId(value, limits) {
    if (value == null) {
        return undefined;
    }
    if (typeof value !== "string" && typeof value !== "number") {
        throw new Error("歌单sourceListId字段类型无效");
    }
    let safe = String(value).split("###", 1)[0];
    try {
        const url = new URL(safe);
        url.username = "";
        url.password = "";
        for (const key of [...url.searchParams.keys()]) {
            if (/token|cookie|auth|session|secret|music_u/i.test(key)) {
                url.searchParams.delete(key);
            }
        }
        safe = url.toString();
    }
    catch {
        // 普通平台歌单ID不需要URL处理。
    }
    return stringField(safe, "歌单sourceListId", limits);
}

function normalizeTrack(rawTrack, listIndex, trackIndex, limits) {
    const track = objectValue(rawTrack, `第${listIndex + 1}个歌单的第${trackIndex + 1}首歌曲`);
    const source = stringField(track.source, "歌曲source", limits);
    const name = stringField(track.name, "歌曲name", limits);
    const singer = stringField(track.singer ?? "", "歌曲singer", limits, { allowEmpty: true });
    const interval = track.interval == null
        ? null
        : stringField(track.interval, "歌曲interval", limits, { allowEmpty: true });

    if (source === "local") {
        // 本地路径同时可能出现在id、meta.songId与meta.filePath中；解析结果不保留这些路径。
        return {
            id: `local_${listIndex + 1}_${trackIndex + 1}`,
            name,
            singer,
            source,
            interval,
            meta: { songId: null, albumName: "" },
        };
    }

    if (!ONLINE_SOURCES.has(source)) {
        // 非官方来源留到解析阶段逐曲标记为unsupported-source，不能阻断同文件内的其他歌曲。
        return {
            id: `unsupported_${listIndex + 1}_${trackIndex + 1}`,
            name,
            singer,
            source,
            interval,
            meta: { songId: null, albumName: "" },
        };
    }
    const meta = objectValue(track.meta, "歌曲meta");
    const albumName = stringField(meta.albumName ?? "", "歌曲albumName", limits, { allowEmpty: true });
    const id = stringField(track.id, "歌曲id", limits);
    const songId = songIdField(meta.songId, "歌曲songId", limits);
    return {
        id,
        name,
        singer,
        source,
        interval,
        meta: { songId, albumName },
    };
}

function normalizeList(rawList, listIndex, limits, totalTracks) {
    const list = objectValue(rawList, `第${listIndex + 1}个歌单`);
    if (!Array.isArray(list.list)) {
        throw new Error(`第${listIndex + 1}个歌单缺少歌曲数组`);
    }
    totalTracks.count += list.list.length;
    if (totalTracks.count > limits.maxTracks) {
        throw new Error(`LX歌单曲目总数超过${limits.maxTracks}首上限`);
    }

    const id = stringField(list.id, "歌单id", limits);
    const name = stringField(list.name, "歌单name", limits);
    const normalized = {
        id,
        name,
        locationUpdateTime: Number.isFinite(list.locationUpdateTime) ? list.locationUpdateTime : null,
        tracks: list.list.map((track, trackIndex) => normalizeTrack(track, listIndex, trackIndex, limits)),
    };
    if (list.source != null) {
        const source = stringField(list.source, "歌单source", limits);
        normalized.source = source;
    }
    const sourceListId = sanitizeSourceListId(list.sourceListId, limits);
    if (sourceListId !== undefined) {
        normalized.sourceListId = sourceListId;
    }
    return normalized;
}

function buildLimits(options) {
    return {
        maxCompressedBytes: positiveInteger(options.maxCompressedBytes, DEFAULT_MAX_COMPRESSED_BYTES, "maxCompressedBytes"),
        maxUncompressedBytes: positiveInteger(options.maxUncompressedBytes, DEFAULT_MAX_UNCOMPRESSED_BYTES, "maxUncompressedBytes"),
        maxTracks: positiveInteger(options.maxTracks, DEFAULT_MAX_TRACKS, "maxTracks"),
        maxLists: positiveInteger(options.maxLists, DEFAULT_MAX_LISTS, "maxLists"),
        maxFieldBytes: positiveInteger(options.maxFieldBytes, DEFAULT_MAX_FIELD_BYTES, "maxFieldBytes"),
        maxJsonDepth: positiveInteger(options.maxJsonDepth, DEFAULT_MAX_JSON_DEPTH, "maxJsonDepth"),
        maxJsonNodes: positiveInteger(options.maxJsonNodes, DEFAULT_MAX_JSON_NODES, "maxJsonNodes"),
        maxCompressionRatio: positiveInteger(options.maxCompressionRatio, DEFAULT_MAX_COMPRESSION_RATIO, "maxCompressionRatio"),
    };
}

/**
 * 解析LX Music导出的列表文件。仅接受playListPart_v2与playList_v2，返回脱敏后的列表。
 */
export function parseLxPlaylist(input, options = {}) {
    const limits = buildLimits(options);
    const buffer = toInputBuffer(input);
    if (buffer.length === 0) {
        throw new Error("LX歌单文件为空");
    }
    if (buffer.length > limits.maxCompressedBytes) {
        throw new Error("LX歌单输入大小超过上限");
    }

    const value = parseJson(decodeInput(buffer, options.filename, limits));
    assertJsonComplexity(value, limits);

    let rawLists;
    switch (value.type) {
        case "playListPart_v2":
            rawLists = [value.data];
            break;
        case "playList_v2":
            if (!Array.isArray(value.data)) {
                throw new Error("playList_v2的data必须是数组");
            }
            rawLists = value.data;
            break;
        case "allData":
        case "allData_v2":
            throw new Error(`不支持包含设置的全数据类型：${value.type}`);
        default:
            throw new Error(`不支持的LX歌单type：${String(value.type ?? "缺失")}`);
    }
    if (rawLists.length === 0) {
        throw new Error("LX歌单中没有列表");
    }
    if (rawLists.length > limits.maxLists) {
        throw new Error(`LX列表数量超过${limits.maxLists}个上限`);
    }

    const totalTracks = { count: 0 };
    const lists = rawLists.map((list, listIndex) => normalizeList(list, listIndex, limits, totalTracks));
    return { lists, totalTracks: totalTracks.count };
}

function intervalToMilliseconds(interval) {
    if (typeof interval !== "string" || !/^\d+(?::\d{1,2}){1,2}$/.test(interval)) {
        return 0;
    }
    const parts = interval.split(":").map(Number);
    if (parts.some((part) => !Number.isFinite(part) || part < 0)) {
        return 0;
    }
    let seconds;
    if (parts.length === 2) {
        if (parts[1] >= 60) return 0;
        seconds = parts[0] * 60 + parts[1];
    }
    else {
        if (parts[1] >= 60 || parts[2] >= 60) return 0;
        seconds = parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return Number.isSafeInteger(seconds) ? seconds * 1000 : 0;
}

function normalizeText(value) {
    return String(value ?? "")
        .normalize("NFKC")
        .trim()
        .replace(/\s+/g, " ")
        .toLocaleLowerCase();
}

function normalizeArtist(value) {
    return normalizeText(value).replace(/[、/&＆,，]+/g, "/");
}

function exactCandidate(track, candidates) {
    const wantedName = normalizeText(track.name);
    const wantedArtist = normalizeArtist(track.singer);
    const wantedDurationMs = intervalToMilliseconds(track.interval);
    if (!wantedName || !wantedArtist) {
        return null;
    }
    return candidates.find((candidate) => normalizeText(candidate?.name) === wantedName
        && normalizeArtist(candidate?.artist) === wantedArtist
        && (wantedDurationMs === 0
            || (Number.isFinite(candidate?.durationMs)
                && candidate.durationMs >= 0
                && Math.abs(candidate.durationMs - wantedDurationMs) <= MAX_CROSS_SOURCE_DURATION_DELTA_MS))) ?? null;
}

function playableCandidate(candidate) {
    const id = Number(candidate?.id);
    if (!Number.isSafeInteger(id) || id <= 0) {
        return null;
    }
    return {
        id,
        name: String(candidate.name ?? ""),
        artist: String(candidate.artist ?? ""),
        durationMs: Number.isFinite(candidate.durationMs) && candidate.durationMs >= 0
            ? Number(candidate.durationMs)
            : 0,
    };
}

function skippedTrack(track) {
    return {
        id: track?.id,
        name: String(track?.name ?? ""),
        singer: String(track?.singer ?? ""),
        source: String(track?.source ?? ""),
    };
}

async function resolveOneTrack(track, searchTracks) {
    if (!track || typeof track !== "object") {
        return { skipped: { track: skippedTrack(track), reason: "invalid" } };
    }
    if (track.source === "local") {
        return { skipped: { track: skippedTrack(track), reason: "local" } };
    }
    if (track.source === "wy") {
        const rawId = track.meta?.songId;
        const id = typeof rawId === "number"
            ? rawId
            : /^\d+$/.test(String(rawId ?? "")) ? Number(rawId) : NaN;
        if (!Number.isSafeInteger(id) || id <= 0) {
            return { skipped: { track: skippedTrack(track), reason: "invalid-wy-id" } };
        }
        return {
            track: {
                id,
                name: String(track.name ?? ""),
                artist: String(track.singer ?? ""),
                durationMs: intervalToMilliseconds(track.interval),
            },
        };
    }
    if (!RESOLVABLE_SEARCH_SOURCES.has(track.source)) {
        return { skipped: { track: skippedTrack(track), reason: "unsupported-source" } };
    }

    const name = String(track.name ?? "").trim();
    const singer = String(track.singer ?? "").trim();
    if (!name || !singer) {
        return { skipped: { track: skippedTrack(track), reason: "missing-match-fields" } };
    }
    try {
        const response = await searchTracks(`${name} ${singer}`, 1, 5);
        const candidates = Array.isArray(response?.tracks) ? response.tracks : [];
        const match = exactCandidate(track, candidates);
        const playable = match ? playableCandidate(match) : null;
        return playable
            ? { track: playable }
            : { skipped: { track: skippedTrack(track), reason: "unmatched" } };
    }
    catch {
        return { skipped: { track: skippedTrack(track), reason: "search-failed" } };
    }
}

async function mapConcurrent(items, concurrency, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (true) {
            const index = nextIndex;
            nextIndex += 1;
            if (index >= items.length) {
                return;
            }
            results[index] = await mapper(items[index], index);
        }
    });
    await Promise.all(workers);
    return results;
}

function shuffleBatch(tracks, rng) {
    const shuffled = [...tracks];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
        const random = Number(rng());
        if (!Number.isFinite(random) || random < 0 || random >= 1) {
            throw new Error("RNG必须返回大于等于0且小于1的数字");
        }
        const swapIndex = Math.floor(random * (index + 1));
        [shuffled[index], shuffled[swapIndex]] = [shuffled[swapIndex], shuffled[index]];
    }
    return shuffled;
}

/**
 * 将已解析的 LX 列表转换为点歌机器人曲目。网易 ID 直达，其他在线源只接受歌名与歌手均精确匹配的搜索结果。
 */
export async function resolveLxPlaylist(list, options = {}) {
    if (!list || typeof list !== "object") {
        throw new Error("LX列表结构无效");
    }
    const sourceTracks = Array.isArray(list.tracks)
        ? list.tracks
        : Array.isArray(list.list) ? list.list : null;
    if (!sourceTracks) {
        throw new Error("LX列表缺少歌曲数组");
    }

    const mode = options.mode ?? "sequential";
    if (!new Set(["sequential", "ordered", "shuffle"]).has(mode)) {
        throw new Error("播放模式必须是sequential、ordered或shuffle");
    }
    const searchTracks = typeof options.searchTracks === "function"
        ? options.searchTracks
        : async () => ({ tracks: [] });
    const concurrency = positiveInteger(options.concurrency, DEFAULT_SEARCH_CONCURRENCY, "concurrency");
    const resolved = await mapConcurrent(sourceTracks, concurrency, (track) => resolveOneTrack(track, searchTracks));

    const tracks = [];
    const skipped = [];
    for (const item of resolved) {
        if (item.track) tracks.push(item.track);
        else skipped.push(item.skipped);
    }
    const orderedTracks = mode === "shuffle"
        ? shuffleBatch(tracks, typeof options.rng === "function" ? options.rng : Math.random)
        : tracks;

    return {
        mode: mode === "ordered" ? "sequential" : mode,
        tracks: orderedTracks,
        skipped,
    };
}
