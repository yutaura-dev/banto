import { describe, expect, it } from "bun:test";
import { ChatConversation, type ChatThread } from "../../../src/adapters/chat/conversation";

function fakeThreads() {
  const posted: { threadId: string; content: unknown; streamed?: unknown[] }[] = [];
  const thread = (threadId: string): ChatThread => ({
    post: async (content) => {
      const record: (typeof posted)[number] = { threadId, content };
      posted.push(record);
      if (typeof content === "object" && content !== null && Symbol.asyncIterator in content) {
        record.streamed = [];
        for await (const chunk of content as AsyncIterable<unknown>) record.streamed.push(chunk);
      }
      return { id: `${posted.length}.000` };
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

  it("承認のカードを同じスレッドに出し、立ち上がり直したあとも書き換えられるよう、出した場所を返す", async () => {
    const { thread, posted } = fakeThreads();
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT });

    const { card } = await conversation.postApprovalRequest("slack:C:1", { id: "a-1", toolName: "Write", input: { file_path: "a.txt" } });

    expect(posted[0]?.threadId).toBe("slack:C:1");
    expect(JSON.stringify(posted[0]?.content)).toContain("a-1");
    expect(card).toEqual({ threadId: "slack:C:1", messageId: "1.000" });
  });

  it("投稿がスレッドを返したときは、そのスレッドをカードの場所にする", async () => {
    const conversation = new ChatConversation(
      () => ({ post: async () => ({ id: "9.000", threadId: "slack:C:9.000" }) }),
      "U-owner",
      { pacing: NO_WAIT },
    );

    const { card } = await conversation.postApprovalRequest("slack:C", { id: "a-1", toolName: "Write", input: {} });

    expect(card).toEqual({ threadId: "slack:C:9.000", messageId: "9.000" });
  });

  it("決着したら、出した場所の ID でカードを結果を書き込んだものに置き換える", async () => {
    const { thread } = fakeThreads();
    const edits: { threadId: string; messageId: string; content: unknown }[] = [];
    const conversation = new ChatConversation(thread, "U-owner", {
      pacing: NO_WAIT,
      editMessage: async (threadId, messageId, content) => void edits.push({ threadId, messageId, content }),
    });

    await conversation.settleApprovalRequest({ threadId: "slack:C:1", messageId: "1.000" }, { id: "a-1", toolName: "Write", input: {} }, { kind: "allow", by: "U-owner" });

    expect(edits.map(({ threadId, messageId }) => ({ threadId, messageId }))).toEqual([{ threadId: "slack:C:1", messageId: "1.000" }]);
    expect(JSON.stringify(edits[0]?.content)).toContain("許可しました");
    expect(JSON.stringify(edits[0]?.content)).not.toContain("a-1");
  });

  it("書き換えの口を渡していなければ、カードの書き換えは失敗する", async () => {
    const { thread } = fakeThreads();
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT });

    await expect(conversation.settleApprovalRequest({ threadId: "slack:C:1", messageId: "1.000" }, { id: "a-1", toolName: "Write", input: {} }, { kind: "expired" })).rejects.toThrow();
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

    const { url } = await conversation.postApprovalRequest("slack:C:1", { id: "a-1", toolName: "Write", input: {} });

    expect(asked).toEqual([{ threadId: "slack:C:1", messageId: "1.000" }]);
    expect(url).toBe("https://example.invalid/1.000");
  });

  it("リンクを作れなくても、カードは出したものとして返す", async () => {
    const { thread } = fakeThreads();
    const conversation = new ChatConversation(thread, "U-owner", {
      pacing: NO_WAIT,
      messageUrl: async () => {
        throw new Error("permalink failed");
      },
    });

    const posted = await conversation.postApprovalRequest("slack:C:1", { id: "a-1", toolName: "Write", input: {} });

    expect(posted).toEqual({ card: { threadId: "slack:C:1", messageId: "1.000" }, url: undefined });
  });

  it("リンクの作り方を渡さなければ、承認のカードのリンクは無い", async () => {
    const { thread } = fakeThreads();
    const conversation = new ChatConversation(thread, "U-owner", { pacing: NO_WAIT });

    const { url } = await conversation.postApprovalRequest("slack:C:1", { id: "a-1", toolName: "Write", input: {} });

    expect(url).toBeUndefined();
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
});
