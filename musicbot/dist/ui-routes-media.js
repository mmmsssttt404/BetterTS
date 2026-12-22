// FM Radio & Saved Favorites REST routes for music-ui.
import { favorites, DEFAULT_FAV_NAME } from "./favorites.js";
import { PRESET_STATIONS, RADIO_CATEGORIES, radioFavorites, searchRadioStations, toRadioTrack } from "./radio-source.js";
import { readBody, resolveActor, sendJson } from "./ui-http.js";

const QUEUE_MAX = 500;

export async function handleMediaRoutes({ req, res, method, pathname, parsedUrl, player, broadcastState }) {
            // ---- FM Radio Tuner APIs ----
            if (method === "GET" && pathname === "/api/radio/presets") {
                { sendJson(res, 200, {
                    ok: true,
                    data: {
                        categories: RADIO_CATEGORIES,
                        presets: PRESET_STATIONS,
                        favorites: radioFavorites.list(),
                    },
                }); return true; }
            }
            if (method === "GET" && pathname === "/api/radio/search") {
                const q = (parsedUrl.searchParams.get("q") || "").trim();
                const tag = (parsedUrl.searchParams.get("tag") || "").trim();
                const country = (parsedUrl.searchParams.get("country") || "").trim();
                const stations = await searchRadioStations({ q, tag, country, limit: 24 });
                { sendJson(res, 200, { ok: true, data: { stations } }); return true; }
            }
            if (method === "POST" && pathname === "/api/radio/play") {
                const b = await readBody(req);
                const requester = resolveActor(req, b);
                let station = b.station;
                if (!station && b.id) {
                    station = PRESET_STATIONS.find((s) => s.id === b.id)
                        || radioFavorites.list().find((s) => s.id === b.id);
                }
                if (!station && b.url) {
                    station = toRadioTrack({ name: b.name || "自定义 FM 电台", streamUrl: b.url }, requester);
                }
                if (!station || !station.streamUrl) {
                    { sendJson(res, 400, { ok: false, error: "缺少有效电台流地址" }); return true; }
                }
                const playing = await player.startRadio(station, requester);
                player.recordAction(requester, `调频至「${playing.name}」`);
                broadcastState();
                { sendJson(res, 200, { ok: true, data: playing, message: `📻 正在收听「${playing.name}」` }); return true; }
            }
            if (method === "POST" && pathname === "/api/radio/stop") {
                player.stopRadio();
                broadcastState();
                { sendJson(res, 200, { ok: true, message: "已停止电台" }); return true; }
            }
            if (method === "POST" && pathname === "/api/radio/zap") {
                const b = await readBody(req);
                const requester = resolveActor(req, b);
                const delta = Number(b.delta) < 0 ? -1 : 1;
                const playing = await player.zapRadio(delta, requester);
                broadcastState();
                { sendJson(res, 200, { ok: true, data: playing, message: `📻 已换台「${playing.name}」` }); return true; }
            }
            if (method === "POST" && pathname === "/api/radio/fav") {
                const b = await readBody(req);
                const st = b.station || (player.status().current?.isLive ? player.status().current : null);
                if (!st) { sendJson(res, 400, { ok: false, error: "没有可收藏的电台" }); return true; }
                const r = radioFavorites.add(st);
                broadcastState();
                { sendJson(res, 200, { ok: true, data: r, message: r.added ? `已收藏电台「${r.station.name}」` : `「${r.station.name}」已在收藏台` }); return true; }
            }
            if (method === "POST" && pathname === "/api/radio/unfav") {
                const b = await readBody(req);
                const rm = radioFavorites.remove(b.id || b.url);
                if (!rm) { sendJson(res, 404, { ok: false, error: "电台不在收藏中" }); return true; }
                broadcastState();
                { sendJson(res, 200, { ok: true, message: `已取消收藏「${rm.removed.name}」` }); return true; }
            }

            // ---- Saved Favorites ----
            if (method === "GET" && pathname === "/api/favorites/detail") {
                const name = (parsedUrl.searchParams.get("name") || "").trim();
                const found = favorites.get(name || DEFAULT_FAV_NAME);
                if (!found) { sendJson(res, 404, { ok: false, error: "歌单不存在" }); return true; }
                { sendJson(res, 200, { ok: true, data: found }); return true; }
            }
            if (method === "POST" && pathname === "/api/favorites/remove-track") {
                const b = await readBody(req);
                const rm = favorites.removeTrack(b.name || DEFAULT_FAV_NAME, Number(b.index));
                if (!rm) { sendJson(res, 404, { ok: false, error: "歌曲或歌单不存在" }); return true; }
                broadcastState();
                { sendJson(res, 200, { ok: true, data: rm, message: `已从【${rm.name}】移除「${rm.removed?.name || ""}」` }); return true; }
            }
            if (method === "POST" && pathname === "/api/favorites/add") {
                const b = await readBody(req);
                const track = b.track || player.status().current;
                if (!track) { sendJson(res, 400, { ok: false, error: "没有可收藏的歌曲" }); return true; }
                const r = favorites.addTrack(b.name || DEFAULT_FAV_NAME, track);
                broadcastState();
                { sendJson(res, 200, { ok: true, message: r.added ? `已收藏到【${r.name}】` : `已在【${r.name}】中` }); return true; }
            }
            if (method === "POST" && pathname === "/api/favorites/save") {
                const b = await readBody(req);
                const s = player.status();
                const tracks = Array.isArray(b.tracks) && b.tracks.length
                    ? b.tracks
                    : [...(s.current ? [s.current] : []), ...s.queue];
                const r = favorites.saveList(b.name || DEFAULT_FAV_NAME, tracks);
                broadcastState();
                { sendJson(res, 200, { ok: true, message: `已保存【${r.name}】(${r.count}首)` }); return true; }
            }
            if (method === "POST" && pathname === "/api/favorites/play") {
                const b = await readBody(req);
                const found = favorites.get(b.name || DEFAULT_FAV_NAME);
                if (!found || !found.tracks.length) { sendJson(res, 404, { ok: false, error: "歌单不存在或为空" }); return true; }
                const requester = resolveActor(req, b);
                let tracks = found.tracks.map((t) => ({ ...t, requestedBy: requester }));
                if (b.shuffle) {
                    for (let i = tracks.length - 1; i > 0; i--) {
                        const j = Math.floor(Math.random() * (i + 1));
                        [tracks[i], tracks[j]] = [tracks[j], tracks[i]];
                    }
                }
                const committed = player.enqueueManyIfFits(tracks, QUEUE_MAX);
                if (!committed.accepted) { sendJson(res, 409, { ok: false, error: "队列已满" }); return true; }
                if (committed.startPromise) void committed.startPromise.catch(() => {});
                broadcastState();
                { sendJson(res, 200, { ok: true, message: `已加载【${found.name}】共 ${committed.addedCount} 首` }); return true; }
            }
            if (method === "POST" && pathname === "/api/favorites/delete") {
                const b = await readBody(req);
                const rm = favorites.removeList(b.name);
                if (!rm) { sendJson(res, 404, { ok: false, error: "歌单不存在" }); return true; }
                broadcastState();
                { sendJson(res, 200, { ok: true, message: `已删除【${rm.name}】` }); return true; }
            }

    return false;
}
