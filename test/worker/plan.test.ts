import { describe, expect, it } from "bun:test";
import { planRun } from "../../src/worker/plan";
import type { WorkerMessage } from "../../src/worker/message";

function message(overrides: Partial<WorkerMessage> = {}): WorkerMessage {
  return { threadId: "thread-1", authorId: "owner-1", text: "調べて", startsThread: true, ...overrides };
}

describe("planRun", () => {
  it("スレッドを始める投稿では、新しいセッションを始める", () => {
    const known = new Map<string, string>();

    const plan = planRun(message({ startsThread: true }), known, () => "session-new");

    expect(plan).toEqual({ kind: "start", sessionId: "session-new" });
  });

  it("既知のスレッドへの返信では、そのセッションを再開する", () => {
    const known = new Map([["thread-1", "session-1"]]);

    const plan = planRun(message({ startsThread: false }), known, () => "session-new");

    expect(plan).toEqual({ kind: "resume", sessionId: "session-1" });
  });

  it("対応の無いスレッドへの返信は無視する", () => {
    const known = new Map<string, string>();

    const plan = planRun(message({ startsThread: false }), known, () => "session-new");

    expect(plan).toEqual({ kind: "ignore", reason: "unknown-thread" });
  });
});
