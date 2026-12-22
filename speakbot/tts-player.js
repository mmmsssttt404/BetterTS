import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import opusModule from "@discordjs/opus";
import ffmpegPath from "ffmpeg-static";
import { FishTtsBackend, SpeechModelUnavailableError } from "./fish-tts.js";
import { TTSModelState, isTtsModel } from "./model-state.js";
import { playPcmProcess } from "./pcm-playback.js";

export { SpeechModelUnavailableError };

const { OpusEncoder } = opusModule;
const SAMPLE_RATE = 48000;
const CHANNELS = 2;
const FRAME_MS = 20;
const PCM_FRAME_BYTES = (SAMPLE_RATE / 1000) * FRAME_MS * CHANNELS * 2;
const OPUS_BITRATE = 96000;
const OPUS_SET_VBR_REQUEST = 4006;
const OPUS_SET_COMPLEXITY_REQUEST = 4010;
const OPUS_SET_SIGNAL_REQUEST = 4024;
const OPUS_SIGNAL_VOICE = 3001;
const LEADING_SILENCE_FRAMES = 3;
const TRAILING_SILENCE_FRAMES = 5;
const SILENCE_FRAME = Buffer.alloc(PCM_FRAME_BYTES);
const LOCAL_TTS_ENDPOINT = process.env.LOCAL_TTS_ENDPOINT || "";
const LOCAL_CJK_CHUNK_MAX_CHARS = 24;
const LOCAL_LATIN_CHUNK_MAX_CHARS = 60;
const EDGE_CHUNK_MAX_CHARS = 160;
const FISH_CHUNK_MAX_CHARS = 120;
const STRONG_SPEECH_BOUNDARIES = new Set(["。", "！", "？", "!", "?", "；", ";", "\n"]);
const SOFT_SPEECH_BOUNDARIES = new Set(["，", ",", "、", "：", ":", "…"]);
const CLOSING_SPEECH_MARKS = new Set(["”", "’", "\"", "'", "」", "』", "）", ")", "》", "〉", "】", "]"]);
const GRAPHEME_SEGMENTER = new Intl.Segmenter("und", { granularity: "grapheme" });
const EDGE_FALLBACK_VOICES = Object.freeze({
  en: "en-US-AvaNeural",
  ja: "ja-JP-NanamiNeural",
  ko: "ko-KR-SunHiNeural",
});

function createEncoder() {
  const encoder = new OpusEncoder(SAMPLE_RATE, CHANNELS);
  encoder.setBitrate(OPUS_BITRATE);
  encoder.applyEncoderCTL(OPUS_SET_VBR_REQUEST, 1);
  encoder.applyEncoderCTL(OPUS_SET_COMPLEXITY_REQUEST, 10);
  encoder.applyEncoderCTL(OPUS_SET_SIGNAL_REQUEST, OPUS_SIGNAL_VOICE);
  return encoder;
}

export function buildFfmpegPlaybackArgs(audioPath, reverse = false) {
  return [
    "-hide_banner",
    "-loglevel", "error",
    "-i", audioPath,
    ...(reverse ? ["-af", "areverse"] : []),
    "-f", "s16le",
    "-ar", String(SAMPLE_RATE),
    "-ac", String(CHANNELS),
    "pipe:1",
  ];
}

export class SpeechQueueFullError extends Error {}
class SpeechSkippedError extends Error {}

export class TTSPlayer {
  #queue = [];
  #worker = null;
  #children = new Set();
  #requests = new Set();
  #active = null;
  #stopped = false;

  constructor(ts, config, audioAdapter = null) {
    if (audioAdapter && typeof audioAdapter.prepare !== "function") {
      throw new TypeError("音频适配器必须提供prepare函数");
    }
    this.ts = ts;
    this.config = config;
    this.audioAdapter = audioAdapter;
    this.encoder = createEncoder();
    this.fishTts = new FishTtsBackend(config);
    this.modelState = new TTSModelState(
      config.modelStatePath,
      config.defaultTtsModel,
    );
    if (this.modelState.model === "fish") {
      try {
        this.fishTts.assertAvailable();
      } catch (error) {
        if (!(error instanceof SpeechModelUnavailableError)) {
          throw error;
        }
        console.warn(`已保存的 Fish Audio 模型不可用，回退到 edge：${error.message}`);
        this.modelState.set("edge");
      }
    }
  }

  get model() {
    return this.modelState.model;
  }

