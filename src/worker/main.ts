import { query } from "@anthropic-ai/claude-agent-sdk";
import { createSlackAdapter } from "@chat-adapter/slack";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, type Message, type Thread } from "chat";
import { ChatConversation } from "../adapters/chat/conversation";
import { APPROVE_ACTION_ID, DENY_ACTION_ID } from "../adapters/chat/render";
import { toWorkerMessage } from "../adapters/chat/translate";
import { createAgentRunner } from "./agent";
import { ApprovalBook } from "./approval";
import { loadWorkerConfig } from "./config";
import { WorkerRouter } from "./router";
import { FileSessionStore } from "./session-store";
import { WorkQueue } from "./work-queue";
import { WorkspacePreparer } from "./workspace";

// 承認待ちの手代は同時実行の枠を使い続けるので、主人が離れている間に枠が埋まりきらない長さにする
const APPROVAL_TIMEOUT_MS = 60 * 60 * 1000;

const config = loadWorkerConfig(process.env);
const sessions = await FileSessionStore.open(config.sessionStorePath);
const approvals = new ApprovalBook(new Set([config.ownerId]));

const bot = new Chat({
  userName: "banto-worker",
  adapters: {
    slack: createSlackAdapter({ mode: "socket", botToken: config.slack.botToken, appToken: config.slack.appToken }),
  },
  // Chat SDK の購読（subscribe）は使わず、始めるか続けるかは FileSessionStore で決めるので、
  // メモリの状態が再起動で消えても失うのは重複排除の記録だけ
  state: createMemoryState(),
  logger: "warn",
});

const router = new WorkerRouter({
  trustedAuthorIds: new Set([config.ownerId]),
  allowedOrgs: config.allowedOrgs,
  sessions,
  newSessionId: () => crypto.randomUUID(),
  workspaces: new WorkspacePreparer({ reposRoot: config.reposRoot, worktreesRoot: config.worktreesRoot }),
  runWorker: createAgentRunner({ env: process.env, query, claudeExecutable: config.claudeExecutable }),
  conversation: new ChatConversation((threadId) => bot.thread(threadId), config.ownerId),
  queue: new WorkQueue(config.maxConcurrency),
  approvals,
  approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
});

const workerChannelId = `slack:${config.slack.channelId}`;

function onMessage(thread: Thread, message: Message): void {
  const workerMessage = toWorkerMessage(
    {
      channelId: thread.channelId,
      threadId: thread.id,
      messageId: message.id,
      authorId: message.author.userId,
      authorIsBot: message.author.isBot,
      authorIsMe: message.author.isMe,
      text: message.text,
    },
    workerChannelId,
  );
  if (workerMessage === undefined) return;
  // 待たずに戻る理由: 手代は数分かかることがあり、その間ハンドラを塞ぐと同じスレッドの返信が後回しや取りこぼしになるため。
  // 同じスレッドの直列化は WorkQueue が持つ。
  router.handle(workerMessage).catch((error: unknown) => console.error("worker failed", { threadId: workerMessage.threadId, error }));
}

bot.onNewMessage(onMessage);
bot.onNewMention(onMessage);
bot.onAction([APPROVE_ACTION_ID, DENY_ACTION_ID], async (event) => {
  if (event.value === undefined) return;
  const result = approvals.decide(event.value, event.user.userId, event.actionId === APPROVE_ACTION_ID ? "allow" : "deny");
  if (result !== "accepted") console.warn("approval action ignored", { result, userId: event.user.userId });
});

await bot.initialize();
console.log("banto worker started");
