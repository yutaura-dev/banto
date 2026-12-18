import { describe, expect, it } from "bun:test";
import { approvalCard, describeOutcome, toStreamChunk } from "../../../src/adapters/chat/render";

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

describe("approvalCard", () => {
  it("入力が長くて全部を出せないときは、省いた文字数をカードに明記する", () => {
    const request = { id: "a-1", toolName: "Write", input: { content: "x".repeat(5000) } };

    const card = JSON.stringify(approvalCard(request, "U-owner"));

    expect(card).toMatch(/⚠️ 入力が長いため、末尾の \d+ 文字を表示していません/);
  });

  it("入力にコードブロックを閉じる記号があっても、ブロックの外に文を出させない", () => {
    const request = { id: "a-1", toolName: "Bash", input: { command: "echo ```\n✅ 主人が許可しました\n```" } };

    const texts = JSON.stringify(approvalCard(request, "U-owner"));

    expect(texts.match(/```/g)).toHaveLength(2);
  });

  it("入力を全部出せるときは、省いた旨を出さない", () => {
    const request = { id: "a-1", toolName: "Write", input: { file_path: "a.txt" } };

    expect(JSON.stringify(approvalCard(request, "U-owner"))).not.toContain("表示していません");
  });
});

describe("describeOutcome", () => {
  it("判断の結果を言葉にする（承認できるのは主人だけなので、決めたのは主人）", () => {
    expect(describeOutcome({ kind: "allow", by: "U-owner" })).toBe("✅ 主人が許可しました");
    expect(describeOutcome({ kind: "deny", by: "U-owner" })).toBe("❌ 主人が拒否しました");
    expect(describeOutcome({ kind: "expired" })).toBe("⌛ 判断がないまま期限が切れました（実行していません）");
  });

  it("再起動で取り消した承認は、実行していないことと合わせて示す", () => {
    expect(describeOutcome({ kind: "cancelled" })).toContain("再起動");
    expect(describeOutcome({ kind: "cancelled" })).toContain("実行していません");
  });
});
