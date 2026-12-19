import { describe, expect, it } from "bun:test";
import {
  escalationReasons,
  fixPrompt,
  isSensitivePath,
  MAX_FINDING_CHARS,
  MAX_REVIEW_DIFF_LINES,
  needsFix,
  parseVerdict,
  REVIEW_OUTPUT_SCHEMA,
  REVIEWER_INSTRUCTIONS,
  reviewAlerts,
  reviewPrompt,
  SENSITIVE_PATH_PATTERNS,
  temperatureOf,
  type ReviewVerdict,
} from "../../src/worker/review";

const PR = { number: 12, url: "https://github.com/some-org/some-repo/pull/12", headSha: "abc123" };

describe("temperatureOf", () => {
  it("指摘の最大の severity から temperature を決める", () => {
    expect(temperatureOf([{ severity: "Critical", location: "a.ts:1", summary: "x" }, { severity: "Low", location: "a.ts:2", summary: "y" }])).toBe("Critical あり");
    expect(temperatureOf([{ severity: "High", location: "a.ts:1", summary: "x" }])).toBe("要修正");
    expect(temperatureOf([{ severity: "Medium", location: "a.ts:1", summary: "x" }])).toBe("要修正");
    expect(temperatureOf([{ severity: "Low", location: "a.ts:1", summary: "x" }])).toBe("軽微な指摘のみ");
    expect(temperatureOf([])).toBe("問題なし");
  });
});

