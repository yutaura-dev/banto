import type { Message } from "chat";

/** Chat SDK の Slack adapter のうち、止まっていた間の投稿を取り戻すのに使う部分。 */
export type ChannelHistory = {
  fetchChannelMessages(channelId: string, options: { direction: "forward"; cursor?: string; limit: number }): Promise<{ messages: Message[]; nextCursor?: string }>;
  listThreads(channelId: string, options: { limit: number }): Promise<{ threads: { id: string; lastReplyAt?: Date }[] }>;
  fetchMessages(threadId: string, options: { direction: "forward"; cursor?: string; limit: number }): Promise<{ messages: Message[]; nextCursor?: string }>;
};

const PAGE_SIZE = 100;
const RECENT_THREADS = 50;

/** cursor より後の、チャンネルのトップレベルの投稿と、最近動いたスレッドの返信を古い順に返す。 */
export async function fetchMessagesSince(history: ChannelHistory, channelId: string, cursor: string): Promise<Message[]> {
  const topLevel = await collect((next) => history.fetchChannelMessages(channelId, { direction: "forward", cursor: next ?? cursor, limit: PAGE_SIZE }));
  const cursorTime = toMillis(cursor);
  const { threads } = await history.listThreads(channelId, { limit: RECENT_THREADS });
  const active = threads.filter((thread) => thread.lastReplyAt !== undefined && thread.lastReplyAt.getTime() > cursorTime);
  const replies = await Promise.all(
    active.map((thread) => collect((next) => history.fetchMessages(thread.id, { direction: "forward", cursor: next, limit: PAGE_SIZE }))),
  );
  return newerInOrder([topLevel, ...replies], cursor);
}

async function collect(fetchPage: (cursor: string | undefined) => Promise<{ messages: Message[]; nextCursor?: string }>): Promise<Message[]> {
  const messages: Message[] = [];
  let cursor: string | undefined;
  do {
    const page = await fetchPage(cursor);
    messages.push(...page.messages);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return messages;
}

export function newerInOrder<T extends { messageId: string } | { id: string }>(lists: readonly (readonly T[])[], cursor: string): T[] {
  const byId = new Map<string, T>();
  for (const message of lists.flat()) {
    const id = idOf(message);
    if (compareTimestamps(id, cursor) > 0) byId.set(id, message);
  }
  return [...byId.values()].sort((a, b) => compareTimestamps(idOf(a), idOf(b)));
}

function idOf(message: { messageId: string } | { id: string }): string {
  return "messageId" in message ? message.messageId : message.id;
}

// 浮動小数で比べない理由: Slack の ts はマイクロ秒まで持ち、double では同じ秒の中の前後が崩れることがあるため
function compareTimestamps(a: string, b: string): number {
  const [aSeconds = "0", aFraction = ""] = a.split(".");
  const [bSeconds = "0", bFraction = ""] = b.split(".");
  const seconds = BigInt(aSeconds) - BigInt(bSeconds);
  if (seconds !== 0n) return seconds > 0n ? 1 : -1;
  return aFraction.padEnd(6, "0").localeCompare(bFraction.padEnd(6, "0"));
}

function toMillis(timestamp: string): number {
  return Number(timestamp.split(".")[0]) * 1000;
}
