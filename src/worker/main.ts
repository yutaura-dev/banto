import { App } from "@slack/bolt";
import { SlackConversation } from "../adapters/slack/conversation";
import { toWorkerMessage } from "../adapters/slack/translate";
import { loadWorkerConfig } from "./config";
import { WorkerRouter } from "./router";
import { FileSessionStore } from "./session-store";
import { createClaudeRunner } from "./spawn-claude";
import { WorkQueue } from "./work-queue";

const config = loadWorkerConfig(process.env);
const sessions = await FileSessionStore.open(config.sessionStorePath);
const app = new App({ token: config.slack.botToken, appToken: config.slack.appToken, socketMode: true });

const router = new WorkerRouter({
  trustedAuthorIds: new Set([config.ownerId]),
  sessions,
  newSessionId: () => crypto.randomUUID(),
  runClaude: createClaudeRunner({ command: config.claudeCommand, cwd: config.workerCwd }),
  conversation: new SlackConversation((args) => app.client.chat.postMessage(args)),
  queue: new WorkQueue(config.maxConcurrency),
});

app.event("message", async ({ event }) => {
  const message = toWorkerMessage(event, config.slack.channelId);
  if (message === undefined) return;
  // 待たずに戻る理由: 手代は数分かかることがあり、その間 Slack への応答を止めると再送されて二重に動くため。
  router.handle(message).catch((error: unknown) => console.error("worker failed", { threadId: message.threadId, error }));
});

await app.start();
console.log("banto worker started");