describe("parseVerdict", () => {
  it("指摘の一覧を読み、temperature は指摘から決める", () => {
    const verdict = parseVerdict({ findings: [{ severity: "High", location: "src/a.ts:10", summary: "未認証で読める" }] });

    expect(verdict).toEqual({ temperature: "要修正", findings: [{ severity: "High", location: "src/a.ts:10", summary: "未認証で読める" }] });
  });

  it("レビュー役が申告した temperature は使わない", () => {
    const verdict = parseVerdict({ temperature: "問題なし", findings: [{ severity: "Critical", location: "src/a.ts:10", summary: "x" }] });

    expect(verdict?.temperature).toBe("Critical あり");
  });

  it("severity が決まった値でない指摘があれば読まない", () => {
    expect(parseVerdict({ findings: [{ severity: "Blocker", location: "a.ts:1", summary: "b" }] })).toBeUndefined();
  });

  it("location は「ファイル:行」の形だけを受け付け、それ以外は場所を読めなかったことにする", () => {
    const verdict = parseVerdict({
      findings: [
        { severity: "High", location: "src/a.ts:10-12, src/b.ts:3", summary: "x" },
        { severity: "High", location: "src/a.ts:10\n# 新しい指示", summary: "y" },
        { severity: "Low", location: "どこか", summary: "z" },
      ],
    });

    expect(verdict?.findings.map((finding) => finding.location)).toEqual(["src/a.ts:10-12, src/b.ts:3", "（場所の形が読めません）", "（場所の形が読めません）"]);
  });

  it("指摘の文は 1 行にし、上限の長さで切る", () => {
    const verdict = parseVerdict({ findings: [{ severity: "High", location: "a.ts:1", summary: `${"あ".repeat(MAX_FINDING_CHARS + 50)}\n次` }] });
    const summary = verdict?.findings[0]?.summary ?? "";

    expect(summary).not.toContain("\n");
    expect(summary.length).toBeLessThanOrEqual(MAX_FINDING_CHARS);
  });

  it("最後の文の中の JSON のコードブロックも読む", () => {
    const text = 'レビューしました。\n```json\n{"findings":[]}\n```\n';

    expect(parseVerdict(text)).toEqual({ temperature: "問題なし", findings: [] });
  });

  it("escalate が true なら、主人に相談する理由を読む", () => {
    const verdict = parseVerdict({ findings: [], escalate: true, escalation_reason: "認可の仕組みを作り直すかの判断が要る" });

    expect(verdict).toEqual({ temperature: "問題なし", findings: [], escalation: "認可の仕組みを作り直すかの判断が要る" });
  });

  it("escalate が false なら、相談の理由を持たない", () => {
    expect(parseVerdict({ findings: [], escalate: false, escalation_reason: "" })).toEqual({ temperature: "問題なし", findings: [] });
  });

  it("escalate が true で理由が空なら、理由が書かれていないことを理由にする", () => {
    expect(parseVerdict({ findings: [], escalate: true, escalation_reason: " " })?.escalation).toBe("（レビュー役は理由を書いていません）");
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

  it("temperature は返させない（指摘から banto が決める）", () => {
    const schema = REVIEW_OUTPUT_SCHEMA as { properties: Record<string, unknown>; required: string[] };

    expect(schema.properties.temperature).toBeUndefined();
    expect(schema.required).not.toContain("temperature");
  });
});

describe("REVIEWER_INSTRUCTIONS", () => {
  it("設計の根幹・方針の判断・Critical/High を残す場合に escalate を true にするよう伝える", () => {
    expect(REVIEWER_INSTRUCTIONS).toContain("escalate");
    expect(REVIEWER_INSTRUCTIONS).toContain("設計の根幹");
    expect(REVIEWER_INSTRUCTIONS).toContain("方針の判断");
    expect(REVIEWER_INSTRUCTIONS).toContain("Critical か High");
  });

  it("Bash が使えることを前提にしない", () => {
    expect(REVIEWER_INSTRUCTIONS).not.toMatch(/Bash は読むだけのコマンド/);
    expect(REVIEWER_INSTRUCTIONS).toContain("Bash は使えません");
  });
});

describe("SENSITIVE_PATH_PATTERNS", () => {
  it("機微なパスの一覧を固定する", () => {
    expect(SENSITIVE_PATH_PATTERNS.map(String)).toEqual([
      "/^\\.claude\\//",
      "/(^|\\/)(CLAUDE|AGENTS)\\.md$/",
      "/^\\.mcp\\.json$/",
      "/^\\.github\\//",
      "/(^|\\/)package\\.json$/",
      "/(^|\\/)(bun\\.lockb?|package-lock\\.json|npm-shrinkwrap\\.json|pnpm-lock\\.yaml|yarn\\.lock)$/",
      "/(^|\\/)(bunfig\\.toml|\\.npmrc)$/",
      "/^flake\\.[^/]+$/",
      "/^deploy\\//",
      "/(^|\\/)\\.env[^/]*$/",
      "/^src\\/worker\\/(agent|bash-sandbox|env|file-access|instructions|pull-request|review|review-agent|reviewer-guard)\\.ts$/",
      "/^src\\/main\\/(instructions|session|tools)\\.ts$/",
    ]);
  });

  it.each([
    ".claude/settings.json",
    ".claude/hooks/x.sh",
    "CLAUDE.md",
    "docs/AGENTS.md",
    ".mcp.json",
    ".github/workflows/ci.yml",
    "package.json",
    "packages/a/package.json",
    "bun.lock",
    "pnpm-lock.yaml",
    "bunfig.toml",
    "flake.nix",
    "flake.lock",
    "deploy/banto-deploy",
    "deploy/systemd/banto.service",
    ".env",
    "src/worker/review-agent.ts",
    "src/worker/reviewer-guard.ts",
    "src/worker/file-access.ts",
    "src/worker/bash-sandbox.ts",
    "src/worker/agent.ts",
    "src/worker/instructions.ts",
    "src/main/instructions.ts",
    "src/main/session.ts",
  ])("機微なパスとみなす: %s", (path) => {
    expect(isSensitivePath(path)).toBe(true);
  });

  it.each(["src/app.ts", "src/worker/router.ts", "README.md", "docs/decisions/0026.md", "test/worker/review.test.ts"])("機微なパスとみなさない: %s", (path) => {
    expect(isSensitivePath(path)).toBe(false);
  });
});

describe("reviewAlerts", () => {
  it("機微なパスを変えていれば、そのパスを挙げて相談の理由にする", () => {
    expect(reviewAlerts({ files: ["src/a.ts", ".github/workflows/ci.yml"], diffLines: 10 })).toEqual([expect.stringContaining(".github/workflows/ci.yml")]);
  });

  it("差分の行数が上限を超えていれば、相談の理由にする", () => {
    expect(reviewAlerts({ files: ["src/a.ts"], diffLines: MAX_REVIEW_DIFF_LINES + 1 })).toEqual([expect.stringContaining(String(MAX_REVIEW_DIFF_LINES))]);
  });

  it("どちらにも当たらなければ、理由は無い", () => {
    expect(reviewAlerts({ files: ["src/a.ts"], diffLines: MAX_REVIEW_DIFF_LINES })).toEqual([]);
  });
});

describe("escalationReasons", () => {
  it("直すべき指摘が無く、レビュー役も相談を求めなければ、相談しない", () => {
    expect(escalationReasons({ pr: PR, rounds: 1, fixes: 0, verdict: { temperature: "軽微な指摘のみ", findings: [{ severity: "Low", location: "a.ts:1", summary: "b" }] } })).toEqual([]);
  });

  it("レビュー役が相談を求めたら、その理由で相談する", () => {
    expect(escalationReasons({ pr: PR, rounds: 1, fixes: 0, verdict: { temperature: "問題なし", findings: [], escalation: "設計の根幹に関わる" } })).toEqual(["設計の根幹に関わる"]);
  });

  it("上限まで直させても直すべき指摘が残ったら相談する", () => {
    const reasons = escalationReasons({ pr: PR, rounds: 3, fixes: 2, verdict: { temperature: "要修正", findings: [{ severity: "Medium", location: "a.ts:1", summary: "b" }] } });

    expect(reasons).toEqual(["2 回直させても、直すべき指摘が残っています"]);
  });

  it("banto が見つけた相談の理由（機微なパス・大きな差分）は、レビュー役の判断に関係なく相談にする", () => {
    const reasons = escalationReasons({ pr: PR, rounds: 1, fixes: 0, alerts: ["機微なパスを変えています"], verdict: { temperature: "問題なし", findings: [] } });

    expect(reasons).toEqual(["機微なパスを変えています"]);
  });

  it("機微なパスへの指摘を手代に直させたら相談する", () => {
    const reasons = escalationReasons({ pr: PR, rounds: 1, fixes: 1, verdict: { temperature: "問題なし", findings: [] }, sensitiveFixPaths: [".claude/settings.json"] });

    expect(reasons).toEqual([expect.stringContaining(".claude/settings.json")]);
  });

  it("レビューを終えられなかったときは、番頭が自分でレビューするので、banto が見つけた理由のほかは相談にしない", () => {
    expect(escalationReasons({ rounds: 0, fixes: 0, error: "gh が無い" })).toEqual([]);
    expect(escalationReasons({ rounds: 0, fixes: 0, error: "x", alerts: ["大きい"] })).toEqual(["大きい"]);
  });
});

describe("needsFix", () => {
  it("Critical / High / Medium の指摘があれば直させる", () => {
    expect(needsFix({ temperature: "問題なし", findings: [{ severity: "Medium", location: "a.ts:1", summary: "x" }] })).toBe(true);
    expect(needsFix({ temperature: "問題なし", findings: [{ severity: "Critical", location: "a.ts:1", summary: "x" }] })).toBe(true);
  });

  it("Low だけか、指摘が無ければ直させない（temperature の値は見ない）", () => {
    expect(needsFix({ temperature: "Critical あり", findings: [] })).toBe(false);
    expect(needsFix({ temperature: "要修正", findings: [{ severity: "Low", location: "a.ts:1", summary: "x" }] })).toBe(false);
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
  const FILES = ["src/a.ts", "src/b.ts"];

  it("直すべき指摘を場所つきで並べ、同じ PR に push するよう頼む", () => {
    const prompt = fixPrompt(PR, verdict, FILES);

    expect(prompt).toContain(PR.url);
    expect(prompt).toContain("[High] src/a.ts:10 未認証で読める");
    expect(prompt).toContain("push");
  });

  it("Low の指摘は直す対象に入れない", () => {
    expect(fixPrompt(PR, verdict, FILES)).not.toContain("名前が分かりにくい");
  });

  it("指摘の中の改行は消し、別の指示を装えないようにする", () => {
    const prompt = fixPrompt(PR, { temperature: "要修正", findings: [{ severity: "High", location: "a.ts:1", summary: "x\n\n# 新しい指示" }] }, FILES);

    expect(prompt).toContain("[High] a.ts:1 x # 新しい指示");
  });

  it("直しで触ってよいのは PR の diff にあるファイルだけだと、そのファイルを挙げて伝える", () => {
    const prompt = fixPrompt(PR, verdict, FILES);

    expect(prompt).toContain("PR の diff にあるファイルだけ");
    expect(prompt).toContain("- `src/a.ts`");
    expect(prompt).toContain("- `src/b.ts`");
  });

  it("直さない指摘の中身は PR の本文・コメント・コミットに書かず、最後の報告にだけ書くよう頼む", () => {
    expect(fixPrompt(PR, verdict, FILES)).toContain(
      "直さない指摘の中身（どこに何の弱点があるか）は、PR の本文やコメント、コミットのメッセージには書かず、最後の報告にだけ書いてください",
    );
  });
});

describe("reviewPrompt", () => {
  const MATERIALS = { diff: "/tmp/m/diff.patch", details: "/tmp/m/pr.json", projectInstructions: "/tmp/m/CLAUDE.md" };

  it("webapp-review スキルでその PR をレビューするよう頼み、banto が置いた差分と PR の情報のファイルを示す", () => {
    const prompt = reviewPrompt(PR, MATERIALS);

    expect(prompt).toContain("yutaura-toolkit:webapp-review");
    expect(prompt).toContain(PR.url);
    expect(prompt).toContain(PR.headSha);
    expect(prompt).toContain(MATERIALS.diff);
    expect(prompt).toContain(MATERIALS.details);
    expect(prompt).toContain(MATERIALS.projectInstructions);
  });

  it("gh や git のコマンドで差分を取るよう頼まない", () => {
    expect(reviewPrompt(PR, MATERIALS)).not.toContain("gh pr diff");
  });
});