  status() {
    return {
      model: this.model,
      connected: this.ts.connected === true,
      busy: this.#worker !== null,
      phase: this.#active?.phase ?? "idle",
      queued: this.#queue.length,
      activeMs: this.#active ? Math.round(performance.now() - this.#active.startedAt) : 0,
      childProcesses: this.#children.size,
      synthesisRequests: this.#requests.size,
    };
  }

  setModel(model) {
    this.assertModelAvailable(model);
    return this.modelState.set(model);
  }

  assertModelAvailable(model) {
    if (model === "fish") {
      this.fishTts.assertAvailable();
    }
  }

  enqueue(text, sourceMessage, options = {}) {
    if (this.#stopped) {
      throw new Error("朗读机器人正在停止");
    }

    const position = this.#queue.length + (this.#worker ? 2 : 1);
    if (position > this.config.maxQueueLength) {
      throw new SpeechQueueFullError("朗读队列已满");
    }

    this.#queue.push({
      text,
      sourceMessage,
      model: options?.model && isTtsModel(options.model) ? options.model : this.model,
      reverse: options?.reverse === true,
    });
    if (!this.#worker) {
      this.#worker = this.#drain().finally(() => {
        this.#worker = null;
      });
    }
    return position;
  }

  skip() {
    if (this.#active) {
      const reason = new SpeechSkippedError("朗读已跳过");
      this.#active.skipped = true;
      this.#abortSession(this.#active, reason);
      for (const child of this.#children) {
        child.kill("SIGKILL");
      }
      for (const controller of this.#requests) {
        controller.abort(reason);
      }
      return "active";
    }
    if (this.#queue.length > 0) {
      this.#queue.shift();
      return "queued";
    }
    return null;
  }

  async #drain() {
    while (!this.#stopped && this.#queue.length > 0) {
      const item = this.#queue.shift();
      const session = { item, skipped: false, controller: new AbortController(), startedAt: performance.now(), phase: "preparing" };
      this.#active = session;
      try {
        await this.#speak(item.text, item.model, item.reverse, session);
      } catch (error) {
        if (!this.#stopped && !session.skipped && !(error instanceof SpeechSkippedError)) {
          console.error(`朗读失败：${error.stack ?? error.message}`);
          let timer;
          await Promise.race([
            this.ts.reply(item.sourceMessage, "朗读失败，请稍后重试").catch(() => {}),
            new Promise(resolve => { timer = setTimeout(resolve, 5000); }),
          ]);
          clearTimeout(timer);
        }
      } finally {
        if (this.#active === session) {
          this.#active = null;
        }
      }
    }
  }

  async #speak(text, model, reverse, session) {
    const chunks = splitSpeechForPlayback(text, model);
    const playbackChunks = reverse ? [...chunks].reverse() : chunks;
    const language = detectLanguage(text);
    let sentFrames = 0;

    if (chunks.length > 1) {
      console.log(`分段朗读启动：模型=${model}，字符数=${countSpeechCharacters(text)}，分段数=${chunks.length}`);
    }

    let currentAudio = await this.#prepareAudio(
      playbackChunks[0],
      model,
      language,
      reverse,
      session,
    );
    for (let index = 0; index < playbackChunks.length; index += 1) {
      let nextAudioPromise = null;
      try {
        this.#throwIfSkipped(session);
        if (!this.ts.connected) {
          throw new Error("TeamSpeak连接已断开");
        }

        session.phase = "playing";
        const playPromise = Promise.resolve(currentAudio.play());
        void playPromise.catch(() => {});
        nextAudioPromise = index + 1 < playbackChunks.length
          ? this.#prepareAudio(
            playbackChunks[index + 1],
            model,
            language,
            reverse,
            session,
          )
          : null;
        void nextAudioPromise?.catch(() => {});
        sentFrames += await playPromise;
      } catch (error) {
        this.#abortSession(session, error);
        if (nextAudioPromise) {
          const nextAudio = await nextAudioPromise.catch(() => null);
          await nextAudio?.dispose().catch(() => {});
        }
        throw error;
      } finally {
        await currentAudio.dispose();
      }

      if (nextAudioPromise) {
        session.phase = "preparing";
        currentAudio = await nextAudioPromise;
      }
    }

    console.log(`朗读完成：模型=${model}，模式=${reverse ? "倒放" : "正常"}，字符数=${countSpeechCharacters(text)}，分段数=${chunks.length}，语音帧=${sentFrames}`);
  }

  async #prepareAudio(text, model, language, reverse, session) {
    if (this.audioAdapter) {
      const audio = await this.audioAdapter.prepare(
        text,
        model,
        language,
        session.controller.signal,
        { reverse },
      );
      if (!audio || typeof audio.play !== "function" || typeof audio.dispose !== "function") {
        throw new TypeError("音频适配器prepare必须返回play和dispose函数");
      }
      return audio;
    }

    const extension = model === "fish" ? "wav" : "mp3";
    const audioPath = join(tmpdir(), `ts3speakbot-${randomUUID()}.${extension}`);
    try {
      await this.#synthesize(text, model, audioPath, session, language);
    } catch (error) {
      await this.#removeAudio(audioPath);
      throw error;
    }

    return {
      play: () => this.#playFile(audioPath, reverse, session),
      dispose: () => this.#removeAudio(audioPath),
    };
  }

  async #removeAudio(audioPath) {
    await unlink(audioPath).catch((error) => {
      if (error.code !== "ENOENT") {
        console.error(`临时音频清理失败：${error.message}`);
      }
    });
  }

  async #synthesize(text, model, outputPath, session, language = detectLanguage(text)) {
    const startedAt = performance.now();
    if (model === "edge") {
      const edgeVoice = language.edge ?? this.config.voice;
      await this.#synthesizeEdge(text, edgeVoice, outputPath, session.controller.signal);
      console.log(`语音生成完成：模型=edge，后端=EdgeTTS，语言=${edgeVoice}，耗时毫秒=${Math.round(performance.now() - startedAt)}`);
      return;
    }
    if (model === "fish") {
      await this.fishTts.synthesize(text, outputPath, session.controller.signal);
      console.log(`语音生成完成：模型=fish，后端=Fish Audio，耗时毫秒=${Math.round(performance.now() - startedAt)}`);
      return;
    }

    if (LOCAL_TTS_ENDPOINT) {
      try {
        await this.#synthesizeLocalTts(
          text,
          language.local,
          outputPath,
          session.controller.signal,
        );
        console.log(`语音生成完成：模型=local，后端=本地TTS，语言=${language.local}，耗时毫秒=${Math.round(performance.now() - startedAt)}`);
        return;
      } catch (error) {
        this.#throwIfSkipped(session);
        this.#throwIfAborted(session);
        if (this.#stopped) {
          throw error;
        }
        console.warn(`本地 TTS 配音失败，使用 EdgeTTS 回退：${error.message}`);
      }
    }

    const edgeVoice = language.edge ?? this.config.voice;
    await this.#synthesizeEdge(text, edgeVoice, outputPath, session.controller.signal);
    console.log(`语音生成完成：模型=local，后端=EdgeTTS回退，语言=${edgeVoice}，耗时毫秒=${Math.round(performance.now() - startedAt)}`);
  }

  async #synthesizeLocalTts(text, textLanguage, outputPath, signal) {
    const controller = new AbortController();
    const abortFromSession = () => controller.abort(signal.reason);
    if (signal.aborted) {
      abortFromSession();
    } else {
      signal.addEventListener("abort", abortFromSession, { once: true });
    }
    const timer = setTimeout(() => {
      controller.abort(new Error("本地 TTS 语音生成超时"));
    }, this.config.ttsTimeoutMs);
    this.#requests.add(controller);

    try {
      const response = await fetch(LOCAL_TTS_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, text_language: textLanguage }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 512).trim();
        throw new Error(`本地 TTS 接口返回 HTTP ${response.status}${detail ? `：${detail}` : ""}`);
      }
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().startsWith("audio/")) {
        throw new Error(`本地 TTS 接口返回了非音频内容：${contentType || "未知类型"}`);
      }
      const audio = Buffer.from(await response.arrayBuffer());
      if (!isWaveAudio(audio)) {
        throw new Error("本地 TTS 接口返回了无效 WAV 音频");
      }
      await writeFile(outputPath, audio, { mode: 0o600 });
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", abortFromSession);
      this.#requests.delete(controller);
    }
  }

  async #synthesizeEdge(text, voice, outputPath, signal) {
    const args = [
      "--voice", voice,
      "--rate", this.config.rate,
      "--volume", this.config.volume,
      "--pitch", this.config.pitch,
      "--text", text,
      "--write-media", outputPath,
    ];
    await this.#runProcess(
      this.config.edgeTtsPath,
      args,
      this.config.ttsTimeoutMs,
      "语音生成",
      signal,
    );
  }

  async #playFile(audioPath, reverse, session) {
    const ffmpeg = spawn(
      ffmpegPath,
      buildFfmpegPlaybackArgs(audioPath, reverse),
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    this.#children.add(ffmpeg);

    let stderr = "";
    ffmpeg.stderr.setEncoding("utf8");
    ffmpeg.stderr.on("data", (chunk) => {
      stderr = appendLimited(stderr, chunk);
    });

    let nextFrameAt = performance.now();

    const sendFrame = async (pcm, playbackSignal) => {
      if (this.#stopped) {
        throw new Error("朗读已停止");
      }
      this.#throwIfSkipped(session);
      this.#throwIfAborted(session);
      if (playbackSignal.aborted) throw playbackSignal.reason;

      const now = performance.now();
      if (nextFrameAt > now) {
        await sleep(nextFrameAt - now);
      } else if (now - nextFrameAt > 100) {
        nextFrameAt = now;
      }
      this.#throwIfSkipped(session);
      this.#throwIfAborted(session);
      if (playbackSignal.aborted) throw playbackSignal.reason;

      if (!this.ts.sendOpusFrame(this.encoder.encode(pcm))) {
        throw new Error("TeamSpeak连接已断开");
      }
      nextFrameAt += FRAME_MS;
    };

    try {
      return await playPcmProcess(ffmpeg, {
        sendFrame,
        signal: session.controller.signal,
        frameBytes: PCM_FRAME_BYTES,
        leadingFrames: LEADING_SILENCE_FRAMES,
        trailingFrames: TRAILING_SILENCE_FRAMES,
      });
    } finally {
      this.#children.delete(ffmpeg);
    }
  }

  #throwIfSkipped(session) {
    if (session.skipped) {
      throw new SpeechSkippedError("朗读已跳过");
    }
  }

  #abortSession(session, reason) {
    if (!session.controller.signal.aborted) {
      session.controller.abort(reason);
    }
  }

  #throwIfAborted(session) {
    if (session.controller.signal.aborted) {
      throw session.controller.signal.reason instanceof Error
        ? session.controller.signal.reason
        : new Error("朗读已取消");
    }
  }

  async #runProcess(command, args, timeoutMs, label, signal = null) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error(`${label}已取消`);
    }
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.#children.add(child);
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout = appendLimited(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendLimited(stderr, chunk);
    });

    const exit = processExit(child);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const abortProcess = () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    };
    signal?.addEventListener("abort", abortProcess, { once: true });
    try {
      const result = await exit;
      if (result.error) {
        throw result.error;
      }
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error(`${label}已取消`);
      }
      if (timedOut) {
        throw new Error(`${label}超时`);
      }
      if (result.code !== 0) {
        const detail = stderr.trim() || stdout.trim();
        throw new Error(`${label}失败，退出码${result.code}${detail ? `：${detail}` : ""}`);
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortProcess);
      this.#children.delete(child);
    }
  }

  async shutdown() {
    this.#stopped = true;
    if (this.#active) {
      const reason = new Error("朗读已停止");
      this.#active.skipped = true;
      this.#abortSession(this.#active, reason);
    }
    this.#queue.length = 0;
    for (const child of this.#children) {
      child.kill("SIGKILL");
    }
    for (const controller of this.#requests) {
      controller.abort(new Error("朗读已停止"));
    }
    await this.#worker?.catch(() => {});
  }
}

