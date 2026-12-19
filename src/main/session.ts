import type { ApprovalRequest } from "../worker/agent";
import { denialMessage, type ApprovalOutcome } from "../worker/approval";
import { workerEnv } from "../worker/env";
import type { BashSandboxSettings } from "../worker/bash-sandbox";
import { mainPermissionSettings, type MainStateLocations, type SessionSettings } from "../worker/file-access";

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
  settings: SessionSettings;
  sessionId?: string;
  resume?: string;
  pathToClaudeCodeExecutable?: string;
  mcpServers: Record<string, unknown>;
  allowedTools: string[];
  disallowedTools?: string[];
  systemPrompt: { type: "preset"; preset: "claude_code"; append: string; snapshot: false };
  abortController: AbortController;
  canUseTool: (toolName: string, input: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<PermissionDecision>;
};

/** 番頭のセッション。動いているあいだに Bash の sandbox の設定を差し替えられる（Agent SDK の Query.applyFlagSettings）。 */
export type MainQueryHandle = AsyncIterable<unknown> & { applyFlagSettings?(settings: { sandbox: BashSandboxSettings }): Promise<void> };

export type MainQuery = (params: { prompt: AsyncIterable<MainUserMessage>; options: MainQueryOptions }) => MainQueryHandle;

export type MainSessionDeps = {
  query: MainQuery;
  env: Record<string, string | undefined>;
  cwd: string;
  /** 番頭に書き換えさせない banto の状態の置き場所（ADR-0028） */
  stateLocations: MainStateLocations;
  state: { sessionId: string | undefined; saveSessionId(sessionId: string): Promise<void> };
  newSessionId: () => string;
  mcpServers: Record<string, unknown>;
  /** 主人に尋ねずに使わせる道具。会話の場への返事など、banto が渡す道具に限る。 */
  allowedTools: string[];
  /** 使わせない道具。チーフの定義の tools.disallow（ADR-0037）。空なら SDK に渡さない */
  disallowedTools?: readonly string[];
  appendSystemPrompt: string;
  askApproval: (request: ApprovalRequest, signal: AbortSignal, threadId: string | undefined) => Promise<ApprovalOutcome>;
  claudeExecutable?: string;
  /** 番頭が動いている様子を会話の場に出す係。入力を渡したことと、セッションから届いたメッセージを知らせる。 */
  status?: MainActivityObserver;
  /** Bash の sandbox を使うとき、その時点の設定を組み立てる（ADR-0021） */
  sandbox?: () => Promise<BashSandboxSettings>;
};

export type MainActivityObserver = {
  inputSent(): void;
  observe(message: unknown): void;
  ended(): void;
};

export type MainRunOutcome = { kind: "stopped" } | { kind: "failed"; error: string } | { kind: "refused"; error: string };

const SUBSCRIPTION_KEY_SOURCE = "none";

type QueuedInput = { text: string; threadId: string };

type CurrentRun = { closed: boolean; abortController: AbortController; messages?: MainQueryHandle; failure?: string };

/** 番頭の 1 つの長いセッション。開いたまま、届いた投稿を user メッセージとして押し込み続ける。 */
export class MainSession {
  private readonly queue: QueuedInput[] = [];
  private wake: (() => void) | undefined;
  private sessionId: string | undefined;
  private currentThreadId: string | undefined;
  private current: CurrentRun | undefined;
  private running = false;

  constructor(private readonly deps: MainSessionDeps) {
    this.sessionId = deps.state.sessionId;
  }

  push(text: string, threadId: string): void {
    this.queue.push({ text, threadId });
    this.wake?.();
  }

  /** ログインを確かめて動き始めてから、終わるまでのあいだだけ真。断ったときと、再開を待っているあいだは偽。 */
  isRunning(): boolean {
    return this.running;
  }

  stop(): void {
    if (this.current === undefined) return;
    this.current.closed = true;
    this.wake?.();
  }

