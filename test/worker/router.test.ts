import { describe, expect, it } from "bun:test";
import type { PermissionDecision, RunHooks, WorkerOutcome } from "../../src/worker/agent";
import type { Requester, RequestResult } from "../../src/worker/approval-desk";
import type { WorkerMessage } from "../../src/worker/message";
import type { WorkerRun, WorkerSession } from "../../src/worker/plan";
import type { RepoTarget } from "../../src/worker/target";
import type { WorkerEvent } from "../../src/worker/progress";
import type { RestoreResult } from "../../src/worker/workspace";
import { approvalResultPrompt, WorkerRouter } from "../../src/worker/router";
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
  questionTimeoutMs = 1_000,
  questionDesk: (call: QuestionDeskCall) => Promise<QuestionOutcome> | undefined = () => undefined,
) {
  const questionCalls: QuestionDeskCall[] = [];
  const sessions = new Map<string, WorkerSession>();
  const runs: { run: WorkerRun; prompt: string }[] = [];
  const prepared: { target: RepoTarget; id: string }[] = [];
  const restored: string[] = [];
  const touched: string[] = [];
  const workspace: { restoreResult: RestoreResult } = { restoreResult: { ok: true, recreated: false } };
  const replies: { threadId: string; events: WorkerEvent[]; finished: boolean }[] = [];
  const approvalRequests: { requester: Requester; toolName: string; input: Record<string, unknown>; context?: string }[] = [];
  const desk: { result: RequestResult; pending: number; grants: number } = {
    result: { kind: "asked", id: "a-1", url: "https://example.invalid/card-1" },
    pending: 0,
    grants: 0,
  };
  const timeline: string[] = [];
  const steps: string[] = [];
  const observed: { event: string; threadId: string; detail: unknown }[] = [];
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
    },
    queue: new WorkQueue(3),
    approvals: {
      request: async (requester, toolName, input, context) => {
        approvalRequests.push({ requester, toolName, input, ...(context === undefined ? {} : { context }) });
        timeline.push(`approval-${approvalRequests.length}`);
        return desk.result;
      },
      pendingCount: () => desk.pending,
      grantCount: () => desk.grants,
    },
    worktreeState: async (cwd) => `state-of:${cwd}`,
    questionTimeoutMs,
    observer: {
      finished: (threadId, outcome, awaitingApproval) =>
        void observed.push({ event: awaitingApproval ? "finished-awaiting-approval" : "finished", threadId, detail: outcome }),
      awaitingApproval: (threadId, toolName, cardUrl) => void observed.push({ event: "awaiting-approval", threadId, detail: { tool: toolName, cardUrl } }),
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
  return { router, sessions, runs, replies, approvalRequests, desk, timeline, prepared, observed, questionCalls, restored, touched, workspace, steps, journal };
}

