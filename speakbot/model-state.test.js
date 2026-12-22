import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { TTSModelState } from "./model-state.js";

test("persists and reloads the selected speech model", () => {
  const directory = mkdtempSync(join(tmpdir(), "ts3speakbot-model-"));
  const statePath = join(directory, "model.json");
  try {
    const state = new TTSModelState(statePath, "local");
    assert.equal(state.model, "local");
    assert.equal(state.set("edge"), true);
    assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")), { model: "edge" });
    assert.equal(new TTSModelState(statePath, "local").model, "edge");
  } finally {
    if (existsSync(statePath)) {
      unlinkSync(statePath);
    }
    rmdirSync(directory);
  }
});

test("rejects unsupported speech models", () => {
  const directory = mkdtempSync(join(tmpdir(), "ts3speakbot-model-"));
  const statePath = join(directory, "model.json");
  try {
    const state = new TTSModelState(statePath, "local");
    assert.throws(() => state.set("unknown"), /发声模型无效/u);
    assert.equal(state.model, "local");
  } finally {
    if (existsSync(statePath)) {
      unlinkSync(statePath);
    }
    rmdirSync(directory);
  }
});