export function detectLanguage(text) {
  const { body, hasSpeechPrefix } = splitSpeechPrefix(text);
  const hasJapanese = /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(body);
  const hasKorean = /\p{Script=Hangul}/u.test(body);
  const hasHan = /\p{Script=Han}/u.test(body);
  const hasLatin = /\p{Script=Latin}/u.test(body);
  const hasChinese = hasHan && !hasJapanese;
  const languageCount = [hasJapanese, hasKorean, hasChinese, hasLatin].filter(Boolean).length;

  let language;
  if (languageCount > 1) {
    const edge = hasJapanese ? EDGE_FALLBACK_VOICES.ja
      : hasKorean ? EDGE_FALLBACK_VOICES.ko
        : hasChinese ? null
          : EDGE_FALLBACK_VOICES.en;
    language = { local: "auto", edge };
  } else if (hasJapanese) {
    language = { local: "all_ja", edge: EDGE_FALLBACK_VOICES.ja };
  } else if (hasKorean) {
    language = { local: "all_ko", edge: EDGE_FALLBACK_VOICES.ko };
  } else if (hasLatin) {
    language = { local: "en", edge: EDGE_FALLBACK_VOICES.en };
  } else {
    language = { local: "all_zh", edge: null };
  }

  if (hasSpeechPrefix && language.local !== "all_zh") {
    return { ...language, local: "auto" };
  }
  return language;
}

