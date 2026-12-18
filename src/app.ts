import { mkdir } from "node:fs/promises";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { createSlackAdapter } from "@chat-adapter/slack";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, type Message, type Thread } from "chat";
import { z } from "zod";
import { ChatConversation } from "./adapters/chat/conversation";
import { fetchMessagesSince } from "./adapters/chat/history";
import { APPROVE_ACTION_ID, DENY_ACTION_ID } from "./adapters/chat/render";
import { isThreadInChannel, toMainMessage, toWorkerMessage, type IncomingChatMessage } from "./adapters/chat/translate";
import { MainInbox } from "./main/inbox";
import { MAIN_INSTRUCTIONS } from "./main/instructions";
import type { MainMessage } from "./main/message";
import { MainSession, type MainQuery } from "./main/session";
import { FileMainState } from "./main/state-store";
import { createMainToolHandlers } from "./main/tools";
import { createAgentRunner, type ApprovalRequest } from "./worker/agent";
import { ApprovalBook, type ApprovalOutcome } from "./worker/approval";
import { loadWorkerConfig } from "./worker/config";
import { WorkerRouter } from "./worker/router";
import { FileSessionStore } from "./worker/session-store";
import { WorkQueue } from "./worker/work-queue";
import { WorkspacePreparer } from "./worker/workspace";

// 承認待ちの手代は同時実行の枠を使い続けるので、主人が離れている間に枠が埋まりきらない長さにする
const APPROVAL_TIMEOUT_MS = 60 * 60 * 1000;
const MAIN_RESTART_DELAY_MS = 5_000;

const config = loadWorkerConfig(process.env);
const sessions = await FileSessionStore.open(config.sessionStorePath);
const mainState = await FileMainState.open(config.main.statePath);
await mkdir(config.main.cwd, { recursive: true });
const approvals = new ApprovalBook(new Set([config.ownerId]));
const trustedAuthorIds = new Set([config.ownerId]);

const slack = createSlackAdapter({ mode: "socket", botToken: config.slack.botToken, appToken: config.slack.appToken });
const bot = new Chat({
  userName: "banto",
  adapters: { slack },
  // Chat SDK の購読（subscribe）は使わず、始めるか続けるかは banto の状態ファイルで決めるので、
  // メモリの状態が再起動で消えても失うのは重複排除の記録だけ
  state: createMemoryState(),
  logger: "warn",
});
const conversation = new ChatConversation((threadId) => bot.thread(threadId), config.ownerId);

