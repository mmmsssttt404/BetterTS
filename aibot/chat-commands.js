import { AskQueueFullError } from "./ai-responder.js";

const CHANNEL_TEXT_MODE = 2;
const AI_SKIP_TARGETS = new Set(["ask", "ai", "问答", "提问"]);

export function parseAICommand(raw, nickname) {
  const text = raw.trim();
  const mentionedQuestion = parseMention(text, nickname);
  if (mentionedQuestion !== null) {
    return { action: "ask", question: mentionedQuestion };
  }

  if (!text.startsWith("!") && !text.startsWith("！")) {
    return null;
  }

  const body = text.slice(1).trim();
  if (/^ask$/iu.test(body)) {
    return { action: "ask", question: "" };
  }
  if (/^ask/iu.test(body)) {
    const rest = body.slice(3);
    if (/^\s/u.test(rest) || !/^[a-z]/iu.test(rest)) {
      return { action: "ask", question: normalizeQuestion(rest) };
    }
  }

  const skipMatch = /^skip(?:\s+(\S+))?$/iu.exec(body);
  if (!skipMatch) {
    return null;
  }
  const target = skipMatch[1]?.toLowerCase() ?? "";
  if (target && !AI_SKIP_TARGETS.has(target)) {
    return null;
  }
  return { action: "skip", targeted: target !== "" };
}

export class ChatCommands {
  #lastAcceptedAt = new Map();
  #lastPetCommandAt = new Map();

  constructor(responder, ts, config, pet = null) {
    this.responder = responder;
    this.ts = ts;
    this.config = config;
    this.pet = pet;
  }

  async handle(message) {
    const command = parseAICommand(message.message, this.config.nickname);
    if (!command) {
      return;
    }
    if (message.targetMode !== CHANNEL_TEXT_MODE) {
      await this.ts.reply(message, `请在${this.config.nickname}所在频道发送指令`);
      return;
    }

    if (command.action === "skip") {
      const skipped = this.responder.skip();
      if (skipped === "active") {
        await this.ts.reply(message, "已跳过当前AI回答");
      } else if (skipped === "queued") {
        await this.ts.reply(message, "已移除下一条AI问题");
      } else if (command.targeted) {
        await this.ts.reply(message, "当前没有正在处理的AI问题");
      }
      return;
    }

    const { question } = command;
    if (!question || isHelpQuestion(question)) {
      if (this.#onPetCommandCooldown(message.invokerUID)) {
        return;
      }
      await this.ts.reply(message, formatHelp(this.config.nickname, this.config.pet?.food || "零食"));
      return;
    }
    if ([...question].length > this.config.maxQuestionLength) {
      await this.ts.reply(message, `问题过长，每次最多${this.config.maxQuestionLength}个字符`);
      return;
    }

    if (this.pet?.matchesCommand(question)) {
      if (this.#onPetCommandCooldown(message.invokerUID)) {
        return;
      }
        const petResult = this.pet.handleCommand(message.invokerUID, question);
      if (petResult) {
        const avatarTask = this.#startAvatarSync(petResult.avatarPath);
        await this.ts.reply(message, petResult.reply);
        this.#startPetSpeech(petResult.speechText);
        await avatarTask;
        return;
      }
    }
    if (this.#onCooldown(message.invokerUID)) {
      return;
    }

    try {
      let relationship;
      try {
        relationship = this.pet?.conversationContext(message.invokerUID);
      } catch (error) {
        console.error(`关系上下文读取失败：${error.message}`);
      }
      const position = this.responder.enqueue(
        question,
        message,
        relationship?.promptContext,
      );
      let avatarPath = relationship?.avatarPath;
      try {
        const recorded = this.pet?.recordConversation(message.invokerUID);
        avatarPath = recorded?.avatarPath ?? avatarPath;
      } catch (error) {
        console.error(`对话成长记录失败：${error.message}`);
      }
      const reply = position === 1
        ? "正在思考"
        : `已加入AI问答队列，当前第${position}条`;
      const avatarTask = this.#startAvatarSync(avatarPath);
      await this.ts.reply(message, reply);
      await avatarTask;
      console.log(`收到AI问题：[${message.invokerName}]字符数=${[...question].length}`);
    } catch (error) {
      if (error instanceof AskQueueFullError) {
        await this.ts.reply(message, `AI问答队列已满，最多保留${this.config.maxQueueLength}条`);
        return;
      }
      throw error;
    }
  }

