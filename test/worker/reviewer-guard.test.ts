import { describe, expect, it } from "bun:test";
import * as guard from "../../src/worker/reviewer-guard";
import { isWebappReviewSkill, reviewerToolDecision, SPECIALIST_REVIEWERS } from "../../src/worker/reviewer-guard";

describe("reviewerToolDecision", () => {
  it("読む道具と構造化の結果を通す", () => {
    for (const tool of ["Read", "Grep", "Glob", "StructuredOutput"]) {
      expect(reviewerToolDecision(tool, {})).toEqual({ allow: true });
    }
  });

  it("Agent と Task は、専門レビュワーを頼むときだけ通す", () => {
    for (const tool of ["Agent", "Task"]) {
      expect(reviewerToolDecision(tool, { subagent_type: "yutaura-toolkit:security-reviewer", prompt: "x" })).toEqual({ allow: true });
      expect(reviewerToolDecision(tool, { subagent_type: "sre-reviewer", prompt: "x" })).toEqual({ allow: true });
      expect(reviewerToolDecision(tool, { subagent_type: "general-purpose", prompt: "x" }).allow).toBe(false);
      expect(reviewerToolDecision(tool, { subagent_type: "other-plugin:security-reviewer", prompt: "x" }).allow).toBe(false);
      expect(reviewerToolDecision(tool, { prompt: "x" }).allow).toBe(false);
    }
  });

  it("専門レビュワーの許可リストを固定する", () => {
    expect([...SPECIALIST_REVIEWERS]).toEqual([
      "api-design-reviewer",
      "audit-trail-reviewer",
      "authn-reviewer",
      "authz-reviewer",
      "client-security-reviewer",
      "concurrency-reviewer",
      "db-design-reviewer",
      "legal-reviewer",
      "marketing-reviewer",
      "payment-reviewer",
      "performance-reviewer",
      "security-reviewer",
      "sre-reviewer",
      "supply-chain-reviewer",
    ]);
  });

  it("専門レビュワーを頼むときは、description・prompt・subagent_type だけを受け付ける", () => {
    expect(reviewerToolDecision("Agent", { subagent_type: "security-reviewer", prompt: "x", description: "d" }).allow).toBe(true);
  });

  it.each(["name", "team_name", "mode", "cwd", "unknown_future_option"])("専門レビュワーでも、許可していない入力（%s）が付いていたら断る", (key) => {
    expect(reviewerToolDecision("Agent", { subagent_type: "security-reviewer", prompt: "x", [key]: "x" }).allow).toBe(false);
  });

  it.each(["isolation", "run_in_background", "model"])("専門レビュワーでも %s が付いていたら断る", (key) => {
    expect(reviewerToolDecision("Agent", { subagent_type: "security-reviewer", prompt: "x", [key]: key === "run_in_background" ? false : "x" }).allow).toBe(false);
  });

  it("Skill は webapp-review だけを通す", () => {
    expect(reviewerToolDecision("Skill", { skill: "yutaura-toolkit:webapp-review" })).toEqual({ allow: true });
    expect(reviewerToolDecision("Skill", { skill: "webapp-review" })).toEqual({ allow: true });
    expect(reviewerToolDecision("Skill", { skill: "commit-commands:commit-push-pr" }).allow).toBe(false);
    expect(reviewerToolDecision("Skill", {}).allow).toBe(false);
  });

  it("Bash は、コマンドの中身に関係なく断る", () => {
    for (const command of ["gh pr diff 12", "git diff", "ls", "pwd", ""]) {
      expect(reviewerToolDecision("Bash", { command }).allow).toBe(false);
    }
  });

  it("書き換える道具を断る", () => {
    for (const tool of ["Edit", "Write", "NotebookEdit", "MultiEdit"]) {
      expect(reviewerToolDecision(tool, {}).allow).toBe(false);
    }
  });

  it("主人に尋ねる道具と外へ出る道具を断る", () => {
    for (const tool of ["AskUserQuestion", "WebFetch", "WebSearch", "mcp__slack__send_message", "mcp__banto__env_keys", "TodoWrite"]) {
      expect(reviewerToolDecision(tool, {}).allow).toBe(false);
    }
  });

  it("コマンドの文字列で Bash を許す仕組みを持たない", () => {
    expect(Object.keys(guard)).not.toContain("isReadOnlyCommand");
  });
});

describe("isWebappReviewSkill", () => {
  it("webapp-review の Skill の呼び出しかを見分ける", () => {
    expect(isWebappReviewSkill("Skill", { skill: "yutaura-toolkit:webapp-review" })).toBe(true);
    expect(isWebappReviewSkill("Skill", { skill: "other" })).toBe(false);
    expect(isWebappReviewSkill("Read", { skill: "yutaura-toolkit:webapp-review" })).toBe(false);
  });
});