async function askOwner(where: ChatConversation, threadId: string, request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalOutcome> {
  const card = await where.postApprovalRequest(threadId, request);
  const outcome = await approvals.wait(request.id, { timeoutMs: APPROVAL_TIMEOUT_MS, signal });
  await card.settle(outcome);
  return outcome;
}

const router = new WorkerRouter({
  trustedAuthorIds,
  allowedOrgs: config.allowedOrgs,
  sessions,
  newSessionId: () => crypto.randomUUID(),
  workspaces: new WorkspacePreparer({ reposRoot: config.reposRoot, worktreesRoot: config.worktreesRoot }),
  runWorker: createAgentRunner({ env: process.env, query, claudeExecutable: config.claudeExecutable }),
  conversation,
  queue: new WorkQueue(config.maxConcurrency),
  approvals,
  approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
});

const mainChannelId = `slack:${config.slack.mainChannelId}`;
// 番頭の承認カードをチャンネルに出す理由: 主人は #main をチャンネルのまま読むので、スレッドの中のカードは見落とされるため
const mainChannelConversation = new ChatConversation(() => bot.channel(mainChannelId), config.ownerId);
const mainTools = createMainToolHandlers({
  conversation: {
    post: async (text) => void (await bot.channel(mainChannelId).post({ markdown: text })),
    reply: async (threadId, text) => void (await bot.thread(threadId).post({ markdown: text })),
  },
  isMainThread: (threadId) => isThreadInChannel(threadId, mainChannelId),
});
const bantoTools = createSdkMcpServer({
  name: "banto",
  tools: [
    tool("reply", "#main のスレッドに返信する。主人がスレッドの中で話しているときだけ使う", { thread_id: z.string(), text: z.string() }, mainTools.reply),
    tool("post", "#main のトップレベルに投稿する。主人のトップレベルの投稿への返事と、自分から話を切り出すときに使う", { text: z.string() }, mainTools.post),
  ],
});
const mainSession = new MainSession({
  // SDK の型は banto が使わない項目まで持つため、使う部分だけを MainQuery として渡す
  query: query as unknown as MainQuery,
  env: process.env,
  cwd: config.main.cwd,
  state: { sessionId: mainState.sessionId, saveSessionId: (sessionId) => mainState.saveSessionId(sessionId) },
  newSessionId: () => crypto.randomUUID(),
  mcpServers: { banto: bantoTools },
  allowedTools: ["mcp__banto__reply", "mcp__banto__post"],
  appendSystemPrompt: MAIN_INSTRUCTIONS,
  askApproval: (request, signal) => askOwner(mainChannelConversation, mainChannelId, request, signal),
  claudeExecutable: config.claudeExecutable,
});
const inbox = new MainInbox({ trustedAuthorIds, session: mainSession, state: mainState });

function incoming(channelId: string, threadId: string, message: Message): IncomingChatMessage {
  return {
    channelId,
    threadId,
    messageId: message.id,
    authorId: message.author.userId,
    authorIsBot: message.author.isBot,
    authorIsMe: message.author.isMe,
    text: message.text,
  };
}

async function catchUpMain(): Promise<void> {
  const cursor = mainState.cursor;
  // 初めて動くときに取り戻さない理由: 番頭が生まれる前の投稿は、番頭に宛てたものではないため
  if (cursor === undefined) return;
  const missed = await fetchMessagesSince(slack, mainChannelId, cursor);
  const messages = missed
    .map((message) => toMainMessage(incoming(mainChannelId, message.threadId, message), mainChannelId))
    .filter((message): message is MainMessage => message !== undefined);
  await inbox.receive(messages);
}

let caughtUp: Promise<void> = Promise.resolve();

const workerChannelId = `slack:${config.slack.channelId}`;

function onMessage(thread: Thread, message: Message): void {
  const chatMessage = incoming(thread.channelId, thread.id, message);
  const mainMessage = toMainMessage(chatMessage, mainChannelId);
  if (mainMessage !== undefined) {
    // 取り戻しのあとに渡す理由: 止まっていた間の投稿より先に新しい投稿が届くと、番頭が順番を取り違え、読んだ位置も巻き戻るため
    caughtUp.then(() => inbox.receive([mainMessage])).catch((error: unknown) => console.error("main inbox failed", { error }));
    return;
  }
  const workerMessage = toWorkerMessage(chatMessage, workerChannelId);
  if (workerMessage === undefined) return;
  // 待たずに戻る理由: 手代は数分かかることがあり、その間ハンドラを塞ぐと同じスレッドの返信が後回しや取りこぼしになるため。
  // 同じスレッドの直列化は WorkQueue が持つ。
  router.handle(workerMessage).catch((error: unknown) => console.error("worker failed", { threadId: workerMessage.threadId, error }));
}

async function keepMainRunning(): Promise<void> {
  while (true) {
    const outcome = await mainSession.run();
    if (outcome.kind === "stopped") return;
    console.error("main session ended", outcome);
    if (outcome.kind === "refused") return;
    await new Promise((resolve) => setTimeout(resolve, MAIN_RESTART_DELAY_MS));
  }
}

bot.onNewMessage(onMessage);
bot.onNewMention(onMessage);
bot.onAction([APPROVE_ACTION_ID, DENY_ACTION_ID], async (event) => {
  if (event.value === undefined) return;
  const result = approvals.decide(event.value, event.user.userId, event.actionId === APPROVE_ACTION_ID ? "allow" : "deny");
  if (result !== "accepted") console.warn("approval action ignored", { result, userId: event.user.userId });
});

await bot.initialize();
caughtUp = catchUpMain().catch((error: unknown) => console.error("main catch-up failed", { error }));
void keepMainRunning();
console.log("banto started");
