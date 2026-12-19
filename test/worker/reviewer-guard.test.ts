import { describe, expect, it } from "bun:test";
import { isReadOnlyCommand, reviewerToolDecision } from "../../src/worker/reviewer-guard";

describe("isReadOnlyCommand", () => {
  it.each([
    "gh pr diff 12",
    "gh pr view 12 --json files",
    "gh pr checks 12",
    "git diff main...HEAD",
    "git log --oneline -5",
    "git show HEAD:src/a.ts",
    "git status",
    "git diff main...HEAD --stat && git log -3",
    "gh pr diff 12 | head -n 200",
    "gh pr diff 12 2>&1 | tail -50",
    "git diff --name-only main...HEAD | wc -l",
    "ls src",
    "pwd",
  ])("読むだけのコマンドを通す: %s", (command) => {
    expect(isReadOnlyCommand(command)).toBe(true);
  });

  it.each([
    "git push origin HEAD",
    "git commit -m x",
    "git checkout main",
    "gh pr comment 12 --body x",
    "gh pr merge 12",
    "gh api repos/x/y/pulls/12",
    "rm -rf src",
    "git diff > out.patch",
    "git diff --output=out.patch",
    "git log --output out.txt",
    "git grep -O vim foo",
    "git diff $(echo x)",
    "git diff `echo x`",
    "GIT_EXTERNAL_DIFF=sh git diff",
    "git diff; rm x",
    "head .env.local",
    "git diff | tee out",
    "git -c core.pager=sh diff",
    "git diff & rm x",
    "",
  ])("それ以外を断る: %s", (command) => {
    expect(isReadOnlyCommand(command)).toBe(false);
  });
});

describe("reviewerToolDecision", () => {
  it("読むだけの道具を通す", () => {
    for (const tool of ["Read", "Grep", "Glob", "Skill", "Agent", "Task", "TodoWrite", "StructuredOutput"]) {
      expect(reviewerToolDecision(tool, {})).toEqual({ allow: true });
    }
  });

  it("書き換える道具を断る", () => {
    for (const tool of ["Edit", "Write", "NotebookEdit", "MultiEdit"]) {
      expect(reviewerToolDecision(tool, {}).allow).toBe(false);
    }
  });

  it("主人に尋ねる道具と外へ出る道具を断る", () => {
    for (const tool of ["AskUserQuestion", "WebFetch", "mcp__slack__send_message", "mcp__banto__env_keys"]) {
      expect(reviewerToolDecision(tool, {}).allow).toBe(false);
    }
  });

  it("Bash はコマンドが読むだけのときだけ通す", () => {
    expect(reviewerToolDecision("Bash", { command: "gh pr diff 12" })).toEqual({ allow: true });
    expect(reviewerToolDecision("Bash", { command: "git push" }).allow).toBe(false);
    expect(reviewerToolDecision("Bash", {}).allow).toBe(false);
  });
});
