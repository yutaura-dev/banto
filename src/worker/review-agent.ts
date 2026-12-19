import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerEnv } from "./env";
import { workerPermissionSettings, type SessionSettings, type WorkerFileAccessOptions } from "./file-access";
import { ProgressTracker, type WorkerEvent } from "./progress";
import type { ReviewMaterials } from "./pull-request";
import {
  errorLine,
  parseVerdict,
  REVIEW_OUTPUT_SCHEMA,
  REVIEWER_INSTRUCTIONS,
  reviewAlerts,
  reviewPrompt,
  type PullRequestRef,
  type ReviewMaterialPaths,
  type ReviewOutcome,
} from "./review";
import { isWebappReviewSkill, reviewerToolDecision } from "./reviewer-guard";

type DenyDecision = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };
type PreToolUseHook = (input: { tool_name?: unknown; tool_input?: unknown }, toolUseId: string | undefined, options: { signal: AbortSignal }) => Promise<DenyDecision | { hookSpecificOutput?: undefined }>;

/** レビュー役の Agent SDK の query に渡す設定のうち、banto が使うもの。 */
export type ReviewQueryOptions = {
  cwd: string;
  env: Record<string, string>;
  permissionMode: "default";
  settingSources: "user"[];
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
  /** レビュー役に読ませる差分と PR の情報を、banto の側で取る */
  materials: (cwd: string, pr: PullRequestRef) => Promise<ReviewMaterials>;
  /** 取ったものを置く一時ディレクトリを作る場所。既定は OS の一時ディレクトリ */
  materialsRoot?: string;
  timeoutMs?: number;
  claudeExecutable?: string;
  newSessionId?: () => string;
};

/** レビュー役の 1 回の期限。超えたら止めて失敗にする。webapp-review が専門レビュワーを並べて動かしても足りる長さ */
export const REVIEW_TIMEOUT_MS = 30 * 60 * 1000;

// 書き換える道具と Bash を、道具の一覧から外しておく。hook でも断るので二重の守り。
// mcp__banto はサーバーごと外すルール。mcpServers に渡さないので見えないはずだが、名前が同じ MCP を主人の設定から拾っても使えないようにする
const UNAVAILABLE_TOOLS = ["Bash", "Edit", "Write", "NotebookEdit", "MultiEdit", "WebFetch", "WebSearch", "mcp__banto"];
const READING_TOOLS = ["Read", "Grep", "Glob", "Skill", "Agent", "Task"];

const SUBSCRIPTION_KEY_SOURCE = "none";

const NOT_ASKED = "レビュー役は読むだけの役なので、主人に尋ねる操作はできません。読むだけの道具で続けてください";

const TIMED_OUT = Symbol("timed-out");

/**
 * 手代が作った PR を、webapp-review スキルでレビューするレビュー役を動かす（ADR-0026）。
 * 手代とは別の新しいセッションにする理由: 作った本人の文脈に引きずられず、PR だけを見て判断させるため
 */
