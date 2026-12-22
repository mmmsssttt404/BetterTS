import { DatabaseSync } from "node:sqlite";
import { chmodSync } from "node:fs";

const SCHEMA_VERSION = 1;

const ACHIEVEMENT_METRICS = Object.freeze({
  affection: (user) => user.affection,
  conversations: (user) => user.conversations,
  feeds: (user) => user.feeds,
  interactions: (user) => user.interactions,
  pets: (user) => user.pets,
  plays: (user) => user.plays,
  streak: (user) => user.checkinStreak,
});

export class PetSystem {
  #database;
  #now;
  #closed = false;

  constructor(config, dependencies = {}) {
    this.config = config;
    this.#now = dependencies.now ?? Date.now;
    this.#database = new DatabaseSync(config.databasePath);
    if (config.databasePath !== ":memory:" && process.platform !== "win32") {
      chmodSync(config.databasePath, 0o600);
    }
    const schemaVersion = this.#database.prepare("PRAGMA user_version").get().user_version;
    if (schemaVersion > SCHEMA_VERSION) {
      this.#database.close();
      this.#closed = true;
      throw new Error(`电子宠物数据库版本${schemaVersion}高于程序支持版本${SCHEMA_VERSION}`);
    }
    this.#database.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;

      CREATE TABLE IF NOT EXISTS pet_global (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        satiety INTEGER NOT NULL,
        mood INTEGER NOT NULL,
        tick_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS pet_users (
        uid TEXT PRIMARY KEY,
        affection INTEGER NOT NULL DEFAULT 0,
        checkin_streak INTEGER NOT NULL DEFAULT 0,
        last_checkin_date TEXT,
        interactions INTEGER NOT NULL DEFAULT 0,
        feeds INTEGER NOT NULL DEFAULT 0,
        pets INTEGER NOT NULL DEFAULT 0,
        plays INTEGER NOT NULL DEFAULT 0,
        conversations INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS pet_cooldowns (
        uid TEXT NOT NULL,
        action TEXT NOT NULL,
        last_at_ms INTEGER NOT NULL,
        PRIMARY KEY (uid, action)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS pet_achievements (
        uid TEXT NOT NULL,
        achievement_key TEXT NOT NULL,
        unlocked_at_ms INTEGER NOT NULL,
        PRIMARY KEY (uid, achievement_key)
      ) STRICT;
    `);
    if (schemaVersion === 0) {
      this.#database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    }
    this.#database.prepare(`
      INSERT OR IGNORE INTO pet_global (id, satiety, mood, tick_at_ms)
      VALUES (1, ?, ?, ?)
    `).run(config.satiety.initial, config.mood.initial, this.#timestamp());
  }

  matchesCommand(rawText) {
    return parsePetCommand(rawText, this.config.food || "零食") !== null;
  }

  handleCommand(uid, rawText) {
    this.#assertOpen();
    const petName = this.config.name || "AI助手";
    const petFood = this.config.food || "零食";
    const command = parsePetCommand(rawText, petFood);
    if (!command) {
      return null;
    }

    return this.#transaction(() => {
      const now = this.#timestamp();
      let global = this.#settleGlobal(now);
      let user = this.#getOrCreateUser(uid, now);

      if (command.action === "status") {
        return this.#result(this.#statusReply(global, user), global, now);
      }
      if (command.action === "affection") {
        const bond = this.#bondLevel(user.affection);
        return this.#result(
          `你与${petName}的好感度${user.affection}｜羁绊${bond.name}｜连续签到${user.checkinStreak}天`,
          global,
          now,
        );
      }
      if (command.action === "achievements") {
        const names = this.#achievementNames(user.uid);
        const reply = names.length > 0
          ? `已解锁成就${names.length}项：${names.join("、")}`
          : `目前还没有解锁成就，多陪陪${petName}吧`;
        return this.#result(reply, global, now);
      }
      if (command.action === "help") {
        return this.#result(
          `养成指令：状态｜签到｜投喂${petFood}｜摸头｜玩耍｜好感度｜成就`,
          global,
          now,
        );
      }
      if (command.action === "feedHelp") {
        return this.#result(`用法：@${petName} 投喂${petFood}`, global, now);
      }
      if (command.action === "unsupportedFood") {
        return this.#result(`${petName}目前只想吃${petFood}`, global, now);
      }
      if (command.action === "checkin") {
        return this.#checkIn(user, global, now);
      }

      const actionConfig = this.config.actions[command.action];
      const remaining = this.#takeCooldown(
        user.uid,
        command.action,
        actionConfig.cooldownMs,
        now,
      );
      if (remaining > 0) {
        return this.#result(
          `${petName}刚互动过，${formatRemaining(remaining)}后再试试`,
          global,
          now,
        );
      }

      if (command.action === "feed") {
        global = this.#updateGlobal({
          satiety: global.satiety + actionConfig.satietyGain,
          mood: global.mood + actionConfig.moodGain,
        });
        this.#updateUserAction(user.uid, "feeds", actionConfig.affectionGain, now);
      } else if (command.action === "pet") {
        global = this.#updateGlobal({
          satiety: global.satiety,
          mood: global.mood + actionConfig.moodGain,
        });
        this.#updateUserAction(user.uid, "pets", actionConfig.affectionGain, now);
      } else if (command.action === "play") {
        global = this.#updateGlobal({
          satiety: global.satiety - actionConfig.satietyCost,
          mood: global.mood + actionConfig.moodGain,
        });
        this.#updateUserAction(user.uid, "plays", actionConfig.affectionGain, now);
      }

      user = this.#getUser(user.uid);
      const unlocked = this.#unlockAchievements(user, now);
      const detail = this.#actionReply(command.action, global, actionConfig);
      return this.#result(withUnlocked(detail, unlocked), global, now, true);
    });
  }

  conversationContext(uid) {
    this.#assertOpen();
    return this.#transaction(() => {
      const now = this.#timestamp();
      const global = this.#settleGlobal(now);
      const user = this.#getOrCreateUser(uid, now);
      return this.#conversationContextResult(user, global, now);
    });
  }

  recordConversation(uid) {
    this.#assertOpen();
    return this.#transaction(() => {
      const now = this.#timestamp();
      const global = this.#settleGlobal(now);
      let user = this.#getOrCreateUser(uid, now);
      const action = this.config.actions.conversation;
      const remaining = this.#takeCooldown(
        user.uid,
        "conversation",
        action.cooldownMs,
        now,
      );
      if (remaining === 0) {
        this.#updateUserAction(user.uid, "conversations", action.affectionGain, now);
        user = this.#getUser(user.uid);
        this.#unlockAchievements(user, now);
      }
      const state = this.#stateFor(global, now);
      return {
        avatarPath: this.config.avatarPaths[state],
        changed: remaining === 0,
      };
    });
  }

  currentAvatarPath() {
    this.#assertOpen();
    return this.#transaction(() => {
      const now = this.#timestamp();
      const global = this.#settleGlobal(now);
      return this.config.avatarPaths[this.#stateFor(global, now)];
    });
  }

  close() {
    if (this.#closed) {
      return;
    }
    this.#database.close();
    this.#closed = true;
  }

  #checkIn(user, global, now) {
    const today = dateInTimeZone(now, this.config.timeZone);
    const action = this.config.actions.checkin;
    const elapsedDays = user.lastCheckinDate
      ? calendarDayDifference(user.lastCheckinDate, today)
      : null;
    if (elapsedDays !== null && elapsedDays < action.rewardIntervalDays) {
      const prefix = elapsedDays === 0 ? "今天已经签到" : "签到奖励尚未刷新";
      return this.#result(
        `${prefix}｜连续签到${user.checkinStreak}天｜好感度${user.affection}`,
        global,
        now,
      );
    }

    const continues = elapsedDays !== null
      && elapsedDays >= action.rewardIntervalDays
      && elapsedDays <= action.streakContinuationDays;
    const streak = continues
      ? user.checkinStreak + action.streakIncrement
      : action.streakResetValue;
    global = this.#updateGlobal({
      satiety: global.satiety,
      mood: global.mood + action.moodGain,
    });
    this.#database.prepare(`
      UPDATE pet_users
      SET affection = affection + ?,
          checkin_streak = ?,
          last_checkin_date = ?,
          interactions = interactions + 1,
          updated_at_ms = ?
      WHERE uid = ?
    `).run(action.affectionGain, streak, today, now, user.uid);
    user = this.#getUser(user.uid);
    const unlocked = this.#unlockAchievements(user, now);
    const reply = `签到成功｜连续签到${streak}天｜好感度+${action.affectionGain}`;
    return this.#result(withUnlocked(reply, unlocked), global, now, true);
  }

  #conversationContextResult(user, global, now) {
    const achievements = this.#achievementNames(user.uid);
    const state = this.#stateFor(global, now);
    return {
      promptContext: [
        "当前电子宠物关系状态，仅用于自然融入语气，避免逐项复述",
        `全局状态=${stateLabel(state)}，饱食度=${global.satiety}/${this.config.satiety.max}`,
        `提问者羁绊=${this.#bondLevel(user.affection).name}，好感度=${user.affection}，连续签到=${user.checkinStreak}天，已解锁成就=${achievements.length}项`,
        "状态数值由系统维护，回答中不要声称已经修改数值",
      ].join("；"),
      avatarPath: this.config.avatarPaths[state],
    };
  }

  #actionReply(action, global, config) {
    const petName = this.config.name || "AI助手";
    const petFood = this.config.food || "零食";
    if (action === "feed") {
      return `${petName}吃掉了${petFood}｜饱食度${global.satiety}/${this.config.satiety.max}｜好感度+${config.affectionGain}`;
    }
    if (action === "pet") {
      return `${petName}蹭了蹭你的手｜心情${moodLabel(global.mood, this.config.mood)}｜好感度+${config.affectionGain}`;
    }
    return `${petName}和你玩得很开心｜饱食度${global.satiety}/${this.config.satiety.max}｜好感度+${config.affectionGain}`;
  }

  #statusReply(global, user) {
    const petName = this.config.name || "AI助手";
    return `${petName}状态：心情${moodLabel(global.mood, this.config.mood)}｜饱食度${global.satiety}/${this.config.satiety.max}｜羁绊${this.#bondLevel(user.affection).name}｜好感度${user.affection}｜连续签到${user.checkinStreak}天`;
  }

