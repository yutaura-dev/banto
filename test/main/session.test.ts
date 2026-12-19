import { describe, expect, it } from "bun:test";
import type { ApprovalOutcome } from "../../src/worker/approval";
import { mainSandboxSettings } from "../../src/worker/bash-sandbox";
import { mainPermissionSettings } from "../../src/worker/file-access";
import { MainSession, type MainQueryOptions, type MainSessionDeps } from "../../src/main/session";

const STATE_LOCATIONS = { stateDir: "/state", supervisorDir: "/state/supervisor", installDir: "/state", configDir: "/home/someone/.config/banto", unitsDirs: ["/home/someone/.config/systemd/user"], reposRoot: "/home/someone/work", mainCwd: "/state/main", home: "/home/someone", configHome: "/home/someone/.config" };

const INIT = (sessionId: string, apiKeySource = "none") => ({ type: "system", subtype: "init", apiKeySource, session_id: sessionId });

type Turn = { text: string; options: MainQueryOptions };

/** 届いた user メッセージごとに、behavior を呼んで結果を返す偽の query。 */
function fakeQuery(behavior: (turn: Turn) => Promise<unknown[]> = async () => [{ type: "result", subtype: "success" }], init = INIT("session-new")) {
  const calls: MainQueryOptions[] = [];
  const turns: string[] = [];
  const query: MainSessionDeps["query"] = ({ prompt, options }) => {
    calls.push(options);
    return (async function* () {
      yield init;
      if (init.apiKeySource !== "none") return;
      for await (const input of prompt) {
        const text = input.message.content;
        turns.push(text);
        for (const message of await behavior({ text, options })) yield message;
      }
    })();
  };
  return { query, calls, turns };
}

function setup(query: MainSessionDeps["query"], sessionId?: string, status?: MainSessionDeps["status"], overrides: Partial<MainSessionDeps> = {}) {
  const saved: string[] = [];
  const approvals: { toolName: string; threadId: string | undefined }[] = [];
  const session = new MainSession({
    query,
    env: { HOME: "/home/someone", ANTHROPIC_API_KEY: "secret" },
    cwd: "/state/main",
    stateLocations: STATE_LOCATIONS,
    state: { sessionId, saveSessionId: async (id) => void saved.push(id) },
    newSessionId: () => "session-new",
    mcpServers: { banto: { type: "sdk" } },
    allowedTools: ["mcp__banto__reply"],
    appendSystemPrompt: "あなたはチーフです",
    askApproval: async (request, _signal, threadId): Promise<ApprovalOutcome> => {
      approvals.push({ toolName: request.toolName, threadId });
      return { kind: "allow", by: "owner-1" };
    },
    status,
    ...overrides,
  });
  return { session, saved, approvals };
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error("条件が満たされませんでした");
}

