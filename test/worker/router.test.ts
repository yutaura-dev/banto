import { describe, expect, it } from "bun:test";
import type { ClaudeOutcome, RunnablePlan } from "../../src/worker/claude";
import type { WorkerMessage } from "../../src/worker/message";
import { WorkerRouter } from "../../src/worker/router";
import { WorkQueue } from "../../src/worker/work-queue";

const OWNER = "owner-1";

function message(overrides: Partial<WorkerMessage> = {}): WorkerMessage {
  return { threadId: "thread-1", authorId: OWNER, text: "調べて", startsThread: true, ...overrides };
}

function setup(outcome: ClaudeOutcome | Error = { ok: true, text: "終わりました", deniedTools: [] }) {
  const sessions = new Map<string, string>();
  const runs: { plan: RunnablePlan; prompt: string }[] = [];
  const replies: { threadId: string; text: string }[] = [];
  const router = new WorkerRouter({
    trustedAuthorIds: new Set([OWNER]),
    sessions: { get: (id) => sessions.get(id), set: async (id, s) => void sessions.set(id, s) },
    newSessionId: () => "session-new",
    runClaude: async (plan, prompt) => {
      runs.push({ plan, prompt });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
    conversation: { reply: async (threadId, text) => void replies.push({ threadId, text }) },
    queue: new WorkQueue(3),
  });
  return { router, sessions, runs, replies };
}

describe("WorkerRouter", () => {
  it("主人がスレッドを始めると、新しいセッションで手代が動き、結果がそのスレッドに返る", async () => {
    const { router, runs, replies } = setup();

    await router.handle(message({ text: "README を読んで" }));

    expect(runs).toEqual([{ plan: { kind: "start", sessionId: "session-new" }, prompt: "README を読んで" }]);
    expect(replies).toEqual([{ threadId: "thread-1", text: "終わりました" }]);
  });

  it("始めたスレッドとセッションの対応を覚える", async () => {
    const { router, sessions } = setup();

    await router.handle(message());

    expect(sessions.get("thread-1")).toBe("session-new");
  });

  it("スレッドへの返信では、そのスレッドのセッションを再開する", async () => {
    const { router, sessions, runs } = setup();
    sessions.set("thread-1", "session-1");

    await router.handle(message({ startsThread: false, text: "続けて" }));

    expect(runs).toEqual([{ plan: { kind: "resume", sessionId: "session-1" }, prompt: "続けて" }]);
  });

  it("主人以外の投稿では手代を動かさず、返信もしない", async () => {
    const { router, runs, replies } = setup();

    await router.handle(message({ authorId: "someone-else" }));

    expect(runs).toEqual([]);
    expect(replies).toEqual([]);
  });

  it("対応の無いスレッドへの返信では手代を動かさない", async () => {
    const { router, runs } = setup();

    await router.handle(message({ startsThread: false }));

    expect(runs).toEqual([]);
  });

  it("拒否された操作があれば、そのツール名を結果に添える", async () => {
    const { router, replies } = setup({ ok: true, text: "書けませんでした", deniedTools: ["Write", "Bash"] });

    await router.handle(message());

    expect(replies[0]?.text).toContain("書けませんでした");
    expect(replies[0]?.text).toContain("Write, Bash");
  });

  it("手代が失敗したら、失敗したことをスレッドに返す", async () => {
    const { router, replies } = setup({ ok: false, error: "API error" });

    await router.handle(message());

    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toContain("API error");
  });

  it("手代を起動できなかったときも、失敗したことをスレッドに返す", async () => {
    const { router, replies } = setup(new Error("spawn ENOENT"));

    await router.handle(message());

    expect(replies).toHaveLength(1);
    expect(replies[0]?.text).toContain("spawn ENOENT");
  });

  it("手代が失敗しても、スレッドとセッションの対応は残す", async () => {
    const { router, sessions } = setup({ ok: false, error: "API error" });

    await router.handle(message());

    expect(sessions.get("thread-1")).toBe("session-new");
  });
});
