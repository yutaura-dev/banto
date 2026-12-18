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
