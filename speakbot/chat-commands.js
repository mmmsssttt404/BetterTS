import {
  countSpeechCharacters,
  SpeechModelUnavailableError,
  SpeechQueueFullError,
} from "./tts-player.js";
import { parseSpeechCommand } from "./speech-command.js";
import { avatarPathForModel } from "./config.js";
import { isTtsModel, TTS_MODELS } from "./model-state.js";

export { parseSpeakCommand, parseSpeechCommand } from "./speech-command.js";

const CHANNEL_TEXT_MODE = 2;
const MODEL_LABELS = Object.freeze({
  edge: "EdgeTTS",
  local: "本地 GPT-SoVITS",
  fish: "Fish Audio",
});

export class ChatCommands {
  #lastAcceptedAt = new Map();
  #modelSwitch = Promise.resolve();

  constructor(player, ts, config) {
    this.player = player;
    this.ts = ts;
    this.config = config;
  }

  async handle(message) {
    const command = parseSpeechCommand(message.message, this.config.nickname);
    if (!command) {
      return;
    }

    if (message.targetMode !== CHANNEL_TEXT_MODE) {
      await this.ts.reply(message, "请在朗读机器人所在频道发送指令");
      return;
    }
    if (command.action === "switch") {
      await this.#handleModelSwitch(message, command.model);
      return;
    }
    if (command.action === "skip") {
      const skipped = this.player.skip();
      if (skipped === "active") {
        await this.ts.reply(message, "已跳过当前朗读");
      } else if (skipped === "queued") {
        await this.ts.reply(message, "已移除下一条朗读");
      } else if (command.targeted) {
        await this.ts.reply(message, "当前没有正在处理的朗读");
      }
      return;
    }

    const { text, reverse = false } = command;
    if (text === "") {
      await this.ts.reply(message, `用法：@${this.config.nickname} 要朗读的文字；倒放：@${this.config.nickname} 倒放 要朗读的文字；!switch查询模型；!switch ${TTS_MODELS.join("、")}切换；!skip speak跳过`);
      return;
    }
    const textLength = countSpeechCharacters(text);
    if (textLength > this.config.maxTextLength) {
      await this.ts.reply(message, `文字过长，每次最多${this.config.maxTextLength}个字符`);
      return;
    }
    if (this.#onCooldown(message.invokerUID)) {
      return;
    }

    try {
      const position = this.player.enqueue(text, message, { reverse });
      const reply = position === 1
        ? reverse ? "正在生成倒放语音" : "正在生成语音"
        : reverse
          ? `已加入倒放朗读队列，当前第${position}条`
          : `已加入朗读队列，当前第${position}条`;
      await this.ts.reply(message, reply);
      console.log(`收到朗读指令：模型=${this.player.model}，模式=${reverse ? "倒放" : "正常"}，字符数=${textLength}，队列位置=${position}`);
    } catch (error) {
      if (error instanceof SpeechQueueFullError) {
        await this.ts.reply(message, `朗读队列已满，最多保留${this.config.maxQueueLength}条`);
        return;
      }
      throw error;
    }
  }

  async #handleModelSwitch(message, model) {
    if (model === null) {
      await this.ts.reply(
        message,
        `当前发声模型：${this.player.model}（${MODEL_LABELS[this.player.model]}）`,
      );
      return;
    }
    if (!isTtsModel(model)) {
      await this.ts.reply(message, `未知模型“${model}”，可用模型：${TTS_MODELS.join("、")}`);
      return;
    }

    const operation = this.#modelSwitch.then(() => this.#switchModel(message, model));
    this.#modelSwitch = operation.catch(() => {});
    try {
      await operation;
    } catch (error) {
      console.error(`发声模型切换失败：${error.stack ?? error.message}`);
      if (error instanceof SpeechModelUnavailableError) {
        await this.ts.reply(message, "Fish Audio 模型尚未配置密钥或音色 ID");
        return;
      }
      await this.ts.reply(message, "发声模型切换失败，请稍后重试");
    }
  }

  async #switchModel(message, model) {
    const previousModel = this.player.model;
    if (model === previousModel) {
      try {
        this.player.assertModelAvailable?.(model);
      } catch (error) {
        if (error instanceof SpeechModelUnavailableError && model === "fish") {
          await this.#fallbackToEdge();
        }
        throw error;
      }
      await this.ts.reply(message, `当前已经是${model}（${MODEL_LABELS[model]}）`);
      return;
    }

    const nextAvatar = avatarPathForModel(this.config, model);
    const prevAvatar = avatarPathForModel(this.config, previousModel);
    if (nextAvatar) await this.ts.setAvatar(nextAvatar);
    try {
      this.player.setModel(model);
    } catch (error) {
      if (prevAvatar) {
        await this.ts.setAvatar(prevAvatar).catch(
          (rollbackError) => console.error(`头像回滚失败：${rollbackError.message}`),
        );
      }
      throw error;
    }
    await this.ts.reply(message, `已切换发声模型：${model}（${MODEL_LABELS[model]}）`);
    console.log(`发声模型已切换：[${message.invokerName}]${previousModel}->${model}`);
  }

  async #fallbackToEdge() {
    const edgeAvatar = avatarPathForModel(this.config, "edge");
    const fishAvatar = avatarPathForModel(this.config, "fish");
    if (edgeAvatar) await this.ts.setAvatar(edgeAvatar);
    try {
      this.player.setModel("edge");
    } catch (error) {
      if (fishAvatar) {
        await this.ts.setAvatar(fishAvatar).catch(
          (rollbackError) => console.error(`头像回滚失败：${rollbackError.message}`),
        );
      }
      throw error;
    }
  }

  #onCooldown(uid) {
    const now = Date.now();
    const last = this.#lastAcceptedAt.get(uid) ?? 0;
    if (now - last < this.config.cooldownMs) {
      return true;
    }

    if (this.#lastAcceptedAt.size > 100) {
      for (const [key, acceptedAt] of this.#lastAcceptedAt) {
        if (now - acceptedAt >= this.config.cooldownMs) {
          this.#lastAcceptedAt.delete(key);
        }
      }
    }
    this.#lastAcceptedAt.set(uid, now);
    return false;
  }
}
