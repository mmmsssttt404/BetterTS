export class PetAvatarRefresher {
  #timer = null;
  #task = null;
  #queued = false;
  #running = false;

  constructor(pet, ts, intervalMs, onError = defaultErrorHandler) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
      throw new Error("状态头像刷新周期无效");
    }
    this.pet = pet;
    this.ts = ts;
    this.intervalMs = intervalMs;
    this.onError = onError;
  }

  start() {
    if (this.#running) {
      return;
    }
    this.#running = true;
    this.#timer = setInterval(() => void this.refresh(), this.intervalMs);
    this.#timer.unref?.();
  }

  refresh() {
    if (!this.#running) {
      return Promise.resolve();
    }
    this.#queued = true;
    if (!this.#task) {
      this.#startTask();
    }
    return this.#task;
  }

  #startTask() {
    const operation = this.#drain();
    this.#task = operation;
    void operation.then(
      () => this.#finishTask(operation),
      () => this.#finishTask(operation),
    );
  }

  #finishTask(operation) {
    if (this.#task !== operation) {
      return;
    }
    this.#task = null;
    if (this.#running && this.#queued) {
      this.#startTask();
    }
  }

  async #drain() {
    while (this.#running && this.#queued) {
      this.#queued = false;
      try {
        const avatarPath = this.pet.currentAvatarPath();
        await this.ts.setAvatar(avatarPath);
      } catch (error) {
        try {
          this.onError(error);
        } catch (handlerError) {
          console.error(`定时头像错误处理失败：${handlerError.message}`);
        }
      }
    }
  }

  async stop() {
    this.#running = false;
    this.#queued = false;
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
    await this.#task;
  }
}

function defaultErrorHandler(error) {
  console.error(`定时头像刷新失败：${error.message}`);
}
