import test from "node:test";
import assert from "node:assert/strict";
import {
    countHumanListeners,
    createWebQueryClient,
    detectServerGeneration,
    formatSafeTsLink,
} from "../dist/ts-compat.js";

test("formatSafeTsLink wraps URLs with explicit ports for TS6 auto-linker", () => {
    assert.equal(formatSafeTsLink("http://music.local"), "http://music.local");
    assert.equal(formatSafeTsLink("http://music.local:3311/"), "[url=http://music.local:3311/]http://music.local:3311/[/url]");
    assert.equal(formatSafeTsLink("https://music.example.com", "打开点歌台"), "[url=https://music.example.com]打开点歌台[/url]");
});

test("detectServerGeneration differentiates TS3 and TS6 versions", () => {
    assert.equal(detectServerGeneration("6.0.0-beta14 [Build: 1790000000]"), "ts6");
    assert.equal(detectServerGeneration("3.13.7 [Build: 1655727713]"), "ts3");
    assert.equal(detectServerGeneration("3.8.0 [Build: 1559033560]"), "ts3");
    assert.equal(detectServerGeneration(""), "unknown");
});

test("countHumanListeners excludes self, bots, query clients, and other channels", () => {
    const clients = [
        { id: 1, type: 0, nickname: "MusicBot", channelId: "10" },
        { id: 2, type: 0, nickname: "AIBot", channelId: "10" },
        { id: 3, type: 0, nickname: "TTSBot", channelId: "10" },
        { id: 4, type: 1, nickname: "serveradmin", channelId: "10" },
        { id: 5, type: 0, nickname: "Alice", channelId: "10" },
        { id: 6, type: 0, nickname: "Bob", channelId: "10" },
        { id: 7, type: 0, nickname: "Charlie", channelId: "11" },
    ];
    assert.equal(countHumanListeners(clients, { selfClientId: 1, channelId: "10" }), 2);
    assert.equal(countHumanListeners(clients, { selfClientId: 1, channelId: "12" }), 0);
});

test("createWebQueryClient sends x-api-key header and validates status/commands", async () => {
    let seenUrl = "";
    let seenHeaders = null;
    const wq = createWebQueryClient({
        baseUrl: "http://127.0.0.1:10080/",
        apiKey: "wq-secret",
        virtualServerId: 1,
        fetchImpl: async (url, opts) => {
            seenUrl = url;
            seenHeaders = opts.headers;
            return {
                ok: true,
                json: async () => ({ status: { code: 0, message: "ok" }, body: [{ virtualserver_name: "TS6" }] }),
            };
        },
    });
    const info = await wq.serverInfo();
    assert.equal(seenUrl, "http://127.0.0.1:10080/1/serverinfo");
    assert.equal(seenHeaders["x-api-key"], "wq-secret");
    assert.equal(info[0].virtualserver_name, "TS6");
    await assert.rejects(() => wq.call("../evil"), /Invalid WebQuery command/);
});
