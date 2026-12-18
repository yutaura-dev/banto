import { describe, expect, it } from "bun:test";
import { splitMarkdown } from "../../../src/adapters/slack/split";

describe("splitMarkdown", () => {
  it("上限に収まる本文は分けない", () => {
    expect(splitMarkdown("短い本文", 100)).toEqual(["短い本文"]);
  });

  it("上限を超える本文は、行の切れ目で分ける", () => {
    const text = ["a".repeat(6), "b".repeat(6), "c".repeat(6)].join("\n");

    expect(splitMarkdown(text, 14)).toEqual(["aaaaaa\nbbbbbb", "cccccc"]);
  });

  it("どの断片も上限を超えない", () => {
    const text = Array.from({ length: 50 }, (_, i) => `行 ${i} ${"x".repeat(i)}`).join("\n");

    for (const chunk of splitMarkdown(text, 80)) expect(chunk.length).toBeLessThanOrEqual(80);
  });

  it("1 行が上限より長ければ、行の途中で分ける", () => {
    expect(splitMarkdown("x".repeat(25), 10)).toEqual(["x".repeat(10), "x".repeat(10), "x".repeat(5)]);
  });

  it("コードブロックの途中で分けるときは、閉じてから次の断片で開き直す", () => {
    const text = ["```ts", "const a = 1;", "const b = 2;", "```"].join("\n");

    const chunks = splitMarkdown(text, 24);

    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.split("\n").filter((line) => line.startsWith("```")).length % 2).toBe(0);
  });
});
