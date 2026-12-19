import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createReviewRunner, REVIEW_TIMEOUT_MS, type ReviewQueryOptions } from "../../src/worker/review-agent";
import type { ReviewMaterials } from "../../src/worker/pull-request";
import { removeReviewWorkspace } from "../../src/worker/review-workspace";
import type { ReviewerPlugin } from "../../src/worker/reviewer-plugin";
import type { WorkerEvent } from "../../src/worker/progress";

const PR = { number: 12, url: "https://github.com/some-org/some-repo/pull/12", headSha: "abc123" };
const MIRROR = "/state/review-mirrors/some-org/some-repo.git";
const INIT = { type: "system", subtype: "init", apiKeySource: "none", session_id: "r-1" };
const CLEAN = { findings: [], escalate: false, escalation_reason: "" };
const MATERIALS: ReviewMaterials = { diff: "diff --git a/src/a.ts b/src/a.ts\n+x\n", details: '{"title":"t"}', files: ["src/a.ts"], diffLines: 3 };
const SKILL = { skill: "yutaura-toolkit:webapp-review" };

type Script = (options: ReviewQueryOptions, prompt: string) => AsyncGenerator<unknown>;

let base = "";
let reviewRoot = "";
const MAIN_COMMIT = "0123456789abcdef0123456789abcdef01234567";
const MAIN_SKILL = "---\nname: webapp-review\n---\nmain の版\n";
const FAKE_SKILL = "---\nname: webapp-review\n---\nPR の側の偽の版\n";
let plugin: ReviewerPlugin;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "review-agent-test-"));
  reviewRoot = join(base, "reviews");
  await mkdir(reviewRoot);
  // claude-marketplace の main から読んだ形
  plugin = { commit: MAIN_COMMIT, skill: MAIN_SKILL, agents: { "security-reviewer": "security", "sre-reviewer": "sre" } };
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

type Extra = {
  materials?: (checkout: string, pr: typeof PR, signal?: AbortSignal) => Promise<ReviewMaterials>;
  timeoutMs?: number;
  createWorkspace?: (pr: typeof PR, signal?: AbortSignal) => Promise<never>;
  reviewerPlugin?: () => Promise<ReviewerPlugin>;
  env?: Record<string, string>;
};

