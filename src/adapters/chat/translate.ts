import type { MainMessage } from "../../main/message";
import type { WorkerMessage } from "../../worker/message";

/** Chat SDK の Message と Thread から、banto が使う値だけを抜き出したもの。 */
export type IncomingChatMessage = {
  channelId: string;
  threadId: string;
  messageId: string;
  authorId: string;
  authorIsBot: boolean | "unknown";
  authorIsMe: boolean;
  text: string;
};

export function toWorkerMessage(message: IncomingChatMessage, workerChannelId: string): WorkerMessage | undefined {
  if (message.channelId !== workerChannelId) return undefined;
  // bot と自分の投稿を落とす理由: 手代自身の返信に反応して、同じスレッドで動き続けるループを防ぐため。
  if (message.authorIsBot === true || message.authorIsMe) return undefined;
  return {
    threadId: message.threadId,
    authorId: message.authorId,
    text: message.text,
    startsThread: message.threadId.endsWith(`:${message.messageId}`),
  };
}

export function toMainMessage(message: IncomingChatMessage, mainChannelId: string): MainMessage | undefined {
  if (message.channelId !== mainChannelId) return undefined;
  // 自分の投稿を落とす理由: 番頭が自分の返事を新しい投稿として受け取り、答え続けるループを防ぐため。
  if (message.authorIsBot === true || message.authorIsMe) return undefined;
  return {
    threadId: message.threadId,
    messageId: message.messageId,
    authorId: message.authorId,
    text: message.text,
    startsThread: message.threadId.endsWith(`:${message.messageId}`),
  };
}

export function isThreadInChannel(threadId: string, channelId: string): boolean {
  return threadId.startsWith(`${channelId}:`);
}
