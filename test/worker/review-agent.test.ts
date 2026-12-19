import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReviewRunner, REVIEW_TIMEOUT_MS, type ReviewQueryOptions } from "../../src/worker/review-agent";
import type { ReviewMaterials } from "../../src/worker/pull-request";
import type { WorkerEvent } from "../../src/worker/progress";

const PR = { number: 12, url: "https://github.com/some-org/some-repo/pull/12", headSha: "abc123" };
const CWD = "/worktrees/some-org/some-repo/s-1";
const INIT = { type: "system", subtype: "init", apiKeySource: "none", session_id: "r-1" };
const CLEAN = { findings: [], escalate: false, escalation_reason: "" };
const MATERIALS: ReviewMaterials = { diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n", details: '{"title":"t"}', files: ["src/a.ts"], diffLines: 3 };
const SKILL = { skill: "yutaura-toolkit:webapp-review" };

type Script = (options: ReviewQueryOptions, prompt: string) => AsyncGenerator<unknown>;

let materialsRoot = "";
beforeEach(async () => {
  materialsRoot = await mkdtemp(join(tmpdir(), "review-agent-test-"));
});
afterEach(async () => {
  await rm(materialsRoot, { recursive: true, force: true });
});

function runner(
  script: Script,
  extra: { materials?: (cwd: string, pr: typeof PR) => Promise<ReviewMaterials>; timeoutMs?: number } = {},
) {
  const calls: { prompt: string; options: ReviewQueryOptions }[] = [];
  const query = (params: { prompt: string; options: ReviewQueryOptions }) => {
    calls.push(params);
    return script(params.options, params.prompt);
  };
  const review = createReviewRunner({
    env: { HOME: "/home/someone", BANTO_SECRET: "x" },
    query,
    fileAccess: { reposRoot: "/home/someone/work", home: "/home/someone" },
    newSessionId: () => "review-session",
    materials: extra.materials ?? (async () => MATERIALS),
    materialsRoot,
    ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
  });
  return { review, calls };
}

async function preToolUse(options: ReviewQueryOptions, toolName: string, toolInput: Record<string, unknown>) {
  const [matcher] = options.hooks.PreToolUse;
  const [hook] = matcher?.hooks ?? [];
  if (hook === undefined) throw new Error("PreToolUse の hook がありません");
  return hook({ tool_name: toolName, tool_input: toolInput }, "t-1", { signal: new AbortController().signal });
}

/** webapp-review を呼んでから結果を返す */
function reviews(result: Record<string, unknown>): Script {
  return async function* (options) {
    yield INIT;
    await preToolUse(options, "Skill", SKILL);
    yield { type: "result", subtype: "success", is_error: false, result: "", ...result };
  };
}

describe("createReviewRunner", () => {
  it("手代の worktree で、新しいセッションのレビュー役に、webapp-review でその PR をレビューするよう頼む", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    await review(CWD, PR, () => {});

    expect(calls[0]?.prompt).toContain(PR.url);
    expect(calls[0]?.prompt).toContain("yutaura-toolkit:webapp-review");
    expect(calls[0]?.options.cwd).toBe(CWD);
    expect(calls[0]?.options.sessionId).toBe("review-session");
    expect(calls[0]?.options.env).toEqual({ HOME: "/home/someone" });
  });

  it("banto が取った差分と PR の情報を読むだけのファイルに置き、レビュー役に読める範囲として渡し、終わったら消す", async () => {
    const seen: { diff?: string; details?: string; instructions?: string; mode?: number } = {};
    const { review, calls } = runner(
      async function* (options, prompt) {
        const dir = (await readdir(materialsRoot)).map((name) => join(materialsRoot, name))[0] ?? "";
        seen.diff = await readFile(join(dir, "diff.patch"), "utf8");
        seen.details = await readFile(join(dir, "pr.json"), "utf8");
        seen.instructions = await readFile(join(dir, "CLAUDE.md"), "utf8");
        seen.mode = (await stat(join(dir, "diff.patch"))).mode & 0o777;
        expect(prompt).toContain(join(dir, "diff.patch"));
        expect(options.settings.permissions.blockReadsExemptPaths).toContain(dir);
        yield* reviews({ structured_output: CLEAN })(options, prompt);
      },
      { materials: async () => ({ ...MATERIALS, projectInstructions: "# 指示" }) },
    );

    await review(CWD, PR, () => {});

    expect(calls).toHaveLength(1);
    expect(seen).toEqual({ diff: MATERIALS.diff, details: MATERIALS.details, instructions: "# 指示", mode: 0o400 });
    expect(await readdir(materialsRoot)).toEqual([]);
  });

  it("差分を取れなければ、レビュー役を起こさずに失敗として返す", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }), {
      materials: async () => {
        throw new Error("HTTP 502");
      },
    });

    const outcome = await review(CWD, PR, () => {});

    expect(calls).toEqual([]);
    expect(outcome).toEqual({ ok: false, error: expect.stringContaining("HTTP 502") });
  });

  it("主人の設定だけを読み、PR のブランチにある .claude の設定や CLAUDE.md は読み込まない", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    await review(CWD, PR, () => {});

    expect(calls[0]?.options.settingSources).toEqual(["user"]);
  });

  it("Bash と書き換える道具を道具の一覧から外し、主人に尋ねるモードにもしない", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    await review(CWD, PR, () => {});

    expect(calls[0]?.options.permissionMode).toBe("default");
    expect(calls[0]?.options.disallowedTools).toEqual(expect.arrayContaining(["Bash", "Edit", "Write", "NotebookEdit"]));
    expect(calls[0]?.options.allowedTools).not.toContain("Bash");
  });

  it("Bash の sandbox の設定を持たない（Bash を使わせないため）", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    await review(CWD, PR, () => {});

    expect(calls[0]?.options.settings.sandbox).toBeUndefined();
  });

  it("banto の MCP の道具（delegate・post・deploy など）をレビュー役に見せない", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    await review(CWD, PR, () => {});

    expect(calls[0]?.options.mcpServers).toEqual({});
    expect(calls[0]?.options.strictMcpConfig).toBe(true);
    expect(calls[0]?.options.disallowedTools).toContain("mcp__banto");
  });

  it("hook は断るときだけ deny を返し、許す道具には決定を返さない", async () => {
    const decisions: unknown[] = [];
    const { review } = runner(async function* (options) {
      yield INIT;
      decisions.push(await preToolUse(options, "Read", { file_path: "a.ts" }));
      decisions.push(await preToolUse(options, "Skill", SKILL));
      decisions.push(await preToolUse(options, "Bash", { command: "gh pr diff 12" }));
      decisions.push(await preToolUse(options, "Edit", { file_path: "a.ts" }));
      decisions.push(await preToolUse(options, "mcp__banto__delegate", {}));
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    await review(CWD, PR, () => {});

    const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.any(String) } };
    expect(decisions).toEqual([{}, {}, deny, deny, deny]);
  });

  it("断った道具を結果に載せる", async () => {
    const { review } = runner(async function* (options) {
      yield INIT;
      await preToolUse(options, "Skill", SKILL);
      await preToolUse(options, "Bash", { command: "ls" });
      await preToolUse(options, "Bash", { command: "pwd" });
      await preToolUse(options, "WebFetch", {});
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    const outcome = await review(CWD, PR, () => {});

    expect(outcome.deniedTools).toEqual(["Bash", "WebFetch"]);
  });

  it("指摘を読み、temperature を指摘から決め、変えたファイルと banto が見つけた相談の理由を添えて返す", async () => {
    const { review, calls } = runner(
      reviews({ structured_output: { findings: [{ severity: "High", location: "a.ts:1", summary: "x" }], escalate: false, escalation_reason: "" } }),
      { materials: async () => ({ ...MATERIALS, files: ["src/a.ts", ".claude/settings.json"] }) },
    );

    const outcome = await review(CWD, PR, () => {});

    expect(calls[0]?.options.outputFormat.type).toBe("json_schema");
    expect(outcome).toEqual({
      ok: true,
      verdict: { temperature: "要修正", findings: [{ severity: "High", location: "a.ts:1", summary: "x" }] },
      files: ["src/a.ts", ".claude/settings.json"],
      alerts: [expect.stringContaining(".claude/settings.json")],
      deniedTools: [],
    });
  });

  it("webapp-review を呼ばずに終わったら、結果があっても失敗として返す", async () => {
    const { review } = runner(async function* () {
      yield INIT;
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    expect(await review(CWD, PR, () => {})).toEqual({ ok: false, error: expect.stringContaining("webapp-review"), deniedTools: [] });
  });

  it("構造化の結果が無ければ、最後の文の中の JSON を読む", async () => {
    const { review } = runner(reviews({ result: '```json\n{"findings":[]}\n```' }));

    const outcome = await review(CWD, PR, () => {});

    expect(outcome.ok && outcome.verdict).toEqual({ temperature: "問題なし", findings: [] });
  });

  it("結果が読めなければ失敗として返す", async () => {
    const { review } = runner(reviews({ result: "見ました" }));

    expect(await review(CWD, PR, () => {})).toEqual({ ok: false, error: expect.stringContaining("決まった形"), deniedTools: [] });
  });

  it("レビュー役がエラーで終わったら失敗として返す", async () => {
    const { review } = runner(reviews({ is_error: true, subtype: "error_max_structured_output_retries", result: undefined }));

    expect(await review(CWD, PR, () => {})).toEqual({ ok: false, error: "error_max_structured_output_retries", deniedTools: [] });
  });

  it("期限までに終わらなければ止めて、期限切れの失敗として返す", async () => {
    let aborted = false;
    const { review } = runner(
      async function* (options) {
        yield INIT;
        options.abortController.signal.addEventListener("abort", () => (aborted = true));
        await new Promise(() => {});
      },
      { timeoutMs: 5 },
    );

    const outcome = await review(CWD, PR, () => {});

    expect(aborted).toBe(true);
    expect(outcome).toEqual({ ok: false, error: expect.stringContaining("期限"), deniedTools: [] });
  });

  it("期限の既定は 30 分", () => {
    expect(REVIEW_TIMEOUT_MS).toBe(30 * 60 * 1000);
  });

  it("サブスクリプションのログイン以外で動き始めたら止める", async () => {
    const { review } = runner(async function* (options) {
      yield { ...INIT, apiKeySource: "ANTHROPIC_API_KEY" };
      expect(options.abortController.signal.aborted).toBe(true);
    });

    expect(await review(CWD, PR, () => {})).toEqual({ ok: false, error: expect.stringContaining("サブスクリプション"), deniedTools: [] });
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
    const { review } = runner(async function* (options) {
      yield INIT;
      await preToolUse(options, "Skill", SKILL);
      yield { type: "assistant", message: { content: [{ type: "text", text: "差分を読みます" }] } };
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    await review(CWD, PR, (event) => void events.push(event));

    expect(events).toContainEqual({ kind: "text", text: "差分を読みます" });
  });
});
