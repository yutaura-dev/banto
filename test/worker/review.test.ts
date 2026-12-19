import { describe, expect, it } from "bun:test";
import { escalationReasons, fixPrompt, needsFix, parseVerdict, REVIEW_OUTPUT_SCHEMA, REVIEWER_INSTRUCTIONS, reviewPrompt, type ReviewVerdict } from "../../src/worker/review";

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

  it("escalate が true なら、主人に相談する理由を読む", () => {
    const verdict = parseVerdict({ temperature: "要修正", findings: [], escalate: true, escalation_reason: "認可の仕組みを作り直すかの判断が要る" });

    expect(verdict).toEqual({ temperature: "要修正", findings: [], escalation: "認可の仕組みを作り直すかの判断が要る" });
  });

  it("escalate が false なら、相談の理由を持たない", () => {
    expect(parseVerdict({ temperature: "問題なし", findings: [], escalate: false, escalation_reason: "" })).toEqual({ temperature: "問題なし", findings: [] });
  });

  it("escalate が true で理由が空なら、理由が書かれていないことを理由にする", () => {
    expect(parseVerdict({ temperature: "要修正", findings: [], escalate: true, escalation_reason: " " })?.escalation).toBe("（レビュー役は理由を書いていません）");
  });

  it("記録から読み直した相談の理由も読む", () => {
    expect(parseVerdict({ temperature: "要修正", findings: [], escalation: "方針の判断が要る" })?.escalation).toBe("方針の判断が要る");
  });

  it("JSON の無い文は読まない", () => {
    expect(parseVerdict("問題ありませんでした")).toBeUndefined();
  });
});

describe("REVIEW_OUTPUT_SCHEMA", () => {
  it("主人に相談すべきかと、その理由を必ず返させる", () => {
    const schema = REVIEW_OUTPUT_SCHEMA as { properties: Record<string, unknown>; required: string[] };

    expect(schema.properties.escalate).toEqual({ type: "boolean", description: expect.any(String) });
    expect(schema.properties.escalation_reason).toEqual({ type: "string", description: expect.any(String) });
    expect(schema.required).toEqual(expect.arrayContaining(["escalate", "escalation_reason"]));
  });
});

describe("REVIEWER_INSTRUCTIONS", () => {
  it("設計の根幹・方針の判断・Critical/High を残す場合に escalate を true にするよう伝える", () => {
    expect(REVIEWER_INSTRUCTIONS).toContain("escalate");
    expect(REVIEWER_INSTRUCTIONS).toContain("設計の根幹");
    expect(REVIEWER_INSTRUCTIONS).toContain("方針の判断");
    expect(REVIEWER_INSTRUCTIONS).toContain("Critical か High");
  });
});

describe("escalationReasons", () => {
  const PR_REF = { number: 1, url: "https://github.com/o/r/pull/1" };

  it("直すべき指摘が無く、レビュー役も相談を求めなければ、相談しない", () => {
    expect(escalationReasons({ pr: PR_REF, rounds: 1, fixes: 0, verdict: { temperature: "軽微な指摘のみ", findings: [{ severity: "Low", location: "a", summary: "b" }] } })).toEqual([]);
  });

  it("レビュー役が相談を求めたら、その理由で相談する", () => {
    expect(escalationReasons({ pr: PR_REF, rounds: 1, fixes: 0, verdict: { temperature: "問題なし", findings: [], escalation: "設計の根幹に関わる" } })).toEqual(["設計の根幹に関わる"]);
  });

  it("上限まで直させても直すべき指摘が残ったら相談する", () => {
    const reasons = escalationReasons({ pr: PR_REF, rounds: 3, fixes: 2, verdict: { temperature: "要修正", findings: [{ severity: "Medium", location: "a", summary: "b" }] } });

    expect(reasons).toEqual(["2 回直させても、直すべき指摘が残っています"]);
  });

  it("temperature が直さなくてよいでも、Critical か High の指摘が残っていれば相談する", () => {
    const reasons = escalationReasons({ pr: PR_REF, rounds: 1, fixes: 0, verdict: { temperature: "軽微な指摘のみ", findings: [{ severity: "High", location: "a", summary: "b" }] } });

    expect(reasons).toEqual(["Critical か High の指摘が直されずに残っています"]);
  });

  it("レビューを終えられなかったときは、番頭が自分でレビューするので、ここでは相談にしない", () => {
    expect(escalationReasons({ rounds: 0, fixes: 0, error: "gh が無い" })).toEqual([]);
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

  it("直さない指摘の中身は PR の本文・コメント・コミットに書かず、最後の報告にだけ書くよう頼む", () => {
    expect(fixPrompt(PR, verdict)).toContain(
      "直さない指摘の中身（どこに何の弱点があるか）は、PR の本文やコメント、コミットのメッセージには書かず、最後の報告にだけ書いてください",
    );
  });
});

describe("reviewPrompt", () => {
  it("webapp-review スキルでその PR をレビューするよう頼む", () => {
    const prompt = reviewPrompt(PR);

    expect(prompt).toContain("yutaura-toolkit:webapp-review");
    expect(prompt).toContain(PR.url);
  });
});
