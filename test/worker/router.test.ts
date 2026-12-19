import { describe, expect, it } from "bun:test";
import type { ApprovalRequest, RunHooks, WorkerOutcome } from "../../src/worker/agent";
import { ApprovalBook, type ApprovalOutcome } from "../../src/worker/approval";
import type { WorkerMessage } from "../../src/worker/message";
import type { WorkerRun, WorkerSession } from "../../src/worker/plan";
import type { RepoTarget } from "../../src/worker/target";
import type { WorkerEvent } from "../../src/worker/progress";
import type { RestoreResult } from "../../src/worker/workspace";
import { WorkerRouter } from "../../src/worker/router";
import { WorkQueue } from "../../src/worker/work-queue";
import type { QuestionOutcome, QuestionRequest } from "../../src/worker/question";
import type { RunRecord } from "../../src/worker/run-journal";

const OWNER = "owner-1";

const WORKTREE = "/worktrees/some-org/some-repo/session-new";

function message(overrides: Partial<WorkerMessage> = {}): WorkerMessage {
  return { threadId: "thread-1", authorId: OWNER, text: "[some-org/some-repo] 調べて", startsThread: true, ...overrides };
}

type Behavior = (hooks: RunHooks) => Promise<WorkerOutcome>;

type QuestionDeskCall = { threadId: string; request: QuestionRequest; timeoutMs: number; signal: AbortSignal };

function setup(
  behavior: Behavior = async () => ({ ok: true, result: "" }),
  approvalTimeoutMs = 1_000,
  questionDesk: (call: QuestionDeskCall) => Promise<QuestionOutcome> | undefined = () => undefined,
  queue = new WorkQueue(3),
) {
  const questionCalls: QuestionDeskCall[] = [];
  const sessions = new Map<string, WorkerSession>();
  const runs: { run: WorkerRun; prompt: string }[] = [];
  const prepared: { target: RepoTarget; id: string }[] = [];
  const restored: string[] = [];
  const touched: string[] = [];
  const workspace: { restoreResult: RestoreResult } = { restoreResult: { ok: true, recreated: false } };
  const replies: { threadId: string; events: WorkerEvent[]; finished: boolean }[] = [];
  const cards: { threadId: string; request: ApprovalRequest; settled?: ApprovalOutcome }[] = [];
  const timeline: string[] = [];
  const steps: string[] = [];
  const observed: { event: string; threadId: string; detail: unknown }[] = [];
  const approvals = new ApprovalBook(new Set([OWNER]));
  const journal = new Map<string, RunRecord>();
  const router = new WorkerRouter({
    trustedAuthorIds: new Set([OWNER]),
    allowedOrgs: new Set(["some-org"]),
    sessions: {
      get: (id) => sessions.get(id),
      set: async (id, s) => void sessions.set(id, s),
      touch: async (id) => {
        touched.push(id);
        steps.push(`touch-${id}`);
      },
    },
    newSessionId: () => "session-new",
    workspaces: {
      prepare: async (target, id) => {
        prepared.push({ target, id });
        return target.repo === "missing" ? { ok: false, error: "some-org/missing が見つかりません" } : { ok: true, cwd: WORKTREE };
      },
      restore: async (cwd) => {
        restored.push(cwd);
        steps.push("restore");
        return workspace.restoreResult;
      },
    },
    runWorker: async (run, prompt, hooks) => {
      runs.push({ run, prompt });
      steps.push(`run-${run.kind}`);
      return behavior(hooks);
    },
    conversation: {
      openReply: (threadId) => {
        const reply = { threadId, events: [] as WorkerEvent[], finished: false };
        replies.push(reply);
        timeline.push(`reply-${replies.length}`);
        return { push: (event) => void reply.events.push(event), finish: async () => void (reply.finished = true) };
      },
      postApprovalRequest: async (threadId, request) => {
        const card: (typeof cards)[number] = { threadId, request };
        cards.push(card);
        timeline.push(`card-${cards.length}`);
        return { url: async () => `https://example.invalid/card-${cards.length}`, settle: async (outcome) => void (card.settled = outcome) };
      },
    },
    queue,
    approvals,
    approvalTimeoutMs,
    observer: {
      finished: (threadId, outcome) => void observed.push({ event: "finished", threadId, detail: outcome }),
      awaitingApproval: (threadId, request, cardUrl) => void observed.push({ event: "awaiting-approval", threadId, detail: { tool: request.toolName, cardUrl } }),
      resumed: (threadId, origin) => void observed.push({ event: "resumed", threadId, detail: origin }),
      interrupted: (threadId, origin) => void observed.push({ event: "interrupted", threadId, detail: origin }),
    },
    runs: {
      list: () => [...journal.values()],
      add: async (record) => void journal.set(record.threadId, record),
      remove: async (threadId) => void journal.delete(threadId),
    },
    questions: {
      ask: (threadId, request, { timeoutMs, signal }) => {
        const call = { threadId, request, timeoutMs, signal };
        questionCalls.push(call);
        return questionDesk(call);
      },
    },
  });
  return { router, sessions, runs, replies, cards, approvals, timeline, prepared, observed, questionCalls, restored, touched, workspace, steps, journal };
}

