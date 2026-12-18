import { describe, expect, it } from "bun:test";
import type { ApprovalOutcome } from "../../src/worker/approval";
import { MainSession, type MainQueryOptions, type MainSessionDeps } from "../../src/main/session";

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

function setup(query: MainSessionDeps["query"], sessionId?: string) {
  const saved: string[] = [];
  const approvals: { toolName: string; threadId: string | undefined }[] = [];
  const session = new MainSession({
    query,
    env: { HOME: "/home/someone", ANTHROPIC_API_KEY: "secret" },
    cwd: "/state/main",
    state: { sessionId, saveSessionId: async (id) => void saved.push(id) },
    newSessionId: () => "session-new",
    mcpServers: { banto: { type: "sdk" } },
    allowedTools: ["mcp__banto__reply"],
    appendSystemPrompt: "あなたは番頭です",
    askApproval: async (request, _signal, threadId): Promise<ApprovalOutcome> => {
      approvals.push({ toolName: request.toolName, threadId });
      return { kind: "allow", by: "owner-1" };
    },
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
    session.push("一つ目", "thread-1", "owner");
    session.push("二つ目", "thread-1", "owner");
    await until(() => turns.length === 2);
    session.stop();
    await running;

    expect(turns).toEqual(["一つ目", "二つ目"]);
  });

  it("主人の設定を読み、auto の分類器が決めきれない操作だけを尋ね、番頭の道具と役割を渡し、API の認証情報を渡さない", async () => {
    const { query, calls } = fakeQuery();
    const { session } = setup(query);

    const running = session.run();
    await until(() => calls.length > 0);
    session.stop();
    await running;

    expect(calls[0]?.cwd).toBe("/state/main");
    expect(calls[0]?.permissionMode).toBe("auto");
    expect(calls[0]?.settingSources).toEqual(["user", "project"]);
    expect(calls[0]?.mcpServers).toEqual({ banto: { type: "sdk" } });
    expect(calls[0]?.allowedTools).toEqual(["mcp__banto__reply"]);
    expect(calls[0]?.systemPrompt).toEqual({ type: "preset", preset: "claude_code", append: "あなたは番頭です", snapshot: false });
    expect(calls[0]?.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(calls[0]?.env.HOME).toBe("/home/someone");
  });

  it("確認が要る操作では、いま扱っている投稿のスレッドで主人の承認を求める", async () => {
    const decisions: unknown[] = [];
    const { query } = fakeQuery(async ({ options }) => {
      decisions.push(await options.canUseTool("Bash", { command: "ls" }, { signal: new AbortController().signal }));
      return [{ type: "result", subtype: "success" }];
    });
    const { session, approvals } = setup(query);

    const running = session.run();
    session.push("調べて", "thread-7", "owner");
    await until(() => decisions.length === 1);
    session.stop();
    await running;

    expect(approvals).toEqual([{ toolName: "Bash", threadId: "thread-7" }]);
    expect(decisions).toEqual([{ behavior: "allow" }]);
  });

  it("まだ何も扱っていないときは、入力の出どころを持たない", () => {
    const { query } = fakeQuery();
    const { session } = setup(query);

    expect(session.currentOrigin()).toBeUndefined();
  });

  it("主人の投稿を扱っている間は、入力の出どころを主人として返す", async () => {
    const origins: unknown[] = [];
    const { session } = setup(fakeQuery(async () => {
      origins.push(session.currentOrigin());
      return [{ type: "result", subtype: "success" }];
    }).query);

    const running = session.run();
    session.push("調べて", "thread-1", "owner");
    await until(() => origins.length === 1);
    session.stop();
    await running;

    expect(origins).toEqual(["owner"]);
  });

  it("手代の知らせを扱っている間は、入力の出どころを手代として返す", async () => {
    const origins: unknown[] = [];
    const { session } = setup(fakeQuery(async () => {
      origins.push(session.currentOrigin());
      return [{ type: "result", subtype: "success" }];
    }).query);

    const running = session.run();
    session.push("<worker-report />", "thread-main", "worker");
    await until(() => origins.length === 1);
    session.stop();
    await running;

    expect(origins).toEqual(["worker"]);
  });

  it("前の入力のターンが終わるまで次の入力を渡さず、出どころを前の入力のままにする", async () => {
    // 本物の SDK と同じく、prompt を先読みし続ける偽の query
    const received: string[] = [];
    let endTurn: (() => void) | undefined;
    const query: MainSessionDeps["query"] = ({ prompt }) =>
      (async function* () {
        yield INIT("session-new");
        let promptClosed = false;
        const pumped = (async () => {
          for await (const input of prompt) received.push(input.message.content);
          promptClosed = true;
        })();
        while (!promptClosed) {
          const turnEnded = new Promise<void>((resolve) => (endTurn = resolve));
          await Promise.race([turnEnded, pumped]);
          if (!promptClosed) yield { type: "result", subtype: "success" };
        }
      })();
    const { session } = setup(query);

    const running = session.run();
    session.push("<worker-report />", "thread-main", "worker");
    session.push("主人の投稿", "thread-1", "owner");
    await until(() => received.length === 1 && endTurn !== undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const duringReport = { received: [...received], origin: session.currentOrigin() };
    endTurn?.();
    await until(() => received.length === 2);
    const afterReport = session.currentOrigin();
    session.stop();
    await running;

    expect(duringReport).toEqual({ received: ["<worker-report />"], origin: "worker" });
    expect(afterReport).toBe("owner");
  });

  it("サブスクリプションのログイン以外で動き始めたら、止めて再起動させない", async () => {
    const { query } = fakeQuery(undefined, INIT("session-new", "ANTHROPIC_API_KEY"));
    const { session, saved } = setup(query);

    const outcome = await session.run();

    expect(outcome.kind).toBe("refused");
    expect(saved).toEqual([]);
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
    session.push("一つ目", "thread-1", "owner");
    const outcome = await first;
    const second = session.run();
    await until(() => calls.length === 2);
    session.stop();
    await second;

    expect(outcome).toEqual({ kind: "failed", error: "crashed" });
    expect(calls[1]?.resume).toBe("session-new");
  });
});