describe("MainSession", () => {
  it("初めて動くときは新しいセッションで始め、そのセッション ID を保存する", async () => {
    const { query, calls } = fakeQuery();
    const { session, saved } = setup(query);

    const running = session.run();
    await until(() => saved.length > 0);
    session.stop();
    await running;

    expect(calls[0]?.sessionId).toBe("session-new");
    expect(calls[0]?.resume).toBeUndefined();
    expect(saved).toEqual(["session-new"]);
  });

  it("保存したセッション ID があれば、そのセッションを再開する", async () => {
    const { query, calls } = fakeQuery(undefined, INIT("session-old"));
    const { session } = setup(query, "session-old");

    const running = session.run();
    await until(() => calls.length > 0);
    session.stop();
    await running;

    expect(calls[0]?.resume).toBe("session-old");
    expect(calls[0]?.sessionId).toBeUndefined();
  });

  it("開いたままのセッションに、届いた投稿を順に押し込む", async () => {
    const { query, turns } = fakeQuery();
    const { session } = setup(query);

    const running = session.run();
    session.push("一つ目", "thread-1");
    session.push("二つ目", "thread-1");
    await until(() => turns.length === 2);
    session.stop();
    await running;

    expect(turns).toEqual(["一つ目", "二つ目"]);
  });

  it("主人の設定を読み、auto の分類器が決めきれない操作だけを尋ね、チーフの道具と役割を渡し、API の認証情報を渡さない", async () => {
    const { query, calls } = fakeQuery();
    const { session } = setup(query);

    const running = session.run();
    await until(() => calls.length > 0);
    session.stop();
    await running;

    expect(calls[0]?.cwd).toBe("/state/main");
    expect(calls[0]?.permissionMode).toBe("auto");
    expect(calls[0]?.settingSources).toEqual(["user", "project"]);
    expect(calls[0]?.settings).toEqual(mainPermissionSettings(STATE_LOCATIONS));
    expect(calls[0]?.mcpServers).toEqual({ banto: { type: "sdk" } });
    expect(calls[0]?.allowedTools).toEqual(["mcp__banto__reply"]);
    expect(calls[0]?.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "あなたはチーフです", snapshot: false });
    expect(calls[0]?.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(calls[0]?.env.HOME).toBe("/home/someone");
  });

  it("定義が外す道具（tools.disallow）があれば、disallowedTools に渡す", async () => {
    const { query, calls } = fakeQuery();
    const { session } = setup(query, undefined, undefined, { disallowedTools: ["WebSearch"] });

    const running = session.run();
    await until(() => calls.length > 0);
    session.stop();
    await running;

    expect(calls[0]?.disallowedTools).toEqual(["WebSearch"]);
  });

  it("定義が外す道具が無ければ、disallowedTools を渡さない（今までと同じ）", async () => {
    const { query, calls } = fakeQuery();
    const { session } = setup(query, undefined, undefined, { disallowedTools: [] });

    const running = session.run();
    await until(() => calls.length > 0);
    session.stop();
    await running;

    expect(calls[0]?.disallowedTools).toBeUndefined();
  });

  it("確認が要る操作では、いま扱っている投稿のスレッドで主人の承認を求める", async () => {
    const decisions: unknown[] = [];
    const { query } = fakeQuery(async ({ options }) => {
      decisions.push(await options.canUseTool("Bash", { command: "ls" }, { signal: new AbortController().signal }));
      return [{ type: "result", subtype: "success" }];
    });
    const { session, approvals } = setup(query);

    const running = session.run();
    session.push("調べて", "thread-7");
    await until(() => decisions.length === 1);
    session.stop();
    await running;

    expect(approvals).toEqual([{ toolName: "Bash", threadId: "thread-7" }]);
    expect(decisions).toEqual([{ behavior: "allow" }]);
  });

  it("サブスクリプションのログイン以外で動き始めたら、止めて再起動させない", async () => {
    const { query } = fakeQuery(undefined, INIT("session-new", "ANTHROPIC_API_KEY"));
    const { session, saved } = setup(query);

    const outcome = await session.run();

    expect(outcome.kind).toBe("refused");
    expect(saved).toEqual([]);
  });

  it("セッションが動き出す前に届いた知らせも、動き出したら押し込む", async () => {
    const { query, turns } = fakeQuery();
    const { session } = setup(query);

    session.push("<deploy-report />", "thread-1");
    const running = session.run();
    await until(() => turns.length === 1);
    session.stop();
    await running;

    expect(turns).toEqual(["<deploy-report />"]);
  });

  it("セッションが途中で終わったら、終わったことを返し、続けて動かせば再開する", async () => {
    let fail = true;
    const { query, calls } = fakeQuery(async () => {
      if (fail) {
        fail = false;
        throw new Error("crashed");
      }
      return [{ type: "result", subtype: "success" }];
    });
    const { session } = setup(query);

    const first = session.run();
    session.push("一つ目", "thread-1");
    const outcome = await first;
    const second = session.run();
    await until(() => calls.length === 2);
    session.stop();
    await second;

    expect(outcome).toEqual({ kind: "failed", error: "crashed" });
    expect(calls[1]?.resume).toBe("session-new");
  });

  describe("動いているか", () => {
    it("サブスクリプションのログインで動き始めてから止まるまでのあいだだけ、動いていると答える", async () => {
      const { query } = fakeQuery();
      const { session, saved } = setup(query);
      expect(session.isRunning()).toBe(false);

      const running = session.run();
      await until(() => saved.length > 0);
      expect(session.isRunning()).toBe(true);
      session.stop();
      await running;

      expect(session.isRunning()).toBe(false);
    });

    it("サブスクリプションのログイン以外で断ったセッションは、動いていると答えない", async () => {
      const { query } = fakeQuery(undefined, INIT("session-new", "ANTHROPIC_API_KEY"));
      const { session } = setup(query);

      await session.run();

      expect(session.isRunning()).toBe(false);
    });

    it("セッションが途中で終わり、再開を待っているあいだは、動いていると答えない", async () => {
      const { query } = fakeQuery(async () => {
        throw new Error("crashed");
      });
      const { session } = setup(query);

      const first = session.run();
      session.push("一つ目", "thread-1");
      await first;

      expect(session.isRunning()).toBe(false);
    });
  });

  describe("動いている様子の表示", () => {
    function recordingStatus() {
      const seen: unknown[] = [];
      return {
        seen,
        status: {
          inputSent: () => void seen.push("input"),
          observe: (message: unknown) => void seen.push((message as { type: string }).type),
          ended: () => void seen.push("ended"),
        },
      };
    }

    it("入力を渡したことと、セッションから届いたメッセージを、届いた順に知らせる", async () => {
      const { query } = fakeQuery(async () => [{ type: "assistant", message: { content: [] } }, { type: "result", subtype: "success" }]);
      const { seen, status } = recordingStatus();
      const { session } = setup(query, undefined, status);

      const running = session.run();
      session.push("調べて", "thread-1");
      await until(() => seen.includes("result"));
      session.stop();
      await running;

      expect(seen).toEqual(["system", "input", "assistant", "result", "ended"]);
    });

    it("セッションが途中で終わったときも、終わったことを知らせる", async () => {
      const { query } = fakeQuery(async () => {
        throw new Error("crashed");
      });
      const { seen, status } = recordingStatus();
      const { session } = setup(query, undefined, status);

      const running = session.run();
      session.push("一つ目", "thread-1");
      await running;

      expect(seen.at(-1)).toBe("ended");
    });
  });
  describe("Bash の sandbox（ADR-0021）", () => {
    const sandboxFor = (denied: string) =>
      mainSandboxSettings({ home: "/home/someone", gitDirs: [], imagesDir: "/state/main/images", personasDir: "/state/agents", secretEnvFiles: [denied], extraDomains: [] });

    /** applyFlagSettings を受け付け、届いた順に記録する偽の query。 */
    function fakeQueryWithFlags() {
      const calls: MainQueryOptions[] = [];
      const applied: unknown[] = [];
      const turns: string[] = [];
      const query: MainSessionDeps["query"] = ({ prompt, options }) => {
        calls.push(options);
        const messages = (async function* () {
          yield INIT("session-new");
          for await (const input of prompt) {
            turns.push(input.message.content);
            yield { type: "result", subtype: "success" };
          }
        })();
        return Object.assign(messages, { applyFlagSettings: async (settings: unknown) => void applied.push(settings) });
      };
      return { query, calls, applied, turns };
    }

    function setupWithSandbox(query: MainSessionDeps["query"], sandbox: MainSessionDeps["sandbox"]) {
      return new MainSession({
        query,
        env: {},
        cwd: "/state/main",
        stateLocations: STATE_LOCATIONS,
        state: { sessionId: undefined, saveSessionId: async () => {} },
        newSessionId: () => "session-new",
        mcpServers: {},
        allowedTools: [],
        appendSystemPrompt: "あなたはチーフです",
        askApproval: async (): Promise<ApprovalOutcome> => ({ kind: "allow", by: "owner-1" }),
        sandbox,
      });
    }

    it("始めるときに組み立てた sandbox の設定を、権限の設定に添えて渡す", async () => {
      const { query, calls } = fakeQueryWithFlags();
      const session = setupWithSandbox(query, async () => sandboxFor("/a/.env.local"));

      const running = session.run();
      await until(() => calls.length > 0);
      session.stop();
      await running;

      expect(calls[0]?.settings).toEqual({ ...mainPermissionSettings(STATE_LOCATIONS), sandbox: sandboxFor("/a/.env.local") });
    });

    it("投稿を渡す前に sandbox の設定を組み立て直して差し替え、あとからできた .env*.local も隠す", async () => {
      const { query, applied, turns } = fakeQueryWithFlags();
      const denied = ["/a/.env.local", "/a/.env.local", "/b/.env.local"];
      let built = 0;
      const session = setupWithSandbox(query, async () => sandboxFor(denied[built++] ?? "/c/.env.local"));

      const running = session.run();
      session.push("一つ目", "t-1");
      await until(() => turns.length === 1);
      session.push("二つ目", "t-1");
      await until(() => turns.length === 2);
      session.stop();
      await running;

      expect(applied).toEqual([{ sandbox: sandboxFor("/a/.env.local") }, { sandbox: sandboxFor("/b/.env.local") }]);
    });

    it("組み立て直せなかったら、古い設定のまま投稿を渡さずにセッションを終える", async () => {
      const { query, turns } = fakeQueryWithFlags();
      let built = 0;
      const session = setupWithSandbox(query, async () => {
        if (built++ > 0) throw new Error("走査できません");
        return sandboxFor("/a/.env.local");
      });

      const running = session.run();
      session.push("一つ目", "t-1");

      expect(await running).toEqual({ kind: "failed", error: expect.stringContaining("走査できません") });
      expect(turns).toEqual([]);
    });

    it("始めるときに組み立てられなければ、sandbox なしで動かさずに失敗として返す", async () => {
      const { query, calls } = fakeQueryWithFlags();
      const session = setupWithSandbox(query, async () => {
        throw new Error("走査できません");
      });

      expect(await session.run()).toEqual({ kind: "failed", error: expect.stringContaining("走査できません") });
      expect(calls).toEqual([]);
    });
  });
});