export function splitSpeechForPlayback(text, model) {
  const { body, prefix } = splitSpeechPrefix(text);
  const chunkMaxChars = speechChunkMaxChars(body, model);
  if (countSpeechCharacters(text) <= chunkMaxChars) {
    return [text];
  }

  let remaining = speechGraphemes(body.replaceAll("\r", ""));
  const chunks = [];
  let currentMaxChars = Math.max(1, chunkMaxChars - countSpeechCharacters(prefix));
  while (remaining.length > currentMaxChars) {
    const splitAt = findSpeechSplit(remaining, currentMaxChars);
    appendSpeechChunk(chunks, remaining.slice(0, splitAt).join(""));
    remaining = remaining.slice(splitAt);
    currentMaxChars = chunkMaxChars;
  }
  appendSpeechChunk(chunks, remaining.join(""));

  if (chunks.length <= 1) {
    return [text];
  }
  chunks[0] = `${prefix}${chunks[0]}`;
  return chunks;
}

function speechChunkMaxChars(text, model) {
  if (model === "edge") {
    return EDGE_CHUNK_MAX_CHARS;
  }
  if (model === "fish") {
    return FISH_CHUNK_MAX_CHARS;
  }
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)
    ? LOCAL_CJK_CHUNK_MAX_CHARS
    : LOCAL_LATIN_CHUNK_MAX_CHARS;
}

