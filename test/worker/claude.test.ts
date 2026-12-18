import { describe, expect, it } from "bun:test";
import { buildClaudeArgs, parseClaudeOutput } from "../../src/worker/claude";

describe("buildClaudeArgs", () => {
  it("新しいセッションは指定した ID で始める", () => {
    const args = buildClaudeArgs({ kind: "start", sessionId: "s-1" });

    expect(args).toContain("-p");
    expect(args.slice(args.indexOf("--session-id"), args.indexOf("--session-id") + 2)).toEqual(["--session-id", "s-1"]);
    expect(args).not.toContain("--resume");
  });

  it("続きは指定した ID のセッションを再開する", () => {
    const args = buildClaudeArgs({ kind: "resume", sessionId: "s-1" });

    expect(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2)).toEqual(["--resume", "s-1"]);
    expect(args).not.toContain("--session-id");
  });

  it("結果を JSON で受け取る", () => {
    const args = buildClaudeArgs({ kind: "start", sessionId: "s-1" });

    expect(args.slice(args.indexOf("--output-format"), args.indexOf("--output-format") + 2)).toEqual(["--output-format", "json"]);
  });

  it("確認が要る操作は、承認の仕組みが無いうちは自動で拒否させる", () => {
    const args = buildClaudeArgs({ kind: "start", sessionId: "s-1" });

    expect(args.slice(args.indexOf("--permission-prompts"), args.indexOf("--permission-prompts") + 2)).toEqual([
      "--permission-prompts",
      "none",
    ]);
  });

  it("claude.ai のログインを使わない --bare は付けない", () => {
    for (const plan of [{ kind: "start", sessionId: "s-1" }, { kind: "resume", sessionId: "s-1" }] as const) {
      expect(buildClaudeArgs(plan)).not.toContain("--bare");
    }
  });

  it("権限確認を飛ばすフラグは決して付けない", () => {
    const args = buildClaudeArgs({ kind: "start", sessionId: "s-1" });

    expect(args.some((arg) => arg.includes("skip-permissions"))).toBe(false);
  });
});

describe("parseClaudeOutput", () => {
  it("成功した結果から本文を取り出す", () => {
    const stdout = JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "できました", session_id: "s-1", permission_denials: [] });

    expect(parseClaudeOutput(stdout)).toEqual({ ok: true, text: "できました", deniedTools: [] });
  });

  it("拒否された操作のツール名を重複なく返す", () => {
    const stdout = JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "書けませんでした",
      permission_denials: [{ tool_name: "Write" }, { tool_name: "Bash" }, { tool_name: "Write" }],
    });

    expect(parseClaudeOutput(stdout)).toEqual({ ok: true, text: "書けませんでした", deniedTools: ["Write", "Bash"] });
  });

  it("エラーの結果は失敗として返す", () => {
    const stdout = JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API error" });

    expect(parseClaudeOutput(stdout)).toEqual({ ok: false, error: "API error" });
  });

  it("JSON の前に混ざった行があっても読める", () => {
    const stdout = "warning: something\n" + JSON.stringify({ type: "result", is_error: false, result: "ok" });

    expect(parseClaudeOutput(stdout)).toEqual({ ok: true, text: "ok", deniedTools: [] });
  });

  it("結果の JSON が無ければ失敗として返す", () => {
    expect(parseClaudeOutput("not json at all")).toEqual({ ok: false, error: expect.stringContaining("not json at all") });
  });
});
