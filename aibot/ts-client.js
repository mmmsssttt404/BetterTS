import {
  Client,
  generateIdentity,
  identityFromString,
  sendTextMessage,
} from "@honeybbq/teamspeak-client";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { syncAvatar } from "./avatar.js";
import { AvatarStateController } from "./avatar-state.js";

const DATA_DIR = process.env.TS3AIBOT_DATA_DIR ?? "/var/lib/ts3aibot";
const IDENTITY_FILE = join(DATA_DIR, "identity.txt");
const RECONNECT_DELAY_MS = 5000;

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
  #stopped = false;
  #avatarState;

  constructor(config) {
    this.config = config;
    this.onTextMessage = null;
    this.#avatarState = new AvatarStateController(config.avatarPath);
  }

  get connected() {
    return this.#client !== null;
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
    const avatarSession = this.#avatarState.attach((avatarPath) => syncAvatar(
      client,
      identity,
      serverHost,
      avatarPath,
    ));
    try {
      const avatar = await avatarSession.ready;
      console.log(avatar.changed ? `${nickname}头像已同步` : `${nickname}头像已是最新`);
    } catch (error) {
      console.error(`头像同步失败：${error.message}`);
    }
    console.log(`已连接${address}，昵称“${nickname}”`);
    await disconnected;
    avatarSession.detach();
    this.#client = null;
  }

  async setAvatar(avatarPath) {
    if (!avatarPath) return null;
    return this.#avatarState.setTarget(avatarPath);
  }

  async reply(message, text) {
    const client = this.#client;
    if (!client) {
      return;
    }
    const target = message.targetMode === 1 ? BigInt(message.invokerID) : 0n;
    await sendTextMessage(client, message.targetMode, target, text);
  }

  async replyLong(message, text) {
    const chunks = splitText(normalizeOutgoing(text), this.config.replyChunkChars);
    for (const chunk of chunks) {
      await this.reply(message, chunk);
      if (chunks.length > 1) {
        await sleep(150);
      }
    }
  }

  async stop() {
    this.#stopped = true;
    await this.#client?.disconnect().catch(() => {});
    this.#client = null;
  }
}

function normalizeOutgoing(text) {
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/gu, "")
    .replace(/\r\n?/gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

function splitText(text, maxChars) {
  const remaining = [...text];
  const chunks = [];
  const preferredBoundary = /[\n。！？；，,.!?;：:]/u;

  while (remaining.length > maxChars) {
    let cut = maxChars;
    const minCut = Math.floor(maxChars * 0.6);
    for (let index = maxChars - 1; index >= minCut; index--) {
      if (preferredBoundary.test(remaining[index])) {
        cut = index + 1;
        break;
      }
    }
    const chunk = remaining.splice(0, cut).join("").trim();
    if (chunk) {
      chunks.push(chunk);
    }
  }

  const tail = remaining.join("").trim();
  if (tail) {
    chunks.push(tail);
  }
  return chunks;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