export function createReviewRunner(options: ReviewRunnerOptions) {
  const env = workerEnv(options.env);
  const newSessionId = options.newSessionId ?? (() => crypto.randomUUID());
  const timeoutMs = options.timeoutMs ?? REVIEW_TIMEOUT_MS;

  return async (cwd: string, pr: PullRequestRef, onEvent: (event: WorkerEvent) => void): Promise<ReviewOutcome> => {
    let materials: ReviewMaterials;
    try {
      materials = await options.materials(cwd, pr);
    } catch (error) {
      // レビュー役を起こさない理由: 差分を読めないまま「問題なし」と返されるのを防ぐため
      return { ok: false, error: `PR の差分を取れませんでした: ${errorLine(errorMessage(error))}` };
    }
    const dir = await mkdtemp(join(options.materialsRoot ?? tmpdir(), "banto-review-"));
    try {
      const paths = await placeMaterials(dir, materials);
      const deniedTools: string[] = [];
      let skillUsed = false;
      // 断るときだけ決定を返す理由: allow を返すと、設定の deny ルールや読む範囲の制限より先に通してしまうため
      const guard: PreToolUseHook = async ({ tool_name, tool_input }) => {
        const toolName = typeof tool_name === "string" ? tool_name : "";
        const input = typeof tool_input === "object" && tool_input !== null ? (tool_input as Record<string, unknown>) : {};
        const decision = reviewerToolDecision(toolName, input);
        if (decision.allow) {
          if (isWebappReviewSkill(toolName, input)) skillUsed = true;
          return {};
        }
        if (!deniedTools.includes(toolName)) deniedTools.push(toolName);
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: decision.reason } };
      };
      const result = await runReviewer(cwd, reviewPrompt(pr, paths), dir, guard, onEvent);
      if (!result.ok) return { ...result, deniedTools };
      // webapp-review を通さずに返した結果を使わない理由: 専門レビュワーの観点を通さない見立てを、webapp-review の結果として番頭に渡さないため
      if (!skillUsed) return { ok: false, error: "レビュー役が webapp-review スキルを呼ばずに終わりました", deniedTools };
      return { ok: true, verdict: result.verdict, files: materials.files, alerts: reviewAlerts(materials), deniedTools };
    } finally {
      // 読むだけにしたディレクトリは、書けるように戻してから消す
      await chmod(dir, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch((error: unknown) => console.warn("removing review materials failed", { dir, error }));
    }
  };

  async function runReviewer(
    cwd: string,
    prompt: string,
    materialsDir: string,
    guard: PreToolUseHook,
    onEvent: (event: WorkerEvent) => void,
  ): Promise<{ ok: true; verdict: NonNullable<ReturnType<typeof parseVerdict>> } | { ok: false; error: string }> {
    const sessionId = newSessionId();
    const abortController = new AbortController();
    const tracker = new ProgressTracker();
    const messages = options.query({
      prompt,
      options: {
        cwd,
        env,
        // auto にしない理由: 分類器が決めきれない操作が主人のカードになる。読むだけの役に主人の判断は要らない。
        // default で尋ねる先の canUseTool は常に断るので、主人には届かない
        permissionMode: "default",
        // project を読まない理由: PR のブランチに入った .claude の設定（hooks・skills・agents）や CLAUDE.md が、
        // レビュー役の中で読まれて動くのを防ぐため。user を読むのは、webapp-review と専門レビュワーが主人の plugin にあるため
        settingSources: ["user"],
        settings: reviewerSettings(options.fileAccess, materialsDir),
        allowedTools: READING_TOOLS,
        disallowedTools: UNAVAILABLE_TOOLS,
        // banto の道具（delegate・post・deploy など）を渡さない理由: 指示を装った diff で手代を頼んだり、#main に投稿したり、
        // デプロイを尋ねたりさせないため。strictMcpConfig で主人の設定や plugin の MCP も読ませない
        mcpServers: {},
        strictMcpConfig: true,
        // hook にする理由: subagent の呼び出しも含めて必ず通るため
        hooks: { PreToolUse: [{ hooks: [guard] }] },
        outputFormat: { type: "json_schema", schema: REVIEW_OUTPUT_SCHEMA },
        sessionId,
        ...(options.claudeExecutable === undefined ? {} : { pathToClaudeCodeExecutable: options.claudeExecutable }),
        systemPrompt: { type: "preset", preset: "claude_code", append: REVIEWER_INSTRUCTIONS, snapshot: false },
        abortController,
        canUseTool: async () => ({ behavior: "deny", message: NOT_ASKED }),
      },
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
      timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
    });
    const iterator = messages[Symbol.asyncIterator]();
    try {
      for (;;) {
        // 期限と競わせる理由: abort しても次のメッセージを待ち続ける実装があり、そのときもレビューの段を先へ進めるため
        const next = await Promise.race([iterator.next(), timedOut]);
        if (next === TIMED_OUT) {
          abortController.abort();
          void iterator.return?.()?.catch(() => {});
          return { ok: false, error: `期限（${Math.round(timeoutMs / 60_000)} 分）までにレビューが終わらなかったので止めました` };
        }
        if (next.done === true) return { ok: false, error: "レビュー役が結果を返さずに終わりました" };
        const message = next.value;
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
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** レビュー役の読む範囲。手代と同じ範囲に、banto が取ったものを置いたディレクトリを足す */
function reviewerSettings(fileAccess: WorkerFileAccessOptions, materialsDir: string): SessionSettings {
  const settings = workerPermissionSettings({ ...fileAccess, bashSandboxed: false });
  const { permissions } = settings;
  return {
    ...settings,
    permissions: {
      ...permissions,
      allow: [...(permissions.allow ?? []), `Read(/${materialsDir}/**)`],
      blockReadsExemptPaths: [...(permissions.blockReadsExemptPaths ?? []), materialsDir],
    },
  };
}

/** 取ったものを読むだけのファイルとして置く。レビュー役にも専門レビュワーにも、パスで渡せるようにするため */
async function placeMaterials(dir: string, materials: ReviewMaterials): Promise<ReviewMaterialPaths> {
  const paths: ReviewMaterialPaths = {
    diff: join(dir, "diff.patch"),
    details: join(dir, "pr.json"),
    ...(materials.projectInstructions === undefined ? {} : { projectInstructions: join(dir, "CLAUDE.md") }),
  };
  await writeFile(paths.diff, materials.diff, { mode: 0o400 });
  await writeFile(paths.details, materials.details, { mode: 0o400 });
  if (paths.projectInstructions !== undefined && materials.projectInstructions !== undefined) {
    await writeFile(paths.projectInstructions, materials.projectInstructions, { mode: 0o400 });
  }
  await chmod(dir, 0o500);
  return paths;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
