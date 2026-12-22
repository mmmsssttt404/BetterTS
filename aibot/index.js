import { AIResponder } from "./ai-responder.js";
import { ChatCommands } from "./chat-commands.js";
import { loadSettings } from "./config.js";
import { PetAvatarRefresher } from "./pet-avatar-refresher.js";
import { PetSystem } from "./pet-system.js";
import { TSClient } from "./ts-client.js";

const { config, apiKey, standby } = loadSettings();
if (standby) {
  console.log("AI 助手待命：尚未配置有效的 DEEPSEEK_API_KEY（可在 .env 或 data/aibot/credentials.json 中填入后重启容器）");
  const idleTimer = setInterval(() => {}, 3600_000);
  const stopIdle = () => {
    clearInterval(idleTimer);
    process.exit(0);
  };
  process.on("SIGINT", stopIdle);
  process.on("SIGTERM", stopIdle);
  await new Promise(() => {});
}
const pet = config.pet.enabled ? new PetSystem(config.pet) : null;
const runtimeConfig = Object.freeze({
  ...config,
  avatarPath: pet?.currentAvatarPath() ?? config.avatarPath,
});
const ts = new TSClient(runtimeConfig);
const responder = new AIResponder(ts, runtimeConfig, apiKey);
const commands = new ChatCommands(responder, ts, runtimeConfig, pet);
const avatarRefresher = pet
  ? new PetAvatarRefresher(pet, ts, config.pet.avatarRefreshMs)
  : null;
let shuttingDown = false;

ts.onTextMessage = (message) => commands.handle(message);
avatarRefresher?.start();

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("uncaughtException", (error) => {
  console.error(error.stack ?? error.message);
  void shutdown(1);
});
process.on("unhandledRejection", (error) => {
  console.error(error?.stack ?? error);
});

await ts.start();

async function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log("正在停止AI机器人");
  await avatarRefresher?.stop();
  await responder.shutdown();
  await ts.stop();
  pet?.close();
  process.exit(exitCode);
}