// 承認待ちが登録されるまでの非同期の段数に、テストを依存させない
async function decideWhenAsked(approvals: ApprovalBook, id: string, userId: string, decision: "allow" | "deny"): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (approvals.decide(id, userId, decision) !== "unknown") return;
    await Promise.resolve();
  }
  throw new Error(`承認待ち ${id} が登録されませんでした`);
}

const ask = (hooks: RunHooks) => hooks.askApproval({ id: "a-1", toolName: "Write", input: { file_path: "a.txt" } }, new AbortController().signal);

describe("WorkerRouter", () => {
  it("主人がリポジトリを指定してスレッドを始めると、その worktree を用意して新しいセッションで手代が動く", async () => {
    const { router, runs, prepared } = setup();

    await router.handle(message({ text: "[some-org/some-repo@develop] README を読んで" }));

    expect(prepared).toEqual([{ target: { org: "some-org", repo: "some-repo", base: "develop" }, id: "session-new" }]);
    expect(runs).toEqual([{ run: { kind: "start", sessionId: "session-new", cwd: WORKTREE }, prompt: "README を読んで" }]);
  });

  it("始めたスレッドと、セッションと worktree の組の対応を覚える", async () => {
    const { router, sessions } = setup();

    await router.handle(message());

    expect(sessions.get("thread-1")).toEqual({ sessionId: "session-new", cwd: WORKTREE });
  });

  it("スレッドへの返信では、そのスレッドのセッションを同じ worktree で再開する", async () => {
    const { router, sessions, runs, prepared } = setup();
    sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });

    await router.handle(message({ startsThread: false, text: "続けて" }));

    expect(prepared).toEqual([]);
    expect(runs).toEqual([{ run: { kind: "resume", sessionId: "session-1", cwd: "/worktrees/x" }, prompt: "続けて" }]);
  });

  it("返信で再開する前に、片付けられた worktree を同じ場所に作り直す", async () => {
    const { router, sessions, runs, restored, steps, workspace } = setup();
    sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });
    workspace.restoreResult = { ok: true, recreated: true };

    await router.handle(message({ startsThread: false, text: "続けて" }));

    expect(restored).toEqual(["/worktrees/x"]);
    expect(steps).toEqual(["restore", "run-resume", "touch-thread-1"]);
    expect(runs).toEqual([{ run: { kind: "resume", sessionId: "session-1", cwd: "/worktrees/x" }, prompt: "続けて" }]);
  });

  it("worktree を作り直したときは、そのことをスレッドに伝える", async () => {
    const { router, sessions, replies, workspace } = setup();
    sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });
    workspace.restoreResult = { ok: true, recreated: true };

    await router.handle(message({ startsThread: false, text: "続けて" }));

    expect(JSON.stringify(replies[0]?.events)).toContain("作り直し");
  });

  it("worktree が残っていれば、スレッドには何も足さずに再開する", async () => {
    const { router, sessions, replies } = setup();
    sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });

    await router.handle(message({ startsThread: false, text: "続けて" }));

    expect(replies).toEqual([]);
  });

  it("worktree を作り直せなければ、手代を動かさず、理由をスレッドに返して番頭に失敗を知らせる", async () => {
    const { router, sessions, runs, replies, observed, workspace } = setup();
    sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });
    workspace.restoreResult = { ok: false, error: "ブランチ banto/session-1 が見つかりません" };

    await router.handle(message({ startsThread: false, text: "続けて" }));

    expect(runs).toEqual([]);
    expect(JSON.stringify(replies[0]?.events)).toContain("banto/session-1");
    expect(observed).toEqual([{ event: "finished", threadId: "thread-1", detail: { ok: false, error: "ブランチ banto/session-1 が見つかりません" } }]);
  });

  it("手代が動き終わったら、そのスレッドの最後に動いた時刻を進める", async () => {
    const { router, sessions, touched, steps } = setup();
    sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });

    await router.handle(message({ startsThread: false, text: "続けて" }));

    expect(touched).toEqual(["thread-1"]);
    expect(steps.indexOf("run-resume")).toBeLessThan(steps.indexOf("touch-thread-1"));
  });

  it("手代が失敗しても、最後に動いた時刻を進める", async () => {
    const { router, touched } = setup(async () => {
      throw new Error("boom");
    });

    await router.handle(message());

    expect(touched).toEqual(["thread-1"]);
  });

  it("スレッドを始めた直後の返信も、同じセッションの続きとして扱う", async () => {
    const { router, runs } = setup();

    await Promise.all([router.handle(message()), router.handle(message({ startsThread: false, text: "続けて" }))]);

    expect(runs.map(({ run }) => run.kind)).toEqual(["start", "resume"]);
  });

  it("リポジトリの指定が無ければ、手代を動かさず、書き方をスレッドに返す", async () => {
    const { router, runs, replies } = setup();

    await router.handle(message({ text: "調べて" }));

    expect(runs).toEqual([]);
    expect(replies[0]?.events[0]).toMatchObject({ kind: "text" });
    expect(JSON.stringify(replies[0]?.events)).toContain("[<org>/<repo>]");
  });

  it("許可リストに無い org を指定されたら、worktree を用意せず、断る理由をスレッドに返す", async () => {
    const { router, runs, prepared, replies, sessions } = setup();

    await router.handle(message({ text: "[other-org/some-repo] 調べて" }));

    expect(prepared).toEqual([]);
    expect(runs).toEqual([]);
    expect(sessions.size).toBe(0);
    expect(replies).toHaveLength(1);
    expect(replies[0]?.events).toEqual([{ kind: "text", text: expect.stringContaining("other-org") }]);
    expect(replies[0]?.finished).toBe(true);
  });

  it("worktree を用意できなければ、手代を動かさず、理由をスレッドに返して対応も残さない", async () => {
    const { router, runs, replies, sessions } = setup();

    await router.handle(message({ text: "[some-org/missing] 調べて" }));

    expect(runs).toEqual([]);
    expect(sessions.size).toBe(0);
    expect(JSON.stringify(replies[0]?.events)).toContain("some-org/missing が見つかりません");
  });

  it("主人以外の投稿や、対応の無いスレッドへの返信では手代を動かさない", async () => {
    const { router, runs, replies } = setup();

    await router.handle(message({ authorId: "someone-else" }));
    await router.handle(message({ startsThread: false }));

    expect(runs).toEqual([]);
    expect(replies).toEqual([]);
  });

  it("手代の途中経過を、そのスレッドの返信に流して最後に閉じる", async () => {
    const { router, replies } = setup(async (hooks) => {
      hooks.onEvent({ kind: "text", text: "読みます" });
      hooks.onEvent({ kind: "tool-started", id: "t-1", name: "Read", summary: "{}" });
      return { ok: true, result: "" };
    });

    await router.handle(message());

    expect(replies).toEqual([
      {
        threadId: "thread-1",
        events: [
          { kind: "text", text: "読みます" },
          { kind: "tool-started", id: "t-1", name: "Read", summary: "{}" },
        ],
        finished: true,
      },
    ]);
  });

  it("確認が要る操作では、そのスレッドに承認のカードを出し、主人の判断を手代に返す", async () => {
    const decisions: ApprovalOutcome[] = [];
    const { router, cards, approvals } = setup(async (hooks) => {
      const pending = ask(hooks);
      await decideWhenAsked(approvals, "a-1", OWNER, "allow");
      decisions.push(await pending);
      return { ok: true, result: "" };
    });

    await router.handle(message());

    expect(cards.map((card) => [card.threadId, card.request.toolName])).toEqual([["thread-1", "Write"]]);
    expect(decisions).toEqual([{ kind: "allow", by: OWNER }]);
  });

  it("判断が決まったら、承認のカードにその結果を残す", async () => {
    const { router, cards, approvals } = setup(async (hooks) => {
      const pending = ask(hooks);
      await decideWhenAsked(approvals, "a-1", OWNER, "deny");
      await pending;
      return { ok: true, result: "" };
    });

    await router.handle(message());

    expect(cards[0]?.settled).toEqual({ kind: "deny", by: OWNER });
  });

  it("主人が判断しないまま期限が来たら、期限切れとして手代に返し、カードにも残す", async () => {
    const decisions: ApprovalOutcome[] = [];
    const { router, cards } = setup(async (hooks) => {
      decisions.push(await ask(hooks));
      return { ok: true, result: "" };
    }, 5);

    await router.handle(message());

    expect(decisions).toEqual([{ kind: "expired" }]);
    expect(cards[0]?.settled).toEqual({ kind: "expired" });
  });

  it("承認のカードのあとの途中経過は、カードより後ろの新しい返信に流す", async () => {
    const { router, replies, approvals, timeline } = setup(async (hooks) => {
      hooks.onEvent({ kind: "text", text: "消します" });
      const pending = ask(hooks);
      await decideWhenAsked(approvals, "a-1", OWNER, "deny");
      await pending;
      hooks.onEvent({ kind: "text", text: "拒否されたので消していません" });
      return { ok: true, result: "" };
    });

    await router.handle(message());

    expect(timeline).toEqual(["reply-1", "card-1", "reply-2"]);
    expect(replies.map((reply) => [reply.events, reply.finished])).toEqual([
      [[{ kind: "text", text: "消します" }], true],
      [[{ kind: "text", text: "拒否されたので消していません" }], true],
    ]);
  });

  it("途中経過が何も無いうちは、返信を開かない", async () => {
    const { router, approvals, timeline } = setup(async (hooks) => {
      const pending = ask(hooks);
      await decideWhenAsked(approvals, "a-1", OWNER, "allow");
      await pending;
      return { ok: true, result: "" };
    });

    await router.handle(message());

    expect(timeline).toEqual(["card-1"]);
  });

  it("手代が失敗したら、失敗したことを返信に流す", async () => {
    const { router, replies } = setup(async () => ({ ok: false, error: "API error" }));

    await router.handle(message());

    expect(replies[0]?.events).toEqual([{ kind: "text", text: "手代が失敗しました: API error" }]);
    expect(replies[0]?.finished).toBe(true);
  });

  it("手代を起動できなかったときも、失敗したことを返信に流す", async () => {
    const { router, replies } = setup(async () => {
      throw new Error("spawn failed");
    });

    await router.handle(message());

    expect(replies[0]?.events).toEqual([{ kind: "text", text: "手代が失敗しました: spawn failed" }]);
  });

  it("手代が失敗しても、スレッドとセッションの対応は残す", async () => {
    const { router, sessions } = setup(async () => ({ ok: false, error: "API error" }));

    await router.handle(message());

    expect(sessions.get("thread-1")).toEqual({ sessionId: "session-new", cwd: WORKTREE });
  });

  describe("番頭からの依頼", () => {
    it("指定のスレッドで worktree を用意して手代を始め、スレッドとセッションの対応を覚える", async () => {
      const { router, runs, prepared, sessions } = setup();

      const accepted = router.delegate("thread-9", { org: "some-org", repo: "some-repo" }, "README を読んで");
      expect(accepted.ok).toBe(true);
      if (accepted.ok) await accepted.done;

      expect(prepared).toEqual([{ target: { org: "some-org", repo: "some-repo" }, id: "session-new" }]);
      expect(runs).toEqual([{ run: { kind: "start", sessionId: "session-new", cwd: WORKTREE }, prompt: "README を読んで" }]);
      expect(sessions.get("thread-9")).toEqual({ sessionId: "session-new", cwd: WORKTREE });
    });

    it("許可リストに無い org の依頼は断り、手代を動かさない", () => {
      const { router, runs, prepared } = setup();

      const accepted = router.delegate("thread-9", { org: "other-org", repo: "some-repo" }, "調べて");

      expect(accepted).toEqual({ ok: false, error: expect.stringContaining("other-org") });
      expect(prepared).toEqual([]);
      expect(runs).toEqual([]);
    });
  });

  describe("番頭への知らせ", () => {
    it("手代が終わったら、そのスレッドと結果を知らせる", async () => {
      const { router, observed } = setup(async () => ({ ok: true, result: "直しました" }));

      await router.handle(message());

      expect(observed).toEqual([{ event: "finished", threadId: "thread-1", detail: { ok: true, result: "直しました" } }]);
    });

    it("手代が失敗したときや、worktree を用意できなかったときも、失敗として知らせる", async () => {
      const { router, observed } = setup();

      await router.handle(message({ text: "[some-org/missing] 調べて" }));

      expect(observed).toEqual([{ event: "finished", threadId: "thread-1", detail: { ok: false, error: expect.stringContaining("missing") } }]);
    });

    it("手代が主人の承認を待ち始めたら、承認のカードを出したうえで、そのカードのリンクと一緒に知らせる", async () => {
      const { router, approvals, observed } = setup(async (hooks) => {
        await ask(hooks);
        return { ok: true, result: "" };
      });

      const handling = router.handle(message());
      await decideWhenAsked(approvals, "a-1", OWNER, "allow");
      await handling;

      expect(observed[0]).toEqual({ event: "awaiting-approval", threadId: "thread-1", detail: { tool: "Write", cardUrl: "https://example.invalid/card-1" } });
    });
  });

  describe("相談", () => {
    const request: QuestionRequest = { id: "q-1", questions: [{ question: "どちら？", header: "Which", options: [], multiSelect: false }] };
    const answered: QuestionOutcome = { kind: "answered", answers: { "どちら？": "A" } };

    async function delegated(router: WorkerRouter, threadId = "thread-9"): Promise<void> {
      const accepted = router.delegate(threadId, { org: "some-org", repo: "some-repo" }, "調べて");
      if (!accepted.ok) throw new Error(accepted.error);
      await accepted.done;
    }

    it("番頭が頼んだ run の相談は、そのスレッドと承認と同じ期限を添えて回し、答えを手代に返す", async () => {
      const outcomes: (QuestionOutcome | undefined)[] = [];
      const { router, cards, questionCalls } = setup(
        async (hooks) => {
          outcomes.push(await hooks.askQuestion(request, new AbortController().signal));
          return { ok: true, result: "" };
        },
        1_234,
        async () => answered,
      );

      await delegated(router);

      expect(questionCalls.map(({ threadId, request, timeoutMs }) => ({ threadId, request, timeoutMs }))).toEqual([
        { threadId: "thread-9", request, timeoutMs: 1_234 },
      ]);
      expect(outcomes).toEqual([answered]);
      expect(cards).toEqual([]);
    });

    it("回す先が受け取らない相談は、回す先が無いとして手代に返す", async () => {
      const outcomes: (QuestionOutcome | undefined)[] = [];
      const { router } = setup(async (hooks) => {
        outcomes.push(await hooks.askQuestion(request, new AbortController().signal));
        return { ok: true, result: "" };
      });

      await delegated(router);

      expect(outcomes).toStrictEqual([undefined]);
    });

    it("主人が #worker で始めた run の相談は、回す先に渡さず、承認のカードになる", async () => {
      const { router, cards, questionCalls } = setup(
        async (hooks) => {
          if ((await hooks.askQuestion(request, new AbortController().signal)) === undefined) await ask(hooks);
          return { ok: true, result: "" };
        },
        5,
        async () => answered,
      );

      await router.handle(message());

      expect(questionCalls).toEqual([]);
      expect(cards).toHaveLength(1);
    });

    it("番頭が頼んだスレッドでも、主人が直接続けた run の相談はカードになる", async () => {
      const { router, cards, questionCalls } = setup(
        async (hooks) => {
          if ((await hooks.askQuestion(request, new AbortController().signal)) === undefined) await ask(hooks);
          return { ok: true, result: "" };
        },
        5,
        async () => answered,
      );
      await delegated(router, "thread-9");

      await router.handle(message({ threadId: "thread-9", startsThread: false, text: "続けて" }));

      expect(questionCalls.map(({ threadId }) => threadId)).toEqual(["thread-9"]);
      expect(cards).toHaveLength(1);
    });

    it("番頭に回した相談は、来たこと・番頭の答えの中身・決着を、スレッドに一行ずつ残す", async () => {
      const { router, replies } = setup(
        async (hooks) => {
          await hooks.askQuestion(request, new AbortController().signal);
          return { ok: true, result: "" };
        },
        1_000,
        async () => answered,
      );

      await delegated(router);

      const notes = replies.map((reply) => reply.events.map((event) => (event.kind === "text" ? event.text : "")).join(""));
      expect(notes).toHaveLength(2);
      expect(notes[0]).toContain("番頭に相談");
      expect(notes[0]).toContain("どちら？");
      expect(notes[1]).toContain("番頭が答えました");
      expect(notes[1]).toContain("A");
      for (const note of notes) expect(note).not.toContain("\n");
    });

    it("答えが得られずに閉じた相談は、その決着をスレッドに残す", async () => {
      for (const [outcome, phrase] of [
        [{ kind: "expired" }, "期限"],
        [{ kind: "aborted" }, "中断"],
        [{ kind: "cancelled" }, "再起動"],
      ] as const) {
        const { router, replies } = setup(
          async (hooks) => {
            await hooks.askQuestion(request, new AbortController().signal);
            return { ok: true, result: "" };
          },
          1_000,
          async () => outcome,
        );

        await delegated(router);

        expect(JSON.stringify(replies[1]?.events)).toContain(phrase);
      }
    });

    it("相談を待つ前に、開いていた返信を閉じる", async () => {
      let answer: (outcome: QuestionOutcome) => void = () => {};
      const { router, replies, questionCalls } = setup(
        async (hooks) => {
          hooks.onEvent({ kind: "text", text: "迷っています" });
          await hooks.askQuestion(request, new AbortController().signal);
          return { ok: true, result: "" };
        },
        1_000,
        () => new Promise((resolve) => (answer = resolve)),
      );

      const running = delegated(router);
      for (let attempt = 0; attempt < 100 && questionCalls.length === 0; attempt++) await Promise.resolve();
      await new Promise((resolve) => setTimeout(resolve, 1));
      const finishedWhileWaiting = replies[0]?.finished;
      answer(answered);
      await running;

      expect(finishedWhileWaiting).toBe(true);
    });
  });

  describe("止めるとき", () => {
    it("止め始めたら、新しい投稿では手代を動かさず、少し待ってから送り直すよう返す", async () => {
      const { router, runs, replies } = setup();

      void router.shutdown();
      await router.handle(message());

      expect(runs).toEqual([]);
      expect(replies[0]?.events).toEqual([{ kind: "text", text: expect.stringContaining("再起動") }]);
    });

    it("止め始めたら、番頭の依頼も断る", () => {
      const { router } = setup();

      void router.shutdown();

      expect(router.delegate("thread-9", { org: "some-org", repo: "some-repo" }, "調べて")).toEqual({ ok: false, error: expect.stringContaining("再起動") });
    });

    it("動いている手代が終わるまで待ってから終わる", async () => {
      let finish: () => void = () => {};
      const { router } = setup(() => new Promise((resolve) => (finish = () => resolve({ ok: true, result: "" }))));
      const handling = router.handle(message());
      await new Promise((resolve) => setTimeout(resolve, 1));

      let stopped = false;
      const stopping = router.shutdown().then(() => (stopped = true));
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(stopped).toBe(false);
      finish();
      await handling;
      await stopping;

      expect(stopped).toBe(true);
    });
  });
});

