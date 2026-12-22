import { createConnection } from "node:net";

const FILE_MAX_BYTES = 1024 * 1024;
const LIST_MAX_ENTRIES = 1000;
const LIST_MAX_BYTES = 1024 * 1024;

class ChannelFileError extends Error {}
function fail(message) { return new ChannelFileError(message); }
function unescapeTs(value) {
    const escapes = { s: " ", p: "|", n: "\n", r: "\r", t: "\t", v: "\v", f: "\f", a: "\x07", b: "\b", "/": "/", "\\": "\\" };
    return value.replace(/\\(.)/g, (_, key) => escapes[key] ?? key);
}
function parseFields(row) {
    const fields = Object.create(null);
    for (const part of row.split(" ")) {
        const equal = part.indexOf("=");
        if (equal > 0) fields[part.slice(0, equal)] = unescapeTs(part.slice(equal + 1));
    }
    return fields;
}
export function validateChannelPlaylistPath(path) {
    if (typeof path !== "string" || path.length > 512 || /[\\\x00-\x1f\x7f-\x9f]/.test(path)) {
        throw fail("频道歌单文件路径无效");
    }
    const name = path.startsWith("/") ? path.slice(1) : path;
    if (!name || name.includes("/") || name.includes("..") || !/\.(lxmc|json)$/i.test(name)) {
        throw fail("请选择频道文件共享根目录中的.lxmc或.json文件");
    }
    return `/${name}`;
}
function abortable(promise, signal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
        const abort = () => { cleanup(); reject(signal.reason); };
        const cleanup = () => signal.removeEventListener("abort", abort);
        signal.addEventListener("abort", abort, { once: true });
        promise.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
    });
}

