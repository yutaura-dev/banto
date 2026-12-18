import { describe, expect, it } from "bun:test";
import { createAgentRunner, type AgentQueryOptions, type RunHooks } from "../../src/worker/agent";
import type { ApprovalOutcome } from "../../src/worker/approval";
import type { WorkerEvent } from "../../src/worker/progress";

const INIT = { type: "system", subtype: "init", apiKeySource: "none", session_id: "s-1" };
const SUCCESS = { type: "result", subtype: "success", is_error: false, result: "できました" };

type Script = (options: AgentQueryOptions) => AsyncGenerator<unknown>;

function fakeQuery(script: Script) {
  const calls: { prompt: string; options: AgentQueryOptions }[] = [];
  const query = (params: { prompt: string; options: AgentQueryOptions }) => {
    calls.push(params);
    return script(params.options);
  };
  return { query, calls };
}

function recordingHooks(outcome: ApprovalOutcome = { kind: "allow", by: "owner-1" }) {
  const events: WorkerEvent[] = [];
  const approvals: { toolName: string; input: unknown }[] = [];
  const hooks: RunHooks = {
    onEvent: (event) => void events.push(event),
    askApproval: async (request) => {
      approvals.push({ toolName: request.toolName, input: request.input });
      return outcome;
    },
  };
  return { hooks, events, approvals };
}

async function* finishes() {
  yield INIT;
  yield SUCCESS;
}

