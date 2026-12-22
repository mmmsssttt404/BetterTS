// Zero-dependency RFC 6455 WebSocket signaling server for native P2P/IPv6/Tailscale multi-stream WebRTC screen sharing.
// Media (video + game/system audio) flows directly browser-to-browser via ICE (host IPv6 / Tailscale / LAN / STUN).
import { createHash, randomBytes } from "node:crypto";
import { SCREEN_PRESETS, normalizeRoomSlug } from "./soundboard.js";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 256 * 1024;
const MAX_ROOM_PEERS = 16;

export const RTC_ICE_SERVERS = [
    ...(process.env.RTC_STUN_URL ? [{ urls: process.env.RTC_STUN_URL }] : []),
    { urls: "stun:stun.l.google.com:19302" },
    { urls: "stun:stun.miwifi.com:3478" },
];

function encodeWsFrame(opcode, payloadBuf) {
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
        header = Buffer.allocUnsafe(2);
        header[0] = 0x80 | opcode;
        header[1] = len;
    } else if (len < 65536) {
        header = Buffer.allocUnsafe(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(len, 2);
    } else {
        header = Buffer.allocUnsafe(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payloadBuf]);
}

function sendJsonWs(socket, obj) {
    if (!socket || socket.destroyed || !socket.writable) return false;
    try {
        const buf = Buffer.from(JSON.stringify(obj), "utf8");
        socket.write(encodeWsFrame(0x1, buf));
        return true;
    } catch {
        return false;
    }
}

function publicPeer(peer) {
    return {
        id: peer.id,
        name: peer.name,
        sharing: Boolean(peer.sharing),
        streamTitle: peer.streamTitle || "",
        audio: Boolean(peer.audio),
        quality: peer.quality || "1080p60",
        joinedAt: peer.joinedAt,
        sharingSince: peer.sharingSince || 0,
    };
}

