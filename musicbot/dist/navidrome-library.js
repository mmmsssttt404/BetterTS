import { constants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import metadata from "music-metadata";

// Optional local music library directory (set NAVIDROME_MUSIC_ROOT to enable).
export const NAVIDROME_MUSIC_ROOT = process.env.NAVIDROME_MUSIC_ROOT || "";
const AUDIO_EXTENSIONS = new Set([".mp3", ".flac", ".m4a", ".mp4", ".ogg", ".opus", ".wav", ".aac", ".aiff", ".ape", ".wma"]);
const PLAYLIST_EXTENSIONS = new Set([".m3u", ".m3u8"]);
const MAX_PLAYLIST_BYTES = 1024 * 1024;
const clean = value => Array.from(String(value ?? "").replace(/[\x00-\x1f\x7f]/g, " ").replace(/\[/g, "［").replace(/\]/g, "］")).slice(0, 180).join("");
const key = value => String(value ?? "").normalize("NFKC").toLocaleLowerCase();
const encode = (prefix, value) => prefix + Buffer.from(value, "utf8").toString("base64url");
function decode(prefix, id) {
    if (typeof id !== "string" || !id.startsWith(prefix) || id.length > 2048) throw new Error("本地曲库编号无效");
    const raw = id.slice(prefix.length);
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) throw new Error("本地曲库编号无效");
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    if (encode(prefix, decoded) !== id) throw new Error("本地曲库编号无效");
    return decoded;
}

export function isNavidromeId(id) { return typeof id === "string" && id.startsWith("nav:"); }

