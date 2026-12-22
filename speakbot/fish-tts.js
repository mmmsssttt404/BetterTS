import { spawn } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const HELPER_PATH = fileURLToPath(new URL("./fish-tts-helper.js", import.meta.url));
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;
const MAX_DIAGNOSTIC_CHARS = 8192;

export class SpeechModelUnavailableError extends Error {}

export class FishTtsBackend {
  constructor(config) {
    this.config = config;
  }

  assertAvailable() {
    this.#readApiKey();
  }

  async synthesize(text, outputPath, signal) {
    const apiKey = this.#readApiKey();
    if (signal?.aborted) {
      throw abortReason(signal, "Fish Audio语音生成已取消");
    }

    const child = spawn(process.execPath, ["--use-env-proxy", HELPER_PATH], {
      env: helperEnvironment(this.config.fishProxyUrl),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    let audioSize = 0;
    let audioTooLarge = false;
    const audioChunks = [];
    child.stdout.on("data", (chunk) => {
      audioSize += chunk.length;
      if (audioSize > MAX_AUDIO_BYTES) {
        audioTooLarge = true;
        child.kill("SIGKILL");
        return;
      }
      audioChunks.push(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = appendLimited(stderr, chunk);
    });
    child.stdin.on("error", () => {});

    const exit = processExit(child);
    child.stdin.end(JSON.stringify({
      apiKey,
      text,
      endpoint: this.config.fishTtsEndpoint,
      referenceId: this.config.fishReferenceId,
      model: this.config.fishTtsModel,
    }));

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, this.config.ttsTimeoutMs);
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
        throw abortReason(signal, "Fish Audio语音生成已取消");
      }
      if (timedOut) {
        throw new Error("Fish Audio语音生成超时");
      }
      if (audioTooLarge) {
        throw new Error("Fish Audio返回的音频超过64MiB限制");
      }
      if (result.code !== 0) {
        const detail = stderr.trim();
        throw new Error(`Fish Audio语音生成失败${detail ? `：${detail}` : ""}`);
      }

      const audio = Buffer.concat(audioChunks, audioSize);
      if (!isWaveAudio(audio)) {
        throw new Error("Fish Audio返回了无效WAV音频");
      }
      await writeFile(outputPath, audio, { mode: 0o600 });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abortProcess);
    }
  }

  #readApiKey() {
    const keyPath = this.config.fishApiKeyPath;
    if (typeof keyPath !== "string" || keyPath.trim() === "") {
      throw new SpeechModelUnavailableError("Fish Audio密钥文件路径未配置");
    }

    let stats;
    try {
      stats = lstatSync(keyPath);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "EACCES") {
        throw new SpeechModelUnavailableError("Fish Audio密钥文件无法读取");
      }
      throw error;
    }

    if (!stats.isFile()) {
      throw new SpeechModelUnavailableError("Fish Audio密钥路径必须指向普通文件");
    }
    if ((stats.mode & 0o777) !== 0o600) {
      throw new SpeechModelUnavailableError("Fish Audio密钥文件权限必须是600");
    }
    if (typeof process.getuid === "function" && stats.uid !== process.getuid()) {
      throw new SpeechModelUnavailableError("Fish Audio密钥文件所有者必须是服务账号");
    }
    if (stats.size < 1 || stats.size > 16384) {
      throw new SpeechModelUnavailableError("Fish Audio密钥文件大小无效");
    }

    let apiKey;
    try {
      apiKey = readFileSync(keyPath, "utf8").trim();
    } catch (error) {
      if (error.code === "EACCES") {
        throw new SpeechModelUnavailableError("Fish Audio密钥文件无法读取");
      }
      throw error;
    }
    if (apiKey === "") {
      throw new SpeechModelUnavailableError("Fish Audio密钥文件为空");
    }
    return apiKey;
  }
}

function helperEnvironment(proxyUrl) {
  const environment = { ...process.env };
  for (const key of [
    "ALL_PROXY", "all_proxy",
    "HTTP_PROXY", "http_proxy",
    "HTTPS_PROXY", "https_proxy",
  ]) {
    delete environment[key];
  }
  environment.NODE_USE_ENV_PROXY = "1";
  environment.NO_PROXY = "127.0.0.1,localhost,::1";
  environment.no_proxy = environment.NO_PROXY;
  if (proxyUrl) {
    environment.HTTP_PROXY = proxyUrl;
    environment.HTTPS_PROXY = proxyUrl;
  }
  return environment;
}

function abortReason(signal, fallback) {
  return signal.reason instanceof Error ? signal.reason : new Error(fallback);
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
  return combined.length <= MAX_DIAGNOSTIC_CHARS
    ? combined
    : combined.slice(-MAX_DIAGNOSTIC_CHARS);
}
