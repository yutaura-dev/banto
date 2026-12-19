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
      return { id: `${posted.length}.000`, edit: async (next) => void record.edits.push(next) };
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

  it("承認のカードを出したら、そのカードのメッセージへのリンクを返す", async () => {
    const { thread } = fakeThreads();
    const asked: { threadId: string; messageId: string }[] = [];
    const conversation = new ChatConversation(thread, "U-owner", {
      pacing: NO_WAIT,
      messageUrl: async (threadId, messageId) => {
        asked.push({ threadId, messageId });
        return `https://example.invalid/${messageId}`;
      },
    });

    const card = await conversation.postApprovalRequest("slack:C:1", { id: "a-1", toolName: "Write", input: {} });
    const url = await card.url();

    expect(asked).toEqual([{ threadId: "slack:C:1", messageId: "1.000" }]);
    expect(url).toBe("https://example.invalid/1.000");
  });

  it("リンクの作り方を渡さなければ、承認のカードのリンクは無い", async () => {
    const { thread } = fakeThreads();
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT });

    const card = await conversation.postApprovalRequest("slack:C:1", { id: "a-1", toolName: "Write", input: {} });

    expect(await card.url()).toBeUndefined();
  });
});

function recordingStreams(fail: (index: number) => Error | undefined = () => undefined) {
  const messages: unknown[][] = [];
  const streamReply = async (_threadId: string, chunks: AsyncIterable<unknown>) => {
    const index = messages.length;
    const record: unknown[] = [];
    messages.push(record);
    const error = fail(index);
    if (error !== undefined) throw error;
    for await (const chunk of chunks) record.push(chunk);
  };
  return { messages, streamReply };
}

function markdownLength(chunks: unknown[]): number {
  return chunks
    .filter((chunk): chunk is { type: "markdown_text"; text: string } => (chunk as { type?: string }).type === "markdown_text")
    .reduce((sum, chunk) => sum + chunk.text.length, 0);
}

describe("ChatConversation の長い返信と失敗", () => {
  it("1 通の上限を超える文章は、上限に収まるように分けて、続けて別の投稿で流す", async () => {
    const { thread } = fakeThreads();
    const { messages, streamReply } = recordingStreams();
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT, streamReply, messageLimit: 100 });
    const report = Array.from({ length: 12 }, (_, i) => `報告${i}`.padEnd(20, "。")).join("\n\n");

    const reply = conversation.openReply("slack:C:1");
    reply.push({ kind: "text", text: report });
    await reply.finish();

    expect(messages.length).toBeGreaterThan(1);
    for (const chunks of messages) expect(markdownLength(chunks)).toBeLessThanOrEqual(100);
    const all = messages.flat().map((chunk) => (chunk as { text?: string }).text ?? "").join("");
    for (let i = 0; i < 12; i++) expect(all).toContain(`報告${i}`);
  });

  it("前の投稿が積んだ分と合わせて上限を超えるときは、次の投稿に移る", async () => {
    const { thread } = fakeThreads();
    const { messages, streamReply } = recordingStreams();
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT, streamReply, messageLimit: 100 });

    const reply = conversation.openReply("slack:C:1");
    reply.push({ kind: "text", text: "あ".repeat(60) });
    reply.push({ kind: "text", text: "い".repeat(60) });
    await reply.finish();

    expect(messages).toHaveLength(2);
  });

  it("流すのに失敗しても finish は失敗せず、失敗を知らせ、捕まえられない reject を残さない", async () => {
    const { thread } = fakeThreads();
    const { streamReply } = recordingStreams(() => Object.assign(new Error("An API error occurred: msg_too_long"), { code: "slack_webapi_platform_error" }));
    const errors: unknown[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT, streamReply, onError: (error) => void errors.push(error) });

      const reply = conversation.openReply("slack:C:1");
      reply.push({ kind: "text", text: "とても長い報告" });
      // finish を呼ぶ前に失敗が起きる順にする。本番ではこの間に reject が受け手なしで残り、プロセスが落ちた
      await new Promise((resolve) => setTimeout(resolve, 10));
      await reply.finish();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    expect(errors).toHaveLength(1);
    expect(unhandled).toEqual([]);
  });

  it("流すのに失敗したあとに届いた文章は、新しい投稿で流す", async () => {
    const { thread } = fakeThreads();
    const { messages, streamReply } = recordingStreams((index) => (index === 0 ? new Error("msg_too_long") : undefined));
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT, streamReply, onError: () => {} });

    const reply = conversation.openReply("slack:C:1");
    reply.push({ kind: "text", text: "失敗する文" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    reply.push({ kind: "text", text: "あとの文" });
    await reply.finish();

    expect(messages[1]).toEqual([{ type: "markdown_text", text: "あとの文\n\n" }]);
  });

  it("承認のカードの書き換えに失敗しても、決着そのものは失敗させず、失敗を知らせる", async () => {
    const errors: unknown[] = [];
    const thread = (): ChatThread => ({
      post: async () => ({
        id: "1.000",
        edit: async () => {
          throw new Error("msg_too_long");
        },
      }),
    });
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT, onError: (error) => void errors.push(error) });

    const card = await conversation.postApprovalRequest("slack:C:1", { id: "a-1", toolName: "Write", input: {} });
    await card.settle({ kind: "allow", by: "U-owner" });

    expect(errors).toHaveLength(1);
  });
});
