import { describe, expect, it } from "bun:test";
import { ChatConversation, type ChatThread } from "../../../src/adapters/chat/conversation";

function fakeThreads() {
  const posted: { threadId: string; content: unknown; streamed?: unknown[]; edits: unknown[] }[] = [];
  const thread = (threadId: string): ChatThread => ({
    post: async (content) => {
      const record: (typeof posted)[number] = { threadId, content, edits: [] };
      posted.push(record);
      if (typeof content === "object" && content !== null && Symbol.asyncIterator in content) {
        record.streamed = [];
        for await (const chunk of content as AsyncIterable<unknown>) record.streamed.push(chunk);
      }
      return { edit: async (next) => void record.edits.push(next) };
    },
  });
  return { thread, posted };
}

const NO_WAIT = { minIntervalMs: 0, now: () => 0, sleep: async () => {} };

describe("ChatConversation", () => {
  it("返信には、文章と、ツールの進み具合をまとめたカードが入り、閉じるとカードが完了の形になる", async () => {
    const { thread, posted } = fakeThreads();
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT });

    const reply = conversation.openReply("slack:C:1");
    reply.push({ kind: "text", text: "読みます" });
    reply.push({ kind: "tool-started", id: "t-1", name: "Read", summary: "{}" });
    await reply.finish();

    expect(posted[0]?.threadId).toBe("slack:C:1");
    expect(posted[0]?.streamed).toEqual([
      { type: "markdown_text", text: "読みます\n\n" },
      { type: "task_update", id: "progress-1", title: "道具を 1 回使いました", details: "▸ Read {}\n", status: "complete" },
    ]);
  });

  it("流し先を渡したときは、スレッドへの投稿ではなくその流し先で返信を流す", async () => {
    const { thread, posted } = fakeThreads();
    const streamed: { threadId: string; chunks: unknown[] }[] = [];
    const conversation = new ChatConversation(thread, "U-owner", {
      pacing: NO_WAIT,
      streamReply: async (threadId, chunks) => {
        const record = { threadId, chunks: [] as unknown[] };
        streamed.push(record);
        for await (const chunk of chunks) record.chunks.push(chunk);
      },
    });

    const reply = conversation.openReply("slack:C:1");
    reply.push({ kind: "text", text: "はい" });
    await reply.finish();

    expect(posted).toEqual([]);
    expect(streamed).toEqual([{ threadId: "slack:C:1", chunks: [{ type: "markdown_text", text: "はい\n\n" }] }]);
  });

  it("承認のカードを同じスレッドに出し、決着したら結果を書き込んだカードに置き換える", async () => {
    const { thread, posted } = fakeThreads();
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT });

    const card = await conversation.postApprovalRequest("slack:C:1", { id: "a-1", toolName: "Write", input: { file_path: "a.txt" } });
    await card.settle({ kind: "allow", by: "U-owner" });

    expect(posted[0]?.threadId).toBe("slack:C:1");
    expect(JSON.stringify(posted[0]?.content)).toContain("a-1");
    expect(posted[0]?.edits).toHaveLength(1);
    expect(JSON.stringify(posted[0]?.edits[0])).toContain("許可しました");
    expect(JSON.stringify(posted[0]?.edits[0])).not.toContain("a-1");
  });
});
