import type { ApprovalRequest } from "../worker/agent";
import { denialMessage, type ApprovalOutcome } from "../worker/approval";
import { workerEnv } from "../worker/env";

type PermissionDecision = { behavior: "allow" } | { behavior: "deny"; message: string };

export type MainUserMessage = {
  type: "user";
  message: { role: "user"; content: string };
  parent_tool_use_id: null;
};

/** Agent SDK の query に渡す設定のうち、番頭が使うもの。 */
export type MainQueryOptions = {
  cwd: string;
  env: Record<string, string>;
  permissionMode: "auto";
  settingSources: ("user" | "project")[];
  sessionId?: string;
  resume?: string;
  pathToClaudeCodeExecutable?: string;
  mcpServers: Record<string, unknown>;
  allowedTools: string[];
  systemPrompt: { type: "preset"; preset: "claude_code"; append: string; snapshot: false };
  abortController: AbortController;
  canUseTool: (toolName: string, input: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<PermissionDecision>;
};

export type MainQuery = (params: { prompt: AsyncIterable<MainUserMessage>; options: MainQueryOptions }) => AsyncIterable<unknown>;

export type MainSessionDeps = {
  query: MainQuery;
  env: Record<string, string | undefined>;
  cwd: string;
  state: { sessionId: string | undefined; saveSessionId(sessionId: string): Promise<void> };
  newSessionId: () => string;
  mcpServers: Record<string, unknown>;
  /** 主人に尋ねずに使わせる道具。会話の場への返事など、banto が渡す道具に限る。 */
  allowedTools: string[];
  appendSystemPrompt: string;
  askApproval: (request: ApprovalRequest, signal: AbortSignal, threadId: string | undefined) => Promise<ApprovalOutcome>;
  claudeExecutable?: string;
};

export type MainRunOutcome = { kind: "stopped" } | { kind: "failed"; error: string } | { kind: "refused"; error: string };

const SUBSCRIPTION_KEY_SOURCE = "none";

/** 番頭に押し込む入力の出どころ。主人の投稿か、手代からの知らせか。 */
export type InputOrigin = "owner" | "worker";

type QueuedInput = { text: string; threadId: string; origin: InputOrigin };

/** 番頭の 1 つの長いセッション。開いたまま、届いた投稿を user メッセージとして押し込み続ける。 */
export class MainSession {
  private readonly queue: QueuedInput[] = [];
  private wake: (() => void) | undefined;
  private sessionId: string | undefined;
  private currentThreadId: string | undefined;
  private origin: InputOrigin | undefined;
  private current: { closed: boolean; abortController: AbortController; turnInFlight: boolean } | undefined;

  constructor(private readonly deps: MainSessionDeps) {
    this.sessionId = deps.state.sessionId;
  }

  push(text: string, threadId: string, origin: InputOrigin): void {
    this.queue.push({ text, threadId, origin });
    this.wake?.();
  }

  currentOrigin(): InputOrigin | undefined {
    return this.origin;
  }

  stop(): void {
    if (this.current === undefined) return;
    this.current.closed = true;
    this.wake?.();
  }

  /** セッションが終わるまで動かす。終わったら、呼び手が続けて動かせば同じセッションを再開する。 */
  async run(): Promise<MainRunOutcome> {
    const run = { closed: false, abortController: new AbortController(), turnInFlight: false };
    this.current = run;
    const resuming = this.sessionId;
    const messages = this.deps.query({ prompt: this.inputs(run), options: this.options(run.abortController, resuming) });
    try {
      for await (const message of messages) {
        const { type, subtype, apiKeySource, session_id } = message as Record<string, unknown>;
        if (type === "result") {
          run.turnInFlight = false;
          this.wake?.();
          continue;
        }
        if (type !== "system" || subtype !== "init") continue;
        if (apiKeySource !== SUBSCRIPTION_KEY_SOURCE) {
          run.abortController.abort();
          return { kind: "refused", error: `サブスクリプションのログイン以外で動き始めたため止めました（apiKeySource: ${String(apiKeySource)}）` };
        }
        if (typeof session_id === "string" && session_id !== this.sessionId) {
          this.sessionId = session_id;
          await this.deps.state.saveSessionId(session_id);
        }
      }
      return run.closed ? { kind: "stopped" } : { kind: "failed", error: "番頭のセッションが終わりました" };
    } catch (error) {
      return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
    } finally {
      run.closed = true;
      this.wake?.();
      if (this.current === run) this.current = undefined;
    }
  }

  private options(abortController: AbortController, resuming: string | undefined): MainQueryOptions {
    return {
      cwd: this.deps.cwd,
      env: workerEnv(this.deps.env),
      // auto を明示する理由: 主人が普段使う auto と同じく、分類器が決めきれない操作だけを尋ねるため。
      // default にすると読むだけの操作までカードになり、主人が承認に追われる（ADR-0010）。
      // 省かない理由: user の設定の defaultMode が変わると、番頭の承認の仕方まで黙って変わるため
      permissionMode: "auto",
      settingSources: ["user", "project"],
      ...(resuming === undefined ? { sessionId: this.deps.newSessionId() } : { resume: resuming }),
      ...(this.deps.claudeExecutable === undefined ? {} : { pathToClaudeCodeExecutable: this.deps.claudeExecutable }),
      mcpServers: this.deps.mcpServers,
      allowedTools: this.deps.allowedTools,
      // 記録を使い回さない理由: 既定では最初の会話のときの役割の文が compaction まで使われ続け、番頭の役割を直しても長いセッションに届かないため
      systemPrompt: { type: "preset", preset: "claude_code", append: this.deps.appendSystemPrompt, snapshot: false },
      abortController,
      canUseTool: async (toolName, input, { signal }) => {
        const outcome = await this.deps.askApproval({ id: crypto.randomUUID(), toolName, input }, signal, this.currentThreadId);
        if (outcome.kind === "allow") return { behavior: "allow" };
        return { behavior: "deny", message: denialMessage(outcome) };
      },
    };
  }

  private async *inputs(run: { closed: boolean; turnInFlight: boolean }): AsyncGenerator<MainUserMessage> {
    while (!run.closed) {
      // 前のターンが終わるまで次を渡さない理由: SDK は prompt を先読みして CLI に送るので、渡した時点で出どころを
      // 切り替えると、手代の知らせを読んでいる最中に主人の投稿が届いたとき、知らせに従った delegate が主人の確認なしで通るため
      const next = run.turnInFlight ? undefined : this.queue.shift();
      if (next === undefined) {
        await new Promise<void>((resolve) => (this.wake = resolve));
        continue;
      }
      run.turnInFlight = true;
      this.currentThreadId = next.threadId;
      this.origin = next.origin;
      yield { type: "user", message: { role: "user", content: next.text }, parent_tool_use_id: null };
    }
  }
}
