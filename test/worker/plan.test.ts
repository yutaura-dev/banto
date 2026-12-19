import { describe, expect, it } from "bun:test";
import type { WorkerMessage } from "../../src/worker/message";
import { planRun, type WorkerSession } from "../../src/worker/plan";

const SESSION: WorkerSession = { sessionId: "session-1", cwd: "/worktrees/some-org/some-repo/session-1" };

function message(overrides: Partial<WorkerMessage> = {}): WorkerMessage {
  return { threadId: "thread-1", authorId: "owner", text: "[some-org/some-repo] 調べて", startsThread: true, ...overrides };
}

const ALLOWED_ORGS = new Set(["some-org"]);

function deps(sessions: Record<string, WorkerSession> = {}) {
  return { sessions: { get: (threadId: string) => sessions[threadId] }, newSessionId: () => "session-new", allowedOrgs: ALLOWED_ORGS };
}

describe("planRun", () => {
  it("リポジトリを指定してスレッドを始めると、新しいセッションをそのリポジトリで始める", () => {
    expect(planRun(message(), deps())).toEqual({
      kind: "start",
      sessionId: "session-new",
      target: { org: "some-org", repo: "some-repo" },
      prompt: "調べて",
    });
  });

  it("リポジトリの指定が無いか読めないときは、指定を求める", () => {
    expect(planRun(message({ text: "調べて" }), deps())).toEqual({ kind: "ask-target", reason: "missing" });
    expect(planRun(message({ text: "[../x] 調べて" }), deps())).toEqual({ kind: "ask-target", reason: "invalid" });
  });

  it("許可リストに無い org を指定すると、担当を始めずに断る", () => {
    expect(planRun(message({ text: "[other-org/some-repo] 調べて" }), deps())).toEqual({ kind: "refuse-org", org: "other-org" });
  });

  it("許可リストの org でも、担当の定義の repos に無いリポジトリなら断る", () => {
    const plan = planRun(message(), { ...deps(), allowsRepo: (target) => target.repo !== "some-repo" });

    expect(plan).toEqual({ kind: "refuse-repo", org: "some-org", repo: "some-repo" });
  });

  it("スレッドへの返信でも、作業場所のリポジトリが担当の定義の repos から外れていれば断る", () => {
    const plan = planRun(message({ startsThread: false, text: "続けて" }), {
      ...deps({ "thread-1": SESSION }),
      allowsRepo: () => false,
      sessionTarget: () => ({ org: "some-org", repo: "some-repo" }),
    });

    expect(plan).toEqual({ kind: "refuse-repo", org: "some-org", repo: "some-repo" });
  });

  it("スレッドへの返信で、作業場所の形からリポジトリが分からなければ、repos を確かめられないので断る", () => {
    const plan = planRun(message({ startsThread: false, text: "続けて" }), {
      ...deps({ "thread-1": SESSION }),
      allowsRepo: () => true,
      sessionTarget: () => undefined,
    });

    expect(plan).toEqual({ kind: "refuse-unknown-repo" });
  });

  it("スレッドへの返信で、作業場所のリポジトリが repos に入っていれば再開する", () => {
    const plan = planRun(message({ startsThread: false, text: "続けて" }), {
      ...deps({ "thread-1": SESSION }),
      allowsRepo: () => true,
      sessionTarget: () => ({ org: "some-org", repo: "some-repo" }),
    });

    expect(plan.kind).toBe("resume");
  });

  it("org は大文字小文字を区別せずに許可リストと照らす", () => {
    expect(planRun(message({ text: "[Some-Org/some-repo] 調べて" }), deps()).kind).toBe("start");
  });

  it("スレッドへの返信は、記録してある作業ディレクトリでセッションを再開する", () => {
    expect(planRun(message({ startsThread: false, text: "続けて" }), deps({ "thread-1": SESSION }))).toEqual({
      kind: "resume",
      session: SESSION,
      prompt: "続けて",
    });
  });

  it("対応の無いスレッドへの返信では、何もしない", () => {
    expect(planRun(message({ startsThread: false }), deps())).toEqual({ kind: "ignore", reason: "unknown-thread" });
  });
});
