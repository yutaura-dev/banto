import { describe, expect, it } from "bun:test";
import { CONTINUED_MARK, postInPieces, splitForMessage } from "../../../src/adapters/chat/split-text";

describe("splitForMessage", () => {
  it("上限に収まる文はそのまま 1 つで返す", () => {
    expect(splitForMessage("短い報告", 100)).toEqual(["短い報告"]);
  });

  it("上限を超える文は、どれも上限に収まるように段落の切れ目で分け、続きがあることを書き添える", () => {
    const paragraphs = Array.from({ length: 10 }, (_, i) => `段落${i}`.padEnd(30, "あ"));
    const text = paragraphs.join("\n\n");

    const pieces = splitForMessage(text, 100);

    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(100);
    for (const piece of pieces.slice(0, -1)) expect(piece.endsWith(CONTINUED_MARK)).toBe(true);
    expect(pieces.at(-1)?.endsWith(CONTINUED_MARK)).toBe(false);
    const rejoined = pieces.map((piece) => piece.replace(CONTINUED_MARK, "")).join("");
    expect(rejoined.replace(/\s+/g, "")).toBe(text.replace(/\s+/g, ""));
  });

  it("改行の無い長い文も、上限ごとに切って全文を残す", () => {
    const text = "あ".repeat(250);

    const pieces = splitForMessage(text, 100);

    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(100);
    expect(pieces.map((piece) => piece.replace(CONTINUED_MARK, "")).join("")).toBe(text);
  });

  it("コードブロックの途中で分けるときは、前を閉じて次で開き直す", () => {
    const code = Array.from({ length: 20 }, (_, i) => `line ${i}`).join("\n");
    const text = "前置き\n\n```ts\n" + code + "\n```\n\n後書き";

    const pieces = splitForMessage(text, 80);

    for (const piece of pieces) {
      expect(piece.length).toBeLessThanOrEqual(80);
      expect((piece.match(/^```/gm) ?? []).length % 2).toBe(0);
    }
    expect(pieces.some((piece, i) => i > 0 && piece.startsWith("```ts\n"))).toBe(true);
  });

  it("コードブロックの開きの行が上限より長くても、分け終わる", () => {
    const text = "```" + "x".repeat(500) + "\n" + "y".repeat(500);

    const pieces = splitForMessage(text, 80);

    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(80);
    expect(pieces.length).toBeLessThan(40);
  });

  it("サロゲートペアの途中では切らない", () => {
    const text = "😀".repeat(100);

    const pieces = splitForMessage(text, 51);

    expect(pieces.map((piece) => piece.replace(CONTINUED_MARK, "")).join("")).toBe(text);
    for (const piece of pieces) expect(piece.replace(CONTINUED_MARK, "").length % 2).toBe(0);
  });
});

describe("postInPieces", () => {
  it("長い文は分けた順に 1 つずつ投稿し、前の投稿が終わるまで次を出さない", async () => {
    const posted: string[] = [];
    let inFlight = 0;

    await postInPieces("あ".repeat(250), 100, async (piece) => {
      inFlight++;
      expect(inFlight).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 1));
      posted.push(piece);
      inFlight--;
    });

    expect(posted.length).toBe(splitForMessage("あ".repeat(250), 100).length);
    expect(posted.map((piece) => piece.replace(CONTINUED_MARK, "")).join("")).toBe("あ".repeat(250));
  });
});
