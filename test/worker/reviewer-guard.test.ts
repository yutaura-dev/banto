import { describe, expect, it } from "bun:test";
import * as guard from "../../src/worker/reviewer-guard";
import { isWebappReviewSkill, reviewerToolDecision } from "../../src/worker/reviewer-guard";

describe("reviewerToolDecision", () => {
  it("読む道具・専門レビュワー・構造化の結果を通す", () => {
    for (const tool of ["Read", "Grep", "Glob", "Agent", "Task", "StructuredOutput"]) {
      expect(reviewerToolDecision(tool, {})).toEqual({ allow: true });
    }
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
