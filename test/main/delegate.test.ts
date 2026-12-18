import { describe, expect, it } from "bun:test";
import { createDelegateHandler } from "../../src/main/delegate";
import type { RepoTarget } from "../../src/worker/target";
import type { DelegateResult } from "../../src/worker/router";
import type { ApprovalOutcome } from "../../src/worker/approval";
import type { InputOrigin } from "../../src/main/session";

const THREAD = "slack:C-worker:1700000000.000100";

type SetupOptions = { result?: DelegateResult; origin?: InputOrigin | undefined; ownerSays?: ApprovalOutcome };

function setup(options: SetupOptions = {}) {
  const { result = { ok: true, done: Promise.resolve() }, ownerSays = { kind: "allow", by: "owner-1" } } = options;
  const origin = "origin" in options ? options.origin : "owner";
  const asked: { repo: string; prompt: string }[] = [];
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
    currentOrigin: () => origin,
    askOwner: async (request) => {
      asked.push(request);
      return ownerSays;
    },
  });
  return { handler, posted, notes, delegated, tracked, asked };
}

describe("createDelegateHandler", () => {
  it("#worker に依頼を投稿し、そのスレッドで手代を始める", async () => {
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

  it("始めた手代のスレッドを、報告を番頭に戻す対象として覚える", async () => {
    const { handler, tracked } = setup();

    await handler({ repo: "yutaura-dev/banto", prompt: "直して" });

    expect(tracked).toEqual([THREAD]);
  });

  it("リポジトリの指定が不正なら、投稿も手代も始めずにエラーとして返す", async () => {
    const { handler, posted, delegated } = setup();

    const result = await handler({ repo: "../etc", prompt: "直して" });

    expect(posted).toEqual([]);
    expect(delegated).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("依頼文が空なら、投稿も手代も始めずにエラーとして返す", async () => {
    const { handler, posted } = setup();

    const result = await handler({ repo: "yutaura-dev/banto", prompt: "  " });

    expect(posted).toEqual([]);
    expect(result.isError).toBe(true);
  });

  it("#worker に投稿できなかったら、手代を始めずにエラーとして返す", async () => {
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
      currentOrigin: () => "owner",
      askOwner: async () => ({ kind: "allow", by: "owner-1" }),
    });

    const result = await handler({ repo: "yutaura-dev/banto", prompt: "直して" });

    expect(delegated).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("rate limited");
  });

  it("手代を始められなかったら、その理由を依頼のスレッドに残し、エラーとして返す", async () => {
    const { handler, notes, tracked } = setup({ result: { ok: false, error: "`other` は許可リストにありません" } });

    const result = await handler({ repo: "other/repo", prompt: "直して" });

    expect(notes).toEqual([{ threadId: THREAD, text: "手代を始められませんでした: `other` は許可リストにありません" }]);
    expect(tracked).toEqual([]);
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("許可リスト");
  });

  describe("きっかけが主人の投稿でないとき", () => {
    it("主人の投稿がきっかけなら、主人に尋ねずに手代を始める", async () => {
      const { handler, asked, delegated } = setup({ origin: "owner" });

      await handler({ repo: "yutaura-dev/banto", prompt: "直して" });

      expect(asked).toEqual([]);
      expect(delegated).toHaveLength(1);
    });

    it("手代の知らせがきっかけなら、repo と依頼文を見せて主人に尋ね、許可されたら手代を始める", async () => {
      const { handler, asked, delegated, tracked } = setup({ origin: "worker" });

      const result = await handler({ repo: "yutaura-dev/banto@develop", prompt: " 続きを直して " });

      expect(asked).toEqual([{ repo: "yutaura-dev/banto@develop", prompt: "続きを直して" }]);
      expect(delegated).toHaveLength(1);
      expect(tracked).toEqual([THREAD]);
      expect(result.isError).toBeUndefined();
    });

    it("手代の知らせがきっかけで主人が断ったら、投稿も手代も始めず、別の手で同じことをしないよう添えてエラーとして返す", async () => {
      const { handler, posted, delegated } = setup({ origin: "worker", ownerSays: { kind: "deny", by: "owner-1" } });

      const result = await handler({ repo: "yutaura-dev/banto", prompt: "直して" });

      expect(posted).toEqual([]);
      expect(delegated).toEqual([]);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("主人が拒否しました");
      expect(JSON.stringify(result.content)).toContain("別の手で同じことをしないでください");
    });

    it("主人の答えがないまま期限が切れたら、手代を始めずにエラーとして返す", async () => {
      const { handler, delegated } = setup({ origin: "worker", ownerSays: { kind: "expired" } });

      const result = await handler({ repo: "yutaura-dev/banto", prompt: "直して" });

      expect(delegated).toEqual([]);
      expect(result.isError).toBe(true);
    });

    it("何をきっかけにした呼び出しか分からなければ、主人に尋ねる", async () => {
      const { handler, asked } = setup({ origin: undefined });

      await handler({ repo: "yutaura-dev/banto", prompt: "直して" });

      expect(asked).toHaveLength(1);
    });

    it("リポジトリの指定が不正なら、主人に尋ねずにエラーとして返す", async () => {
      const { handler, asked } = setup({ origin: "worker" });

      const result = await handler({ repo: "../etc", prompt: "直して" });

      expect(asked).toEqual([]);
      expect(result.isError).toBe(true);
    });
  });
});
