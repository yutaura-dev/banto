import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { denialMessage, type ApprovalOutcome } from "./approval";
import { workerEnv } from "./env";
import type { BashSandboxSettings } from "./bash-sandbox";
import { workerPermissionSettings, type SessionSettings, type WorkerFileAccessOptions } from "./file-access";
import type { WorkerRun } from "./plan";
import { WORKER_INSTRUCTIONS } from "./instructions";
import { ProgressTracker, type WorkerEvent } from "./progress";
import { ASK_USER_QUESTION, parseQuestions, unansweredMessage, type QuestionOutcome, type QuestionRequest } from "./question";

export type ApprovalRequest = { id: string; toolName: string; input: Record<string, unknown> };

export type RunHooks = {
  onEvent: (event: WorkerEvent) => void;
  askApproval: (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalOutcome>;
  /** 相談を答える側に回す。回す先が無ければ undefined を返し、承認として尋ねる。 */
  askQuestion: (request: QuestionRequest, signal: AbortSignal) => Promise<QuestionOutcome | undefined>;
  /** 手代のセッションが prompt を受け取って動き始めた（SDK の system/init が届いた）ときに 1 回呼ぶ */
  onStarted?: () => void;
};

/** code は、失敗のうち router が扱いを変えるもの。background-tasks-left は ADR-0027 の安全網で止めたこと */
export type WorkerOutcome = { ok: true; result: string } | { ok: false; error: string; code?: WorkerFailureCode };
export type WorkerFailureCode = "background-tasks-left";

type PermissionDecision = { behavior: "allow"; updatedInput?: Record<string, unknown> } | { behavior: "deny"; message: string };

/** Agent SDK の query に渡す設定のうち、banto が使うもの。 */
export type AgentQueryOptions = {
  cwd: string;
  env: Record<string, string>;
  permissionMode: "auto";
  settingSources: ("user" | "project")[];
  settings: SessionSettings;
  mcpServers: Record<string, McpServerConfig>;
  allowedTools: string[];
  disallowedTools: string[];
  sessionId?: string;
  resume?: string;
  pathToClaudeCodeExecutable?: string;
  systemPrompt: { type: "preset"; preset: "claude_code"; append: string; snapshot: false };
  abortController: AbortController;
  canUseTool: (toolName: string, input: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<PermissionDecision>;
};

export type AgentQuery = (params: { prompt: string; options: AgentQueryOptions }) => AsyncIterable<unknown>;

/** 手代の 1 つの run に渡す banto の道具と、そのうち主人に尋ねずに使わせるもの。 */
export type WorkerTools = { mcpServers: Record<string, McpServerConfig>; allowedTools: string[] };

export type AgentRunnerOptions = {
  env: Record<string, string | undefined>;
  query: AgentQuery;
  /** ファイルの道具の届く範囲（ADR-0019） */
  fileAccess: WorkerFileAccessOptions;
  /** run ごとに作る理由: env_keys のように、その run の worktree に範囲を絞る道具があるため */
  tools: (run: WorkerRun) => WorkerTools;
  /**
   * Bash の sandbox を使うとき、その run のための設定を組み立てる（ADR-0021）。
   * run ごとにする理由: 隠す .env*.local を、run を始めるときの worktree と checkout から探すため
   */
  sandbox?: (run: WorkerRun) => Promise<BashSandboxSettings>;
  claudeExecutable?: string;
  /** 安全網が働いたときの記録。プロンプトや報告の本文は渡さない */
  log?: (fields: Record<string, unknown>) => void;
};

// claude.ai のログインで動いているときの apiKeySource の値
const SUBSCRIPTION_KEY_SOURCE = "none";

/**
 * 手代に背景の仕事を作らせない（ADR-0027）。banto は最初の result で run を終えるので、残った背景の仕事の結果は誰にも届かないため。
 * 変数で止まらない Monitor と、あとからセッションを起こす cron・ScheduleWakeup・Workflow は道具ごと外す
 */
const NO_BACKGROUND_ENV = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" };
export const BACKGROUND_TOOLS = ["Monitor", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "Workflow"];

function leftBackgroundTasks(tasks: number): string {
  return (
    `手代が背景の仕事（${tasks} 件）を残したままターンを終えたため、done にせずに止めました。背景の仕事の結果は手代に届きません。` +
    "続けるときは、背景の実行は使えないので、結果の要る仕事はターンの中で終わらせるよう手代に伝えてください"
  );
}

export function createAgentRunner(options: AgentRunnerOptions) {
  // 後ろに置く理由: banto の環境や主人のシェルの値で打ち消されないようにするため
  const env = { ...workerEnv(options.env), ...NO_BACKGROUND_ENV };
  const log = options.log ?? ((fields: Record<string, unknown>) => console.warn("worker run", fields));
  const settings = workerPermissionSettings({ ...options.fileAccess, bashSandboxed: options.sandbox !== undefined });

  return async (run: WorkerRun, prompt: string, hooks: RunHooks): Promise<WorkerOutcome> => {
    let sandbox: BashSandboxSettings | undefined;
    try {
      sandbox = await options.sandbox?.(run);
    } catch (error) {
      // sandbox なしで続けない理由: 主人が sandbox を有効にしたのに、黙って Bash の守りを外すことになるため
      return { ok: false, error: `Bash の sandbox の設定を組み立てられませんでした: ${error instanceof Error ? error.message : String(error)}` };
    }
    const abortController = new AbortController();
    const tracker = new ProgressTracker();
    const messages = options.query({
      prompt,
      options: {
        cwd: run.cwd,
        env,
        // auto を明示する理由は番頭と同じ（ADR-0010）: 分類器が決めきれない操作だけを主人に尋ねる
        permissionMode: "auto",
        // local を読まない理由: worktree には主人の手元の .claude/settings.local.json が無く、読んでも効かないため。
        settingSources: ["user", "project"],
        settings: sandbox === undefined ? settings : { ...settings, sandbox },
        ...options.tools(run),
        disallowedTools: BACKGROUND_TOOLS,
        ...(run.kind === "start" ? { sessionId: run.sessionId } : { resume: run.sessionId }),
        ...(options.claudeExecutable === undefined ? {} : { pathToClaudeCodeExecutable: options.claudeExecutable }),
        // 記録を使い回さない理由: 記録すると、この注意を足す前に始まったスレッドを続けたとき、注意が届かないため
        systemPrompt: { type: "preset", preset: "claude_code", append: WORKER_INSTRUCTIONS, snapshot: false },
        abortController,
        canUseTool: async (toolName, input, { signal }) => {
          const questions = toolName === ASK_USER_QUESTION ? parseQuestions(input) : undefined;
          if (questions !== undefined) {
            const answer = await hooks.askQuestion({ id: crypto.randomUUID(), questions }, signal);
            if (answer?.kind === "answered") return { behavior: "allow", updatedInput: { ...input, answers: answer.answers } };
            if (answer !== undefined) return { behavior: "deny", message: unansweredMessage(answer) };
          }
          const outcome = await hooks.askApproval({ id: crypto.randomUUID(), toolName, input }, signal);
          return outcome.kind === "allow" ? { behavior: "allow" } : { behavior: "deny", message: denialMessage(outcome) };
        },
      },
    });

    // 安全網（ADR-0027）。SDK の、生きている背景の仕事の一覧。届くたびに置き換える
    let liveBackgroundTasks: string[] = [];
    try {
      for await (const message of messages) {
        const { type, subtype, apiKeySource, is_error, result, tasks } = message as Record<string, unknown>;
        if (type === "system" && subtype === "init" && apiKeySource !== SUBSCRIPTION_KEY_SOURCE) {
          abortController.abort();
          return { ok: false, error: `サブスクリプションのログイン以外で動き始めたため止めました（apiKeySource: ${String(apiKeySource)}）` };
        }
        if (type === "system" && subtype === "init") hooks.onStarted?.();
        if (type === "system" && subtype === "background_tasks_changed") liveBackgroundTasks = activeTasks(tasks);
        // 結果を待たずに失敗にする理由: CLI がいつまで背景の仕事を待つかは版と条件しだいで、run の長さと並列数の枠をそれに預けないため
        if (type === "result" && liveBackgroundTasks.length > 0) {
          abortController.abort();
          log({ event: "background-tasks-left", sessionId: run.sessionId, count: liveBackgroundTasks.length, taskTypes: liveBackgroundTasks });
          return { ok: false, error: leftBackgroundTasks(liveBackgroundTasks.length), code: "background-tasks-left" };
        }
        if (type === "result") {
          return is_error === true ? { ok: false, error: typeof result === "string" ? result : String(subtype) } : { ok: true, result: typeof result === "string" ? result : "" };
        }
        for (const event of tracker.read(message)) hooks.onEvent(event);
      }
      return { ok: false, error: "手代が結果を返さずに終わりました" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
}

// ambient を数えない理由: SDK が「活動ではない」と印を付ける見張りで、手代が結果を待つものではないため
function activeTasks(tasks: unknown): string[] {
  if (!Array.isArray(tasks)) return [];
  return tasks
    .filter((task) => (task as { ambient?: unknown } | null)?.ambient !== true)
    .map((task) => String((task as { task_type?: unknown } | null)?.task_type ?? "unknown"));
}