export function createNavidromeLibrary({ root = NAVIDROME_MUSIC_ROOT, parseMetadata = metadata.parseFile, cacheMs = 15_000 } = {}) {
    let cached = null;
    let cachedAt = 0;
    let building = null;

    async function checkedOpen(rel, extensions) {
        if (typeof rel !== "string" || !rel || isAbsolute(rel) || /[\\\x00-\x1f\x7f]/.test(rel)
            || rel.split("/").some(part => part.startsWith(".")) || !extensions.has(extname(rel).toLowerCase())) {
            throw new Error("仅支持音乐目录内的音频或歌单文件");
        }
        let handle;
        try {
            const base = await realpath(root);
            const inside = path => path.startsWith(base + sep);
            const path = await realpath(resolve(base, rel));
            if (!inside(path)) throw new Error("outside library");
            handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
            const openedPath = await realpath(`/proc/self/fd/${handle.fd}`);
            const info = await handle.stat();
            if (!inside(openedPath) || !info.isFile() || info.size <= 0 || info.size > 2 * 1024 ** 3) throw new Error("invalid library file");
            return { handle, info, path: openedPath };
        } catch {
            await handle?.close().catch(() => {});
            throw new Error("本地音乐文件不存在、不可读取或不在音乐目录内");
        }
    }

    async function trackInfo(rel) {
        const { handle } = await checkedOpen(rel, AUDIO_EXTENSIONS);
        try {
            const meta = await parseMetadata(`/proc/self/fd/${handle.fd}`, { skipCovers: true, duration: true });
            const duration = Number(meta.format?.duration);
            const track = {
                id: encode("nav:", rel), source: "navidrome",
                name: clean(meta.common?.title || basename(rel, extname(rel))),
                artist: clean(meta.common?.artist || "未知歌手"),
                durationMs: Number.isFinite(duration) && duration > 0 ? Math.round(duration * 1000) : 0,
            };
            return {
                track, rel,
                album: clean(meta.common?.album || basename(dirname(rel))),
                albumArtist: clean(meta.common?.albumartist || meta.common?.artist || "未知歌手"),
                disc: Number(meta.common?.disk?.no) || 0,
                number: Number(meta.common?.track?.no) || 0,
            };
        } finally { await handle.close(); }
    }

    async function playlistEntries(rel) {
        const { handle, info } = await checkedOpen(rel, PLAYLIST_EXTENSIONS);
        try {
            if (info.size > MAX_PLAYLIST_BYTES) throw new Error("本地歌单文件超过1MiB");
            const bytes = await handle.readFile();
            if (bytes.length > MAX_PLAYLIST_BYTES) throw new Error("本地歌单文件超过1MiB");
            return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/^\uFEFF/, "")
                .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
        } finally { await handle.close(); }
    }

    async function build() {
        const audioFiles = [], playlistFiles = [];
        let visited = 0;
        async function walk(rel = "", depth = 0) {
            if (depth > 12) throw new Error("本地曲库目录层级过深");
            const entries = await readdir(resolve(root, rel), { withFileTypes: true });
            // Navidrome ignores hidden staging directories and .ndignore folders.
            if (entries.some(entry => entry.name === ".ndignore")) return;
            for (const entry of entries) {
                if (++visited > 20000) throw new Error("本地曲库超过当前扫描上限");
                if (entry.name.startsWith(".") || entry.isSymbolicLink()) continue;
                const path = rel ? `${rel}/${entry.name}` : entry.name;
                if (entry.isDirectory()) await walk(path, depth + 1);
                else if (entry.isFile()) {
                    const ext = extname(path).toLowerCase();
                    if (AUDIO_EXTENSIONS.has(ext)) audioFiles.push(path);
                    if (PLAYLIST_EXTENSIONS.has(ext)) playlistFiles.push(path);
                }
            }
        }
        await walk();
        if (audioFiles.length > 5000 || playlistFiles.length > 200) throw new Error("本地曲库超过5000首或200张歌单上限");
        audioFiles.sort();
        const records = new Array(audioFiles.length);
        let next = 0;
        await Promise.all(Array.from({ length: Math.min(2, audioFiles.length) }, async () => {
            for (;;) {
                const at = next++;
                if (at >= audioFiles.length) return;
                try { records[at] = await trackInfo(audioFiles[at]); } catch { /* skip invalid/unreadable audio */ }
            }
        }));
        const songs = records.filter(Boolean);
        const albums = new Map();
        for (const record of songs) {
            const id = encode("navalbum:", record.albumArtist + "\0" + record.album);
            if (!albums.has(id)) albums.set(id, { id, source: "navidrome", name: record.album, artist: record.albumArtist, records: [] });
            albums.get(id).records.push(record);
        }
        for (const album of albums.values()) {
            album.records.sort((a, b) => a.disc - b.disc || a.number - b.number || a.rel.localeCompare(b.rel));
            album.trackCount = album.records.length;
        }
        const playlists = [];
        for (const path of playlistFiles.sort()) {
            try {
                const entries = await playlistEntries(path);
                playlists.push({ id: encode("navlist:", path), source: "navidrome", name: clean(basename(path, extname(path)).replace(/-[a-f0-9]{8}$/i, "")), creator: "Navidrome曲库", trackCount: entries.length });
            } catch { /* malformed or oversized playlist is not offered */ }
        }
        return { songs, albums, playlists };
    }
    async function index() {
        if (cached && Date.now() - cachedAt < cacheMs) return cached;
        if (!building) building = build().then(value => { cached = value; cachedAt = Date.now(); return value; }).catch(() => {
            throw new Error("Navidrome音乐目录暂时无法读取，请稍后重试");
        }).finally(() => { building = null; });
        return building;
    }
    function select(items, query, fields, limit = 5) {
        const needle = key(query).trim();
        if (Buffer.byteLength(needle) > 512) throw new Error("本地搜索关键词过长");
        return items.filter(item => fields.some(field => key(item[field]).includes(needle))).slice(0, Math.min(5, Math.max(1, Number(limit) || 5)));
    }

    async function searchSongs(query = "", _page = 1, limit = 5) {
        return { tracks: select((await index()).songs.map(record => record.track), query, ["name", "artist"], limit) };
    }
    async function searchAlbums(query = "", _page = 1, limit = 5) {
        return { albums: select([...(await index()).albums.values()], query, ["name", "artist"], limit).map(({ records, ...album }) => album) };
    }
    async function searchPlaylists(query = "", _page = 1, limit = 5) {
        return { playlists: select((await index()).playlists, query, ["name"], limit) };
    }
    async function getAlbum(id) {
        const album = (await index()).albums.get(id);
        if (!album) throw new Error("本地专辑已变化，请重新搜索");
        if (album.records.length > 500) throw new Error("单张专辑最多导入500首");
        return { id, source: "navidrome", name: album.name, artist: album.artist, tracks: album.records.map(record => ({ ...record.track })) };
    }
    async function getPlaylist(id, options = {}) {
        const path = decode("navlist:", id);
        const idx = await index();
        const info = idx.playlists.find(item => item.id === id);
        if (!info) throw new Error("本地歌单已变化，请重新搜索");
        const entries = await playlistEntries(path);
        const byPath = new Map(idx.songs.map(record => [record.rel, record.track]));
        const tracks = [];
        let skippedCount = 0;
        for (const entry of entries.slice(0, 500)) {
            if (options.isCurrent && !options.isCurrent()) throw new Error("歌单导入已取消");
            try {
                if (/^[a-z][a-z0-9+.-]*:/i.test(entry) || entry.includes("\\")) throw new Error("not a local path");
                const resolved = entry.startsWith("/music/") ? resolve(root, entry.slice(7)) : resolve(root, dirname(path), entry);
                const rel = relative(root, resolved);
                const track = byPath.get(rel);
                if (!track) throw new Error("not indexed");
                const file = await checkedOpen(rel, AUDIO_EXTENSIONS);
                await file.handle.close();
                tracks.push({ ...track });
            } catch { skippedCount++; }
        }
        if (!tracks.length) throw new Error("歌单中的音频尚未下载或不可读取");
        return { ...info, tracks, skippedCount, truncatedCount: Math.max(0, entries.length - 500) };
    }
    async function openAudio(id) {
        return (await checkedOpen(decode("nav:", id), AUDIO_EXTENSIONS)).handle;
    }
    async function cover(id) {
        let handle;
        try {
            handle = await openAudio(id);
            const meta = await metadata.parseFile(`/proc/self/fd/${handle.fd}`, { skipCovers: false });
            const picture = meta.common.picture?.[0]?.data;
            return picture && picture.length <= 2 * 1024 * 1024 ? picture : null;
        } catch { return null; }
        finally { await handle?.close().catch(() => {}); }
    }
    async function lyrics(id) {
        let handle;
        try {
            handle = await openAudio(id);
            const meta = await parseMetadata(`/proc/self/fd/${handle.fd}`, { skipCovers: true });
            return String(meta.common?.lyrics?.[0] ?? "").slice(0, 100000);
        } catch { return ""; }
        finally { await handle?.close().catch(() => {}); }
    }
    async function status() {
        const value = await index();
        return { tracks: value.songs.length, albums: value.albums.size, playlists: value.playlists.length };
    }
    return { searchSongs, searchAlbums, searchPlaylists, getAlbum, getPlaylist, openAudio, cover, lyrics, status };
}

export const navidrome = createNavidromeLibrary();
