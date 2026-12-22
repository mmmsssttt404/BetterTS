export class AvatarStateController {
  #targetPath;
  #targetVersion = 0;
  #session = null;
  #worker = null;

  constructor(initialPath) {
    this.#targetPath = requirePath(initialPath);
  }

  setTarget(path) {
    const normalized = requirePath(path);
    if (normalized !== this.#targetPath) {
      this.#targetPath = normalized;
      this.#targetVersion += 1;
    }
    return this.#waitFor(this.#targetVersion);
  }

  attach(sync) {
    if (typeof sync !== "function") {
      throw new Error("头像同步函数无效");
    }
    const session = {
      sync,
      syncedVersion: -1,
      lastResult: null,
    };
    this.#session = session;
    return {
      ready: this.#waitFor(this.#targetVersion),
      detach: () => {
        if (this.#session === session) {
          this.#session = null;
        }
      },
    };
  }

  async #waitFor(requestedVersion) {
    if (!this.#session) {
      return { changed: false, deferred: true, path: this.#targetPath };
    }
    while (this.#session && this.#session.syncedVersion < requestedVersion) {
      await this.#ensureWorker();
    }
    return this.#session?.lastResult ?? {
      changed: false,
      deferred: true,
      path: this.#targetPath,
    };
  }

  #ensureWorker() {
    if (!this.#worker) {
      const task = this.#drain();
      const tracked = task.finally(() => {
        if (this.#worker === tracked) {
          this.#worker = null;
        }
      });
      this.#worker = tracked;
    }
    return this.#worker;
  }

  async #drain() {
    const session = this.#session;
    while (session && this.#session === session && session.syncedVersion < this.#targetVersion) {
      const path = this.#targetPath;
      const version = this.#targetVersion;
      let result;
      try {
        result = await session.sync(path);
      } catch (error) {
        if (this.#session !== session) {
          return;
        }
        if (version < this.#targetVersion) {
          continue;
        }
        throw error;
      }
      if (this.#session === session) {
        session.syncedVersion = version;
        session.lastResult = result;
      }
    }
  }
}

function requirePath(path) {
  if (typeof path !== "string" || path.trim() === "") {
    throw new Error("头像路径为空");
  }
  return path.trim();
}
