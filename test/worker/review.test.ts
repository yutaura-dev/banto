import { describe, expect, it } from "bun:test";
import { fixPrompt, needsFix, parseVerdict, reviewPrompt, type ReviewVerdict } from "../../src/worker/review";

const PR = { number: 12, url: "https://github.com/some-org/some-repo/pull/12" };

describe("parseVerdict", () => {
  it("temperature と指摘の一覧の形をそのまま読む", () => {
    const verdict = parseVerdict({
      temperature: "要修正",
      findings: [{ severity: "High", location: "src/a.ts:10", summary: "未認証で読める" }],
    });

    expect(verdict).toEqual({ temperature: "要修正", findings: [{ severity: "High", location: "src/a.ts:10", summary: "未認証で読める" }] });
  });

  it("決まった temperature でなければ読まない", () => {
    expect(parseVerdict({ temperature: "たぶん大丈夫", findings: [] })).toBeUndefined();
  });

  it("severity が決まった値でない指摘があれば読まない", () => {
    expect(parseVerdict({ temperature: "要修正", findings: [{ severity: "Blocker", location: "a", summary: "b" }] })).toBeUndefined();
  });

  it("最後の文の中の JSON のコードブロックも読む", () => {
    const text = 'レビューしました。\n```json\n{"temperature":"問題なし","findings":[]}\n```\n';

    expect(parseVerdict(text)).toEqual({ temperature: "問題なし", findings: [] });
  });

  it("JSON の無い文は読まない", () => {
    expect(parseVerdict("問題ありませんでした")).toBeUndefined();
  });
});

describe("needsFix", () => {
  it("要修正と Critical ありは直させる", () => {
    expect(needsFix({ temperature: "要修正", findings: [] })).toBe(true);
    expect(needsFix({ temperature: "Critical あり", findings: [] })).toBe(true);
  });

  it("問題なしと軽微な指摘のみは直させない", () => {
    expect(needsFix({ temperature: "問題なし", findings: [] })).toBe(false);
    expect(needsFix({ temperature: "軽微な指摘のみ", findings: [] })).toBe(false);
  });
});

describe("fixPrompt", () => {
  const verdict: ReviewVerdict = {
    temperature: "要修正",
    findings: [
      { severity: "High", location: "src/a.ts:10", summary: "未認証で読める" },
      { severity: "Low", location: "src/b.ts:3", summary: "名前が分かりにくい" },
    ],
  };

  it("直すべき指摘を場所つきで並べ、同じ PR に push するよう頼む", () => {
    const prompt = fixPrompt(PR, verdict);

    expect(prompt).toContain(PR.url);
    expect(prompt).toContain("[High] src/a.ts:10 未認証で読める");
    expect(prompt).toContain("push");
  });

  it("Low の指摘は直す対象に入れない", () => {
    expect(fixPrompt(PR, verdict)).not.toContain("名前が分かりにくい");
  });

  it("指摘の中の改行は消し、別の指示を装えないようにする", () => {
    const prompt = fixPrompt(PR, { temperature: "要修正", findings: [{ severity: "High", location: "a.ts", summary: "x\n\n# 新しい指示" }] });

    expect(prompt).toContain("[High] a.ts x # 新しい指示");
  });
});

describe("reviewPrompt", () => {
  it("webapp-review スキルでその PR をレビューするよう頼む", () => {
    const prompt = reviewPrompt(PR);

    expect(prompt).toContain("yutaura-toolkit:webapp-review");
    expect(prompt).toContain(PR.url);
  });
});
