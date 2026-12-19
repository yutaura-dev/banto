import { describe, expect, it } from "bun:test";
import {
  redactUrlCredentials,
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
  SENSITIVE_SEGMENT_PATTERNS,
  confineLocations,
  MAX_FIX_FINDINGS,
  MAX_FIX_FINDINGS_CHARS,
  oneLine,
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

describe("isSensitivePath", () => {
  it("どの階層でも、. で始まる名前と CLAUDE.md・AGENTS.md は機微とみなす", () => {
    expect(SENSITIVE_SEGMENT_PATTERNS.map(String)).toEqual(["/^\\./", "/^(CLAUDE|AGENTS)\\.md$/i"]);
  });

  it.each([
    // レビューの段と相談を決めるもの
    "src/worker/router.ts",
    "src/worker/review.ts",
    "src/worker/review-agent.ts",
    "src/worker/review-workspace.ts",
    "src/worker/reviewer-guard.ts",
    "src/worker/pull-request.ts",
    "src/worker/run-journal.ts",
    "src/worker/config.ts",
    "src/app.ts",
    "src/main/worker-reports.ts",
    // 無害化とエスケープ
    "src/worker/question.ts",
    "src/worker/turn.ts",
    "src/main/prompt.ts",
    // 信頼と承認
    "src/worker/accept.ts",
    "src/worker/approval.ts",
    "src/worker/target.ts",
    "src/worker/workspace.ts",
    "src/worker/file-access.ts",
    "src/worker/env.ts",
    "src/worker/env-keys.ts",
    "src/worker/agent.ts",
    "src/main/session.ts",
    "src/worker/bash-sandbox.ts",
    "src/adapters/new-permission-check.ts",
    "src/main/pre-tool-hook.ts",
    "src/x/Guard.ts",
    "src/main/approval-card.ts",
    // 役割の文
    "src/main/instructions.ts",
    "src/worker/instructions.ts",
    // デプロイと監督役
    "src/main/deploy.ts",
    "src/main/deploy-report.ts",
    "src/main/supervisor.ts",
    "src/main/nixos-switch.ts",
    "src/main/nixos-switch-watcher.ts",
    "src/main/redact.ts",
    "src/process-guard.ts",
    // 秘匿値でない設定の許可リスト・読ませる場所の守り・承認の流れ・反映と退避（ADR-0033）
    "src/settings.ts",
    "src/main/settings-tool.ts",
    "src/main/settings-report.ts",
    "src/worker/settings-policy.ts",
    "deploy/banto-deploy",
    "deploy/systemd/banto.service",
    // 依存とビルド
    "package.json",
    "bun.lock",
    "bun.lockb",
    "bunfig.toml",
    "flake.nix",
    "flake.lock",
    "tsconfig.json",
    "renovate.json",
    // リポジトリの設定
    ".claude/settings.json",
    ".github/workflows/ci.yml",
    ".worktreeinclude",
    ".env",
    ".envrc",
    "slack-apps/banto/manifest.json",
    "CLAUDE.md",
    "AGENTS.md",
    "docs/CLAUDE.md",
    "src/worker/AGENTS.md",
    "docs/.claude/settings.json",
    "test/.claude/skills/x/SKILL.md",
    // 送り手の判定・承認のカード・番頭の道具と手代への依頼・片付け
    "src/main/inbox.ts",
    "src/main/delegate.ts",
    "src/main/tools.ts",
    "src/adapters/chat/translate.ts",
    "src/adapters/chat/render.ts",
    "src/adapters/chat/conversation.ts",
    "src/worker/worktree-sweeper.ts",
    "src/worker/plan.ts",
    // banto が呼ぶ git の入口
    "src/git.ts",
    // banto の決まりのレビューの道具（ADR-0030）
    "review-skills/banto-review/SKILL.md",
    "review-skills/other/x.md",
    "src/worker/banto-review.ts",
    // agent の定義（役割の文と権限の欄）と、その読み込み（ADR-0037）
    "agents/chief/agent.md",
    "agents/developer/instructions.md",
    "src/agent-definition.ts",
    // 定義の権限の欄の検査・最後に効いた定義の記録・主人のカード（ADR-0037 段 2）
    "src/agent-definition-policy.ts",
    "src/agent-definition-gate.ts",
    "src/adapters/slack/channels.ts",
    "src/definition-restart.ts",
    // 人格の文の検査とエスケープ、人格のレビュー役（ADR-0029）
    "src/persona.ts",
    "src/persona-review.ts",
    // 定義と突き合わせる道具の並びと、尋ねずに使わせる道具（allowedTools）の組み立て
    "src/banto-tools.ts",
  ])("機微なパスとみなす: %s", (path) => {
    expect(isSensitivePath(path)).toBe(true);
  });

  it.each([
    "src/adapters/chat/progress-card.ts",
    "src/adapters/slack/stream.ts",
    "src/main/status.ts",
    "src/main/images.ts",
    "src/worker/progress.ts",
    // 投稿に表示名とアイコンを付けるだけで、名前の中身は src/persona.ts が確かめる
    "src/adapters/slack/persona.ts",
    "README.md",
    "docs/decisions/0026.md",
    "test/worker/review.test.ts",
    // 名前に一覧の名前を含んでいても、src の外なら機微とみなさない
    "docs/deploy.md",
    "test/worker/approval.test.ts",
  ])("機微なパスとみなさない: %s", (path) => {
    expect(isSensitivePath(path)).toBe(false);
  });
});

describe("reviewAlerts", () => {
  it("機微なパスを変えていれば、そのパスを挙げて相談の理由にする", () => {
    const alerts = reviewAlerts({ files: ["docs/a.md", ".github/workflows/ci.yml"], diffLines: 10 });

    expect(alerts).toEqual([expect.stringContaining(".github/workflows/ci.yml")]);
    expect(alerts[0]).not.toContain("docs/a.md");
  });

  it("差分の行数が上限を超えていれば、相談の理由にする", () => {
    expect(reviewAlerts({ files: ["docs/a.md"], diffLines: MAX_REVIEW_DIFF_LINES + 1 })).toEqual([expect.stringContaining(String(MAX_REVIEW_DIFF_LINES))]);
  });

  it("機微なパスから普通のパスへ名前を変えたときも、元の名前で相談の理由にする", () => {
    const alerts = reviewAlerts({ files: ["src/worker/router.ts", "src/adapters/chat/router.ts"], diffLines: 10 });

    expect(alerts).toEqual([expect.stringContaining("src/worker/router.ts")]);
    expect(alerts[0]).not.toContain("src/adapters/chat/router.ts");
  });

  it("普通のパスから機微なパスへ名前を変えたときも、新しい名前で相談の理由にする", () => {
    const alerts = reviewAlerts({ files: ["src/adapters/chat/x.ts", "src/main/prompt.ts"], diffLines: 10 });

    expect(alerts).toEqual([expect.stringContaining("src/main/prompt.ts")]);
  });

  it("普通の src のファイルだけを変えたなら、相談の理由にしない", () => {
    expect(reviewAlerts({ files: ["src/adapters/chat/progress-card.ts", "src/main/status.ts", "test/main/status.test.ts"], diffLines: 10 })).toEqual([]);
  });

  it("どちらにも当たらなければ、理由は無い", () => {
    expect(reviewAlerts({ files: ["docs/a.md"], diffLines: MAX_REVIEW_DIFF_LINES })).toEqual([]);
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

  it("機微なパスへの指摘を担当に直させたら相談する", () => {
    const reasons = escalationReasons({ pr: PR, rounds: 1, fixes: 1, verdict: { temperature: "問題なし", findings: [] }, sensitiveFixPaths: [".claude/settings.json"] });

    expect(reasons).toEqual([expect.stringContaining(".claude/settings.json")]);
  });

  it("レビューを終えられなかったときは、必ず相談にし、banto が見つけた理由も載せる", () => {
    expect(escalationReasons({ rounds: 0, fixes: 0, error: "gh が無い" })).toEqual([expect.stringContaining("レビューを終えられなかった")]);
    expect(escalationReasons({ rounds: 0, fixes: 0, error: "x", alerts: ["大きい"] })).toEqual(["大きい", expect.stringContaining("レビューを終えられなかった")]);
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

describe("fixPrompt の上限", () => {
  const FILES = ["src/a.ts"];

  it(`直させる指摘は ${"MAX_FIX_FINDINGS"} 件までにし、残りは件数だけ伝える`, () => {
    const findings = Array.from({ length: MAX_FIX_FINDINGS + 5 }, (_, index) => ({ severity: "High" as const, location: `src/a.ts:${index + 1}`, summary: `指摘${index + 1}` }));

    const prompt = fixPrompt(PR, { temperature: "要修正", findings }, FILES);

    expect(prompt).toContain(`指摘${MAX_FIX_FINDINGS}`);
    expect(prompt).not.toContain(`指摘${MAX_FIX_FINDINGS + 1} `);
    expect(prompt).toContain("ほか 5 件");
  });

  it("指摘の文の合計が上限を超えたら、そこで打ち切る", () => {
    const findings = Array.from({ length: MAX_FIX_FINDINGS }, (_, index) => ({ severity: "High" as const, location: `src/a.ts:${index + 1}`, summary: `${index}${"あ".repeat(MAX_FINDING_CHARS - 5)}` }));

    const prompt = fixPrompt(PR, { temperature: "要修正", findings }, FILES);
    const listed = prompt.split("## 指摘\n")[1]?.split("\n\n## ")[0] ?? "";

    expect(listed.length).toBeLessThanOrEqual(MAX_FIX_FINDINGS_CHARS + 100);
    expect(listed).toContain("ほか");
  });
});

describe("confineLocations", () => {
  it("PR の diff に無いファイルを指す場所は、読めない場所にする", () => {
    const verdict: ReviewVerdict = {
      temperature: "要修正",
      findings: [
        { severity: "High", location: "src/a.ts:1", summary: "x" },
        { severity: "High", location: "src/a.ts:1, ../../etc/x:2", summary: "y" },
        { severity: "Low", location: "src/other.ts:3", summary: "z" },
      ],
    };

    expect(confineLocations(verdict, ["src/a.ts"]).findings.map((finding) => finding.location)).toEqual([
      "src/a.ts:1",
      "（場所の形が読めません）",
      "（場所の形が読めません）",
    ]);
  });
});

describe("redactUrlCredentials", () => {
  it("URL の scheme から host の前の最後の @ までを伏せる", () => {
    expect(redactUrlCredentials("fatal: unable to access 'https://someone:t0ken@github.com/o/r.git/': timeout")).toBe("fatal: unable to access 'https://***@github.com/o/r.git/': timeout");
  });

  it("userinfo に / ' \" @ が入っていても伏せる", () => {
    for (const secret of ["us/er:p@ss", "a'b:c\"d", "x:y@z@w", "p/a'th\"@q"]) {
      const redacted = redactUrlCredentials(`remote https://${secret}@github.com/o/r.git failed`);

      expect(redacted).toBe("remote https://***@github.com/o/r.git failed");
    }
  });

  it("認証情報の無い URL は変えない", () => {
    expect(redactUrlCredentials("see https://github.com/o/r/pull/1 and ssh://github.com/o/r")).toBe("see https://github.com/o/r/pull/1 and ssh://github.com/o/r");
  });
});

describe("oneLine", () => {
  it("ゼロ幅文字と Bidi の制御文字を消す", () => {
    expect(oneLine("a\u200bb\u200c\u200d\u2060\ufeffc\u202ed\u2066e\u2069\u061cf\u200e\u200fg")).toBe("abcdefg");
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
