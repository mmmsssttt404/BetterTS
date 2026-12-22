export class AskQueueFullError extends Error {}

export class AIResponder {
  #queue = [];
  #worker = null;
  #active = null;
  #stopped = false;

  constructor(ts, config, apiKey) {
    this.ts = ts;
    this.config = config;
    this.apiKey = apiKey;
  }

  enqueue(question, sourceMessage, promptContext = "") {
    if (this.#stopped) {
      throw new Error("AI机器人正在停止");
    }

    const position = this.#queue.length + (this.#worker ? 2 : 1);
    if (position > this.config.maxQueueLength) {
      throw new AskQueueFullError("AI问答队列已满");
    }

    this.#queue.push({ question, sourceMessage, promptContext });
    if (!this.#worker) {
      this.#worker = this.#drain().finally(() => {
        this.#worker = null;
      });
    }
    return position;
  }

  skip() {
    if (this.#active) {
      this.#active.skipped = true;
      this.#active.controller.abort();
      return "active";
    }
    if (this.#queue.length > 0) {
      this.#queue.shift();
      return "queued";
    }
    return null;
  }

  async speak(text) {
    if (this.#stopped) {
      throw new Error("AI机器人正在停止");
    }
    const speech = String(text ?? "").trim();
    if (!speech) {
      return;
    }
    await this.#queueSpeech(speech);
  }

  async #drain() {
    while (!this.#stopped && this.#queue.length > 0) {
      const item = this.#queue.shift();
      const active = {
        item,
        controller: new AbortController(),
        skipped: false,
        timedOut: false,
      };
      this.#active = active;
      const timer = setTimeout(() => {
        active.timedOut = true;
        active.controller.abort();
      }, this.config.requestTimeoutMs);

      try {
        const answer = await this.#request(
          item.question,
          active.controller.signal,
          item.promptContext,
        );
        if (!active.skipped && !this.#stopped) {
          const name = sanitizeName(item.sourceMessage.invokerName);
          await this.ts.replyLong(item.sourceMessage, `${name}：${answer}`);
          if (!active.skipped && !this.#stopped) {
            void this.#queueSpeech(answer).catch((error) => {
              console.error(`AI语音投递失败：${error.message}`);
            });
          }
        }
      } catch (error) {
        if (!active.skipped && !this.#stopped) {
          console.error(`AI请求失败：${error.stack ?? error.message}`);
          const message = active.timedOut
            ? "AI回答超时，请稍后重试"
            : "AI请求失败，请稍后重试";
          await this.ts.reply(item.sourceMessage, message).catch(() => {});
        }
      } finally {
        clearTimeout(timer);
        if (this.#active === active) {
          this.#active = null;
        }
      }
    }
  }

  async #queueSpeech(answer) {
    const response = await fetch(this.config.ttsEndpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.ttsToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text: answer,
        speaker: this.config.nickname,
      }),
      signal: AbortSignal.timeout(this.config.ttsRequestTimeoutMs),
    });

    if (!response.ok) {
      throw new Error(`朗读接口返回HTTP${response.status}`);
    }
    await response.arrayBuffer();
  }

  async #request(question, signal, promptContext) {
    const systemContent = promptContext
      ? `${this.config.instructions}\n\n${promptContext}`
      : this.config.instructions;
    const response = await fetch(this.config.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: this.config.model,
        messages: [
          { role: "system", content: systemContent },
          { role: "user", content: question },
        ],
        stream: false,
        thinking: { type: this.config.thinking },
        max_tokens: this.config.maxOutputTokens,
      }),
      signal,
    });

    const raw = await response.text();
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error(`API返回了无法解析的内容，HTTP${response.status}`);
    }

    if (!response.ok) {
      const detail = payload.error?.message ?? "未知API错误";
      throw new Error(`HTTP${response.status}：${detail}`);
    }

    const answer = extractText(payload).trim();
    if (!answer) {
      throw new Error("API响应中没有可显示的文字");
    }
    return truncateText(answer, this.config.maxAnswerChars);
  }

  async shutdown() {
    this.#stopped = true;
    this.#queue.length = 0;
    if (this.#active) {
      this.#active.skipped = true;
      this.#active.controller.abort();
    }
    await this.#worker?.catch(() => {});
  }
}

function extractText(payload) {
  const chatCompletion = payload.choices?.[0]?.message?.content;
  if (typeof chatCompletion === "string" && chatCompletion) {
    return chatCompletion;
  }
  if (typeof payload.output_text === "string" && payload.output_text) {
    return payload.output_text;
  }

  const parts = [];
  for (const item of payload.output ?? []) {
    for (const content of item.content ?? []) {
      if (content.type === "output_text" && typeof content.text === "string") {
        parts.push(content.text);
      } else if (content.type === "refusal" && typeof content.refusal === "string") {
        parts.push(content.refusal);
      }
    }
  }
  if (parts.length > 0) {
    return parts.join("\n");
  }

  return "";
}

function truncateText(text, maxChars) {
  const chars = [...text];
  if (chars.length <= maxChars) {
    return text;
  }
  return `${chars.slice(0, maxChars).join("")}\n（回答过长，已截断）`;
}

function sanitizeName(name) {
  return [...String(name).replace(/[\u0000-\u001f\u007f]+/gu, "").trim()]
    .slice(0, 30)
    .join("") || "提问者";
}
