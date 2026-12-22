import test from "node:test";
import assert from "node:assert/strict";
import {
    validateBotNamePattern,
    validateScreenPresets,
    validateSfxCategories,
    validateTtsPresets,
    validateTtsVoices,
} from "../dist/site-settings.js";
import { maskSecrets } from "../dist/log-buffer.js";
import { applyEnvOverrides } from "../dist/config.js";

test("applyEnvOverrides lets Docker Compose override TS server settings cleanly", () => {
    const out = applyEnvOverrides(
        { serverHost: "127.0.0.1", serverPort: 9987, nickname: "点歌台", defaultChannel: "", apiPort: 3310 },
        { TS_SERVER_HOST: "ts6server", TS_SERVER_PORT: "9988", BOT_NICKNAME: "MusicBot", TS_DEFAULT_CHANNEL: "Lobby" },
    );
    assert.equal(out.serverHost, "ts6server");
    assert.equal(out.serverPort, 9988);
    assert.equal(out.nickname, "MusicBot");
    assert.equal(out.defaultChannel, "Lobby");
    const badPort = applyEnvOverrides({ serverPort: 9987 }, { TS_SERVER_PORT: "99999" });
    assert.equal(badPort.serverPort, 9987);
});

test("site-settings validators reject duplicates, bad regex, and empty voices", () => {
    assert.throws(() => validateBotNamePattern("[unclosed"), /正则/);
    assert.equal(validateBotNamePattern("^(MusicBot|AIBot)"), "^(MusicBot|AIBot)");

    assert.throws(
        () => validateScreenPresets([
            { room: "lobby", label: "大厅" },
            { room: "lobby", label: "大厅2" },
        ]),
        /重复/,
    );
    assert.deepEqual(
        validateScreenPresets([{ room: "room-1", label: "Room 1", emoji: "🎮" }]),
        [{ room: "room-1", label: "Room 1", emoji: "🎮" }],
    );

    const cats = validateSfxCategories([{ id: "game", name: "Game" }]);
    assert.ok(cats.some((c) => c.id === "custom"));

    assert.throws(() => validateTtsVoices([]), /至少保留/);
    assert.deepEqual(validateTtsPresets(["  你好  ", ""]), ["你好"]);
});

test("log-buffer masks Bearer tokens, API keys, and passcode query params", () => {
    const out = maskSecrets("Authorization: Bearer abcdef1234567890 x-api-key=secret-key /?pass=myPass MUSIC_UI_ADMIN_PASS=topsecret");
    assert.ok(!out.includes("abcdef1234567890"));
    assert.ok(!out.includes("secret-key"));
    assert.ok(!out.includes("myPass"));
    assert.ok(!out.includes("topsecret"));
    assert.ok(out.includes("***"));
});