function findSpeechSplit(graphemes, maxChars) {
  let strongSplit = 0;
  let softSplit = 0;
  let whitespaceSplit = 0;

  for (let index = 0; index < maxChars; index += 1) {
    const character = graphemes[index];
    if (STRONG_SPEECH_BOUNDARIES.has(character) || isSentencePeriod(graphemes, index)) {
      strongSplit = includeClosingSpeechMarks(graphemes, index + 1, maxChars);
    } else if (SOFT_SPEECH_BOUNDARIES.has(character)) {
      softSplit = index + 1;
    } else if (/^\s+$/u.test(character)) {
      whitespaceSplit = index + 1;
    }
  }

  return strongSplit || softSplit || whitespaceSplit || maxChars;
}

function isSentencePeriod(graphemes, index) {
  if (graphemes[index] !== ".") {
    return false;
  }
  const previous = graphemes[index - 1] ?? "";
  const next = graphemes[index + 1] ?? "";
  if (/^\d$/u.test(previous) && /^\d$/u.test(next)) {
    return false;
  }
  return next === "" || /^\s+$/u.test(next) || CLOSING_SPEECH_MARKS.has(next);
}

function includeClosingSpeechMarks(graphemes, splitAt, maxChars) {
  while (splitAt < maxChars && CLOSING_SPEECH_MARKS.has(graphemes[splitAt])) {
    splitAt += 1;
  }
  return splitAt;
}

function appendSpeechChunk(chunks, text) {
  const normalized = text.trim();
  if (normalized) {
    chunks.push(normalized);
  }
}

export function countSpeechCharacters(text) {
  return speechGraphemes(text).length;
}

function speechGraphemes(text) {
  return [...GRAPHEME_SEGMENTER.segment(text)].map(({ segment }) => segment);
}

function splitSpeechPrefix(text) {
  const trimmed = text.trimStart();
  const leadingWhitespace = text.slice(0, text.length - trimmed.length);
  const match = /^(?:AI助手|AIBot)说[，,:：]\s*/u.exec(trimmed);
  if (!match) {
    return { body: trimmed, hasSpeechPrefix: false, prefix: leadingWhitespace };
  }
  return {
    body: trimmed.slice(match[0].length),
    hasSpeechPrefix: true,
    prefix: `${leadingWhitespace}${match[0]}`,
  };
}

function isWaveAudio(audio) {
  return audio.length >= 44
    && audio.subarray(0, 4).toString("ascii") === "RIFF"
    && audio.subarray(8, 12).toString("ascii") === "WAVE";
}

function processExit(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (!settled) {
        settled = true;
        resolve(result);
      }
    };
    child.once("error", (error) => finish({ code: null, signal: null, error }));
    child.once("close", (code, signal) => finish({ code, signal, error: null }));
  });
}

function appendLimited(current, chunk) {
  const combined = current + chunk;
  return combined.length <= 8192 ? combined : combined.slice(-8192);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