describe("createAgentRunner", () => {

  it("新しいセッションは、指定した ID で始める", async () => {
    const { query, calls } = fakeQuery(finishes);
    const run = createAgentRunner({ env: {}, query });

    await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "調べて", recordingHooks().hooks);

    expect(calls[0]?.prompt).toBe("調べて");
    expect(calls[0]?.options.sessionId).toBe("s-1");
    expect(calls[0]?.options.resume).toBeUndefined();
  });

  it("続きは、指定した ID のセッションを再開する", async () => {
    const { query, calls } = fakeQuery(finishes);
    const run = createAgentRunner({ env: {}, query });

    await run({ kind: "resume", sessionId: "s-1", cwd: "/work" }, "続けて", recordingHooks().hooks);

    expect(calls[0]?.options.resume).toBe("s-1");
    expect(calls[0]?.options.sessionId).toBeUndefined();
  });

  it("auto の分類器が決めきれない操作だけ承認を求め、主人の user の設定とプロジェクトの設定を読む", async () => {
    const { query, calls } = fakeQuery(finishes);
    const run = createAgentRunner({ env: {}, query });

    await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "調べて", recordingHooks().hooks);

    expect(calls[0]?.options.permissionMode).toBe("auto");
    expect(calls[0]?.options.settingSources).toEqual(["user", "project"]);
    expect(calls[0]?.options.cwd).toBe("/work");
  });

  it("実行ごとに渡された作業ディレクトリで動く", async () => {
    const { query, calls } = fakeQuery(finishes);
    const run = createAgentRunner({ env: {}, query });

    await run({ kind: "resume", sessionId: "s-1", cwd: "/worktrees/some-org/some-repo/s-1" }, "続けて", recordingHooks().hooks);

    expect(calls[0]?.options.cwd).toBe("/worktrees/some-org/some-repo/s-1");
  });

  it("claude の実行ファイルを指定したときは、それで動かす", async () => {
    const { query, calls } = fakeQuery(finishes);
    const run = createAgentRunner({ env: {}, query, claudeExecutable: "/nix/store/x-claude-code/bin/claude" });

    await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "調べて", recordingHooks().hooks);

    expect(calls[0]?.options.pathToClaudeCodeExecutable).toBe("/nix/store/x-claude-code/bin/claude");
  });

  it("banto の設定、Slack のトークン、API の認証情報は手代の環境に渡さない", async () => {
    const { query, calls } = fakeQuery(finishes);
    const env = { HOME: "/home/someone", BANTO_X: "x", SLACK_BOT_TOKEN: "x", ANTHROPIC_API_KEY: "x", ANTHROPIC_AUTH_TOKEN: "x", ANTHROPIC_MODEL: "m" };
    const run = createAgentRunner({ env, query });

    await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "調べて", recordingHooks().hooks);

    expect(calls[0]?.options.env).toEqual({ HOME: "/home/someone", ANTHROPIC_MODEL: "m" });
  });

  it("確認が要る操作は主人に尋ね、許可されたら進める", async () => {
    const decisions: unknown[] = [];
    const { query } = fakeQuery(async function* (options) {
      yield INIT;
      decisions.push(await options.canUseTool("Write", { file_path: "a.txt" }, { signal: new AbortController().signal }));
      yield SUCCESS;
    });
    const { hooks, approvals } = recordingHooks({ kind: "allow", by: "owner-1" });
    const run = createAgentRunner({ env: {}, query });

    await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "書いて", hooks);

    expect(approvals).toEqual([{ toolName: "Write", input: { file_path: "a.txt" } }]);
    expect(decisions).toEqual([{ behavior: "allow" }]);
  });

  it("拒否されたか期限が切れた操作は進めない", async () => {
    for (const outcome of [{ kind: "deny", by: "owner-1" }, { kind: "expired" }] as const) {
      const decisions: { behavior?: string }[] = [];
      const { query } = fakeQuery(async function* (options) {
        yield INIT;
        decisions.push(await options.canUseTool("Bash", { command: "rm -rf x" }, { signal: new AbortController().signal }));
        yield SUCCESS;
      });
      const run = createAgentRunner({ env: {}, query });

      await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "消して", recordingHooks(outcome).hooks);

      expect(decisions[0]?.behavior).toBe("deny");
    }
  });

  it("手代の文章とツールの進み具合を途中経過として渡す", async () => {
    const { query } = fakeQuery(async function* () {
      yield INIT;
      yield { type: "assistant", message: { content: [{ type: "text", text: "読みます" }, { type: "tool_use", id: "t-1", name: "Read", input: {} }] } };
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t-1" }] } };
      yield SUCCESS;
    });
    const { hooks, events } = recordingHooks();
    const run = createAgentRunner({ env: {}, query });

    await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "読んで", hooks);

    expect(events.map((event) => event.kind)).toEqual(["text", "tool-started", "tool-finished"]);
  });

  it("最後まで動いたら、手代の最後の報告の文を添えて成功を返す", async () => {
    const { query } = fakeQuery(finishes);
    const run = createAgentRunner({ env: {}, query });

    expect(await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "調べて", recordingHooks().hooks)).toEqual({ ok: true, result: "できました" });
  });

  it("結果がエラーなら失敗を返す", async () => {
    const { query } = fakeQuery(async function* () {
      yield INIT;
      yield { type: "result", subtype: "error_during_execution", is_error: true, result: "API error" };
    });
    const run = createAgentRunner({ env: {}, query });

    expect(await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "調べて", recordingHooks().hooks)).toEqual({ ok: false, error: "API error" });
  });

  it("サブスクリプションのログイン以外で動き始めたら、すぐに止めて失敗を返す", async () => {
    let aborted = false;
    const { query } = fakeQuery(async function* (options) {
      options.abortController.signal.addEventListener("abort", () => (aborted = true));
      yield { ...INIT, apiKeySource: "ANTHROPIC_API_KEY" };
      yield { type: "assistant", message: { content: [{ type: "text", text: "動いてしまった" }] } };
      yield SUCCESS;
    });
    const { hooks, events } = recordingHooks();
    const run = createAgentRunner({ env: {}, query });

    const outcome = await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "調べて", hooks);

    expect(outcome.ok).toBe(false);
    expect(aborted).toBe(true);
    expect(events).toEqual([]);
  });

  it("起動に失敗したら失敗を返す", async () => {
    const { query } = fakeQuery(async function* () {
      throw new Error("spawn failed");
    });
    const run = createAgentRunner({ env: {}, query });

    expect(await run({ kind: "start", sessionId: "s-1", cwd: "/work" }, "調べて", recordingHooks().hooks)).toEqual({ ok: false, error: "spawn failed" });
  });
});
