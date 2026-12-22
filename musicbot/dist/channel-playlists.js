import { parseLxPlaylist } from "./lx-playlist.js";
import { resolveImportedPlaylist } from "./online-playlists.js";

const MAX_BYTES = 1024 * 1024;
const MAX_LISTS = 100;

function displayText(value) {
    return Array.from(String(value ?? "").replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\[/g, "［").replace(/\]/g, "］")).slice(0, 180).join("");
}

function rootFilePath(value) {
    let path = String(value ?? "").trim();
    if ((path.startsWith('"') && path.endsWith('"')) || (path.startsWith("'") && path.endsWith("'"))) {
        path = path.slice(1, -1);
    }
    if (path.startsWith("/")) path = path.slice(1);
    if (!path || /[/\\\u0000-\u001f\u007f]/u.test(path)
        || path === "." || path === ".." || !/\.(?:lxmc|json)$/iu.test(path)
        || Buffer.byteLength(path, "utf8") > 512) {
        throw new Error("请提供当前频道根目录中的.lxmc或.json文件名");
    }
    return `/${path}`;
}

export function createChannelPlaylists(ts, { resolveList = resolveImportedPlaylist } = {}) {
    let activeReads = 0;
    function checkContext(message, expected = null) {
        const current = ts.getChannelFileContext(message);
        if (expected && (current.channelId !== expected.channelId || current.sessionId !== expected.sessionId)) {
            throw new Error("频道或连接已变化，请重新发送歌单文件命令");
        }
        return current;
    }
    function checkCurrent(options) {
        if (options.signal?.aborted || (options.isCurrent && !options.isCurrent())) throw new Error("歌单文件请求已取消");
    }
    async function readFile(candidate, message, options) {
        checkCurrent(options);
        checkContext(message, candidate.context);
        if (activeReads >= 2) throw new Error("正在读取频道歌单，请稍后重试");
        const path = rootFilePath(candidate.filePath ?? candidate.id);
        const controller = new AbortController();
        const signal = AbortSignal.any([
            controller.signal, AbortSignal.timeout(25_000),
            ...(options.signal ? [options.signal] : []),
        ]);
        const timer = setInterval(() => {
            try { checkCurrent(options); checkContext(message, candidate.context); }
            catch { controller.abort(); }
        }, 200);
        timer.unref?.();
        activeReads++;
        try {
            const input = await ts.readChannelPlaylistFile(candidate.context, path, { signal, maxBytes: MAX_BYTES });
            checkCurrent(options);
            checkContext(message, candidate.context);
            if (!Buffer.isBuffer(input) || input.length === 0 || input.length > MAX_BYTES) throw new Error("歌单文件为空或超过1MiB");
            const parsed = parseLxPlaylist(input, {
                filename: path,
                maxCompressedBytes: MAX_BYTES,
                maxUncompressedBytes: 8 * MAX_BYTES,
                maxTracks: 5000,
                maxLists: MAX_LISTS,
                maxFieldBytes: 512,
            });
            return parsed;
        }
        finally {
            activeReads--;
            clearInterval(timer);
            controller.abort();
        }
    }

    async function findFiles(message, query = "", options = {}) {
        checkCurrent(options);
        const context = checkContext(message);
        const wanted = String(query ?? "").trim();
        if (Buffer.byteLength(wanted, "utf8") > 512) throw new Error("文件名过长");
        // A known filename does not require listing permission, only download.
        const exact = /\.(?:lxmc|json)["']?$/iu.test(wanted);
        const files = exact
            ? [{ path: rootFilePath(wanted), name: rootFilePath(wanted).slice(1) }]
            : await ts.listChannelPlaylistFiles(context, { signal: options.signal });
        checkCurrent(options);
        checkContext(message, context);
        const matched = files.filter(file => exact || file.name.toLocaleLowerCase().includes(wanted.toLocaleLowerCase()));
        return {
            exact,
            playlists: matched.slice(0, 5).map(file => ({
                source: "channel-file", id: file.path, name: displayText(file.name),
                creator: "频道文件", trackCount: 0, context,
            })),
        };
    }

    async function inspectFile(candidate, message, options = {}) {
        const parsed = await readFile(candidate, message, options);
        const playlists = parsed.lists.flatMap((list, index) => list.tracks.length ? [{
            source: "channel-list", id: String(index), filePath: rootFilePath(candidate.id),
            context: candidate.context, listId: String(list.id), listName: list.name,
            name: displayText(list.name), creator: "频道歌单", trackCount: list.tracks.length,
        }] : []);
        if (!playlists.length) throw new Error("文件中没有非空歌单，请从落雪导出单张歌单");
        return { playlists: playlists.slice(0, 5), totalLists: playlists.length };
    }

    async function loadList(candidate, message, options = {}) {
        if (!/^\d{1,3}$/.test(String(candidate.id))) throw new Error("歌单编号无效");
        const parsed = await readFile(candidate, message, options);
        const list = parsed.lists[Number(candidate.id)];
        if (!list || String(list.id) !== candidate.listId || list.name !== candidate.listName) {
            throw new Error("频道歌单文件已更新，请重新选择");
        }
        const isCurrent = () => {
            try { checkCurrent(options); checkContext(message, candidate.context); return true; }
            catch { return false; }
        };
        const details = await resolveList({ ...list, total: list.tracks.length }, { ...options, isCurrent });
        checkCurrent(options);
        checkContext(message, candidate.context);
        return { ...details, source: "channel-list" };
    }

    return { findFiles, inspectFile, loadList };
}