describe("WorkerRouter の承認・相談待ちと同時に動ける数", () => {
  const sleep = () => new Promise((resolve) => setTimeout(resolve, 1));

  function firstRunOnly(fn: (hooks: RunHooks) => Promise<unknown>): Behavior {
    let calls = 0;
    return async (hooks) => {
      calls++;
      if (calls === 1) await fn(hooks);
      return { ok: true, result: "" };
    };
  }

  it("主人の承認を待つあいだは枠を返し、ほかのスレッドの手代が動ける", async () => {
    const queue = new WorkQueue(1);
    const { router, runs, approvals } = setup(firstRunOnly((hooks) => ask(hooks)), 1_000, undefined, queue);

    const waiting = router.handle(message({ threadId: "thread-1" }));
    await sleep();
    await router.handle(message({ threadId: "thread-2" }));

    expect(runs).toHaveLength(2);
    expect(queue.slotsInUse).toBe(0);
    await decideWhenAsked(approvals, "a-1", OWNER, "allow");
    await waiting;
    expect(queue.slotsInUse).toBe(0);
  });

  it("番頭への相談を待つあいだも枠を返す", async () => {
    const queue = new WorkQueue(1);
    let answer: (outcome: QuestionOutcome) => void = () => {};
    const request: QuestionRequest = { id: "q-1", questions: [{ question: "どちら？", header: "Which", options: [], multiSelect: false }] };
    const { router, runs } = setup(
      firstRunOnly((hooks) => hooks.askQuestion(request, new AbortController().signal)),
      1_000,
      () => new Promise((resolve) => (answer = resolve)),
      queue,
    );

    const accepted = router.delegate("thread-9", { org: "some-org", repo: "some-repo" }, "調べて");
    await sleep();
    await router.handle(message({ threadId: "thread-2" }));

    expect(runs).toHaveLength(2);
    expect(queue.slotsInUse).toBe(0);
    answer({ kind: "answered", answers: { "どちら？": "A" } });
    if (accepted.ok) await accepted.done;
    expect(queue.slotsInUse).toBe(0);
  });

  it("主人が判断したら、枠の空きを待つ前に承認のカードへ結果を残す", async () => {
    const queue = new WorkQueue(1);
    let finishSecond: () => void = () => {};
    let calls = 0;
    const { router, cards, approvals } = setup(
      async (hooks) => {
        calls++;
        if (calls === 1) await ask(hooks);
        else await new Promise<void>((resolve) => (finishSecond = resolve));
        return { ok: true, result: "" };
      },
      1_000,
      undefined,
      queue,
    );

    const first = router.handle(message({ threadId: "thread-1" }));
    await sleep();
    const second = router.handle(message({ threadId: "thread-2" }));
    await sleep();
    await decideWhenAsked(approvals, "a-1", OWNER, "allow");
    await sleep();

    expect(cards[0]?.settled).toEqual({ kind: "allow", by: OWNER });
    expect(queue.slotsInUse).toBe(1);
    finishSecond();
    await Promise.all([first, second]);
    expect(queue.slotsInUse).toBe(0);
  });

  it("答えが出て枠の空きを待っているあいだに止め始めたら、空きを待たずに続けて終わる", async () => {
    const queue = new WorkQueue(1);
    let finishSecond: () => void = () => {};
    let firstDone = false;
    let calls = 0;
    const { router, approvals } = setup(
      async (hooks) => {
        calls++;
        if (calls === 1) {
          await ask(hooks);
          firstDone = true;
        } else await new Promise<void>((resolve) => (finishSecond = resolve));
        return { ok: true, result: "" };
      },
      1_000,
      undefined,
      queue,
    );

    const first = router.handle(message({ threadId: "thread-1" }));
    await sleep();
    const second = router.handle(message({ threadId: "thread-2" }));
    await sleep();
    await decideWhenAsked(approvals, "a-1", OWNER, "allow");
    await sleep();
    expect(firstDone).toBe(false);

    const stopping = router.shutdown();
    await first;
    expect(firstDone).toBe(true);
    finishSecond();
    await Promise.all([second, stopping]);
    expect(queue.slotsInUse).toBe(0);
  });

  it("承認を待っているあいだに止め始めて取り消されても、枠の数は合う", async () => {
    const queue = new WorkQueue(1);
    const { router, approvals } = setup(firstRunOnly((hooks) => ask(hooks)), 1_000, undefined, queue);

    const first = router.handle(message({ threadId: "thread-1" }));
    await sleep();
    const stopping = router.shutdown();
    approvals.cancelAll();
    await Promise.all([first, stopping]);

    expect(queue.slotsInUse).toBe(0);
  });

  it("承認の期限が切れても、枠の数は合う", async () => {
    const queue = new WorkQueue(1);
    const { router } = setup(firstRunOnly((hooks) => ask(hooks)), 5, undefined, queue);

    await router.handle(message({ threadId: "thread-1" }));

    expect(queue.slotsInUse).toBe(0);
  });

  it("承認を待っているあいだに手代が中断されても、枠の数は合う", async () => {
    const queue = new WorkQueue(1);
    const controller = new AbortController();
    const { router } = setup(
      firstRunOnly(async (hooks) => {
        const pending = hooks.askApproval({ id: "a-1", toolName: "Write", input: {} }, controller.signal);
        controller.abort();
        await pending;
      }),
      1_000,
      undefined,
      queue,
    );

    await router.handle(message({ threadId: "thread-1" }));

    expect(queue.slotsInUse).toBe(0);
  });
});

