import { describe, expect, it } from "bun:test";
import { describeOutcome, toStreamChunk } from "../../../src/adapters/chat/render";

describe("toStreamChunk", () => {
  it("文章は段落として流す", () => {
    expect(toStreamChunk({ kind: "text", text: "読みます" })).toEqual({ type: "markdown_text", text: "読みます\n\n" });
  });

  it("ツールの開始は、ツール名と入力の要約つきの実行中のタスクにする", () => {
    expect(toStreamChunk({ kind: "tool-started", id: "t-1", name: "Read", summary: '{"file_path":"a"}' })).toEqual({
      type: "task_update",
      id: "t-1",
      title: "Read",
      details: '{"file_path":"a"}',
      status: "in_progress",
    });
  });

  it("ツールの終了は、同じタスクを完了かエラーにする", () => {
    expect(toStreamChunk({ kind: "tool-finished", id: "t-1", name: "Read", ok: true })).toEqual({
      type: "task_update",
      id: "t-1",
      title: "Read",
      status: "complete",
    });
    expect(toStreamChunk({ kind: "tool-finished", id: "t-1", name: "Read", ok: false })).toMatchObject({ status: "error" });
  });
});

describe("describeOutcome", () => {
  it("判断の結果を言葉にする（承認できるのは主人だけなので、決めたのは主人）", () => {
    expect(describeOutcome({ kind: "allow", by: "U-owner" })).toBe("✅ 主人が許可しました");
    expect(describeOutcome({ kind: "deny", by: "U-owner" })).toBe("❌ 主人が拒否しました");
    expect(describeOutcome({ kind: "expired" })).toBe("⌛ 判断がないまま期限が切れました（実行していません）");
  });
});
