import { describe, expect, it } from "bun:test";
import { ProgressTracker } from "../../src/worker/progress";

function assistant(content: unknown[]) {
  return { type: "assistant", message: { content } };
}

function toolResult(toolUseId: string, isError = false) {
  return { type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: isError }] } };
}

describe("ProgressTracker", () => {
  it("担当の文章は、そのまま文章として出す", () => {
    const tracker = new ProgressTracker();

    expect(tracker.read(assistant([{ type: "text", text: "調べます" }]))).toEqual([{ kind: "text", text: "調べます" }]);
  });

  it("ツールの呼び出しは、ツール名と入力の要約つきで開始として出す", () => {
    const tracker = new ProgressTracker();

    const events = tracker.read(assistant([{ type: "tool_use", id: "t-1", name: "Read", input: { file_path: "README.md" } }]));

    expect(events).toEqual([{ kind: "tool-started", id: "t-1", name: "Read", summary: '{"file_path":"README.md"}' }]);
  });

  it("ツールの結果は、開始したときのツール名で終了として出す", () => {
    const tracker = new ProgressTracker();
    tracker.read(assistant([{ type: "tool_use", id: "t-1", name: "Read", input: {} }]));

    expect(tracker.read(toolResult("t-1"))).toContainEqual({ kind: "tool-finished", id: "t-1", name: "Read", ok: true });
    expect(tracker.read(toolResult("t-1", true))).toContainEqual({ kind: "tool-finished", id: "t-1", name: "Read", ok: false });
  });

  it("推論（thinking）の中身は会話の場に出さない", () => {
    const tracker = new ProgressTracker();

    expect(JSON.stringify(tracker.read(assistant([{ type: "thinking", thinking: "秘密の推論" }])))).not.toContain("秘密の推論");
  });

  it("動き始めたときは、考え中として出す", () => {
    const tracker = new ProgressTracker();

    expect(tracker.read({ type: "system", subtype: "init" })).toEqual([{ kind: "thinking" }]);
  });

  it("推論のブロックが届いたら、考え中として出す", () => {
    const tracker = new ProgressTracker();

    expect(tracker.read(assistant([{ type: "thinking", thinking: "..." }]))).toEqual([{ kind: "thinking" }]);
  });

  it("呼んだツールの結果がすべてそろったら、次を考え始めたとして考え中を出す", () => {
    const tracker = new ProgressTracker();
    tracker.read(assistant([
      { type: "tool_use", id: "t-1", name: "Read", input: {} },
      { type: "tool_use", id: "t-2", name: "Grep", input: {} },
    ]));

    expect(tracker.read(toolResult("t-1"))).toEqual([{ kind: "tool-finished", id: "t-1", name: "Read", ok: true }]);
    expect(tracker.read(toolResult("t-2"))).toEqual([{ kind: "tool-finished", id: "t-2", name: "Grep", ok: true }, { kind: "thinking" }]);
  });

  it("長い入力の要約は切り詰める", () => {
    const tracker = new ProgressTracker();

    const [event] = tracker.read(assistant([{ type: "tool_use", id: "t-1", name: "Write", input: { content: "x".repeat(1000) } }]));

    expect(event?.kind === "tool-started" && event.summary.length).toBeLessThanOrEqual(200);
  });

  it("関係ないメッセージからは何も出さない", () => {
    const tracker = new ProgressTracker();

    expect(tracker.read({ type: "system", subtype: "status" })).toEqual([]);
    expect(tracker.read({ type: "rate_limit_event" })).toEqual([]);
  });
});