  /** セッションが終わるまで動かす。終わったら、呼び手が続けて動かせば同じセッションを再開する。 */
  async run(): Promise<MainRunOutcome> {
    let sandbox: BashSandboxSettings | undefined;
    try {
      sandbox = await this.deps.sandbox?.();
    } catch (error) {
      // sandbox なしで始めない理由: 主人が sandbox を有効にしたのに、黙って Bash の守りを外すことになるため
      return { kind: "failed", error: sandboxFailure(error) };
    }
    const run: CurrentRun = { closed: false, abortController: new AbortController() };
    this.current = run;
    const resuming = this.sessionId;
    const messages = this.deps.query({ prompt: this.inputs(run), options: this.options(run.abortController, resuming, sandbox) });
    run.messages = messages;
    try {
      for await (const message of messages) {
        this.deps.status?.observe(message);
        const { type, subtype, apiKeySource, session_id } = message as Record<string, unknown>;
        if (type !== "system" || subtype !== "init") continue;
        if (apiKeySource !== SUBSCRIPTION_KEY_SOURCE) {
          run.abortController.abort();
          return { kind: "refused", error: `サブスクリプションのログイン以外で動き始めたため止めました（apiKeySource: ${String(apiKeySource)}）` };
        }
        this.running = true;
        if (typeof session_id === "string" && session_id !== this.sessionId) {
          this.sessionId = session_id;
          await this.deps.state.saveSessionId(session_id);
        }
      }
      if (run.failure !== undefined) return { kind: "failed", error: run.failure };
      return run.closed ? { kind: "stopped" } : { kind: "failed", error: "チーフのセッションが終わりました" };
    } catch (error) {
      if (run.failure !== undefined) return { kind: "failed", error: run.failure };
      return { kind: "failed", error: error instanceof Error ? error.message : String(error) };
    } finally {
      this.deps.status?.ended();
      this.running = false;
      run.closed = true;
      this.wake?.();
      if (this.current === run) this.current = undefined;
    }
  }

  private options(abortController: AbortController, resuming: string | undefined, sandbox: BashSandboxSettings | undefined): MainQueryOptions {
    return {
      cwd: this.deps.cwd,
      env: workerEnv(this.deps.env),
      // auto を明示する理由: 主人が普段使う auto と同じく、分類器が決めきれない操作だけを尋ねるため。
      // default にすると読むだけの操作までカードになり、主人が承認に追われる（ADR-0010）。
      // 省かない理由: user の設定の defaultMode が変わると、番頭の承認の仕方まで黙って変わるため
      permissionMode: "auto",
      settingSources: ["user", "project"],
      // 番頭も .env*.local を読まない理由: 番頭は手代の報告など外から届く文も読むので、値を読めると誘導されて漏らす経路になるため（ADR-0019）
      settings: sandbox === undefined ? mainPermissionSettings(this.deps.stateLocations) : { ...mainPermissionSettings(this.deps.stateLocations), sandbox },
      ...(resuming === undefined ? { sessionId: this.deps.newSessionId() } : { resume: resuming }),
      ...(this.deps.claudeExecutable === undefined ? {} : { pathToClaudeCodeExecutable: this.deps.claudeExecutable }),
      mcpServers: this.deps.mcpServers,
      allowedTools: this.deps.allowedTools,
      ...(this.deps.disallowedTools === undefined || this.deps.disallowedTools.length === 0 ? {} : { disallowedTools: [...this.deps.disallowedTools] }),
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

  private async *inputs(run: CurrentRun): AsyncGenerator<MainUserMessage> {
    while (!run.closed) {
      if (this.queue.length === 0) {
        await new Promise<void>((resolve) => (this.wake = resolve));
        continue;
      }
      if (!(await this.refreshSandbox(run))) return;
      const next = this.queue.shift();
      if (next === undefined || run.closed) continue;
      this.currentThreadId = next.threadId;
      this.deps.status?.inputSent();
      yield { type: "user", message: { role: "user", content: next.text }, parent_tool_use_id: null };
    }
  }

  /**
   * 投稿を渡す前に、sandbox の設定を組み立て直して差し替える。
   * 番頭のセッションは長く続き、そのあいだに手代の worktree が増えて .env*.local が写されるため（ADR-0021）。
   * 組み立てられなければ、投稿を渡さずにセッションを終える。古い設定のまま新しい .env*.local を見せないため
   */
  private async refreshSandbox(run: CurrentRun): Promise<boolean> {
    if (this.deps.sandbox === undefined || run.messages?.applyFlagSettings === undefined) return true;
    try {
      await run.messages.applyFlagSettings({ sandbox: await this.deps.sandbox() });
      return true;
    } catch (error) {
      run.failure = sandboxFailure(error);
      run.abortController.abort();
      return false;
    }
  }
}

function sandboxFailure(error: unknown): string {
  return `Bash の sandbox の設定を組み立てられませんでした: ${error instanceof Error ? error.message : String(error)}`;
}
