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

describe("ChatConversation", () => {
  it("返信には、流した途中経過が順に入り、閉じると投稿が終わる", async () => {
    const { thread, posted } = fakeThreads();
    const conversation = new ChatConversation(thread, "U-owner");

    const reply = conversation.openReply("slack:C:1");
    reply.push({ kind: "text", text: "読みます" });
    reply.push({ kind: "tool-started", id: "t-1", name: "Read", summary: "{}" });
    await reply.finish();

    expect(posted[0]?.threadId).toBe("slack:C:1");
    expect(posted[0]?.streamed).toEqual([
      { type: "markdown_text", text: "読みます\n\n" },
      { type: "task_update", id: "t-1", title: "Read", details: "{}", status: "in_progress" },
    ]);
  });

  it("承認のカードを同じスレッドに出し、決着したら結果を書き込んだカードに置き換える", async () => {
    const { thread, posted } = fakeThreads();
    const conversation = new ChatConversation(thread, "U-owner");

    const card = await conversation.postApprovalRequest("slack:C:1", { id: "a-1", toolName: "Write", input: { file_path: "a.txt" } });
    await card.settle({ kind: "allow", by: "U-owner" });

    expect(posted[0]?.threadId).toBe("slack:C:1");
    expect(JSON.stringify(posted[0]?.content)).toContain("a-1");
    expect(posted[0]?.edits).toHaveLength(1);
    expect(JSON.stringify(posted[0]?.edits[0])).toContain("許可しました");
    expect(JSON.stringify(posted[0]?.edits[0])).not.toContain("a-1");
  });
});
