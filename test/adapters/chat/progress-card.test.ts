import { describe, expect, it } from "bun:test";
import { ProgressCard } from "../../../src/adapters/chat/progress-card";

describe("ProgressCard", () => {
  it("考え始めたら、考え中のカードを出す", () => {
    const card = new ProgressCard();

    expect(card.push({ kind: "thinking" })).toEqual([{ type: "task_update", id: "progress-1", title: "考え中…", status: "in_progress" }]);
  });

  it("考え中が続けて届いても、同じ表示を送り直さない", () => {
    const card = new ProgressCard();
    card.push({ kind: "thinking" });

    expect(card.push({ kind: "thinking" })).toEqual([]);
  });

  it("ツールを呼んだら、カードの見出しを実行中のツールにし、呼んだことを 1 行足す", () => {
    const card = new ProgressCard();

    expect(card.push({ kind: "tool-started", id: "t-1", name: "Read", summary: '{"file_path":"a"}' })).toEqual([
      { type: "task_update", id: "progress-1", title: "Read を実行中", details: '▸ Read {"file_path":"a"}\n', status: "in_progress" },
    ]);
  });

  it("ツールが成功しても、新しい行は足さない", () => {
    const card = new ProgressCard();
    card.push({ kind: "tool-started", id: "t-1", name: "Read", summary: "{}" });

    expect(card.push({ kind: "tool-finished", id: "t-1", name: "Read", ok: true })).toEqual([]);
  });

  it("ツールが失敗したら、失敗したことを 1 行足す", () => {
    const card = new ProgressCard();
    card.push({ kind: "tool-started", id: "t-1", name: "Bash", summary: "{}" });

    expect(card.push({ kind: "tool-finished", id: "t-1", name: "Bash", ok: false })).toEqual([
      { type: "task_update", id: "progress-1", title: "Bash が失敗しました", details: "✗ Bash が失敗しました\n", status: "in_progress" },
    ]);
  });

  it("手代が文章を書いたら、それまでのカードを完了の形にしてから文章を流す", () => {
    const card = new ProgressCard();
    card.push({ kind: "tool-started", id: "t-1", name: "Read", summary: "{}" });
    card.push({ kind: "tool-started", id: "t-2", name: "Grep", summary: "{}" });

    expect(card.push({ kind: "text", text: "読みました" })).toEqual([
      { type: "task_update", id: "progress-1", title: "道具を 2 回使いました", status: "complete" },
      { type: "markdown_text", text: "読みました\n\n" },
    ]);
  });

  it("文章のあとに動き始めたら、新しいカードを出す", () => {
    const card = new ProgressCard();
    card.push({ kind: "thinking" });
    card.push({ kind: "text", text: "読みます" });

    expect(card.push({ kind: "thinking" })).toEqual([{ type: "task_update", id: "progress-2", title: "考え中…", status: "in_progress" }]);
  });

  it("ツールを使わずに書いたカードは、考えたこととして閉じる", () => {
    const card = new ProgressCard();
    card.push({ kind: "thinking" });

    expect(card.push({ kind: "text", text: "はい" })[0]).toEqual({ type: "task_update", id: "progress-1", title: "考えました", status: "complete" });
  });

  it("カードを開いていないときの文章は、そのまま流す", () => {
    const card = new ProgressCard();

    expect(card.push({ kind: "text", text: "はい" })).toEqual([{ type: "markdown_text", text: "はい\n\n" }]);
  });

  it("閉じるときは、開いているカードを完了の形にする", () => {
    const card = new ProgressCard();
    card.push({ kind: "tool-started", id: "t-1", name: "Read", summary: "{}" });

    expect(card.finish()).toEqual([{ type: "task_update", id: "progress-1", title: "道具を 1 回使いました", status: "complete" }]);
    expect(card.finish()).toEqual([]);
  });

  it("入力の要約は 1 行に収め、改行とバッククォートを落とす", () => {
    const card = new ProgressCard();

    const [chunk] = card.push({ kind: "tool-started", id: "t-1", name: "Bash", summary: "`echo a`\n".repeat(50) });

    const details = chunk?.type === "task_update" ? (chunk.details ?? "") : "";
    expect(details).not.toContain("`");
    expect(details.trimEnd()).not.toContain("\n");
    expect(details.length).toBeLessThanOrEqual(256);
  });

  it("1 枚のカードに積む行には上限があり、超えたら省いたことを 1 度だけ伝える", () => {
    const card = new ProgressCard();
    const details: string[] = [];
    for (let i = 0; i < 100; i++) {
      for (const chunk of card.push({ kind: "tool-started", id: `t-${i}`, name: "Read", summary: "{}" })) {
        if (chunk.type === "task_update" && chunk.details !== undefined) details.push(chunk.details);
      }
    }

    expect(details.length).toBeLessThan(100);
    expect(details.filter((line) => line.includes("省きます"))).toHaveLength(1);
  });
});
