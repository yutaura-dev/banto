import type { StreamChunk } from "chat";
import type { StreamReply } from "../chat/conversation";

export type NativeStreamOptions = { recipientUserId: string; recipientTeamId: string; taskDisplayMode: "timeline" };

/** Chat SDK の Slack adapter のうち、ネイティブの流し方（chat.startStream など）を使う部分。 */
export type NativeStreamer = {
  stream(threadId: string, chunks: AsyncIterable<StreamChunk>, options: NativeStreamOptions): Promise<unknown>;
};

export type Recipient = { userId: string; teamId: string | undefined };

/**
 * 返信を Slack のネイティブの流し方で流す。
 * Thread.post を使わない理由: Chat SDK は受け取ったメッセージから宛先（recipient）を拾ってネイティブの流し方を選ぶが、
 * banto は受け取ったメッセージを持たないスレッドにも流すので宛先が無く、投稿と編集の流し方に落ちて、タスクのカードが捨てられるため。
 * チャンネルでは宛先のユーザーとワークスペースの両方が要る。
 */
export function nativeStreamReply(adapter: NativeStreamer, recipient: () => Recipient, fallback: StreamReply): StreamReply {
  return async (threadId, chunks) => {
    const { userId, teamId } = recipient();
    if (teamId === undefined) return fallback(threadId, chunks);
    const sent = await adapter.stream(threadId, chunks, { recipientUserId: userId, recipientTeamId: teamId, taskDisplayMode: "timeline" });
    // null はネイティブの流し方が使えないという返事で、このときはまだ chunks を読んでいない
    if (sent === null) return fallback(threadId, chunks);
    return sent;
  };
}
