import { describe, expect, it } from "bun:test";
import { createDelegateHandler } from "../../src/main/delegate";
import type { RepoTarget } from "../../src/worker/target";
import type { DelegateResult } from "../../src/worker/router";

const THREAD = "slack:C-worker:1700000000.000100";

function setup(result: DelegateResult = { ok: true, done: Promise.resolve() }) {
  const posted: string[] = [];
  const notes: { threadId: string; text: string }[] = [];
  const delegated: { threadId: string; target: RepoTarget; prompt: string }[] = [];
  const tracked: string[] = [];
  const handler = createDelegateHandler({
    postRequest: async (text) => {
      posted.push(text);
      return THREAD;
    },
    noteInThread: async (threadId, text) => void notes.push({ threadId, text }),
    delegate: (threadId, target, prompt) => {
      delegated.push({ threadId, target, prompt });
      return result;
    },
    track: (threadId) => void tracked.push(threadId),
  });
  return { handler, posted, notes, delegated, tracked };
}

describe("createDelegateHandler", () => {
  it("#worker に依頼を投稿し、そのスレッドで担当を始める", async () => {
    const { handler, posted, delegated } = setup();

    const result = await handler({ repo: "yutaura-dev/banto", prompt: "README を直して" });

    expect(posted).toEqual(["[yutaura-dev/banto] README を直して"]);
    expect(delegated).toEqual([{ threadId: THREAD, target: { org: "yutaura-dev", repo: "banto" }, prompt: "README を直して" }]);
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result.content)).toContain(THREAD);
  });

  it("base のブランチを指定できる", async () => {
    const { handler, delegated } = setup();

    await handler({ repo: "yutaura-dev/banto@develop", prompt: "直して" });

    expect(delegated[0]?.target).toEqual({ org: "yutaura-dev", repo: "banto", base: "develop" });
  });

  it("始めた担当のスレッドを、報告をチーフに戻す対象として覚える", async () => {
    const { handler, tracked } = setup();

    await handler({ repo: "yutaura-dev/banto", prompt: "直して" });

    expect(tracked).toEqual([THREAD]);
  });

  it("リポジトリの指定が不正なら、投稿も担当も始めずにエラーとして返す", async () => {
    const { handler, posted, delegated } = setup();

    const result = await handler({ repo: "../etc", prompt: "直して" });

    expect(posted).toEqual([]);
    expect(delegated).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("依頼文が空なら、投稿も担当も始めずにエラーとして返す", async () => {
    const { handler, posted } = setup();

    const result = await handler({ repo: "yutaura-dev/banto", prompt: "  " });

    expect(posted).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("#worker に投稿できなかったら、担当を始めずにエラーとして返す", async () => {
    const delegated: string[] = [];
    const handler = createDelegateHandler({
      postRequest: async () => {
        throw new Error("rate limited");
      },
      noteInThread: async () => {},
      delegate: (threadId) => {
        delegated.push(threadId);
        return { ok: true, done: Promise.resolve() };
      },
      track: () => {},
    });

    const result = await handler({ repo: "yutaura-dev/banto", prompt: "直して" });

    expect(delegated).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("rate limited");
  });

  it("担当を始められなかったら、その理由を依頼のスレッドに残し、エラーとして返す", async () => {
    const { handler, notes, tracked } = setup({ ok: false, error: "`other` は許可リストにありません" });

    const result = await handler({ repo: "other/repo", prompt: "直して" });

    expect(notes).toEqual([{ threadId: THREAD, text: "担当を始められませんでした: `other` は許可リストにありません" }]);
    expect(tracked).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("許可リスト");
  });
});