export function createRtcSignalHub({ isAllowed, onRoomsChange }) {
    /** @type {Map<string, Map<string, any>>} */
    const rooms = new Map();
    const allSockets = new Set();

    function listRooms() {
        const out = [];
        for (const [room, peers] of rooms.entries()) {
            if (!peers.size) continue;
            const preset = SCREEN_PRESETS.find((p) => p.room === room);
            const list = Array.from(peers.values());
            const sharers = list
                .filter((p) => p.sharing)
                .map((p) => ({
                    id: p.id,
                    name: p.name,
                    streamTitle: p.streamTitle || "",
                    audio: Boolean(p.audio),
                    quality: p.quality || "1080p60",
                    since: p.sharingSince || p.joinedAt,
                }));
            out.push({
                room,
                label: preset?.label || room,
                viewers: list.length,
                sharers,
                sharerCount: sharers.length,
            });
        }
        return out.sort((a, b) => (b.sharerCount - a.sharerCount) || (b.viewers - a.viewers));
    }

    function broadcastRoom(roomSlug, msg, exceptId = "") {
        const peers = rooms.get(roomSlug);
        if (!peers) return;
        for (const [pid, p] of peers.entries()) {
            if (exceptId && pid === exceptId) continue;
            sendJsonWs(p.socket, msg);
        }
    }

    function leaveRoom(peer) {
        if (!peer.room) return;
        const roomSlug = peer.room;
        const peers = rooms.get(roomSlug);
        peer.room = "";
        if (peers) {
            peers.delete(peer.id);
            if (peers.size === 0) {
                rooms.delete(roomSlug);
            } else {
                broadcastRoom(roomSlug, { type: "peer-left", peerId: peer.id });
            }
        }
        onRoomsChange?.();
    }

    function handleMessage(peer, rawText) {
        let msg;
        try { msg = JSON.parse(rawText); } catch { return; }
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "ping") {
            sendJsonWs(peer.socket, { type: "pong", ts: Date.now() });
            return;
        }

        if (msg.type === "join") {
            const roomSlug = normalizeRoomSlug(msg.room);
            if (!roomSlug) {
                sendJsonWs(peer.socket, { type: "error", error: "房间号无效" });
                return;
            }
            if (peer.room && peer.room !== roomSlug) leaveRoom(peer);
            let peers = rooms.get(roomSlug);
            if (!peers) {
                peers = new Map();
                rooms.set(roomSlug, peers);
            }
            if (!peers.has(peer.id) && peers.size >= MAX_ROOM_PEERS) {
                sendJsonWs(peer.socket, { type: "error", error: `房间已满（最多 ${MAX_ROOM_PEERS} 人）` });
                return;
            }
            peer.name = String(msg.name || peer.name || "成员").trim().slice(0, 24) || "成员";
            peer.room = roomSlug;
            peer.sharing = false;
            peer.streamTitle = "";
            peer.audio = false;
            peer.sharingSince = 0;
            peer.joinedAt = Date.now();

            const existing = Array.from(peers.values())
                .filter((p) => p.id !== peer.id)
                .map(publicPeer);
            peers.set(peer.id, peer);

            sendJsonWs(peer.socket, {
                type: "room-state",
                room: roomSlug,
                selfId: peer.id,
                iceServers: RTC_ICE_SERVERS,
                peers: existing,
            });
            broadcastRoom(roomSlug, { type: "peer-joined", peer: publicPeer(peer) }, peer.id);
            onRoomsChange?.();
            return;
        }

        if (msg.type === "leave") {
            leaveRoom(peer);
            return;
        }

        if (!peer.room) return;

        if (msg.type === "share-state") {
            const sharing = Boolean(msg.sharing);
            peer.sharing = sharing;
            peer.streamTitle = sharing ? String(msg.streamTitle || "").trim().slice(0, 40) : "";
            peer.audio = sharing && Boolean(msg.audio);
            peer.quality = String(msg.quality || "1080p60").slice(0, 16);
            peer.sharingSince = sharing ? (peer.sharingSince || Date.now()) : 0;
            broadcastRoom(peer.room, { type: "peer-updated", peer: publicPeer(peer) }, peer.id);
            onRoomsChange?.();
            return;
        }

        if (msg.type === "signal") {
            const targetId = String(msg.to || "");
            const peers = rooms.get(peer.room);
            const target = peers?.get(targetId);
            if (!target || !msg.payload) return;
            sendJsonWs(target.socket, {
                type: "signal",
                from: peer.id,
                payload: msg.payload,
            });
        }
    }

    function attach(server) {
        // Periodic WS keepalive ping (prevents idle NAT/Nginx 60s drop)
        const hb = setInterval(() => {
            for (const s of allSockets) {
                if (s.destroyed) { allSockets.delete(s); continue; }
                try { s.write(encodeWsFrame(0x9, Buffer.alloc(0))); } catch {}
            }
        }, 25_000);
        hb.unref?.();

        server.on("upgrade", (req, socket) => {
            try {
                const parsed = new URL(req.url || "/", "http://127.0.0.1");
                if (parsed.pathname !== "/ws/rtc") {
                    socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
                    socket.destroy();
                    return;
                }
                if (isAllowed && !isAllowed(req)) {
                    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
                    socket.destroy();
                    return;
                }
                const key = req.headers["sec-websocket-key"];
                if (!key || typeof key !== "string") {
                    socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
                    socket.destroy();
                    return;
                }
                const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
                socket.write(
                    "HTTP/1.1 101 Switching Protocols\r\n" +
                    "Upgrade: websocket\r\n" +
                    "Connection: Upgrade\r\n" +
                    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
                );
                socket.setNoDelay(true);
                allSockets.add(socket);

                const peer = {
                    id: `p_${randomBytes(5).toString("hex")}`,
                    name: "成员",
                    room: "",
                    sharing: false,
                    streamTitle: "",
                    audio: false,
                    quality: "1080p60",
                    joinedAt: Date.now(),
                    sharingSince: 0,
                    socket,
                };

                let rxBuf = Buffer.alloc(0);
                let fragChunks = [];
                let fragActive = false;

                socket.on("data", (chunk) => {
                    rxBuf = rxBuf.length ? Buffer.concat([rxBuf, chunk]) : chunk;
                    while (rxBuf.length >= 2) {
                        const b0 = rxBuf[0];
                        const b1 = rxBuf[1];
                        const fin = (b0 & 0x80) !== 0;
                        const opcode = b0 & 0x0f;
                        const masked = (b1 & 0x80) !== 0;
                        let payloadLen = b1 & 0x7f;
                        let off = 2;
                        if (payloadLen === 126) {
                            if (rxBuf.length < 4) break;
                            payloadLen = rxBuf.readUInt16BE(2);
                            off = 4;
                        } else if (payloadLen === 127) {
                            if (rxBuf.length < 10) break;
                            const big = rxBuf.readBigUInt64BE(2);
                            if (big > BigInt(MAX_FRAME_BYTES)) { socket.destroy(); return; }
                            payloadLen = Number(big);
                            off = 10;
                        }
                        if (payloadLen > MAX_FRAME_BYTES) { socket.destroy(); return; }
                        const maskBytes = masked ? 4 : 0;
                        if (rxBuf.length < off + maskBytes + payloadLen) break;

                        let payload = rxBuf.subarray(off + maskBytes, off + maskBytes + payloadLen);
                        if (masked) {
                            const mask = rxBuf.subarray(off, off + 4);
                            const unmasked = Buffer.allocUnsafe(payloadLen);
                            for (let i = 0; i < payloadLen; i++) unmasked[i] = payload[i] ^ mask[i & 3];
                            payload = unmasked;
                        }
                        rxBuf = rxBuf.subarray(off + maskBytes + payloadLen);

                        if (opcode === 0x8) {
                            try { socket.write(encodeWsFrame(0x8, Buffer.alloc(0))); } catch {}
                            socket.end();
                            return;
                        }
                        if (opcode === 0x9) {
                            try { socket.write(encodeWsFrame(0xA, payload)); } catch {}
                            continue;
                        }
                        if (opcode === 0xA) continue;
                        if (opcode === 0x1 || opcode === 0x0) {
                            if (opcode === 0x1) {
                                fragChunks = [payload];
                                fragActive = !fin;
                            } else if (fragActive) {
                                fragChunks.push(payload);
                                if (fin) fragActive = false;
                            } else {
                                continue;
                            }
                            if (fin) {
                                const total = fragChunks.reduce((n, b) => n + b.length, 0);
                                if (total > MAX_FRAME_BYTES) { socket.destroy(); return; }
                                const text = Buffer.concat(fragChunks, total).toString("utf8");
                                fragChunks = [];
                                handleMessage(peer, text);
                            }
                        }
                    }
                });

                const cleanup = () => {
                    allSockets.delete(socket);
                    leaveRoom(peer);
                };
                socket.on("close", cleanup);
                socket.on("error", cleanup);
            } catch {
                try { socket.destroy(); } catch {}
            }
        });
    }

    return { attach, listRooms };
}
