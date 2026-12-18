import type { StreamChunk } from "chat";
import type { ApprovalRequest } from "../../worker/agent";
import type { ApprovalCard, Conversation, ReplyStream } from "../../worker/router";
import { ChunkChannel, realPacing, type Pacing } from "./chunk-channel";
import { ProgressCard } from "./progress-card";
import { approvalCard, settledApprovalCard } from "./render";

/** Chat SDK の Thread のうち、banto が使う部分。 */
export type ChatThread = {
  post(content: AsyncIterable<StreamChunk> | ReturnType<typeof approvalCard>): Promise<{ edit(next: ReturnType<typeof approvalCard>): Promise<unknown> }>;
};

/** 返信をスレッドに流す口。会話の場の固有の設定（誰に向けて流すかなど）は、渡す側が持つ。 */
export type StreamReply = (threadId: string, chunks: AsyncIterable<StreamChunk>) => Promise<unknown>;

export type ChatConversationOptions = {
  streamReply?: StreamReply;
  pacing?: Pacing;
};

// カードの更新のあいだにあける時間。手代が 3 人同時に動いても、chat.appendStream の Tier 4（毎分 100 回ほど）に収まる長さ
const CARD_UPDATE_INTERVAL_MS = 2_000;

export class ChatConversation implements Conversation {
  private readonly streamReply: StreamReply;
  private readonly pacing: Pacing;

  constructor(
    private readonly thread: (threadId: string) => ChatThread,
    private readonly ownerId: string,
    options: ChatConversationOptions = {},
  ) {
    this.streamReply = options.streamReply ?? ((threadId, chunks) => this.thread(threadId).post(chunks));
    this.pacing = options.pacing ?? realPacing(CARD_UPDATE_INTERVAL_MS);
  }

  openReply(threadId: string): ReplyStream {
    const chunks = new ChunkChannel(this.pacing);
    const card = new ProgressCard();
    const posting = this.streamReply(threadId, chunks);
    return {
      push: (event) => {
        for (const chunk of card.push(event)) chunks.push(chunk);
      },
      finish: async () => {
        for (const chunk of card.finish()) chunks.push(chunk);
        chunks.close();
        await posting;
      },
    };
  }

  async postApprovalRequest(threadId: string, request: ApprovalRequest): Promise<ApprovalCard> {
    const sent = await this.thread(threadId).post(approvalCard(request, this.ownerId));
    return { settle: async (outcome) => void (await sent.edit(settledApprovalCard(request, outcome))) };
  }
}
