import type { Conversation } from "../../worker/router";
import { splitMarkdown } from "./split";
import { parseThreadId } from "./translate";

export type PostMessage = (args: { channel: string; thread_ts: string; markdown_text: string }) => Promise<unknown>;

// chat.postMessage の markdown_text は 12,000 文字が上限
const MARKDOWN_TEXT_LIMIT = 12_000;

export class SlackConversation implements Conversation {
  constructor(
    private readonly postMessage: PostMessage,
    private readonly limit = MARKDOWN_TEXT_LIMIT,
  ) {}

  async reply(threadId: string, text: string): Promise<void> {
    const { channel, threadTs } = parseThreadId(threadId);
    for (const chunk of splitMarkdown(text, this.limit)) {
      await this.postMessage({ channel, thread_ts: threadTs, markdown_text: chunk });
    }
  }
}