/** A read-only adapter for the existing voice session. Never opens a new TS session. */
export class TSChannelFiles {
    constructor(client, { host, sessionId, connect = createConnection, listTimeoutMs = 10_000, downloadTimeoutMs = 15_000, idleTimeoutMs = 5_000 }) {
        this.client = client;
        this.host = host;
        this.sessionId = sessionId;
        this.connect = connect;
        this.listTimeoutMs = listTimeoutMs;
        this.downloadTimeoutMs = downloadTimeoutMs;
        this.idleTimeoutMs = idleTimeoutMs;
        this.closed = false;
        this.observedChannelId = null;
        this.operations = new Set();
        this.listTail = Promise.resolve();
        this.queuedLists = 0;
        this.pendingList = null;
        this.listDesynchronized = false;
        this.handler = client.handler;
        this.originalPacket = this.handler.onPacket;
        this.packetHook = (packet) => {
            this.originalPacket?.call(this.handler, packet);
            try { this.observePacket(packet); }
            catch { this.pendingList?.reject(fail("频道文件列表格式无效")); }
        };
        this.handler.onPacket = this.packetHook;
    }
    context() {
        const channelId = this.observedChannelId;
        const context = { channelId, sessionId: this.sessionId };
        this.validate(context);
        return context;
    }
    validate(context) {
        if (this.closed || !context || context.sessionId !== this.sessionId ||
            !/^[1-9]\d*$/.test(context.channelId) || this.observedChannelId !== context.channelId) {
            throw fail("频道或连接已变化，请在当前频道重新发起文件导入");
        }
    }
    operation(signal, timeoutMs) {
        const controller = new AbortController();
        const abort = () => controller.abort(fail("频道文件读取已取消"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => controller.abort(fail("频道文件读取超时，请稍后重试")), timeoutMs);
        this.operations.add(controller);
        return {
            signal: controller.signal,
            cleanup: () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", abort);
                this.operations.delete(controller);
            },
        };
    }
    close() {
        this.closed = true;
        this.observedChannelId = null;
        if (this.handler.onPacket === this.packetHook) this.handler.onPacket = this.originalPacket;
        for (const controller of this.operations) controller.abort(fail("TeamSpeak连接已断开，请重新导入"));
        this.pendingList?.reject(fail("TeamSpeak连接已断开，请重新导入"));
    }
    observePacket(packet) {
        if (this.closed || ![2, 3].includes(packet.typeFlagged & 15)) return;
        const data = Buffer.from(packet.data);
        this.observeChannelNotifications(data);
        const pending = this.pendingList;
        if (!pending) return;
        // Unrelated voice commands are neither retained nor logged.
        if (!data.includes(Buffer.from("notifyfilelist"))) return;
        pending.bytes += data.length;
        if (pending.bytes > LIST_MAX_BYTES) {
            pending.reject(fail("频道文件列表过大，请使用明确的文件名导入"));
            return;
        }
        for (const line of data.toString("utf8").split(/[\n\0]/)) {
            const match = /^(notifyfilelist|notifyfilelistfinished) (.*)$/.exec(line.replace(/\r$/, ""));
            if (!match) continue;
            let inherited = Object.create(null);
            for (const row of match[2].split("|")) {
                const fields = parseFields(row);
                inherited = { cid: fields.cid ?? inherited.cid, path: fields.path ?? inherited.path };
                if (inherited.cid !== pending.context.channelId || inherited.path !== "/") continue;
                if (match[1] === "notifyfilelistfinished") {
                    pending.finished = true;
                    pending.resolve();
                    continue;
                }
                pending.count++;
                if (pending.count > LIST_MAX_ENTRIES) {
                    pending.reject(fail("频道文件超过1000项，请使用明确的文件名导入"));
                    return;
                }
                if (fields.type !== "1") continue;
                let path;
                try { path = validateChannelPlaylistPath(fields.name); }
                catch { continue; }
                if (!/^\d+$/.test(fields.size ?? "")) continue;
                const size = Number(fields.size);
                if (!Number.isSafeInteger(size) || size <= 0 || size > FILE_MAX_BYTES) continue;
                if (fields.incompletesize && fields.incompletesize !== "0") continue;
                pending.files.set(path, { name: path.slice(1), path, size });
            }
        }
    }
    observeChannelNotifications(data) {
        if (!data.includes(Buffer.from("notifyclient"))) return;
        const selfId = this.client.clientID();
        if (!Number.isInteger(selfId) || selfId <= 0) return;
        for (const line of data.toString("utf8").split(/[\n\0]/)) {
            const match = /^(notifycliententerview|notifyclientmoved|notifyclientleftview) (.*)$/.exec(line.replace(/\r$/, ""));
            if (!match) continue;
            let inherited = Object.create(null);
            for (const row of match[2].split("|")) {
                const fields = parseFields(row);
                inherited = { ctid: fields.ctid ?? inherited.ctid, cid: fields.cid ?? inherited.cid };
                if (!/^\d+$/.test(fields.clid ?? "") || Number(fields.clid) !== selfId) continue;
                const channelId = inherited.ctid ?? inherited.cid;
                this.observedChannelId = match[1] !== "notifyclientleftview" && /^[1-9]\d*$/.test(channelId ?? "")
                    ? channelId
                    : null;
            }
        }
    }
    async list(context, { signal } = {}) {
        this.validate(context);
        if (this.queuedLists >= 8) throw fail("频道文件列表请求较多，请稍后重试");
        this.queuedLists++;
        const task = this.listTail.then(() => this.listNow(context, signal));
        this.listTail = task.catch(() => {});
        try { return await task; }
        finally { this.queuedLists--; }
    }
    async listNow(context, signal) {
        this.validate(context);
        if (this.listDesynchronized) throw fail("频道文件列表暂不可用，请使用明确的.lxmc文件名导入");
        const operation = this.operation(signal, this.listTimeoutMs);
        let pending;
        let sent = false;
        try {
            if (operation.signal.aborted) throw operation.signal.reason;
            const finished = new Promise((resolve, reject) => {
                pending = { context, files: new Map(), count: 0, bytes: 0, finished: false, resolve, reject };
                this.pendingList = pending;
            });
            sent = true;
            const acknowledgement = this.client.execCommand(`ftgetfilelist cid=${context.channelId} cpw= path=\\/`, this.listTimeoutMs);
            await abortable(Promise.all([acknowledgement, finished]), operation.signal);
            this.validate(context);
            return [...pending.files.values()].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
        }
        catch (error) {
            if (sent && !pending?.finished) this.listDesynchronized = true;
            if (operation.signal.aborted) throw operation.signal.reason;
            // Protocol errors can contain commands; do not expose raw server payloads.
            throw error instanceof ChannelFileError ? error : fail("无法读取频道文件列表，请确认机器人具有浏览权限");
        }
        finally {
            this.pendingList = null;
            operation.cleanup();
        }
    }
    async read(context, path, { signal, maxBytes = FILE_MAX_BYTES } = {}) {
        this.validate(context);
        path = validateChannelPlaylistPath(path);
        if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > FILE_MAX_BYTES) throw fail("频道歌单文件大小限制无效");
        const operation = this.operation(signal, this.downloadTimeoutMs);
        let info;
        let completed = false;
        try {
            if (operation.signal.aborted) throw operation.signal.reason;
            const initialized = this.client.fileTransferInitDownload(BigInt(context.channelId), path, "");
            initialized.then((value) => {
                if (operation.signal.aborted && !info) this.stopTransfer(value);
            }, () => {});
            info = await abortable(initialized, operation.signal);
            this.validate(context);
            if (typeof info.size !== "bigint" || info.size <= 0n || info.size > BigInt(maxBytes)) {
                throw fail("频道歌单文件为空或超过1MiB上限");
            }
            if (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535 ||
                typeof info.fileTransferKey !== "string" || !info.fileTransferKey || info.fileTransferKey.length > 1024 || /[\x00-\x1f\x7f]/.test(info.fileTransferKey)) {
                throw fail("频道文件传输信息无效");
            }
            const data = await this.download(info, operation.signal, maxBytes);
            this.validate(context);
            completed = true;
            return data;
        }
        catch (error) {
            if (operation.signal.aborted) throw operation.signal.reason;
            throw error instanceof ChannelFileError ? error : fail("无法下载频道文件，请确认文件存在且机器人具有下载权限");
        }
        finally {
            operation.cleanup();
            if (info && !completed) this.stopTransfer(info);
        }
    }
    stopTransfer(info) {
        if (this.closed || !Number.isInteger(info?.serverFileTransferID) || info.serverFileTransferID <= 0) return;
        this.client.execCommand(`ftstop serverftfid=${info.serverFileTransferID} delete=0`, 2000).catch(() => {});
    }
    download(info, signal, maxBytes) {
        if (signal.aborted) return Promise.reject(signal.reason);
        return new Promise((resolve, reject) => {
            let socket;
            let bytes = 0;
            const data = Buffer.allocUnsafe(Number(info.size));
            let settled = false;
            const finish = (error) => {
                if (settled) return;
                settled = true;
                signal.removeEventListener("abort", abort);
                socket?.destroy();
                if (error) reject(error);
                else resolve(data);
            };
            const abort = () => finish(signal.reason);
            signal.addEventListener("abort", abort, { once: true });
            try {
                socket = this.connect({ host: this.host, port: info.port });
                socket.setTimeout(this.idleTimeoutMs);
                socket.once("connect", () => socket.write(info.fileTransferKey));
                socket.on("data", (chunk) => {
                    if (settled) return;
                    const offset = bytes;
                    bytes += chunk.length;
                    if (bytes > maxBytes || bytes > Number(info.size)) return finish(fail("频道文件实际大小超过声明或导入上限"));
                    Buffer.from(chunk).copy(data, offset);
                });
                socket.once("end", () => finish(bytes === Number(info.size) ? null : fail("频道文件下载不完整，请重试")));
                socket.once("close", () => finish(fail("频道文件连接提前关闭，请重试")));
                socket.once("error", () => finish(fail("频道文件传输失败，请稍后重试")));
                socket.once("timeout", () => finish(fail("频道文件下载长时间无响应，请重试")));
            }
            catch { finish(fail("频道文件传输无法建立")); }
        });
    }
}
