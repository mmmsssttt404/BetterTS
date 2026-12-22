import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export const TTS_MODELS = Object.freeze(["edge", "local", "fish"]);
const TTS_MODEL_SET = new Set(TTS_MODELS);

export function isTtsModel(value) {
  return typeof value === "string" && TTS_MODEL_SET.has(value);
}

export class TTSModelState {
  #model;

  constructor(statePath, defaultModel) {
    if (!isTtsModel(defaultModel)) {
      throw new Error(`默认发声模型无效：${defaultModel}`);
    }
    this.statePath = statePath;
    this.#model = this.#load(defaultModel);
  }

  get model() {
    return this.#model;
  }

  set(model) {
    if (!isTtsModel(model)) {
      throw new Error(`发声模型无效：${model}`);
    }
    if (model === this.#model) {
      return false;
    }

    mkdirSync(dirname(this.statePath), { recursive: true, mode: 0o700 });
    const temporaryPath = `${this.statePath}.tmp-${process.pid}`;
    try {
      writeFileSync(temporaryPath, `${JSON.stringify({ model })}\n`, { mode: 0o600 });
      renameSync(temporaryPath, this.statePath);
      chmodSync(this.statePath, 0o600);
    } catch (error) {
      try {
        unlinkSync(temporaryPath);
      } catch (cleanupError) {
        if (cleanupError.code !== "ENOENT") {
          console.error(`模型状态临时文件清理失败：${cleanupError.message}`);
        }
      }
      throw error;
    }

    this.#model = model;
    return true;
  }

  #load(defaultModel) {
    try {
      const saved = JSON.parse(readFileSync(this.statePath, "utf8"));
      if (!isTtsModel(saved.model)) {
        throw new Error("模型字段无效");
      }
      return saved.model;
    } catch (error) {
      if (error.code !== "ENOENT") {
        console.warn(`模型状态读取失败，使用${defaultModel}：${error.message}`);
      }
      return defaultModel;
    }
  }
}