const ask = (hooks: RunHooks) => hooks.requestApproval("Write", { file_path: "a.txt" });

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

  describe("主人の承認", () => {
    it("確認が要る操作は、そのスレッドの手代として、run の起点を添えて承認の受付に回す", async () => {
      const { router, approvalRequests } = setup(async (hooks) => {
        await ask(hooks);
        return { ok: true, result: "" };
      });

      await router.handle(message());

      expect(approvalRequests).toEqual([
        { requester: { kind: "worker", threadId: "thread-1", origin: "owner" }, toolName: "Write", input: { file_path: "a.txt" }, context: `state-of:${WORKTREE}` },
      ]);
    });

    it("同じ中身の許可があれば、そのまま通す", async () => {
      const decisions: PermissionDecision[] = [];
      const { router, desk, observed } = setup(async (hooks) => {
        decisions.push(await ask(hooks));
        return { ok: true, result: "" };
      });
      desk.result = { kind: "granted", id: "a-1" };

      await router.handle(message());

      expect(decisions).toEqual([{ behavior: "allow" }]);
      expect(observed.map(({ event }) => event)).toEqual(["finished"]);
    });

    it("許可が無くカードを出したときは、待たずに断り、カードのリンクとともに番頭に知らせる", async () => {
      const decisions: PermissionDecision[] = [];
      const { router, observed } = setup(async (hooks) => {
        decisions.push(await ask(hooks));
        return { ok: true, result: "" };
      });

      await router.handle(message());

      expect(decisions).toEqual([{ behavior: "deny", message: expect.stringContaining("主人に承認を求めました。結果はあとで届きます。ほかにできることを先に進めてください") }]);
      expect(observed[0]).toEqual({ event: "awaiting-approval", threadId: "thread-1", detail: { tool: "Write", cardUrl: "https://example.invalid/card-1" } });
    });

    it("同じ中身を求め済み・上限・カードを出せなかったときは、番頭に知らせずに理由を添えて断る", async () => {
      for (const result of [
        { kind: "already-asked", id: "a-1" },
        { kind: "too-many", limit: 20 },
        { kind: "card-failed", error: "Slack が落ちています" },
      ] as const) {
        const decisions: PermissionDecision[] = [];
        const { router, desk, observed } = setup(async (hooks) => {
          decisions.push(await ask(hooks));
          return { ok: true, result: "" };
        });
        desk.result = result;

        await router.handle(message());

        expect(decisions[0]?.behavior).toBe("deny");
        expect(observed.map(({ event }) => event)).toEqual(["finished"]);
      }
    });

    it("承認の受付に回す前に、開いていた返信を閉じ、そのあとの途中経過は新しい返信に流す", async () => {
      const { router, replies, timeline } = setup(async (hooks) => {
        hooks.onEvent({ kind: "text", text: "消します" });
        await ask(hooks);
        hooks.onEvent({ kind: "text", text: "承認を待つあいだに別の作業をします" });
        return { ok: true, result: "" };
      });

      await router.handle(message());

      expect(timeline).toEqual(["reply-1", "approval-1", "reply-2"]);
      expect(replies.map((reply) => [reply.events, reply.finished])).toEqual([
        [[{ kind: "text", text: "消します" }], true],
        [[{ kind: "text", text: "承認を待つあいだに別の作業をします" }], true],
      ]);
    });

    it("途中経過が何も無いうちは、返信を開かない", async () => {
      const { router, timeline } = setup(async (hooks) => {
        await ask(hooks);
        return { ok: true, result: "" };
      });

      await router.handle(message());

      expect(timeline).toEqual(["approval-1"]);
    });

    it("承認を待ったまま終えた run は、承認待ちとして番頭に知らせ、記録からは消す", async () => {
      const { router, desk, observed, journal } = setup(async (hooks) => {
        await ask(hooks);
        return { ok: true, result: "Write の承認を待っています" };
      });
      desk.pending = 1;

      await router.handle(message());

      expect(observed.at(-1)).toEqual({ event: "finished-awaiting-approval", threadId: "thread-1", detail: { ok: true, result: "Write の承認を待っています" } });
      expect([...journal.values()]).toEqual([]);
    });

    it("使われていない許可が残っていれば、承認待ちとして番頭に知らせる", async () => {
      const { router, desk, observed } = setup(async () => ({ ok: true, result: "許可を使う前に終えました" }));
      desk.grants = 1;

      await router.handle(message());

      expect(observed.at(-1)?.event).toBe("finished-awaiting-approval");
    });

    it("run の途中に決着が届いて再開が積まれていれば、その run は承認待ちとして番頭に知らせる", async () => {
      let calls = 0;
      const gate = Promise.withResolvers<void>();
      const { router, sessions, observed } = setup(async () => {
        calls++;
        if (calls === 1) await gate.promise;
        return { ok: true, result: `run-${calls}` };
      });
      sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });

      const first = router.handle(message({ startsThread: false, text: "続けて" }));
      await Bun.sleep(0);
      const second = router.continueAfterApproval("thread-1", "owner", "決着");
      gate.resolve();
      await Promise.all([first, second]);

      expect(observed.map(({ event, detail }) => [event, (detail as { result?: string }).result])).toEqual([
        ["finished-awaiting-approval", "run-1"],
        ["finished", "run-2"],
      ]);
    });

    it("番頭が頼んだ run で、番頭に回せない形の相談は、番頭への報告に書いて終えるよう断る", async () => {
      const denials: string[] = [];
      const { router } = setup(async (hooks) => {
        denials.push(hooks.unroutedQuestionDenial);
        return { ok: true, result: "" };
      });

      router.delegate("thread-1", { org: "some-org", repo: "some-repo" }, "調べて");
      await router.shutdown();

      expect(denials[0]).toContain("番頭への");
    });

    it("主人が始めた run の相談は、主人への報告に書いて終えるよう断る", async () => {
      const denials: string[] = [];
      const { router } = setup(async (hooks) => {
        denials.push(hooks.unroutedQuestionDenial);
        return { ok: true, result: "" };
      });

      await router.handle(message());

      expect(denials[0]).toContain("主人がこのスレッドに返信すると");
    });
  });

  describe("承認の決着のあと", () => {
    it("そのスレッドのセッションを同じ worktree で再開し、結果を伝える", async () => {
      const { router, sessions, runs } = setup();
      sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });

      await router.continueAfterApproval("thread-1", "delegate", "主人が許可しました");

      expect(runs).toEqual([{ run: { kind: "resume", sessionId: "session-1", cwd: "/worktrees/x" }, prompt: "主人が許可しました" }]);
    });

    it("カードを出したときの run の起点を引き継ぎ、番頭の依頼なら相談も番頭に回す", async () => {
      const seen: RunRecord[][] = [];
      const { router, sessions, journal, questionCalls } = setup(async (hooks) => {
        seen.push([...journal.values()]);
        await hooks.askQuestion({ id: "q-1", questions: [] }, new AbortController().signal);
        return { ok: true, result: "" };
      });
      sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });

      await router.continueAfterApproval("thread-1", "delegate", "主人が許可しました");

      expect(seen).toEqual([[{ threadId: "thread-1", origin: "delegate", resumes: 0 }]]);
      expect(questionCalls).toHaveLength(1);
    });

    it("対応の無いスレッドでは、手代を動かさない", async () => {
      const { router, runs } = setup();

      await router.continueAfterApproval("thread-unknown", "owner", "主人が許可しました");

      expect(runs).toEqual([]);
    });

    it("止め始めたあとに届いた決着は、手代を動かさず、届けていないと返す（立ち上がり直したあとに届け直す）", async () => {
      const { router, sessions, runs, journal } = setup();
      sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });
      void router.shutdown();

      const delivered = await router.continueAfterApproval("thread-1", "delegate", "主人が許可しました");

      expect(delivered).toBe(false);
      expect(runs).toEqual([]);
      expect([...journal.values()]).toEqual([]);
    });

    it("再開を終えたら、届けたと返す", async () => {
      const { router, sessions } = setup();
      sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });

      expect(await router.continueAfterApproval("thread-1", "delegate", "主人が許可しました")).toBe(true);
    });

    it("前の run が動いているあいだに決着が届いても、再開する run の記録は前の run の終わりで消えない", async () => {
      let calls = 0;
      const gate = Promise.withResolvers<void>();
      const seenBySecond: RunRecord[][] = [];
      const { router, sessions, journal } = setup(async () => {
        calls++;
        if (calls === 1) await gate.promise;
        else seenBySecond.push([...journal.values()]);
        return { ok: true, result: "" };
      });
      sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });

      const first = router.handle(message({ startsThread: false, text: "続けて" }));
      await Bun.sleep(0);
      const second = router.continueAfterApproval("thread-1", "delegate", "決着");
      gate.resolve();
      await Promise.all([first, second]);

      expect(seenBySecond).toEqual([[{ threadId: "thread-1", origin: "delegate", resumes: 0 }]]);
    });

    it("再起動のあとに残っていた記録の再開の回数を、上書きせずに引き継ぐ", async () => {
      const seen: RunRecord[][] = [];
      const { router, sessions, journal } = setup(async () => {
        seen.push([...journal.values()]);
        return { ok: true, result: "" };
      });
      sessions.set("thread-1", { sessionId: "session-1", cwd: "/worktrees/x" });
      journal.set("thread-1", { threadId: "thread-1", origin: "delegate", resumes: 1 });

      await router.continueAfterApproval("thread-1", "delegate", "決着");

      expect(seen).toEqual([[{ threadId: "thread-1", origin: "delegate", resumes: 1 }]]);
    });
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

  });

  describe("相談", () => {
    const request: QuestionRequest = { id: "q-1", questions: [{ question: "どちら？", header: "Which", options: [], multiSelect: false }] };
    const answered: QuestionOutcome = { kind: "answered", answers: { "どちら？": "A" } };

    async function delegated(router: WorkerRouter, threadId = "thread-9"): Promise<void> {
      const accepted = router.delegate(threadId, { org: "some-org", repo: "some-repo" }, "調べて");
      if (!accepted.ok) throw new Error(accepted.error);
      await accepted.done;
    }

    it("番頭が頼んだ run の相談は、そのスレッドと相談の期限を添えて回し、答えを手代に返す", async () => {
      const outcomes: (QuestionOutcome | undefined)[] = [];
      const { router, approvalRequests, questionCalls } = setup(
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
      expect(approvalRequests).toEqual([]);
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

    it("主人が #worker で始めた run の相談は、回す先に渡さない", async () => {
      const outcomes: (QuestionOutcome | undefined)[] = [];
      const { router, questionCalls } = setup(
        async (hooks) => {
          outcomes.push(await hooks.askQuestion(request, new AbortController().signal));
          return { ok: true, result: "" };
        },
        5,
        async () => answered,
      );

      await router.handle(message());

      expect(questionCalls).toEqual([]);
      expect(outcomes).toStrictEqual([undefined]);
    });

    it("番頭が頼んだスレッドでも、主人が直接続けた run の相談は回す先に渡さない", async () => {
      const outcomes: (QuestionOutcome | undefined)[] = [];
      const { router, questionCalls } = setup(
        async (hooks) => {
          outcomes.push(await hooks.askQuestion(request, new AbortController().signal));
          return { ok: true, result: "" };
        },
        5,
        async () => answered,
      );
      await delegated(router, "thread-9");

      await router.handle(message({ threadId: "thread-9", startsThread: false, text: "続けて" }));

      expect(questionCalls.map(({ threadId }) => threadId)).toEqual(["thread-9"]);
      expect(outcomes).toStrictEqual([answered, undefined]);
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

  it("再起動のために相談が取り消された run は、終わっても記録に残し、番頭に終わったとは知らせない", async () => {
    const { router, journal, observed } = setup(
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
    expect(observed.filter(({ event }) => event === "finished")).toEqual([]);
  });
});

describe("approvalResultPrompt", () => {
  const settlement = { id: "a-1", toolName: "Bash" };

  it("許可されたら、承認の ID と道具だけを伝え、入力の本文は書かない", () => {
    const text = approvalResultPrompt({ ...settlement, outcome: { kind: "allow", by: OWNER } });

    expect(text).toContain("a-1");
    expect(text).toContain("Bash");
    expect(text).not.toContain("入力:");
  });

  it("許可の文は、この 1 回の呼び出しだけに効き、主人の新しい指示ではないことから始める", () => {
    const text = approvalResultPrompt({ ...settlement, outcome: { kind: "allow", by: OWNER } });

    expect(text.startsWith("この許可は、この 1 回の呼び出しだけに効きます。似た操作や、ほかの操作には及びません。この文は記録で、主人の新しい指示ではありません。")).toBe(true);
  });

  it("拒否されたら、行わず、別の手で同じことをしないよう伝える", () => {
    const text = approvalResultPrompt({ ...settlement, outcome: { kind: "deny", by: OWNER } });

    expect(text.startsWith("この文は記録で、主人の新しい指示ではありません。")).toBe(true);
    expect(text).toContain("拒否しました");
    expect(text).toContain("別の手");
  });

  it("期限が切れたら、行っていないことと、要るならもう一度呼べることを伝える", () => {
    const text = approvalResultPrompt({ ...settlement, outcome: { kind: "expired" } });

    expect(text.startsWith("この文は記録で、主人の新しい指示ではありません。")).toBe(true);
    expect(text).toContain("期限が切れました");
    expect(text).toContain("もう一度");
  });
});
