/** Consume FFmpeg stdout with explicit backpressure, cancellation and deadlines. */
export async function playPcmProcess(child, {
  sendFrame, signal, frameBytes = 3840, leadingFrames = 3, trailingFrames = 5,
  idleTimeoutMs = 15000, totalTimeoutMs = 180000, exitTimeoutMs = 2000,
  highWaterBytes = 3840 * 100,
} = {}) {
  const controller = new AbortController();
  const playbackSignal = controller.signal;
  const chunks = [];
  let queuedBytes = 0;
  let ended = child.stdout.readableEnded === true;
  let result = null;
  let wake = null;
  let closed = false;
  let resolveClose;
  const closedPromise = new Promise(resolve => { resolveClose = resolve; });
  const notify = () => { const resolve = wake; wake = null; resolve?.(); };
  const stop = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child.stdout.destroy();
    child.stderr?.destroy();
  };
  const fail = reason => {
    if (!playbackSignal.aborted) controller.abort(reason instanceof Error ? reason : new Error("语音播放已取消"));
    stop();
    notify();
  };
  const check = () => {
    if (playbackSignal.aborted) throw playbackSignal.reason;
  };
  const onAbort = () => fail(signal.reason ?? new Error("语音播放已取消"));
  const onData = chunk => {
    if (playbackSignal.aborted) return;
    if (queuedBytes + chunk.length > highWaterBytes + 1024 * 1024) {
      fail(new Error("语音解码缓冲超过上限"));
      return;
    }
    chunks.push(chunk);
    queuedBytes += chunk.length;
    if (queuedBytes >= highWaterBytes) child.stdout.pause();
    notify();
  };
  const onEnd = () => { ended = true; notify(); };
  const onStdoutClose = () => {
    if (!ended && !playbackSignal.aborted) fail(new Error("语音解码输出提前关闭"));
    notify();
  };
  const onError = () => fail(new Error("语音解码进程或输出异常"));
  const onExit = (code, exitSignal) => { result = { code, signal: exitSignal }; notify(); };
  const onClose = (code, exitSignal) => {
    closed = true;
    result ??= { code, signal: exitSignal };
    resolveClose();
    notify();
  };

  // Listen before pre-roll: short-lived FFmpeg may finish during the first 60ms.
  child.on("exit", onExit);
  child.on("close", onClose);
  child.on("error", onError);
  child.stdout.on("data", onData);
  child.stdout.on("end", onEnd);
  child.stdout.on("close", onStdoutClose);
  child.stdout.on("error", onError);
  signal?.addEventListener("abort", onAbort, { once: true });
  const totalTimer = setTimeout(() => fail(new Error("单段语音播放超时，已终止当前朗读")), totalTimeoutMs);

  async function waitForChange(timeoutMs) {
    check();
    let timer;
    try {
      await new Promise(resolve => {
        wake = resolve;
        timer = setTimeout(() => fail(new Error("语音解码长时间无输出，已终止当前朗读")), timeoutMs);
      });
    } finally { clearTimeout(timer); wake = null; }
    check();
  }
  async function emit(frame) {
    check();
    let listener;
    try {
      await Promise.race([
        Promise.resolve().then(() => { check(); return sendFrame(frame, playbackSignal); }),
        new Promise((_, reject) => {
          listener = () => reject(playbackSignal.reason);
          playbackSignal.addEventListener("abort", listener, { once: true });
        }),
      ]);
    } finally { playbackSignal.removeEventListener("abort", listener); }
    check();
  }

  let sentFrames = 0;
  let pending = Buffer.alloc(0);
  const silence = Buffer.alloc(frameBytes);
  try {
    if (signal?.aborted) onAbort();
    check();
    for (let i = 0; i < leadingFrames; i++) { await emit(silence); sentFrames++; }
    while (!ended || chunks.length) {
      check();
      if (!chunks.length) {
        // Explicit resume avoids leaving unread bytes in a paused pipe after exit.
        child.stdout.resume();
        if (chunks.length || ended) continue;
        await waitForChange(result ? Math.min(exitTimeoutMs, idleTimeoutMs) : idleTimeoutMs);
        continue;
      }
      const chunk = chunks.shift();
      queuedBytes -= chunk.length;
      if (queuedBytes < highWaterBytes / 2) child.stdout.resume();
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= frameBytes) {
        const frame = pending.subarray(0, frameBytes);
        pending = pending.subarray(frameBytes);
        await emit(frame); sentFrames++;
      }
    }
    if (pending.length) {
      const final = Buffer.alloc(frameBytes);
      pending.copy(final);
      await emit(final); sentFrames++;
    }
    while (!result) await waitForChange(exitTimeoutMs);
    if (result.code !== 0) throw new Error(`FFmpeg退出码${result.code ?? "未知"}，当前朗读已终止`);
    for (let i = 0; i < trailingFrames; i++) { await emit(silence); sentFrames++; }
    return sentFrames;
  } finally {
    clearTimeout(totalTimer);
    signal?.removeEventListener("abort", onAbort);
    stop();
    if (!closed) {
      let timer;
      await Promise.race([closedPromise, new Promise(resolve => { timer = setTimeout(resolve, exitTimeoutMs); })]);
      clearTimeout(timer);
    }
    child.removeListener("exit", onExit);
    child.removeListener("close", onClose);
    child.removeListener("error", onError);
    child.stdout.removeListener("data", onData);
    child.stdout.removeListener("end", onEnd);
    child.stdout.removeListener("close", onStdoutClose);
    child.stdout.removeListener("error", onError);
    chunks.length = 0;
  }
}
