import { ChatCommands } from "./chat-commands.js";
import { avatarPathForModel, loadConfig } from "./config.js";
import { TSClient } from "./ts-client.js";
import { TTSApi } from "./tts-api.js";
import { TTSPlayer } from "./tts-player.js";

const config = loadConfig();
const ts = new TSClient(config);
const player = new TTSPlayer(ts, config);
ts.setInitialAvatar(avatarPathForModel(config, player.model));
const api = new TTSApi(player, config);
const commands = new ChatCommands(player, ts, config);
let shuttingDown = false;

console.log(`当前发声模型：${player.model}`);

ts.onTextMessage = (message) => commands.handle(message);

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
process.on("uncaughtException", (error) => {
  console.error(error.stack ?? error.message);
  void shutdown(1);
});
process.on("unhandledRejection", (error) => {
  console.error(error?.stack ?? error);
});

await api.start();
try {
  await ts.start();
} catch (error) {
  await api.close();
  throw error;
}

async function shutdown(exitCode = 0) {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log("正在停止朗读机器人");
  await api.close();
  await player.shutdown();
  await ts.stop();
  process.exit(exitCode);
}
