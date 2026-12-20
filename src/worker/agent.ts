import type {
  McpServerConfig,
  SDKUserMessage,
  SDKBackgroundTasksChangedMessage,
  SDKSystemMessage,
  SDKTaskNotificationMessage,
  SDKTaskStartedMessage,
  SDKTaskUpdatedMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { denialMessage, type ApprovalOutcome } from "./approval";
import { workerEnv } from "./env";
import type { BashSandboxSettings } from "./bash-sandbox";
import { workerPermissionSettings, type SessionSettings, type WorkerFileAccessOptions } from "./file-access";
import type { WorkerRun } from "./plan";
import { withPersona, type Persona } from "../persona";
import { ProgressTracker, type WorkerEvent } from "./progress";
import { turnMessage, WORKER_TURN_ENVIRONMENT, type WorkerTurn } from "./turn";
import { ASK_USER_QUESTION, parseQuestions, unansweredMessage, type QuestionOutcome, type QuestionRequest } from "./question";

export type ApprovalRequest = { id: string; toolName: string; input: Record<string, unknown> };

export type RunHooks = {
  /** 手代のスレッドと段。安全網などのログに載せ、どのスレッドのどの段で起きたかを追えるようにする。省けないようにして、ログから落ちないようにする */
  threadId: string;
  stage: WorkerStage;
  /**
   * banto を止めるときの合図（ADR-0032）。来たら query を中断する。
   * 省けないようにする理由: 渡し忘れた run は、道具を実行中に止める合図が届かず、停止を何分も止めるため
   */
  stopSignal: AbortSignal;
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
/** work は手代の作業、review-fix は PR のレビューの段で指摘を直す run（ADR-0026） */
export type WorkerStage = "work" | "review-fix";

type PermissionDecision = { behavior: "allow"; updatedInput?: Record<string, unknown> } | { behavior: "deny"; message: string };

/** Agent SDK の query に渡す設定のうち、banto が使うもの。 */
export type AgentQueryOptions = {
  cwd: string;
  env: Record<string, string>;
  permissionMode: "auto";
  settingSources: ("user" | "project")[];
  settings: SessionSettings & AutoModeSettings;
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

/** 担当に渡すターン。文字列ではなく user のメッセージで渡し、isSynthetic で banto の知らせを分ける（ADR-0031） */
export type AgentQueryPrompt = AsyncIterable<SDKUserMessage>;

export type AgentQuery = (params: { prompt: AgentQueryPrompt; options: AgentQueryOptions }) => AsyncIterable<unknown>;

export type AutoModeSettings = { autoMode: { environment: string[] } };

// "$defaults" を残す理由: 既定の環境の説明（どこまでを信頼できる場所とみなすかなど）を消さずに、ターンの出どころの説明だけを足すため
const WORKER_AUTO_MODE: AutoModeSettings = { autoMode: { environment: ["$defaults", ...WORKER_TURN_ENVIRONMENT] } };

/** 手代の 1 つの run に渡す banto の道具と、そのうち主人に尋ねずに使わせるもの。 */
export type WorkerTools = { mcpServers: Record<string, McpServerConfig>; allowedTools: string[] };

export type AgentRunnerOptions = {
  env: Record<string, string | undefined>;
  query: AgentQuery;
  /** ファイルの道具の届く範囲（ADR-0019） */
  fileAccess: WorkerFileAccessOptions;
  /** run ごとに作る理由: env_keys のように、その run の worktree に範囲を絞る道具があるため */
  tools: (run: WorkerRun) => WorkerTools;
  /** 定義の tools.disallow（主人が許した値）。run ごとに読む理由: 担当の定義の変更は、カードで許されたら次の run から効かせるため（ADR-0037 段 2） */
  disallowedTools?: () => readonly string[];
  /** 担当の役割の文（ADR-0037）。基盤の決まりの文と、リポジトリの agents/developer/ の定義の役割の文から組み立てる */
  instructions: string;
  /**
   * Bash の sandbox を使うとき、その run のための設定を組み立てる（ADR-0021）。
   * run ごとにする理由: 隠す .env*.local を、run を始めるときの worktree と checkout から探すため
   */
  sandbox?: (run: WorkerRun) => Promise<BashSandboxSettings>;
  claudeExecutable?: string;
  /**
   * 担当の人格（ADR-0029）。run ごとに読む理由: チーフが人格ファイルを書き換えたら、次に動き出す担当から効かせるため。
   * 無ければ役割の文だけで動く
   */
  persona?: () => Promise<Persona>;
  /** 安全網が働いたときの記録。プロンプトや報告の本文は渡さない */
  log?: (fields: Record<string, unknown>) => void;
};

const STOPPED_BEFORE_START = "banto を止めているため、担当を動かしませんでした";

// claude.ai のログインで動いているときの apiKeySource の値
const SUBSCRIPTION_KEY_SOURCE = "none";

/**
 * 手代に背景の仕事を作らせない（ADR-0027）。banto は最初の result で run を終えるので、残った背景の仕事の結果は誰にも届かないため。
 * 変数で止まらない Monitor と、あとからセッションを起こす cron・ScheduleWakeup・Workflow は道具ごと外す
 */
export const NO_BACKGROUND_ENV = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" };
export const BACKGROUND_TOOLS = ["Monitor", "CronCreate", "CronDelete", "CronList", "ScheduleWakeup", "Workflow"];

// SDK の型から取る理由: SDK を上げてメッセージの名前が変わったら、安全網が黙って効かなくなる前に typecheck で落とすため
const INIT_SUBTYPE: SDKSystemMessage["subtype"] = "init";
export const BACKGROUND_TASKS_CHANGED: SDKBackgroundTasksChangedMessage["subtype"] = "background_tasks_changed";
const TASK_STARTED: SDKTaskStartedMessage["subtype"] = "task_started";
const TASK_UPDATED: SDKTaskUpdatedMessage["subtype"] = "task_updated";
const TASK_NOTIFICATION: SDKTaskNotificationMessage["subtype"] = "task_notification";

/**
 * 同梱の CLI（2.1.347）が、背景の実行を止めた手代に出す道具（mcp__ を除く）。
 * 知らない道具が増えたら warn を出す。CLI が背景の仕事を作る新しい道具を足したとき、BACKGROUND_TOOLS に足すべきかを確かめられるようにするため。
 * 止めない理由: 増えた道具の多くは背景と関係なく、知らないだけで手代を止めると、SDK を上げるたびに手代が動かなくなるため
 */
export const KNOWN_WORKER_TOOLS = [
  "Task",
  "Agent",
  "Bash",
  "Edit",
  "Write",
  "Read",
  "Glob",
  "Grep",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
  "Skill",
  "ToolSearch",
  "TaskCreate",
  "TaskGet",
  "TaskList",
  "TaskStop",
  "TaskUpdate",
  "TodoWrite",
  "AskUserQuestion",
  "EnterPlanMode",
  "ExitPlanMode",
  "EnterWorktree",
  "ExitWorktree",
  "ListAgents",
  "SendMessage",
  "ReportFindings",
  "LSP",
];

function leftBackgroundTasks(tasks: number): string {
  return (
    `担当が背景の仕事（${tasks} 件）を残したままターンを終えたため、done にせずに止めました。背景の仕事の結果は担当に届きません。` +
    "続けるときは、背景の実行は使えないので、結果の要る仕事はターンの中で終わらせるよう担当に伝えてください"
  );
}

// 読めなくても run を止めない理由: 人格は口調だけの補いで、役割の文があれば担当は決まりどおりに動けるため
async function instructionsWithPersona(instructions: string, persona: (() => Promise<Persona>) | undefined, log: (fields: Record<string, unknown>) => void): Promise<string> {
  if (persona === undefined) return instructions;
  try {
    return withPersona(instructions, await persona());
  } catch (error) {
    log({ event: "persona-unavailable", error: error instanceof Error ? error.message : String(error) });
    return instructions;
  }
}

export function createAgentRunner(options: AgentRunnerOptions) {
  // 後ろに置く理由: banto の環境や主人のシェルの値で打ち消されないようにするため
  const env = { ...workerEnv(options.env), ...NO_BACKGROUND_ENV };
  const log = options.log ?? ((fields: Record<string, unknown>) => console.warn("worker run", fields));
  const settings = { ...workerPermissionSettings({ ...options.fileAccess, bashSandboxed: options.sandbox !== undefined }), ...WORKER_AUTO_MODE };

  return async (run: WorkerRun, turn: WorkerTurn, hooks: RunHooks): Promise<WorkerOutcome> => {
    let sandbox: BashSandboxSettings | undefined;
    try {
      sandbox = await options.sandbox?.(run);
    } catch (error) {
      // sandbox なしで続けない理由: 主人が sandbox を有効にしたのに、黙って Bash の守りを外すことになるため
      return { ok: false, error: `Bash の sandbox の設定を組み立てられませんでした: ${error instanceof Error ? error.message : String(error)}` };
    }
    const instructions = await instructionsWithPersona(options.instructions, options.persona, log);
    // CLI を起こす前に断る理由: 枠を待つあいだに止め始めた run を動かすと、すぐ中断するだけの claude を起こして停止を延ばすため
    if (hooks.stopSignal.aborted) return { ok: false, error: STOPPED_BEFORE_START };
    const abortController = new AbortController();
    const tracker = new ProgressTracker();
    const messages = options.query({
      prompt: workerPrompt(turn),
      options: {
        cwd: run.cwd,
        env,
        // auto を明示する理由は番頭と同じ（ADR-0010）: 分類器が決めきれない操作だけを主人に尋ねる
        permissionMode: "auto",
        // local を読まない理由: worktree には主人の手元の .claude/settings.local.json が無く、読んでも効かないため。
        settingSources: ["user", "project"],
        settings: sandbox === undefined ? settings : { ...settings, sandbox },
        ...options.tools(run),
        disallowedTools: [...BACKGROUND_TOOLS, ...(options.disallowedTools?.() ?? []).filter((name) => !BACKGROUND_TOOLS.includes(name))],
        ...(run.kind === "start" ? { sessionId: run.sessionId } : { resume: run.sessionId }),
        ...(options.claudeExecutable === undefined ? {} : { pathToClaudeCodeExecutable: options.claudeExecutable }),
        // 記録を使い回さない理由: 記録すると、この注意を足す前に始まったスレッドを続けたとき、注意が届かないため
        systemPrompt: { type: "preset", preset: "claude_code", append: instructions, snapshot: false },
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

    // 承認や相談の取り消しだけで切らない理由: 道具を実行中や考え中の担当は承認を待っておらず、取り消しが届かないため（ADR-0032）
    const stop = (): void => abortController.abort();
    hooks.stopSignal.addEventListener("abort", stop, { once: true });
    const where = { threadId: hooks.threadId, stage: hooks.stage, sessionId: run.sessionId };
    // 安全網（ADR-0027）。SDK の、生きている背景の仕事の一覧。届くたびに置き換える
    let liveBackgroundTasks: string[] = [];
    // 2 つ目の信号。背景で始まり、終わりがまだ届いていない仕事。食い違いを warn に出すだけで、run の成否には使わない
    const openBackgroundTasks = new Set<string>();
    try {
      for await (const message of messages) {
        const { type, subtype, apiKeySource, is_error, result, tasks, tools } = message as Record<string, unknown>;
        if (type === "system" && subtype === INIT_SUBTYPE && apiKeySource !== SUBSCRIPTION_KEY_SOURCE) {
          abortController.abort();
          return { ok: false, error: `サブスクリプションのログイン以外で動き始めたため止めました（apiKeySource: ${String(apiKeySource)}）` };
        }
        if (type === "system" && subtype === INIT_SUBTYPE) {
          hooks.onStarted?.();
          const unknown = unknownTools(tools);
          if (unknown.length > 0) log({ event: "unknown-tools", ...where, tools: unknown });
        }
        if (type === "system") trackBackgroundTask(openBackgroundTasks, message as Record<string, unknown>);
        if (type === "system" && subtype === BACKGROUND_TASKS_CHANGED) liveBackgroundTasks = activeTasks(tasks);
        // 結果を待たずに失敗にする理由: CLI がいつまで背景の仕事を待つかは版と条件しだいで、run の長さと並列数の枠をそれに預けないため
        if (type === "result" && liveBackgroundTasks.length > 0) {
          abortController.abort();
          log({ event: "background-tasks-left", ...where, count: liveBackgroundTasks.length, taskTypes: liveBackgroundTasks });
          return { ok: false, error: leftBackgroundTasks(liveBackgroundTasks.length), code: "background-tasks-left" };
        }
        // 失敗にしない理由: 2 つ目の信号は CLI の版で出し方が変わりうるので、正常な run を誤って failed にしないため。
        // 一覧（background_tasks_changed）が届かなくなったことに気づけるよう、warn だけを出す
        if (type === "result" && openBackgroundTasks.size > 0) log({ event: "background-signal-mismatch", ...where, openTasks: openBackgroundTasks.size });
        if (type === "result") {
          return is_error === true ? { ok: false, error: typeof result === "string" ? result : String(subtype) } : { ok: true, result: typeof result === "string" ? result : "" };
        }
        for (const event of tracker.read(message)) hooks.onEvent(event);
      }
      return { ok: false, error: "担当が結果を返さずに終わりました" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      hooks.stopSignal.removeEventListener("abort", stop);
    }
  };
}

/** 担当のセッションに渡す prompt。ターンを 1 件だけ流して終わる（ADR-0031） */
export async function* workerPrompt(turn: WorkerTurn): AgentQueryPrompt {
  yield turnMessage(turn);
}

function unknownTools(tools: unknown): string[] {
  if (!Array.isArray(tools)) return [];
  return tools.filter((tool): tool is string => typeof tool === "string" && !tool.startsWith("mcp__") && !KNOWN_WORKER_TOOLS.includes(tool));
}

function trackBackgroundTask(open: Set<string>, message: Record<string, unknown>): void {
  const { subtype, task_id: taskId, is_backgrounded: backgrounded, patch } = message;
  if (typeof taskId !== "string") return;
  if (subtype === TASK_STARTED && backgrounded === true) open.add(taskId);
  if (subtype === TASK_UPDATED && (patch as { is_backgrounded?: unknown } | undefined)?.is_backgrounded === true) open.add(taskId);
  if (subtype === TASK_NOTIFICATION) open.delete(taskId);
}

// ambient を数えない理由: SDK が「活動ではない」と印を付ける見張りで、手代が結果を待つものではないため
export function activeTasks(tasks: unknown): string[] {
  if (!Array.isArray(tasks)) return [];
  return tasks
    .filter((task) => (task as { ambient?: unknown } | null)?.ambient !== true)
    .map((task) => String((task as { task_type?: unknown } | null)?.task_type ?? "unknown"));
}