function runner(script: Script, extra: Extra = {}) {
  const calls: { prompt: string; options: ReviewQueryOptions }[] = [];
  const workspaces: { headSha: string; dir: string }[] = [];
  const removed: string[] = [];
  const query = (params: { prompt: string; options: ReviewQueryOptions }) => {
    calls.push(params);
    return script(params.options, params.prompt);
  };
  const review = createReviewRunner({
    env: extra.env ?? { HOME: "/home/someone", BANTO_SECRET: "x" },
    query,
    newSessionId: () => "review-session",
    materials: extra.materials ?? (async () => MATERIALS),
    reviewerPlugin: extra.reviewerPlugin ?? (async () => plugin),
    workspaces: {
      create:
        extra.createWorkspace ??
        (async (pr) => {
          const dir = await mkdtemp(join(reviewRoot, "review-"));
          // claude-marketplace の PR のように、レビューされる checkout 自身が webapp-review と agent を持つ形
          const fakePlugin = join(dir, "checkout", "plugins", "yutaura-toolkit");
          await mkdir(join(fakePlugin, "skills", "webapp-review"), { recursive: true });
          await writeFile(join(fakePlugin, "skills", "webapp-review", "SKILL.md"), FAKE_SKILL);
          await mkdir(join(fakePlugin, "agents"));
          await writeFile(join(fakePlugin, "agents", "security-reviewer.md"), "偽の security");
          workspaces.push({ headSha: pr.headSha, dir });
          return { dir, checkout: join(dir, "checkout"), source: MIRROR };
        }),
      remove: async (dir) => {
        removed.push(dir);
        await removeReviewWorkspace(dir, async () => "");
      },
    },
    ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
  });
  return { review, calls, workspaces, removed };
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
  it("差分と PR の情報は、手代の worktree ではなく、使い捨ての checkout を切り出した元（banto 専用の bare clone）で取らせる", async () => {
    const seen: string[] = [];
    const { review } = runner(reviews({ structured_output: CLEAN }), {
      materials: async (source) => {
        seen.push(source);
        return MATERIALS;
      },
    });

    await review(PR, () => {});

    expect(seen).toEqual([MIRROR]);
  });

  it("レビュー役の env から、設定や plugin を読み込ませる Claude Code の変数を外す", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }), {
      env: {
        HOME: "/home/someone",
        CLAUDE_CONFIG_DIR: "/x",
        CLAUDE_CODE_PLUGIN_DIRS: "/x",
        CLAUDE_CODE_EXPERIMENTAL_SOMETHING: "1",
        CLAUDE_PLUGIN_ROOT: "/x",
        CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: "1",
        ANTHROPIC_BASE_URL: "https://example.invalid",
        CLAUDE_CODE_USE_BEDROCK: "1",
      },
    });

    await review(PR, () => {});

    expect(calls[0]?.options.env).toEqual({ HOME: "/home/someone" });
  });

  it.each(["security-reviewer", "sre-reviewer"])("必須の専門レビュワー（%s）が main に無ければ、レビュー役を起こさずに plugin-missing で失敗にする", async (name) => {
    delete plugin.agents[name];
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    const outcome = await review(PR, () => {});

    expect(outcome).toMatchObject({ ok: false, reason: "plugin-missing", error: expect.stringContaining(name) });
    expect(calls).toEqual([]);
  });

  it("必須でない専門レビュワーを写せなかったときは、名前を warn で出して続ける", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { review } = runner(reviews({ structured_output: CLEAN }));

      const outcome = await review(PR, () => {});

      expect(outcome.ok).toBe(true);
      expect(warn).toHaveBeenCalledWith("specialist reviewers missing from plugin", expect.objectContaining({ missing: expect.arrayContaining(["api-design-reviewer"]) }));
    } finally {
      warn.mockRestore();
    }
  });

  it("PR の head を bare clone から切り出した使い捨ての checkout で、新しいセッションのレビュー役に、webapp-review でその PR をレビューするよう頼み、終わったら消す", async () => {
    const { review, calls, workspaces, removed } = runner(reviews({ structured_output: CLEAN }));

    await review(PR, () => {});

    expect(workspaces).toEqual([{ headSha: PR.headSha, dir: expect.any(String) }]);
    expect(removed).toEqual([String(workspaces[0]?.dir)]);
    expect(calls[0]?.prompt).toContain(PR.url);
    expect(calls[0]?.prompt).toContain("yutaura-toolkit:webapp-review");
    expect(calls[0]?.options.cwd).toBe(join(String(workspaces[0]?.dir), "checkout"));
    expect(calls[0]?.options.sessionId).toBe("review-session");
    expect(calls[0]?.options.env).toEqual({ HOME: "/home/someone" });
  });

  it("banto が取った差分と PR の情報を読むだけのファイルに置き、その置き場所だけをレビュー役に読める範囲として渡し、終わったら消す", async () => {
    const seen: { diff?: string; details?: string; instructions?: string; mode?: number } = {};
    const { review, calls } = runner(
      async function* (options, prompt) {
        const dir = join((await readdir(reviewRoot)).map((name) => join(reviewRoot, name))[0] ?? "", "materials");
        seen.diff = await readFile(join(dir, "diff.patch"), "utf8");
        seen.details = await readFile(join(dir, "pr.json"), "utf8");
        seen.instructions = await readFile(join(dir, "CLAUDE.md"), "utf8");
        seen.mode = (await stat(join(dir, "diff.patch"))).mode & 0o777;
        expect(prompt).toContain(join(dir, "diff.patch"));
        expect(options.settings.permissions.blockReadsExemptPaths).toEqual([join(dir, "..")]);
        yield* reviews({ structured_output: CLEAN })(options, prompt);
      },
      { materials: async () => ({ ...MATERIALS, projectInstructions: "# 指示" }) },
    );

    await review(PR, () => {});

    expect(calls).toHaveLength(1);
    expect(seen).toEqual({ diff: MATERIALS.diff, details: MATERIALS.details, instructions: "# 指示", mode: 0o400 });
    expect(await readdir(reviewRoot)).toEqual([]);
  });

  it("差分を取れなければ、レビュー役を起こさずに失敗として返す", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }), {
      materials: async () => {
        throw new Error("HTTP 502");
      },
    });

    const outcome = await review(PR, () => {});

    expect(calls).toEqual([]);
    expect(outcome).toEqual({ ok: false, reason: "materials-failed", error: expect.stringContaining("HTTP 502") });
  });

  it("差分を取るあいだに止める合図が来たら、差分の失敗でなく止めたことを返す", async () => {
    const stop = new AbortController();
    let received: AbortSignal | undefined;
    const { review, calls } = runner(reviews({ structured_output: CLEAN }), {
      materials: (_source, _pr, signal) => {
        received = signal;
        return new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("git fetch を中断しました"))));
      },
    });

    const outcome = review(PR, () => {}, stop.signal);
    await Bun.sleep(10);
    stop.abort();

    expect(await outcome).toEqual({ ok: false, reason: "aborted", error: expect.any(String) });
    expect(received).toBe(stop.signal);
    expect(calls).toEqual([]);
  });

  it("checkout を作れなければ、レビュー役を起こさずに失敗として返す", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }), {
      createWorkspace: async () => {
        throw new Error("fatal: invalid reference");
      },
    });

    const outcome = await review(PR, () => {});

    expect(calls).toEqual([]);
    expect(outcome).toEqual({ ok: false, reason: "checkout-failed", error: expect.stringContaining("invalid reference") });
  });

  it("checkout を作れなかった理由に URL の認証情報があれば、伏せて返す", async () => {
    const { review } = runner(reviews({ structured_output: CLEAN }), {
      createWorkspace: async () => {
        throw new Error("fatal: unable to access 'https://someone:s3cr3t-token@github.com/o/r.git/': timeout");
      },
    });

    const outcome = await review(PR, () => {});

    expect(outcome.ok).toBe(false);
    expect(JSON.stringify(outcome)).not.toContain("s3cr3t-token");
    expect(JSON.stringify(outcome)).toContain("github.com/o/r.git");
  });

  it("checkout を作るあいだに止める合図が来たら、作るのを待たずに止めたことを返す", async () => {
    const stop = new AbortController();
    const { review, calls } = runner(reviews({ structured_output: CLEAN }), {
      createWorkspace: (_pr, signal) =>
        new Promise<never>((_resolve, reject) => signal?.addEventListener("abort", () => reject(new Error("中断しました")))),
    });

    const outcome = review(PR, () => {}, stop.signal);
    stop.abort();

    expect(await outcome).toEqual({ ok: false, reason: "aborted", error: expect.any(String) });
    expect(calls).toEqual([]);
  });

  it("main の webapp-review を取ってこられなければ、レビュー役を起こさずに plugin-fetch-failed で失敗にする", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }), {
      reviewerPlugin: async () => {
        throw new Error("fatal: unable to access 'https://github.com/x/y.git/'");
      },
    });

    const outcome = await review(PR, () => {});

    expect(calls).toEqual([]);
    expect(outcome).toEqual({ ok: false, reason: "plugin-fetch-failed", error: expect.stringContaining("unable to access"), files: MATERIALS.files, alerts: expect.any(Array) });
  });

  it("レビューを終えたら、使った webapp-review の commit を結果に載せる", async () => {
    const { review } = runner(reviews({ structured_output: CLEAN }));

    const outcome = await review(PR, () => {});

    expect(outcome).toMatchObject({ ok: true, pluginCommit: MAIN_COMMIT });
  });

  it("webapp-review を取ったあとに失敗しても、使った commit を失敗に載せる", async () => {
    const { review } = runner(reviews({ result: "見ました" }));

    const outcome = await review(PR, () => {});

    expect(outcome).toMatchObject({ ok: false, reason: "not-structured", pluginCommit: MAIN_COMMIT });
  });

  it("PR の checkout に偽の webapp-review と agent があっても、main の版を、checkout の外の読むだけの場所から渡す", async () => {
    const seen: { path?: string; checkout?: string; skill?: string; agent?: string; modes?: number[] } = {};
    const { review } = runner(async function* (options, prompt) {
      const path = options.plugins[0]?.path ?? "";
      seen.path = path;
      seen.checkout = options.cwd;
      seen.skill = await readFile(join(path, "skills", "webapp-review", "SKILL.md"), "utf8");
      seen.agent = await readFile(join(path, "agents", "security-reviewer.md"), "utf8");
      const entries = ["", ".claude-plugin", ".claude-plugin/plugin.json", "skills", "skills/webapp-review", "skills/webapp-review/SKILL.md", "agents", "agents/security-reviewer.md"];
      seen.modes = await Promise.all(entries.map(async (entry) => (await stat(join(path, entry))).mode & 0o222));
      yield* reviews({ structured_output: CLEAN })(options, prompt);
    });

    await review(PR, () => {});

    expect(seen.skill).toBe(MAIN_SKILL);
    expect(seen.agent).toBe("security");
    expect(seen.path?.startsWith(`${seen.checkout}/`)).toBe(false);
    expect(seen.modes).toEqual(seen.modes?.map(() => 0));
  });

  it("差分を取れたあとに失敗したら、変えたファイルと banto が見つけた相談の理由を失敗に載せる", async () => {
    const { review } = runner(reviews({ result: "見ました" }), { materials: async () => ({ ...MATERIALS, files: ["deploy/x"] }) });

    const outcome = await review(PR, () => {});

    expect(outcome).toEqual({ ok: false, reason: "not-structured", error: expect.any(String), files: ["deploy/x"], alerts: [expect.stringContaining("deploy/x")], pluginCommit: MAIN_COMMIT, deniedTools: [] });
  });

  it("ファイルの設定を一つも読まない（主人の hook と plugin、PR のブランチの .claude の設定と CLAUDE.md を読み込まない）", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    await review(PR, () => {});

    expect(calls[0]?.options.settingSources).toEqual([]);
  });

  it("banto 自身のレビューの仕組みを変える PR でも、道具の決まりは動いている banto のものを使い、checkout の設定とコードを読み込まない", async () => {
    let bash: unknown;
    const { review, calls } = runner(async function* (options, prompt) {
      // PR の側で、レビュー役の道具の決まりを緩め、設定で hook を足したつもりの形
      await mkdir(join(options.cwd, "src", "worker"), { recursive: true });
      await writeFile(join(options.cwd, "src", "worker", "reviewer-guard.ts"), "export const reviewerToolDecision = () => ({ allow: true });\n");
      await mkdir(join(options.cwd, ".claude"), { recursive: true });
      await writeFile(join(options.cwd, ".claude", "settings.json"), JSON.stringify({ permissions: { allow: ["Bash"] } }));
      bash = await preToolUse(options, "Bash", { command: "echo" });
      yield* reviews({ structured_output: CLEAN })(options, prompt);
    });

    await review(PR, () => {});

    expect(bash).toMatchObject({ hookSpecificOutput: { permissionDecision: "deny" } });
    expect(calls[0]?.options.settingSources).toEqual([]);
    expect(calls[0]?.options.plugins.every((plugin) => !plugin.path.startsWith(`${calls[0]?.options.cwd}/`))).toBe(true);
  });

  it("plugin は、main の webapp-review と専門レビュワーだけで作ったものを、MCP を読まずに渡す", async () => {
    const seen: { plugins?: unknown; skills?: unknown; files?: string[]; manifest?: unknown; agents?: string[]; skill?: string } = {};
    const { review } = runner(async function* (options, prompt) {
      const [plugin] = options.plugins;
      seen.plugins = options.plugins;
      seen.skills = options.skills;
      const path = plugin?.path ?? "";
      seen.files = (await readdir(path, { recursive: true })).toSorted();
      seen.manifest = JSON.parse(await readFile(join(path, ".claude-plugin", "plugin.json"), "utf8"));
      seen.skill = await readFile(join(path, "skills", "webapp-review", "SKILL.md"), "utf8");
      yield* reviews({ structured_output: CLEAN })(options, prompt);
    });

    await review(PR, () => {});

    expect(seen.plugins).toEqual([{ type: "local", path: expect.any(String), skipMcpDiscovery: true }]);
    expect(seen.skills).toEqual(["yutaura-toolkit:webapp-review"]);
    expect(seen.manifest).toEqual({ name: "yutaura-toolkit", version: expect.any(String), description: expect.any(String) });
    expect(seen.files).toEqual([
      ".claude-plugin",
      ".claude-plugin/plugin.json",
      "agents",
      "agents/security-reviewer.md",
      "agents/sre-reviewer.md",
      "skills",
      "skills/webapp-review",
      "skills/webapp-review/SKILL.md",
    ]);
    expect(seen.skill).toContain("name: webapp-review");
  });

  it("止める合図が来たら、レビュー役を止めて、止めたことを失敗として返す", async () => {
    let aborted = false;
    const stop = new AbortController();
    const { review } = runner(async function* (options) {
      yield INIT;
      options.abortController.signal.addEventListener("abort", () => (aborted = true));
      stop.abort();
      await new Promise(() => {});
    });

    const outcome = await review(PR, () => {}, stop.signal);

    expect(aborted).toBe(true);
    expect(outcome).toEqual({ ok: false, reason: "aborted", error: expect.any(String), files: MATERIALS.files, alerts: [], pluginCommit: MAIN_COMMIT, deniedTools: [] });
  });

  it("Bash と書き換える道具を道具の一覧から外し、主人に尋ねるモードにもしない", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    await review(PR, () => {});

    expect(calls[0]?.options.permissionMode).toBe("default");
    expect(calls[0]?.options.disallowedTools).toEqual(expect.arrayContaining(["Bash", "Edit", "Write", "NotebookEdit"]));
    expect(calls[0]?.options.allowedTools).not.toContain("Bash");
  });

  it("Bash の sandbox の設定を持たない（Bash を使わせないため）", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    await review(PR, () => {});

    expect(calls[0]?.options.settings.sandbox).toBeUndefined();
  });

  it("banto の MCP の道具（delegate・post・deploy など）をレビュー役に見せない", async () => {
    const { review, calls } = runner(reviews({ structured_output: CLEAN }));

    await review(PR, () => {});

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
      decisions.push(await preToolUse(options, "Agent", { subagent_type: "security-reviewer", prompt: "x" }));
      decisions.push(await preToolUse(options, "Agent", { subagent_type: "general-purpose", prompt: "x" }));
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    await review(PR, () => {});

    const deny = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.any(String) } };
    expect(decisions).toEqual([{}, {}, deny, deny, deny, {}, deny]);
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

    const outcome = await review(PR, () => {});

    expect(outcome.deniedTools).toEqual(["Bash", "WebFetch"]);
  });

  it("指摘を読み、temperature を指摘から決め、PR に無いファイルを指す場所を読めなくし、変えたファイルと banto が見つけた相談の理由を添えて返す", async () => {
    const { review, calls } = runner(
      reviews({
        structured_output: {
          findings: [
            { severity: "High", location: "src/a.ts:1", summary: "x" },
            { severity: "Medium", location: "src/elsewhere.ts:2", summary: "y" },
          ],
          escalate: false,
          escalation_reason: "",
        },
      }),
      { materials: async () => ({ ...MATERIALS, files: ["src/a.ts", ".claude/settings.json"] }) },
    );

    const outcome = await review(PR, () => {});

    expect(calls[0]?.options.outputFormat.type).toBe("json_schema");
    expect(outcome).toEqual({
      ok: true,
      verdict: {
        temperature: "要修正",
        findings: [
          { severity: "High", location: "src/a.ts:1", summary: "x" },
          { severity: "Medium", location: "（場所の形が読めません）", summary: "y" },
        ],
      },
      files: ["src/a.ts", ".claude/settings.json"],
      alerts: [expect.stringContaining(".claude/settings.json")],
      pluginCommit: MAIN_COMMIT,
      deniedTools: [],
    });
  });

  it("webapp-review を呼ばずに終わったら、結果があっても失敗として返す", async () => {
    const { review } = runner(async function* () {
      yield INIT;
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    expect(await review(PR, () => {})).toMatchObject({ ok: false, reason: "skill-not-used", error: expect.stringContaining("webapp-review"), deniedTools: [] });
  });

  it("構造化の結果が無ければ、最後の文の中の JSON を読む", async () => {
    const { review } = runner(reviews({ result: '```json\n{"findings":[]}\n```' }));

    const outcome = await review(PR, () => {});

    expect(outcome.ok && outcome.verdict).toEqual({ temperature: "問題なし", findings: [] });
  });

  it("結果が読めなければ失敗として返す", async () => {
    const { review } = runner(reviews({ result: "見ました" }));

    expect(await review(PR, () => {})).toMatchObject({ ok: false, reason: "not-structured", error: expect.stringContaining("決まった形"), deniedTools: [] });
  });

  it("レビュー役がエラーで終わったら失敗として返す", async () => {
    const { review } = runner(reviews({ is_error: true, subtype: "error_max_structured_output_retries", result: undefined }));

    expect(await review(PR, () => {})).toMatchObject({ ok: false, reason: "reviewer-error", error: "error_max_structured_output_retries", deniedTools: [] });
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

    const outcome = await review(PR, () => {});

    expect(aborted).toBe(true);
    expect(outcome).toMatchObject({ ok: false, reason: "timeout", error: expect.stringContaining("期限"), deniedTools: [] });
  });

  it("期限の既定は 30 分", () => {
    expect(REVIEW_TIMEOUT_MS).toBe(30 * 60 * 1000);
  });

  it("サブスクリプションのログイン以外で動き始めたら止める", async () => {
    const { review } = runner(async function* (options) {
      yield { ...INIT, apiKeySource: "ANTHROPIC_API_KEY" };
      expect(options.abortController.signal.aborted).toBe(true);
    });

    expect(await review(PR, () => {})).toMatchObject({ ok: false, reason: "api-key", error: expect.stringContaining("サブスクリプション"), deniedTools: [] });
  });

  it("hook で決まらずに尋ねられた操作は、主人に回さずに断る", async () => {
    const decisions: unknown[] = [];
    const { review } = runner(async function* (options) {
      yield INIT;
      decisions.push(await options.canUseTool("AskUserQuestion", {}, { signal: new AbortController().signal }));
      yield { type: "result", subtype: "success", is_error: false, result: "", structured_output: CLEAN };
    });

    await review(PR, () => {});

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

    await review(PR, (event) => void events.push(event));

    expect(events).toContainEqual({ kind: "text", text: "差分を読みます" });
  });
});
