import { describe, expect, it } from "bun:test";
import { createMainToolHandlers, LayoutRejectedError, type MainConversation } from "../../src/main/tools";

const NO_LAYOUT: Pick<MainConversation, "postLayout" | "replyLayout"> = { postLayout: async () => {}, replyLayout: async () => {} };

function setup() {
  const posts: { threadId?: string; text: string }[] = [];
  const handlers = createMainToolHandlers({
    conversation: {
      post: async (text) => void posts.push({ text }),
      reply: async (threadId, text) => void posts.push({ threadId, text }),
      ...NO_LAYOUT,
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

  it("チーフの場以外のスレッドには返信せず、エラーとしてチーフに返す", async () => {
    const { handlers, posts } = setup();

    const result = await handlers.reply({ thread_id: "worker:1", text: "割り込み" });

    expect(posts).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("投稿に失敗したら、エラーとしてチーフに返す", async () => {
    const handlers = createMainToolHandlers({
      conversation: {
        post: async () => {
          throw new Error("rate limited");
        },
        reply: async () => {},
        ...NO_LAYOUT,
      },
      isMainThread: () => true,
    });

    const result = await handlers.post({ text: "x" });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("rate limited");
  });
});

function setupWithLayout(options: { rejectLayout?: string; failLayout?: string } = {}) {
  const posts: { threadId?: string; text: string; layout?: unknown[] }[] = [];
  const rejected: string[] = [];
  const sendLayout = async (threadId: string | undefined, text: string, layout: unknown[]) => {
    if (options.rejectLayout !== undefined) throw new LayoutRejectedError(options.rejectLayout);
    if (options.failLayout !== undefined) throw new Error(options.failLayout);
    posts.push({ ...(threadId === undefined ? {} : { threadId }), text, layout });
  };
  const handlers = createMainToolHandlers({
    conversation: {
      post: async (text) => void posts.push({ text }),
      reply: async (threadId, text) => void posts.push({ threadId, text }),
      postLayout: (text, layout) => sendLayout(undefined, text, layout),
      replyLayout: (threadId, text, layout) => sendLayout(threadId, text, layout),
    },
    isMainThread: (threadId) => threadId.startsWith("main:"),
    onLayoutRejected: (reason) => void rejected.push(reason),
  });
  return { handlers, posts, rejected };
}

const TABLE = [{ type: "section", fields: [{ type: "mrkdwn", text: "*状態*\n動いている" }] }];

describe("createMainToolHandlers の blocks", () => {
  it("post に blocks があれば、text を添えてレイアウトつきで投稿する", async () => {
    const { handlers, posts } = setupWithLayout();

    const result = await handlers.post({ text: "状態の一覧", blocks: TABLE });

    expect(posts).toEqual([{ text: "状態の一覧", layout: TABLE }]);
    expect(result.isError).toBeUndefined();
  });

  it("reply に blocks があれば、指定したスレッドにレイアウトつきで返信する", async () => {
    const { handlers, posts } = setupWithLayout();

    await handlers.reply({ thread_id: "main:1", text: "比較", blocks: TABLE });

    expect(posts).toEqual([{ threadId: "main:1", text: "比較", layout: TABLE }]);
  });

  it("レイアウトが断られたら、理由を記録し、text だけで投稿し直して、そのことをチーフに返す", async () => {
    const { handlers, posts, rejected } = setupWithLayout({ rejectLayout: "invalid_blocks: unsupported type" });

    const result = await handlers.post({ text: "状態の一覧", blocks: TABLE });

    expect(posts).toEqual([{ text: "状態の一覧" }]);
    expect(rejected).toEqual(["invalid_blocks: unsupported type"]);
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result.content)).toContain("blocks が断られたので文で送りました");
    expect(JSON.stringify(result.content)).toContain("invalid_blocks: unsupported type");
  });

  it("reply のレイアウトが断られたら、同じスレッドに text だけで返信し直す", async () => {
    const { handlers, posts } = setupWithLayout({ rejectLayout: "invalid_blocks" });

    await handlers.reply({ thread_id: "main:1", text: "比較", blocks: TABLE });

    expect(posts).toEqual([{ threadId: "main:1", text: "比較" }]);
  });

  it("レイアウトと関係のない失敗では投稿し直さず、エラーとしてチーフに返す", async () => {
    const { handlers, posts } = setupWithLayout({ failLayout: "ratelimited" });

    const result = await handlers.post({ text: "状態の一覧", blocks: TABLE });

    expect(posts).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("ratelimited");
  });

  it("チーフの場以外のスレッドには、blocks があっても返信しない", async () => {
    const { handlers, posts } = setupWithLayout();

    const result = await handlers.reply({ thread_id: "worker:1", text: "割り込み", blocks: TABLE });

    expect(posts).toEqual([]);
    expect(result.isError).toBe(true);
  });
});
