const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_AUDIO_BYTES = 64 * 1024 * 1024;

class FishTtsHelperError extends Error {}

try {
  const input = JSON.parse(await readInput());
  validateInput(input);
  const response = await fetch(input.endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.apiKey}`,
      "Content-Type": "application/json",
      model: input.model,
    },
    body: JSON.stringify({
      text: input.text,
      reference_id: input.referenceId,
      format: "wav",
      sample_rate: 32000,
      normalize: true,
      latency: "balanced",
    }),
  });

  if (!response.ok) {
    throw responseError(response.status);
  }
  const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
  if (!contentType.startsWith("audio/") && contentType !== "application/octet-stream") {
    throw new FishTtsHelperError("Fish Audio返回了非音频内容");
  }
  const contentLength = response.headers.get("content-length");
  const declaredLength = contentLength === null ? null : Number(contentLength);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_AUDIO_BYTES) {
    throw new FishTtsHelperError("Fish Audio返回的音频过大");
  }
  const audio = await readAudio(response);
  if (!isWaveAudio(audio)) {
    throw new FishTtsHelperError("Fish Audio返回了无效WAV音频");
  }
  process.stdout.write(audio);
} catch (error) {
  const message = error instanceof FishTtsHelperError
    ? error.message
    : "Fish Audio请求失败";
  process.stderr.write(message);
  process.exitCode = 1;
}

async function readAudio(response) {
  if (!response.body) {
    throw new FishTtsHelperError("Fish Audio返回了空响应");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      size += value.byteLength;
      if (size > MAX_AUDIO_BYTES) {
        await reader.cancel();
        throw new FishTtsHelperError("Fish Audio返回的音频过大");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, size);
}

async function readInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > MAX_INPUT_BYTES) {
      throw new FishTtsHelperError("Fish Audio请求参数过大");
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size).toString("utf8");
}

function validateInput(input) {
  if (!input || typeof input !== "object") {
    throw new FishTtsHelperError("Fish Audio请求参数无效");
  }
  for (const key of ["apiKey", "text", "endpoint", "referenceId", "model"]) {
    if (typeof input[key] !== "string" || input[key].trim() === "") {
      throw new FishTtsHelperError("Fish Audio请求参数无效");
    }
  }
}

function responseError(status) {
  if (status === 401 || status === 403) {
    return new FishTtsHelperError("Fish Audio密钥无效或已过期");
  }
  if (status === 402) {
    return new FishTtsHelperError("Fish Audio账户余额不足");
  }
  if (status === 429) {
    return new FishTtsHelperError("Fish Audio请求过于频繁");
  }
  if (status >= 500) {
    return new FishTtsHelperError(`Fish Audio服务暂时不可用，HTTP${status}`);
  }
  return new FishTtsHelperError(`Fish Audio拒绝了请求，HTTP${status}`);
}

function isWaveAudio(audio) {
  return audio.length >= 44
    && audio.subarray(0, 4).toString("ascii") === "RIFF"
    && audio.subarray(8, 12).toString("ascii") === "WAVE";
}
