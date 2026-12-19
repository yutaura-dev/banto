import { describe, expect, it } from "bun:test";
import { cardToBlockKit, cardToFallbackText } from "@chat-adapter/slack";
import { approvalCard, describeOutcome, settledApprovalCard } from "../../../src/adapters/chat/render";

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

  it("入力のメンションやリンクの記法は、Slack で効かないようにエスケープして見せる", () => {
    const request = { id: "a-1", toolName: "T", input: { name: "<!channel> & <@U1>" } };

    const text = JSON.stringify(cardToBlockKit(approvalCard(request, "U-owner")));

    expect(text).toContain("&lt;!channel&gt; &amp; &lt;@U1&gt;");
    expect(text).not.toContain("<!channel>");
  });

  it("入力を全部出せるときは、省いた旨を出さない", () => {
    const request = { id: "a-1", toolName: "Write", input: { file_path: "a.txt" } };

    expect(JSON.stringify(approvalCard(request, "U-owner"))).not.toContain("表示していません");
  });
});

describe("承認のカードの主人へのメンション", () => {
  const request = { id: "a-1", toolName: "Bash", input: { command: "ls" } };

  it("判断を待つカードは、本文の頭で主人にメンションする", () => {
    const blocks = cardToBlockKit(approvalCard(request, "U0OWNER")) as { type: string; text?: { type: string; text: string } }[];

    const firstBody = blocks.find((block) => block.type === "section");
    expect(firstBody?.text).toEqual({ type: "mrkdwn", text: "<@U0OWNER>" });
  });

  it("通知に使われるカードの代わりの文にもメンションが入る", () => {
    expect(cardToFallbackText(approvalCard(request, "U0OWNER"))).toContain("<@U0OWNER>");
  });

  it("決着したあとのカードにはメンションを残さない", () => {
    const settled = settledApprovalCard(request, { kind: "allow", by: "U0OWNER" });

    expect(JSON.stringify(cardToBlockKit(settled))).not.toContain("<@");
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