  #result(reply, global, now, shouldSpeak = false) {
    const state = this.#stateFor(global, now);
    return {
      reply,
      avatarPath: this.config.avatarPaths[state],
      ...(shouldSpeak ? { speechText: reply } : {}),
    };
  }

  #settleGlobal(now) {
    const global = this.#getGlobal();
    const elapsed = now - global.tickAtMs;
    if (elapsed < this.config.tickIntervalMs) {
      return global;
    }

    const ticks = Math.floor(elapsed / this.config.tickIntervalMs);
    let satiety = global.satiety;
    let mood = global.mood;
    let processed = 0;
    const seen = new Map();

    while (processed < ticks) {
      const key = `${satiety}:${mood}`;
      const previousStep = seen.get(key);
      if (previousStep !== undefined) {
        const cycleLength = processed - previousStep;
        const cycleCount = Math.floor((ticks - processed) / cycleLength);
        if (cycleCount > 0) {
          processed += cycleCount * cycleLength;
          continue;
        }
      } else {
        seen.set(key, processed);
      }

      satiety = clamp(
        satiety - this.config.satiety.decayPerTick,
        this.config.satiety.min,
        this.config.satiety.max,
      );
      mood = driftTowardNeutral(mood, this.config.mood.driftPerTick);
      if (satiety <= this.config.satiety.hungryThreshold) {
        mood -= this.config.mood.hungryPenaltyPerTick;
      }
      mood = clamp(mood, this.config.mood.min, this.config.mood.max);
      processed += 1;
    }

    this.#database.prepare(`
      UPDATE pet_global
      SET satiety = ?, mood = ?, tick_at_ms = ?
      WHERE id = 1
    `).run(
      satiety,
      mood,
      global.tickAtMs + ticks * this.config.tickIntervalMs,
    );
    return this.#getGlobal();
  }

  #updateGlobal(values) {
    const satiety = clamp(
      values.satiety,
      this.config.satiety.min,
      this.config.satiety.max,
    );
    const mood = clamp(values.mood, this.config.mood.min, this.config.mood.max);
    this.#database.prepare(`
      UPDATE pet_global
      SET satiety = ?, mood = ?
      WHERE id = 1
    `).run(satiety, mood);
    return this.#getGlobal();
  }

  #takeCooldown(uid, action, cooldownMs, now) {
    const cooldown = this.#database.prepare(`
      SELECT last_at_ms AS lastAtMs
      FROM pet_cooldowns
      WHERE uid = ? AND action = ?
    `).get(uid, action);
    if (cooldown) {
      const elapsed = now - cooldown.lastAtMs;
      if (elapsed >= 0 && elapsed < cooldownMs) {
        return cooldownMs - elapsed;
      }
    }
    this.#database.prepare(`
      INSERT INTO pet_cooldowns (uid, action, last_at_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(uid, action) DO UPDATE SET last_at_ms = excluded.last_at_ms
    `).run(uid, action, now);
    return 0;
  }

  #updateUserAction(uid, counter, affectionGain, now) {
    if (!new Set(["feeds", "pets", "plays", "conversations"]).has(counter)) {
      throw new Error("电子宠物互动计数器无效");
    }
    this.#database.prepare(`
      UPDATE pet_users
      SET affection = affection + ?,
          interactions = interactions + 1,
          ${counter} = ${counter} + 1,
          updated_at_ms = ?
      WHERE uid = ?
    `).run(affectionGain, now, uid);
  }

  #unlockAchievements(user, now) {
    const unlocked = [];
    for (const achievement of this.config.achievements) {
      const metric = ACHIEVEMENT_METRICS[achievement.metric];
      if (!metric || metric(user) < achievement.threshold) {
        continue;
      }
      const result = this.#database.prepare(`
        INSERT OR IGNORE INTO pet_achievements
          (uid, achievement_key, unlocked_at_ms)
        VALUES (?, ?, ?)
      `).run(user.uid, achievement.key, now);
      if (result.changes > 0) {
        unlocked.push(achievement.name);
      }
    }
    return unlocked;
  }

  #achievementNames(uid) {
    const rows = this.#database.prepare(`
      SELECT achievement_key AS achievementKey
      FROM pet_achievements
      WHERE uid = ?
    `).all(uid);
    const unlocked = new Set(rows.map((row) => row.achievementKey));
    return this.config.achievements
      .filter((achievement) => unlocked.has(achievement.key))
      .map((achievement) => achievement.name);
  }

  #getGlobal() {
    return this.#database.prepare(`
      SELECT satiety, mood, tick_at_ms AS tickAtMs
      FROM pet_global
      WHERE id = 1
    `).get();
  }

  #getOrCreateUser(uid, now) {
    if (typeof uid !== "string" || uid.trim() === "") {
      throw new Error("TeamSpeak用户UID为空");
    }
    const normalizedUid = uid.trim();
    this.#database.prepare(`
      INSERT OR IGNORE INTO pet_users (uid, updated_at_ms)
      VALUES (?, ?)
    `).run(normalizedUid, now);
    return this.#getUser(normalizedUid);
  }

  #getUser(uid) {
    return this.#database.prepare(`
      SELECT uid, affection, checkin_streak AS checkinStreak,
             last_checkin_date AS lastCheckinDate,
             interactions, feeds, pets, plays, conversations
      FROM pet_users
      WHERE uid = ?
    `).get(uid);
  }

  #bondLevel(affection) {
    let current = this.config.bondLevels[0];
    for (const level of this.config.bondLevels) {
      if (affection < level.minAffection) {
        break;
      }
      current = level;
    }
    return current;
  }

  #stateFor(global, timestamp) {
    const hour = hourInTimeZone(timestamp, this.config.timeZone);
    if (isHourInRange(hour, this.config.sleep.startHour, this.config.sleep.endHour)) {
      return "sleeping";
    }
    if (global.satiety <= this.config.satiety.hungryThreshold) {
      return "hungry";
    }
    if (global.mood <= this.config.mood.angryThreshold) {
      return "angry";
    }
    if (global.mood >= this.config.mood.happyThreshold) {
      return "happy";
    }
    return "normal";
  }

  #transaction(operation) {
    this.#database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.#database.exec("COMMIT");
      return result;
    } catch (error) {
      this.#database.exec("ROLLBACK");
      throw error;
    }
  }

  #timestamp() {
    const value = this.#now();
    if (!Number.isFinite(value)) {
      throw new Error("电子宠物时钟返回无效时间");
    }
    return Math.trunc(value);
  }

  #assertOpen() {
    if (this.#closed) {
      throw new Error("电子宠物数据已关闭");
    }
  }
}

function parsePetCommand(rawText, expectedFood = "零食") {
  const text = normalizeText(rawText);
  const direct = new Map([
    ["状态", "status"],
    ["签到", "checkin"],
    ["摸头", "pet"],
    ["玩耍", "play"],
    ["好感度", "affection"],
    ["成就", "achievements"],
    ["养成帮助", "help"],
  ]);
  if (direct.has(text)) {
    return { action: direct.get(text) };
  }

  const feed = /^投喂\s*(.*)$/u.exec(text);
  if (!feed) {
    return null;
  }
  const food = feed[1].replace(/\s+/gu, "");
  if (food === "") {
    return { action: "feedHelp" };
  }
  if (food !== expectedFood) {
    return { action: "unsupportedFood" };
  }
  return { action: "feed" };
}

function normalizeText(text) {
  return String(text ?? "")
    .replace(/[\u0000-\u001f\u007f]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
}

function moodLabel(mood, config) {
  if (mood <= config.angryThreshold) {
    return "生气";
  }
  if (mood >= config.happyThreshold) {
    return "开心";
  }
  return "平静";
}

function stateLabel(state) {
  return {
    angry: "生气",
    happy: "开心",
    hungry: "饥饿",
    normal: "平静",
    sleeping: "睡眠",
  }[state];
}

function driftTowardNeutral(value, amount) {
  if (value > 0) {
    return Math.max(0, value - amount);
  }
  if (value < 0) {
    return Math.min(0, value + amount);
  }
  return 0;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function hourInTimeZone(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(timestamp));
  return Number(parts.find((part) => part.type === "hour")?.value);
}

function dateInTimeZone(timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestamp));
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}-${values.month}-${values.day}`;
}

function calendarDayDifference(fromDate, toDate) {
  const from = calendarDateTimestamp(fromDate);
  const to = calendarDateTimestamp(toDate);
  return Math.trunc((to - from) / (24 * 60 * 60 * 1000));
}

function calendarDateTimestamp(date) {
  const [year, month, day] = date.split("-").map(Number);
  return Date.UTC(year, month - 1, day);
}

function isHourInRange(hour, startHour, endHour) {
  if (startHour === endHour) {
    return false;
  }
  if (startHour < endHour) {
    return hour >= startHour && hour < endHour;
  }
  return hour >= startHour || hour < endHour;
}

function formatRemaining(milliseconds) {
  const seconds = Math.ceil(milliseconds / 1000);
  if (seconds < 60) {
    return `${seconds}秒`;
  }
  const minutes = Math.ceil(seconds / 60);
  if (minutes < 60) {
    return `${minutes}分钟`;
  }
  return `${Math.ceil(minutes / 60)}小时`;
}

function withUnlocked(reply, names) {
  return names.length > 0 ? `${reply}｜解锁成就：${names.join("、")}` : reply;
}
