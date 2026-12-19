import { describe, expect, it } from "bun:test";
import { createReviewRunner, type ReviewQueryOptions } from "../../src/worker/review-agent";
import type { WorkerEvent } from "../../src/worker/progress";

const PR = { number: 12, url: "https://github.com/some-org/some-repo/pull/12" };
const CWD = "/worktrees/some-org/some-repo/s-1";
const INIT = { type: "system", subtype: "init", apiKeySource: "none", session_id: "r-1" };
const CLEAN = { temperature: "問題なし", findings: [] };

type Script = (options: ReviewQueryOptions) => AsyncGenerator<unknown>;

function fakeQuery(script: Script) {
  const calls: { prompt: string; options: ReviewQueryOptions }[] = [];
  const query = (params: { prompt: string; options: ReviewQueryOptions }) => {
    calls.push(params);
    return script(params.options);
  };
  return { query, calls };
}

function runner(script: Script, extra: { sandbox?: () => Promise<Record<string, unknown>> } = {}) {
  const { query, calls } = fakeQuery(script);
  const review = createReviewRunner({
    env: { HOME: "/home/someone", BANTO_SECRET: "x" },
    query,
    fileAccess: { reposRoot: "/home/someone/work", home: "/home/someone" },
    newSessionId: () => "review-session",
    ...(extra.sandbox === undefined ? {} : { sandbox: extra.sandbox as never }),
  });
  return { review, calls };
}

async function* returns(result: Record<string, unknown>) {
  yield INIT;
  yield { type: "result", subtype: "success", is_error: false, result: "", ...result };
}

async function preToolUse(options: ReviewQueryOptions, toolName: string, toolInput: Record<string, unknown>) {
  const [matcher] = options.hooks.PreToolUse;
  const [hook] = matcher?.hooks ?? [];
  if (hook === undefined) throw new Error("PreToolUse の hook がありません");
  return hook({ tool_name: toolName, tool_input: toolInput }, "t-1", { signal: new AbortController().signal });
}

