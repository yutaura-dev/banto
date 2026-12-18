import { describe, expect, it } from "bun:test";
import { createMainToolHandlers } from "../../src/main/tools";

function setup() {
  const posts: { threadId?: string; text: string }[] = [];
  const handlers = createMainToolHandlers({
    conversation: {
      post: async (text) => void posts.push({ text }),
      reply: async (threadId, text) => void posts.push({ threadId, text }),
    },
    isMainThread: (threadId) => threadId.startsWith("main:"),
  });
  return { handlers, posts };
}

describe("createMainToolHandlers", () => {
  it("reply は、指定したスレッドに返信する", async () => {
    const { handlers, posts } = setup();

    const result = await handlers.reply({ thread_id: "main:1", text: "了解です" });

    expect(posts).toEqual([{ threadId: "main:1", text: "了解です" }]);
    expect(result.isError).toBeUndefined();
  });

  it("post は、トップレベルに投稿する", async () => {
    const { handlers, posts } = setup();

    await handlers.post({ text: "見回りの結果です" });

    expect(posts).toEqual([{ text: "見回りの結果です" }]);
  });

  it("番頭の場以外のスレッドには返信せず、エラーとして番頭に返す", async () => {
    const { handlers, posts } = setup();

    const result = await handlers.reply({ thread_id: "worker:1", text: "割り込み" });

    expect(posts).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("投稿に失敗したら、エラーとして番頭に返す", async () => {
    const handlers = createMainToolHandlers({
      conversation: {
        post: async () => {
          throw new Error("rate limited");
        },
        reply: async () => {},
      },
      isMainThread: () => true,
    });

    const result = await handlers.post({ text: "x" });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("rate limited");
  });
});
