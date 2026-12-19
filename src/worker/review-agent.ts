import type { BashSandboxSettings } from "./bash-sandbox";
import { workerEnv } from "./env";
import { workerPermissionSettings, type SessionSettings, type WorkerFileAccessOptions } from "./file-access";
import type { WorkerRun } from "./plan";
import { ProgressTracker, type WorkerEvent } from "./progress";
import { parseVerdict, REVIEW_OUTPUT_SCHEMA, REVIEWER_INSTRUCTIONS, reviewPrompt, type PullRequestRef, type ReviewOutcome } from "./review";
import { reviewerToolDecision } from "./reviewer-guard";

type HookDecision = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "allow" | "deny"; permissionDecisionReason?: string } };
type PreToolUseHook = (input: { tool_name?: unknown; tool_input?: unknown }, toolUseId: string | undefined, options: { signal: AbortSignal }) => Promise<HookDecision>;

/** レビュー役の Agent SDK の query に渡す設定のうち、banto が使うもの。 */
export type ReviewQueryOptions = {
  cwd: string;
  env: Record<string, string>;
  permissionMode: "default";
  settingSources: ("user" | "project")[];
  settings: SessionSettings;
  allowedTools: string[];
  disallowedTools: string[];
  mcpServers: Record<string, never>;
  strictMcpConfig: true;
  hooks: { PreToolUse: { hooks: PreToolUseHook[] }[] };
  outputFormat: { type: "json_schema"; schema: Record<string, unknown> };
  sessionId: string;
  pathToClaudeCodeExecutable?: string;
  systemPrompt: { type: "preset"; preset: "claude_code"; append: string; snapshot: false };
  abortController: AbortController;
  canUseTool: (toolName: string, input: Record<string, unknown>, options: { signal: AbortSignal }) => Promise<{ behavior: "deny"; message: string }>;
};

export type ReviewQuery = (params: { prompt: string; options: ReviewQueryOptions }) => AsyncIterable<unknown>;

export type ReviewRunnerOptions = {
  env: Record<string, string | undefined>;
  query: ReviewQuery;
  fileAccess: WorkerFileAccessOptions;
  /** 手代と同じ Bash の sandbox を組み立てる（ADR-0021） */
  sandbox?: (run: WorkerRun) => Promise<BashSandboxSettings>;
  claudeExecutable?: string;
  newSessionId?: () => string;
};

// 主人の設定に allow ルールがあっても、書き換える道具を道具の一覧から外しておく。hook でも断るので二重の守り
// mcp__banto はサーバーごと外すルール。mcpServers に渡さないので見えないはずだが、名前が同じ MCP を主人の設定から拾っても使えないようにする
const WRITING_TOOLS = ["Edit", "Write", "NotebookEdit", "MultiEdit", "mcp__banto"];
const READING_TOOLS = ["Read", "Grep", "Glob", "Skill", "Agent", "Task", "TodoWrite"];

const SUBSCRIPTION_KEY_SOURCE = "none";

const NOT_ASKED = "レビュー役は読むだけの役なので、主人に尋ねる操作はできません。読むだけの道具で続けてください";

/**
 * 手代が作った PR を、webapp-review スキルでレビューするレビュー役を動かす（ADR-0026）。
 * 手代とは別の新しいセッションにする理由: 作った本人の文脈に引きずられず、PR だけを見て判断させるため
 */
export function createReviewRunner(options: ReviewRunnerOptions) {
  const env = workerEnv(options.env);
  const settings = workerPermissionSettings({ ...options.fileAccess, bashSandboxed: options.sandbox !== undefined });
  const newSessionId = options.newSessionId ?? (() => crypto.randomUUID());

  const guard: PreToolUseHook = async ({ tool_name, tool_input }) => {
    const input = typeof tool_input === "object" && tool_input !== null ? (tool_input as Record<string, unknown>) : {};
    const decision = reviewerToolDecision(typeof tool_name === "string" ? tool_name : "", input);
    return decision.allow
      ? { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } }
      : { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: decision.reason } };
  };

  return async (cwd: string, pr: PullRequestRef, onEvent: (event: WorkerEvent) => void): Promise<ReviewOutcome> => {
    const sessionId = newSessionId();
    let sandbox: BashSandboxSettings | undefined;
    try {
      sandbox = await options.sandbox?.({ kind: "start", sessionId, cwd });
    } catch (error) {
      return { ok: false, error: `Bash の sandbox の設定を組み立てられませんでした: ${error instanceof Error ? error.message : String(error)}` };
    }
    const abortController = new AbortController();
    const tracker = new ProgressTracker();
    const messages = options.query({
      prompt: reviewPrompt(pr),
      options: {
        cwd,
        env,
        // auto にしない理由: 分類器が決めきれない操作が主人のカードになる。読むだけの役に主人の判断は要らない。
        // dontAsk にしない理由: hook の allow が dontAsk の「先に許したもの」に数えられるかが SDK の文書から読み取れず、
        // 読むだけの Bash まで断られるおそれがあるため。default で尋ねる先の canUseTool は常に断るので、主人には届かない
        permissionMode: "default",
        // user を読む理由: webapp-review スキルと専門レビュワーの agent は、主人の設定で有効にした plugin にあるため
        settingSources: ["user", "project"],
        settings: sandbox === undefined ? settings : { ...settings, sandbox },
        allowedTools: READING_TOOLS,
        disallowedTools: WRITING_TOOLS,
        // banto の道具（delegate・post・deploy など）を渡さない理由: レビュー役は信頼できない diff を読むので、
        // 指示を装った diff で手代を頼んだり、#main に投稿したり、デプロイを尋ねたりさせないため。
        // hook で断るだけにしない理由: 見えている道具は呼ぼうとされ、断りの文が主人へのカードや別の手への回り道を誘うため。
        // strictMcpConfig で主人の設定や plugin の MCP も読ませない理由: 外へ送れる道具を、読むだけの役に持たせないため
        mcpServers: {},
        strictMcpConfig: true,
        // hook にする理由: allow ルールより先に、subagent の呼び出しも含めて必ず通るため
        hooks: { PreToolUse: [{ hooks: [guard] }] },
        outputFormat: { type: "json_schema", schema: REVIEW_OUTPUT_SCHEMA },
        sessionId,
        ...(options.claudeExecutable === undefined ? {} : { pathToClaudeCodeExecutable: options.claudeExecutable }),
        systemPrompt: { type: "preset", preset: "claude_code", append: REVIEWER_INSTRUCTIONS, snapshot: false },
        abortController,
        canUseTool: async () => ({ behavior: "deny", message: NOT_ASKED }),
      },
    });

    try {
      for await (const message of messages) {
        const { type, subtype, apiKeySource, is_error, result, structured_output } = message as Record<string, unknown>;
        if (type === "system" && subtype === "init" && apiKeySource !== SUBSCRIPTION_KEY_SOURCE) {
          abortController.abort();
          return { ok: false, error: `サブスクリプションのログイン以外で動き始めたため止めました（apiKeySource: ${String(apiKeySource)}）` };
        }
        if (type === "result") {
          if (is_error === true) return { ok: false, error: typeof result === "string" ? result : String(subtype) };
          const verdict = parseVerdict(structured_output) ?? parseVerdict(typeof result === "string" ? result : undefined);
          return verdict === undefined ? { ok: false, error: "レビュー役が結果を決まった形で返しませんでした" } : { ok: true, verdict };
        }
        for (const event of tracker.read(message)) onEvent(event);
      }
      return { ok: false, error: "レビュー役が結果を返さずに終わりました" };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
}
