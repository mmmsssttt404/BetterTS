import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { countSpeechCharacters, SpeechQueueFullError } from "./tts-player.js";
import { isTtsModel, TTS_MODELS } from "./model-state.js";

const MAX_REQUEST_BYTES = 32768;
const CHANNEL_TEXT_MODE = 2;

export class TTSApi {
  #server = null;

  constructor(player, config) {
    this.player = player;
    this.config = config;
  }

  async start() {
    if (this.#server) return;
    const server = createServer((request, response) => {
      void this.#handle(request, response);
    });
    server.requestTimeout = 10000;
    server.headersTimeout = 5000;
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.config.apiPort, this.config.apiHost);
    });
    server.on("clientError", (_error, socket) => {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    });
    this.#server = server;
    console.log(`朗读接口已启动：${this.config.apiHost}:${this.config.apiPort}`);
  }

  async close() {
    const server = this.#server;
    if (!server) return;
    this.#server = null;
    server.closeIdleConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }

  async #handle(request, response) {
    try {
      const isStatus = request.method === "GET" && request.url === "/status";
      const isSpeak = request.method === "POST" && request.url === "/speak";
      const isModel = request.method === "POST" && request.url === "/model";
      const isSkip = request.method === "POST" && request.url === "/skip";
      if (!isStatus && !isSpeak && !isModel && !isSkip) {
        sendJson(response, 404, { error: "接口不存在" });
        return;
      }
      if (!hasValidToken(request.headers.authorization, this.config.apiToken)) {
        sendJson(response, 401, { error: "认证失败" });
        return;
      }
      if (isStatus) {
        sendJson(response, 200, { ...this.player.status(), models: [...TTS_MODELS] });
        return;
      }
      if (isSkip) {
        const skipped = this.player.skip();
        sendJson(response, 200, { ok: true, skipped });
        return;
      }
      const payload = await readJson(request);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        sendJson(response, 400, { error: "请求内容必须是JSON对象" });
        return;
      }
      if (isModel) {
        const nextModel = String(payload.model ?? "").trim();
        if (!isTtsModel(nextModel)) {
          sendJson(response, 400, { error: `不支持的音色模型：${nextModel}` });
          return;
        }
        const changed = this.player.setModel(nextModel);
        sendJson(response, 200, { ok: true, model: this.player.model, changed });
        return;
      }
      const text = normalizeText(payload.text);
      const speaker = normalizeSpeaker(payload.speaker);
      const rawMode = payload.raw === true;
      const requestedModel = typeof payload.voice === "string" && payload.voice.trim() ? payload.voice.trim() : "";
      if (requestedModel && !isTtsModel(requestedModel)) {
        sendJson(response, 400, { error: `不支持的音色：${requestedModel}` });
        return;
      }
      if (requestedModel) {
        this.player.assertModelAvailable(requestedModel);
      }
      if (!text) {
        sendJson(response, 400, { error: "朗读正文不能为空" });
        return;
      }
      if (countSpeechCharacters(text) > this.config.apiMaxTextLength) {
        sendJson(response, 400, {
          error: `朗读正文最多${this.config.apiMaxTextLength}个字符`,
        });
        return;
      }
      if (!rawMode && !speaker) {
        sendJson(response, 400, { error: "说话者不能为空" });
        return;
      }
      const speech = rawMode ? text : `${speaker}说，${text}`;
      const position = this.player.enqueue(
        speech,
        {
          targetMode: CHANNEL_TEXT_MODE,
          invokerID: 0,
          invokerUID: "internal-ai",
          invokerName: speaker || "网页",
        },
        requestedModel ? { model: requestedModel } : {},
      );
      sendJson(response, 200, { queued: true, position, model: requestedModel || this.player.model });
    } catch (error) {
      if (error instanceof SpeechQueueFullError) {
        sendJson(response, 429, { error: "朗读队列已满" });
        return;
      }
      if (error instanceof RequestError) {
        sendJson(response, error.statusCode, { error: error.message });
        return;
      }
      console.error(`朗读接口处理失败：${error.stack ?? error.message}`);
      sendJson(response, 500, { error: error.message || "朗读接口处理失败" });
    }
  }
}

class RequestError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

async function readJson(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) {
      throw new RequestError(413, "请求内容过大");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RequestError(400, "请求内容必须是JSON");
  }
}

function hasValidToken(authorization, token) {
  const actual = Buffer.from(String(authorization ?? ""));
  const expected = Buffer.from(`Bearer ${token}`);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function normalizeText(value) {
  return typeof value === "string"
    ? value.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim()
    : "";
}

function normalizeSpeaker(value) {
  if (typeof value !== "string") return "";
  return [...value.replace(/[\u0000-\u001f\u007f]+/gu, "").trim()].slice(0, 30).join("");
}

function sendJson(response, statusCode, payload) {
  if (response.headersSent || response.destroyed) return;
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  response.end(body);
}
