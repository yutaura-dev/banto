import { describe, expect, it } from "bun:test";
import { createContinueHandler } from "../../src/main/continue";
import type { ContinueCheck, DelegateResult } from "../../src/worker/router";

const THREAD = "slack:C-worker:1700000000.000100";

function setup(options: { check?: ContinueCheck; result?: DelegateResult; noteFails?: boolean } = {}) {
  const steps: string[] = [];
  const notes: { threadId: string; text: string }[] = [];
  const continued: { threadId: string; prompt: string }[] = [];
  const tracked: string[] = [];
  const handler = createContinueHandler({
    check: (threadId) => {
      steps.push(`check-${threadId}`);
      return options.check ?? { ok: true };
    },
    noteInThread: async (threadId, text) => {
      steps.push("note");
      if (options.noteFails) throw new Error("Slack が落ちています");
      notes.push({ threadId, text });
    },
    continueThread: (threadId, prompt) => {
      steps.push("continue");
      continued.push({ threadId, prompt });
      return options.result ?? { ok: true, done: Promise.resolve() };
    },
    track: (threadId) => void tracked.push(threadId),
  });
  return { handler, steps, notes, continued, tracked };
}

describe("createContinueHandler", () => {
  it("チーフの依頼をスレッドに残してから、そのスレッドの担当を続け、報告をチーフに戻す対象として覚える", async () => {
    const { handler, steps, notes, continued, tracked } = setup();

    const result = await handler({ thread_id: THREAD, prompt: "テストを直して" });

    expect(steps).toEqual([`check-${THREAD}`, "note", "continue"]);
    expect(notes).toEqual([{ threadId: THREAD, text: expect.stringContaining("テストを直して") }]);
    expect(continued).toEqual([{ threadId: THREAD, prompt: "テストを直して" }]);
    expect(tracked).toEqual([THREAD]);
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result.content)).toContain("worker-report");
  });

  it("続けられないスレッドなら、スレッドに何も残さず、担当も動かさずに理由を返す", async () => {
    const { handler, notes, continued, tracked } = setup({ check: { ok: false, reason: "still-running", error: "まだ動いています" } });

    const result = await handler({ thread_id: THREAD, prompt: "直して" });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("まだ動いています");
    expect(notes).toEqual([]);
    expect(continued).toEqual([]);
    expect(tracked).toEqual([]);
  });

  it("依頼が空なら、何もせずに断る", async () => {
    const { handler, steps } = setup();

    const result = await handler({ thread_id: THREAD, prompt: "   " });

    expect(result.isError).toBe(true);
    expect(steps).toEqual([]);
  });

  it("スレッドに依頼を残せなければ、記録の無い依頼で担当を動かさない", async () => {
    const { handler, continued } = setup({ noteFails: true });

    const result = await handler({ thread_id: THREAD, prompt: "直して" });

    expect(result.isError).toBe(true);
    expect(continued).toEqual([]);
  });

  it("残したあとで続けられなくなったら、そのことをスレッドに一言残して理由を返す", async () => {
    const { handler, notes, tracked } = setup({ result: { ok: false, error: "まだ動いています" } });

    const result = await handler({ thread_id: THREAD, prompt: "直して" });

    expect(result.isError).toBe(true);
    expect(notes.at(-1)?.text).toContain("続けられませんでした");
    expect(tracked).toEqual([]);
  });
});
