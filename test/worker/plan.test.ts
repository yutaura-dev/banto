import { describe, expect, it } from "bun:test";
import type { WorkerMessage } from "../../src/worker/message";
import { planRun, type WorkerSession } from "../../src/worker/plan";

const SESSION: WorkerSession = { sessionId: "session-1", cwd: "/worktrees/some-org/some-repo/session-1" };

function message(overrides: Partial<WorkerMessage> = {}): WorkerMessage {
  return { threadId: "thread-1", authorId: "owner", text: "[some-org/some-repo] 調べて", startsThread: true, ...overrides };
}

const lookup = (sessions: Record<string, WorkerSession>) => ({ get: (threadId: string) => sessions[threadId] });

describe("planRun", () => {
  it("リポジトリを指定してスレッドを始めると、新しいセッションをそのリポジトリで始める", () => {
    expect(planRun(message(), lookup({}), () => "session-new")).toEqual({
      kind: "start",
      sessionId: "session-new",
      target: { org: "some-org", repo: "some-repo" },
      prompt: "調べて",
    });
  });

  it("リポジトリの指定が無いか読めないときは、指定を求める", () => {
    expect(planRun(message({ text: "調べて" }), lookup({}), () => "session-new")).toEqual({ kind: "ask-target", reason: "missing" });
    expect(planRun(message({ text: "[../x] 調べて" }), lookup({}), () => "session-new")).toEqual({ kind: "ask-target", reason: "invalid" });
  });

  it("スレッドへの返信は、記録してある作業ディレクトリでセッションを再開する", () => {
    expect(planRun(message({ startsThread: false, text: "続けて" }), lookup({ "thread-1": SESSION }), () => "session-new")).toEqual({
      kind: "resume",
      session: SESSION,
      prompt: "続けて",
    });
  });

  it("対応の無いスレッドへの返信では、何もしない", () => {
    expect(planRun(message({ startsThread: false }), lookup({}), () => "session-new")).toEqual({ kind: "ignore", reason: "unknown-thread" });
  });
});