describe("WorkerRouter の run の記録と、banto が止まったあとの再開", () => {
  const THREAD = "thread-1";
  const SESSION = { sessionId: "session-1", cwd: "/worktrees/x" };

  it("番頭の依頼は、手代が動き始める前から記録し、終わったら記録から消す", async () => {
    let duringRun: RunRecord[] = [];
    const { router, journal } = setup(async () => {
      duringRun = [...journal.values()];
      return { ok: true, result: "" };
    });

    const accepted = router.delegate("thread-9", { org: "some-org", repo: "some-repo" }, "調べて");
    expect([...journal.values()]).toEqual([{ threadId: "thread-9", origin: "delegate", resumes: 0 }]);
    if (accepted.ok) await accepted.done;

    expect(duringRun).toEqual([{ threadId: "thread-9", origin: "delegate", resumes: 0 }]);
    expect([...journal.values()]).toEqual([]);
  });

  it("主人が始めた run と続けた run も、主人の run として記録し、終わったら記録から消す", async () => {
    const seen: RunRecord[][] = [];
    const { router, journal } = setup(async () => {
      seen.push([...journal.values()]);
      return { ok: true, result: "" };
    });

    await router.handle(message());
    await router.handle(message({ startsThread: false, text: "続けて" }));

    expect(seen).toEqual([[{ threadId: THREAD, origin: "owner", resumes: 0 }], [{ threadId: THREAD, origin: "owner", resumes: 0 }]]);
    expect([...journal.values()]).toEqual([]);
  });

  it("作業場所を用意できずに終わった run も、記録から消す", async () => {
    const { router, journal } = setup();

    await router.handle(message({ text: "[some-org/missing] 調べて" }));

    expect([...journal.values()]).toEqual([]);
  });

  it("起動したとき、記録に残った run を、同じスレッドのセッションと worktree で、状態を確かめてから続ける指示とともに再開する", async () => {
    const { router, sessions, journal, runs, restored } = setup();
    sessions.set(THREAD, SESSION);
    journal.set(THREAD, { threadId: THREAD, origin: "delegate", resumes: 0 });

    const recovered = await router.recover();
    await Promise.all(recovered.map((r) => (r.kind === "resumed" ? r.done : undefined)));

    expect(recovered).toEqual([{ threadId: THREAD, kind: "resumed", done: expect.any(Promise) }]);
    expect(restored).toEqual([SESSION.cwd]);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.run).toEqual({ kind: "resume", ...SESSION });
    expect(runs[0]?.prompt).toContain("git status");
  });

  it("再開したことを手代のスレッドに一行残し、番頭にも起点とともに知らせる", async () => {
    const { router, sessions, journal, replies, observed } = setup();
    sessions.set(THREAD, SESSION);
    journal.set(THREAD, { threadId: THREAD, origin: "delegate", resumes: 0 });

    await router.recover();

    expect(replies[0]?.threadId).toBe(THREAD);
    expect(replies[0]?.events).toEqual([{ kind: "text", text: expect.stringContaining("続きから再開します") }]);
    expect(observed[0]).toEqual({ event: "resumed", threadId: THREAD, detail: "delegate" });
  });

  it("再開した run は再開の回数を 1 つ増やして記録し、終われば記録から消す", async () => {
    let duringRun: RunRecord[] = [];
    const { router, sessions, journal } = setup(async () => {
      duringRun = [...journal.values()];
      return { ok: true, result: "" };
    });
    sessions.set(THREAD, SESSION);
    journal.set(THREAD, { threadId: THREAD, origin: "owner", resumes: 0 });

    const [recovered] = await router.recover();
    if (recovered?.kind === "resumed") await recovered.done;

    expect(duringRun).toEqual([{ threadId: THREAD, origin: "owner", resumes: 1 }]);
    expect([...journal.values()]).toEqual([]);
  });

  it("番頭が頼んだ run を再開したら、相談はこれまでどおり番頭に回す", async () => {
    const { router, sessions, journal, questionCalls } = setup(async (hooks) => {
      await hooks.askQuestion({ id: "q-1", questions: [] }, new AbortController().signal);
      return { ok: true, result: "" };
    });
    sessions.set(THREAD, SESSION);
    journal.set(THREAD, { threadId: THREAD, origin: "delegate", resumes: 0 });

    const [recovered] = await router.recover();
    if (recovered?.kind === "resumed") await recovered.done;

    expect(questionCalls).toHaveLength(1);
  });

  it("主人の run を再開したら、相談は番頭に回さない", async () => {
    const { router, sessions, journal, questionCalls } = setup(async (hooks) => {
      await hooks.askQuestion({ id: "q-1", questions: [] }, new AbortController().signal);
      return { ok: true, result: "" };
    });
    sessions.set(THREAD, SESSION);
    journal.set(THREAD, { threadId: THREAD, origin: "owner", resumes: 0 });

    const [recovered] = await router.recover();
    if (recovered?.kind === "resumed") await recovered.done;

    expect(questionCalls).toEqual([]);
  });

  it("一度再開した run がまた止まっていたら、再開せずに、止まったことをスレッドと番頭に知らせて記録から消す", async () => {
    const { router, sessions, journal, runs, replies, observed } = setup();
    sessions.set(THREAD, SESSION);
    journal.set(THREAD, { threadId: THREAD, origin: "delegate", resumes: 1 });

    const recovered = await router.recover();

    expect(recovered).toEqual([{ threadId: THREAD, kind: "interrupted", reason: "resume-limit" }]);
    expect(runs).toEqual([]);
    expect(replies[0]?.events).toEqual([{ kind: "text", text: expect.stringContaining("再開しません") }]);
    expect(observed).toEqual([{ event: "interrupted", threadId: THREAD, detail: "delegate" }]);
    expect([...journal.values()]).toEqual([]);
  });

  it("作業場所を用意する前に止まった run は、続けるセッションが無いので再開せず、止まったことを知らせる", async () => {
    const { router, journal, runs, observed } = setup();
    journal.set("thread-9", { threadId: "thread-9", origin: "delegate", resumes: 0 });

    const recovered = await router.recover();

    expect(recovered).toEqual([{ threadId: "thread-9", kind: "interrupted", reason: "no-session" }]);
    expect(runs).toEqual([]);
    expect(observed).toEqual([{ event: "interrupted", threadId: "thread-9", detail: "delegate" }]);
    expect([...journal.values()]).toEqual([]);
  });

  it("再起動のために承認が取り消された run は、終わっても記録に残し、番頭に終わったとは知らせない", async () => {
    const { router, journal, approvals, observed } = setup(async (hooks) => {
      await ask(hooks);
      return { ok: true, result: "取り消されたので止めました" };
    });
    const handling = router.handle(message());
    await new Promise((resolve) => setTimeout(resolve, 1));

    void router.shutdown();
    approvals.cancelAll();
    await handling;

    expect([...journal.values()]).toEqual([{ threadId: THREAD, origin: "owner", resumes: 0 }]);
    expect(observed.filter(({ event }) => event === "finished")).toEqual([]);
  });

  it("再起動のために相談が取り消された run も、終わっても記録に残す", async () => {
    const { router, journal } = setup(
      async (hooks) => {
        await hooks.askQuestion({ id: "q-1", questions: [] }, new AbortController().signal);
        return { ok: true, result: "" };
      },
      1_000,
      () => Promise.resolve({ kind: "cancelled" }),
    );

    const accepted = router.delegate("thread-9", { org: "some-org", repo: "some-repo" }, "調べて");
    if (accepted.ok) await accepted.done;

    expect([...journal.values()]).toEqual([{ threadId: "thread-9", origin: "delegate", resumes: 0 }]);
  });
});
