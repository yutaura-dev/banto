import type { MessageUrl } from "../chat/conversation";

/** Slack の adapter のうち、メッセージのパーマリンクを得るのに使う部分。 */
export type PermalinkSource = {
  client: { chat: { getPermalink(args: { channel: string; message_ts: string }): Promise<{ permalink?: string }> } };
  decodeThreadId(threadId: string): { channel: string };
};

/**
 * スレッドの中のメッセージのパーマリンクを chat.getPermalink で得る。
 * URL を自分で組み立てない理由: ワークスペースのドメイン（Enterprise Grid や独自のドメインを含む）は設定に無く、
 * 決め打ちすると別のワークスペースで壊れるため。1 回の API 呼び出しで、スレッドの中の返信を開く形（thread_ts と cid 付き）が得られる。
 * 得られなかったときは undefined を返す。リンクは主人の手間を省くためのもので、無くても承認の流れは止めない
 */
export function slackMessageUrl(
  slack: PermalinkSource,
  onError: (error: unknown, threadId: string) => void = (error, threadId) => console.warn("could not get a message permalink", { threadId, error }),
): MessageUrl {
  return async (threadId, messageId) => {
    try {
      const { channel } = slack.decodeThreadId(threadId);
      const { permalink } = await slack.client.chat.getPermalink({ channel, message_ts: messageId });
      return permalink;
    } catch (error) {
      onError(error, threadId);
      return undefined;
    }
  };
}