  #startAvatarSync(path) {
    if (!path || typeof this.ts.setAvatar !== "function") {
      return Promise.resolve();
    }
    try {
      return Promise.resolve(this.ts.setAvatar(path)).catch((error) => {
        console.error(`状态头像同步失败：${error.message}`);
      });
    } catch (error) {
      console.error(`状态头像同步失败：${error.message}`);
      return Promise.resolve();
    }
  }

  #startPetSpeech(text) {
    if (!text || typeof this.responder.speak !== "function") {
      return;
    }
    try {
      void Promise.resolve(this.responder.speak(text)).catch((error) => {
        console.error(`养成语音投递失败：${error.message}`);
      });
    } catch (error) {
      console.error(`养成语音投递失败：${error.message}`);
    }
  }

  #onPetCommandCooldown(uid) {
    const cooldownMs = this.config.pet?.commandCooldownMs ?? 0;
    if (cooldownMs === 0) {
      return false;
    }
    const now = Date.now();
    const last = this.#lastPetCommandAt.get(uid) ?? 0;
    if (now - last < cooldownMs) {
      return true;
    }
    if (this.#lastPetCommandAt.size > 100) {
      for (const [key, acceptedAt] of this.#lastPetCommandAt) {
        if (now - acceptedAt >= cooldownMs) {
          this.#lastPetCommandAt.delete(key);
        }
      }
    }
    this.#lastPetCommandAt.set(uid, now);
    return false;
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

function isHelpQuestion(question) {
  return /^(?:help|帮助)$/iu.test(question);
}

function formatHelp(nickname, food = "零食") {
  return [
    `${nickname}帮助`,
    `提问：@${nickname} 内容`,
    `养成：@${nickname} 状态｜签到｜投喂${food}｜摸头｜玩耍｜好感度｜成就`,
    `养成说明：@${nickname} 养成帮助`,
    "跳过回答：!skip ask",
  ].join("\n");
}

function normalizeQuestion(text) {
  return text
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function parseMention(text, nickname) {
  if (typeof nickname !== "string" || nickname.trim() === "") {
    return null;
  }

  const ts6Match = /^<@\d+\|([^>]+)>\s*([\s\S]*)$/u.exec(text);
  if (ts6Match) {
    return sameNickname(ts6Match[1], nickname)
      ? normalizeQuestion(ts6Match[2])
      : null;
  }

  const richMatch = /^(?:[@＠])?\[url=client:\/\/[^\]]+\]([\s\S]*?)\[\/url\](?:\s+([\s\S]*))?$/iu.exec(text);
  if (richMatch) {
    const label = richMatch[1].trim().replace(/^[@＠]/u, "").trim();
    return sameNickname(label, nickname)
      ? normalizeQuestion(richMatch[2] ?? "")
      : null;
  }

  const plainMatch = /^[@＠](\S+)(?:\s+([\s\S]*))?$/u.exec(text);
  if (!plainMatch) {
    return null;
  }
  return sameNickname(plainMatch[1], nickname)
    ? normalizeQuestion(plainMatch[2] ?? "")
    : null;
}

function sameNickname(actual, expected) {
  const normalizedActual = actual.trim().replace(/^[@＠]/u, "").trim();
  return normalizedActual.toLocaleLowerCase() === expected.trim().toLocaleLowerCase();
}
