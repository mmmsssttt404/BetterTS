import assert from "node:assert/strict";
import test from "node:test";
import { ChatCommands, parseSpeechCommand } from "./chat-commands.js";

const NICKNAME = "朗读助手";

test("parses a plain account mention", () => {
  assert.deepEqual(parseSpeechCommand("@朗读助手 你好，世界", NICKNAME), {
    action: "speak",
    text: "你好，世界",
  });
});

test("parses a TeamSpeak 6 account mention token", () => {
  assert.deepEqual(parseSpeechCommand("<@3002|朗读助手> 真实提及", NICKNAME), {
    action: "speak",
    text: "真实提及",
  });
});

test("returns an empty command for a TeamSpeak 6 mention without text", () => {
  assert.deepEqual(parseSpeechCommand("<@3002|朗读助手>", NICKNAME), {
    action: "speak",
    text: "",
  });
});

test("ignores a TeamSpeak 6 mention for another account", () => {
  assert.equal(parseSpeechCommand("<@3003|AI助手> 你好", NICKNAME), null);
});

test("accepts a full-width at sign and normalizes whitespace", () => {
  assert.deepEqual(parseSpeechCommand("＠朗读助手  第一行\n第二行", NICKNAME), {
    action: "speak",
    text: "第一行 第二行",
  });
});

test("parses TeamSpeak client mention markup", () => {
  assert.deepEqual(
    parseSpeechCommand(
      "[URL=client://12/voice-id~朗读助手]朗读助手[/URL] 你好，世界！",
      NICKNAME,
    ),
    { action: "speak", text: "你好，世界！" },
  );
});

test("parses markup with visible and leading at signs", () => {
  assert.deepEqual(
    parseSpeechCommand(
      "@[url=client://12/voice-id~朗读助手]@朗读助手[/url] 开始朗读",
      NICKNAME,
    ),
    { action: "speak", text: "开始朗读" },
  );
});

test("returns an empty speech command so the bot can show usage", () => {
  assert.deepEqual(parseSpeechCommand("@朗读助手", NICKNAME), {
    action: "speak",
    text: "",
  });
});

test("ignores mentions for another account", () => {
  assert.equal(parseSpeechCommand("@AI助手 你好", NICKNAME), null);
  assert.equal(parseSpeechCommand("@朗读助手2 你好", NICKNAME), null);
});

test("the old speak command no longer triggers speech", () => {
  assert.equal(parseSpeechCommand("!speak 你好", NICKNAME), null);
});

test("keeps the targeted skip command", () => {
  assert.deepEqual(parseSpeechCommand("!skip speak", NICKNAME), {
    action: "skip",
    targeted: true,
  });
});

test("parses model switch and status commands", () => {
  assert.deepEqual(parseSpeechCommand("!switch local", NICKNAME), {
    action: "switch",
    model: "local",
  });
  assert.deepEqual(parseSpeechCommand("！switch EDGE", NICKNAME), {
    action: "switch",
    model: "edge",
  });
  assert.deepEqual(parseSpeechCommand("!switch", NICKNAME), {
    action: "switch",
    model: null,
  });
});

test("switches the avatar before committing the speech model", async () => {
  const events = [];
  const player = {
    model: "local",
    setModel(model) {
      events.push(`model:${model}`);
      this.model = model;
    },
  };
  const ts = {
    async setAvatar(path) {
      events.push(`avatar:${path}`);
    },
    async reply(_message, text) {
      events.push(`reply:${text}`);
    },
  };
  const commands = new ChatCommands(player, ts, testConfig());

  await commands.handle(channelMessage("!switch edge"));

  assert.deepEqual(events, [
    "avatar:/avatars/edge.png",
    "model:edge",
    "reply:已切换发声模型：edge（EdgeTTS）",
  ]);
});

test("keeps the current model when avatar synchronization fails", async () => {
  const replies = [];
  const player = {
    model: "local",
    setModel(model) {
      this.model = model;
    },
  };
  const ts = {
    async setAvatar() {
      throw new Error("upload failed");
    },
    async reply(_message, text) {
      replies.push(text);
    },
  };
  const commands = new ChatCommands(player, ts, testConfig());

  await commands.handle(channelMessage("!switch edge"));

  assert.equal(player.model, "local");
  assert.deepEqual(replies, ["发声模型切换失败，请稍后重试"]);
});

function testConfig() {
  return {
    nickname: NICKNAME,
    localAvatarPath: "/avatars/local.jpg",
    edgeAvatarPath: "/avatars/edge.png",
    maxTextLength: 200,
    maxQueueLength: 10,
    cooldownMs: 0,
  };
}

function channelMessage(message) {
  return {
    message,
    targetMode: 2,
    invokerUID: "test-user",
    invokerName: "测试用户",
  };
}
