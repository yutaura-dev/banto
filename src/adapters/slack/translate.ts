import type { WorkerMessage } from "../../worker/message";

export type SlackMessageEvent = {
  channel?: unknown;
  user?: unknown;
  text?: unknown;
  ts?: unknown;
  thread_ts?: unknown;
  subtype?: unknown;
  bot_id?: unknown;
};

const THREAD_ID_SEPARATOR = ":";

export function toWorkerMessage(event: SlackMessageEvent, workerChannelId: string): WorkerMessage | undefined {
  if (event.channel !== workerChannelId) return undefined;
  // subtype 付き（編集・削除・参加など）と bot の投稿を落とす理由: 手代自身の返信や
  // 投稿の編集に反応して、同じスレッドで手代が動き続けるループを防ぐため。
  if (event.subtype !== undefined || event.bot_id !== undefined) return undefined;
  if (typeof event.user !== "string" || typeof event.text !== "string" || typeof event.ts !== "string") return undefined;
  const threadTs = typeof event.thread_ts === "string" ? event.thread_ts : event.ts;
  return {
    threadId: `${workerChannelId}${THREAD_ID_SEPARATOR}${threadTs}`,
    authorId: event.user,
    text: event.text,
    startsThread: threadTs === event.ts,
  };
}

export function parseThreadId(threadId: string): { channel: string; threadTs: string } {
  const index = threadId.indexOf(THREAD_ID_SEPARATOR);
  if (index <= 0 || index === threadId.length - 1) throw new Error(`not a slack thread id: ${threadId}`);
  return { channel: threadId.slice(0, index), threadTs: threadId.slice(index + 1) };
}
