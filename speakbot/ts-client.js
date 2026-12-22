import {
  Client,
  generateIdentity,
  identityFromString,
  sendTextMessage,
} from "@honeybbq/teamspeak-client";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncAvatar } from "./avatar.js";

const DATA_DIR = process.env.TS3SPEAKBOT_DATA_DIR ?? "/var/lib/ts3speakbot";
const IDENTITY_FILE = join(DATA_DIR, "identity.txt");
const RECONNECT_DELAY_MS = 5000;
const OPUS_MUSIC_CODEC = 5;

function loadIdentity() {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  if (existsSync(IDENTITY_FILE)) {
    return identityFromString(readFileSync(IDENTITY_FILE, "utf8").trim());
  }

  const identity = generateIdentity(8);
  writeFileSync(IDENTITY_FILE, identity.toString(), { mode: 0o600 });
  return identity;
}

export class TSClient {
  #client = null;
  #identity = null;
  #avatarPath;
  #stopped = false;

  constructor(config) {
    this.config = config;
    this.onTextMessage = null;
    this.#avatarPath = config.avatarPath;
  }

  get connected() {
    return this.#client !== null;
  }

  get channelID() {
    return this.#client?.channelID() ?? null;
  }

  setInitialAvatar(avatarPath) {
    if (this.#client) {
      throw new Error("TeamSpeak连接后不能设置初始头像");
    }
    this.#avatarPath = avatarPath;
  }

  async setAvatar(avatarPath) {
    if (!avatarPath) return null;
    const client = this.#client;
    const identity = this.#identity;
    if (!client || !identity) {
      throw new Error("TeamSpeak尚未连接");
    }

    const result = await syncAvatar(
      client,
      identity,
      this.config.serverHost,
      avatarPath,
    );
    if (client !== this.#client) {
      throw new Error("头像同步期间TeamSpeak连接已变化");
    }
    this.#avatarPath = avatarPath;
    return result;
  }

  async start() {
    this.#stopped = false;
    while (!this.#stopped) {
      try {
        await this.#runSession();
      } catch (error) {
        console.error(`连接失败：${error.message}`);
      }

      if (!this.#stopped) {
        await sleep(RECONNECT_DELAY_MS);
      }
    }
  }

  async #runSession() {
    const {
      serverHost,
      serverPort,
      nickname,
      serverPassword,
      defaultChannel,
      defaultChannelPassword,
    } = this.config;
    const address = serverPort === 9987 ? serverHost : `${serverHost}:${serverPort}`;
    const identity = loadIdentity();
    const client = new Client(identity, address, nickname, {
      serverPassword: serverPassword || undefined,
      defaultChannel: defaultChannel || undefined,
      defaultChannelPassword: defaultChannelPassword || undefined,
    });

    const disconnected = new Promise((resolve) => {
      client.on("disconnected", (error) => {
        console.error(`连接断开：${error?.message ?? "正常下线"}`);
        resolve();
      });
    });

    client.on("textMessage", (message) => {
      if (message.invokerID === client.clientID()) {
        return;
      }
      Promise.resolve(this.onTextMessage?.(message)).catch((error) => {
        console.error(`聊天消息处理失败：${error.message}`);
      });
    });

    try {
      await client.connect();
      await client.waitConnected(AbortSignal.timeout(15000));
    } catch (error) {
      await client.disconnect().catch(() => {});
      throw error;
    }

    this.#client = client;
    this.#identity = identity;
    if (this.#avatarPath) {
      try {
        const avatar = await syncAvatar(
          client,
          identity,
          serverHost,
          this.#avatarPath,
        );
        console.log(avatar.changed ? "朗读助手头像已同步" : "朗读助手头像已是最新");
      } catch (error) {
        console.error(`朗读助手头像同步失败：${error.message}`);
      }
    }
    console.log(`已连接${address}，昵称“${nickname}”，频道ID=${client.channelID()}`);
    await disconnected;
    if (this.#client === client) {
      this.#client = null;
      this.#identity = null;
    }
  }

  sendOpusFrame(frame) {
    if (!this.#client) {
      return false;
    }
    this.#client.sendVoice(frame, OPUS_MUSIC_CODEC);
    return true;
  }

  async reply(message, text) {
    const client = this.#client;
    if (!client) {
      return;
    }
    const target = message.targetMode === 1 ? BigInt(message.invokerID) : 0n;
    await sendTextMessage(client, message.targetMode, target, text);
  }

  async stop() {
    this.#stopped = true;
    await this.#client?.disconnect().catch(() => {});
    this.#client = null;
    this.#identity = null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