describe("createReviewRunner", () => {
  it("手代の worktree で、新しいセッションのレビュー役に、webapp-review でその PR をレビューするよう頼む", async () => {
    const { review, calls } = runner(() => returns({ structured_output: CLEAN }));

    await review(CWD, PR, () => {});

    expect(calls[0]?.prompt).toContain(PR.url);
    expect(calls[0]?.prompt).toContain("yutaura-toolkit:webapp-review");
    expect(calls[0]?.options.cwd).toBe(CWD);
    expect(calls[0]?.options.sessionId).toBe("review-session");
    expect(calls[0]?.options.env).toEqual({ HOME: "/home/someone" });
  });

  it("書き換える道具を持たせず、主人に尋ねるモードにもしない", async () => {
    const { review, calls } = runner(() => returns({ structured_output: CLEAN }));

    await review(CWD, PR, () => {});

    expect(calls[0]?.options.permissionMode).toBe("default");
    expect(calls[0]?.options.disallowedTools).toEqual(expect.arrayContaining(["Edit", "Write", "NotebookEdit"]));
  });

  it("banto の MCP の道具（delegate・post・deploy など）をレビュー役に見せない", async () => {
    const { review, calls } = runner(() => returns({ structured_output: CLEAN }));

    await review(CWD, PR, () => {});

    expect(calls[0]?.options.mcpServers).toEqual({});
    expect(calls[0]?.options.strictMcpConfig).toBe(true);
    expect(calls[0]?.options.disallowedTools).toContain("mcp__banto");
  });

  it("hook でも banto の MCP の道具を断る", async () => {
    const { review, calls } = runner(() => returns({ structured_output: CLEAN }));
    await review(CWD, PR, () => {});
    const options = calls[0]?.options;
    if (options === undefined) throw new Error("query が呼ばれていません");

    for (const tool of ["mcp__banto__delegate", "mcp__banto__post", "mcp__banto__reply", "mcp__banto__deploy", "mcp__banto__nixos_switch", "mcp__banto__answer", "mcp__banto__post_image", "mcp__banto__env_keys"]) {
      const decision = await preToolUse(options, tool, {});
      expect(decision.hookSpecificOutput.permissionDecision).toBe("deny");
    }
  });

  it("決まった形の結果を JSON Schema で求め、構造化の結果を読んで返す", async () => {
    const { review, calls } = runner(() => returns({ structured_output: { temperature: "要修正", findings: [{ severity: "High", location: "a.ts:1", summary: "x" }] } }));

    const outcome = await review(CWD, PR, () => {});

    expect(calls[0]?.options.outputFormat.type).toBe("json_schema");
    expect(outcome).toEqual({ ok: true, verdict: { temperature: "要修正", findings: [{ severity: "High", location: "a.ts:1", summary: "x" }] } });
  });

  it("構造化の結果が無ければ、最後の文の中の JSON を読む", async () => {
    const { review } = runner(() => returns({ result: '```json\n{"temperature":"問題なし","findings":[]}\n```' }));

    expect(await review(CWD, PR, () => {})).toEqual({ ok: true, verdict: { temperature: "問題なし", findings: [] } });
  });

  it("結果が読めなければ失敗として返す", async () => {
    const { review } = runner(() => returns({ result: "見ました" }));

    expect(await review(CWD, PR, () => {})).toEqual({ ok: false, error: expect.stringContaining("決まった形") });
  });

  it("レビュー役がエラーで終わったら失敗として返す", async () => {
    const { review } = runner(() => returns({ is_error: true, subtype: "error_max_structured_output_retries", result: undefined }));

    expect(await review(CWD, PR, () => {})).toEqual({ ok: false, error: "error_max_structured_output_retries" });
  });

  it("サブスクリプションのログイン以外で動き始めたら止める", async () => {
    const { review } = runner(async function* (options) {
      yield { ...INIT, apiKeySource: "ANTHROPIC_API_KEY" };
      expect(options.abortController.signal.aborted).toBe(true);
    });

    expect(await review(CWD, PR, () => {})).toEqual({ ok: false, error: expect.stringContaining("サブスクリプション") });
  });

  it("PreToolUse の hook で、読むだけの Bash を通し、書き換えや外への送信を断る", async () => {
    const decisions: unknown[] = [];
    const { review } = runner(async function* (options) {
      yield INIT;
      decisions.push(await preToolUse(options, "Bash", { command: "gh pr diff 12" }));
      decisions.push(await preToolUse(options, "Bash", { command: "git push" }));
      decisions.push(await preToolUse(options, "Edit", { file_path: "a.ts" }));
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    await review(CWD, PR, () => {});

    expect(decisions).toEqual([
      { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } },
      { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.any(String) } },
      { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.any(String) } },
    ]);
  });

  it("hook で決まらずに尋ねられた操作は、主人に回さずに断る", async () => {
    const decisions: unknown[] = [];
    const { review } = runner(async function* (options) {
      yield INIT;
      decisions.push(await options.canUseTool("AskUserQuestion", {}, { signal: new AbortController().signal }));
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    await review(CWD, PR, () => {});

    expect(decisions).toEqual([{ behavior: "deny", message: expect.any(String) }]);
  });

  it("途中経過を手代のスレッドに流せるよう渡す", async () => {
    const events: WorkerEvent[] = [];
    const { review } = runner(async function* () {
      yield INIT;
      yield { type: "assistant", message: { content: [{ type: "text", text: "差分を読みます" }] } };
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    await review(CWD, PR, (event) => void events.push(event));

    expect(events).toContainEqual({ kind: "text", text: "差分を読みます" });
  });

  it("sandbox を使うときは、手代と同じ組み立てで設定に入れる", async () => {
    const { review, calls } = runner(() => returns({ structured_output: CLEAN }), { sandbox: async () => ({ enabled: true }) });

    await review(CWD, PR, () => {});

    expect(calls[0]?.options.settings.sandbox as unknown).toEqual({ enabled: true });
  });
});
