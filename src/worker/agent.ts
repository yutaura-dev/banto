import type { ApprovalOutcome } from "./approval";
import { workerEnv } from "./env";
import type { WorkerRun } from "./plan";
import { ProgressTracker, type WorkerEvent } from "./progress";

export type ApprovalRequest = { id: string; toolName: string; input: Record<string, unknown> };

export type RunHooks = {
  onEvent: (event: WorkerEvent) => void;
  askApproval: (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalOutcome>;
};

export type WorkerOutcome = { ok: true; result: string } | { ok: false; error: string };

type PermissionDecision = { behavior: "allow" } | { behavior: "deny"; message: string };

/** Agent SDK の query に渡す設定のうち、banto が使うもの。 */
export type AgentQueryOptions = {
  cwd: string;
  env: Record<string, string>;
  permissionMode: "default";
  settingSources: ("user" | "project")[];
  sessionId?: string;
  resume?: string;
  pathToClaudeCodeExecutable?: string;
  abortController: AbortController;
  canUseTool: (toolName: string, input: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<PermissionDecision>;
};

export type AgentQuery = (params: { prompt: string; options: AgentQueryOptions }) => AsyncIterable<unknown>;

export type AgentRunnerOptions = {
  env: Record<string, string | undefined>;
  query: AgentQuery;
  claudeExecutable?: string;
};

// claude.ai のログインで動いているときの apiKeySource の値
const SUBSCRIPTION_KEY_SOURCE = "none";

export function createAgentRunner(options: AgentRunnerOptions) {
  const env = workerEnv(options.env);

  return async (run: WorkerRun, prompt: string, hooks: RunHooks): Promise<WorkerOutcome> => {
    const abortController = new AbortController();
    const tracker = new ProgressTracker();
    const messages = options.query({
      prompt,
      options: {
        cwd: run.cwd,
        env,
        // default を明示する理由: 省くと auto になりえ、主人に尋ねずに分類器が承認してしまうため。
        permissionMode: "default",
        // local を読まない理由: worktree には主人の手元の .claude/settings.local.json が無く、読んでも効かないため。
        settingSources: ["user", "project"],
        ...(run.kind === "start" ? { sessionId: run.sessionId } : { resume: run.sessionId }),
        ...(options.claudeExecutable === undefined ? {} : { pathToClaudeCodeExecutable: options.claudeExecutable }),
        abortController,
        canUseTool: async (toolName, input, { signal }) => {
          const outcome = await hooks.askApproval({ id: crypto.randomUUID(), toolName, input }, signal);
          return outcome.kind === "allow" ? { behavior: "allow" } : { behavior: "deny", message: denialMessage(outcome) };
        },
      },
    });

    try {
      for await (const message of messages) {
        const { type, subtype, apiKeySource, is_error, result } = message as Record<string, unknown>;
        if (type === "system" && subtype === "init" && apiKeySource !== SUBSCRIPTION_KEY_SOURCE) {
          abortController.abort();
          return { ok: false, error: `サブスクリプションのログイン以外で動き始めたため止めました（apiKeySource: ${String(apiKeySource)}）` };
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

function denialMessage(outcome: Exclude<ApprovalOutcome, { kind: "allow" }>): string {
  return outcome.kind === "deny" ? "主人が拒否しました" : "主人の承認が得られないまま期限が切れました";
}
