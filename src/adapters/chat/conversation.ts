import type { StreamChunk } from "chat";
import type { ApprovalRequest } from "../../worker/agent";
import type { ApprovalCard, Conversation, ReplyStream } from "../../worker/router";
import { approvalCard, settledApprovalCard, toStreamChunk } from "./render";

/** Chat SDK の Thread のうち、banto が使う部分。 */
export type ChatThread = {
  post(content: AsyncIterable<StreamChunk> | ReturnType<typeof approvalCard>): Promise<{ edit(next: ReturnType<typeof approvalCard>): Promise<unknown> }>;
};

export class ChatConversation implements Conversation {
  constructor(
    private readonly thread: (threadId: string) => ChatThread,
    private readonly ownerId: string,
  ) {}

  openReply(threadId: string): ReplyStream {
    const chunks = new ChunkChannel();
    const posting = this.thread(threadId).post(chunks);
    return {
      push: (event) => chunks.push(toStreamChunk(event)),
      finish: async () => {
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

class ChunkChannel implements AsyncIterable<StreamChunk> {
  private readonly buffered: StreamChunk[] = [];
  private wake: (() => void) | undefined;
  private closed = false;

  push(chunk: StreamChunk): void {
    this.buffered.push(chunk);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
    while (true) {
      const next = this.buffered.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((resolve) => (this.wake = resolve));
      this.wake = undefined;
    }
  }
}
