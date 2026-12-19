import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { workerEnv } from "./env";
import { errorMessage } from "./error-message";
import { SECRET_ENV_FILE_DENY_RULES, type SessionSettings } from "./file-access";
import { ProgressTracker, type WorkerEvent } from "./progress";
import type { ReviewMaterials } from "./pull-request";
import {
  confineLocations,
  errorLine,
  parseVerdict,
  REVIEW_OUTPUT_SCHEMA,
  REVIEWER_INSTRUCTIONS,
  reviewAlerts,
  reviewPrompt,
  type PullRequestRef,
  type ReviewFailureReason,
  type ReviewMaterialPaths,
  type ReviewOutcome,
  type ReviewVerdict,
} from "./review";
import { MATERIALS_DIR, PLUGIN_DIR, type ReviewWorkspace } from "./review-workspace";
import type { ReviewerPlugin } from "./reviewer-plugin";
import { isWebappReviewSkill, REVIEWER_PLUGIN_NAME, reviewerToolDecision, SPECIALIST_REVIEWERS } from "./reviewer-guard";

type DenyDecision = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };
type PreToolUseHook = (input: { tool_name?: unknown; tool_input?: unknown }, toolUseId: string | undefined, options: { signal: AbortSignal }) => Promise<DenyDecision | { hookSpecificOutput?: undefined }>;

/** レビュー役の Agent SDK の query に渡す設定のうち、banto が使うもの。 */
export type ReviewQueryOptions = {
  cwd: string;
  env: Record<string, string>;
  permissionMode: "default";
  settingSources: [];
  settings: SessionSettings;
  plugins: { type: "local"; path: string; skipMcpDiscovery: true }[];
  skills: string[];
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
  /**
   * レビュー 1 回分の置き場所（使い捨ての checkout を含む）を作り、消す。
   * PR を渡す理由: checkout を切り出す元（banto 専用の bare clone）に、GitHub から PR の head を取ってから切り出すため。
   * create の signal は banto を止めるときの合図。来たら、mirror の取得を待たずに投げる
   */
  workspaces: { create(pr: PullRequestRef, signal?: AbortSignal): Promise<ReviewWorkspace>; remove(dir: string): Promise<void> };
  /** レビュー役に読ませる差分と PR の情報を、banto の側で取る。source は使い捨ての checkout を切り出した元（banto 専用の bare clone） */
  materials: (source: string, pr: PullRequestRef, signal?: AbortSignal) => Promise<ReviewMaterials>;
  /**
   * レビュー役に渡す webapp-review と専門レビュワー。claude-marketplace の main の先頭から、レビューのたびに取る（ADR-0030）。
   * 取れなければ投げる。signal は banto を止めるときの合図
   */
  reviewerPlugin: (signal?: AbortSignal) => Promise<ReviewerPlugin>;
  timeoutMs?: number;
  claudeExecutable?: string;
  newSessionId?: () => string;
};

/** 写せなければレビューを失敗にする専門レビュワー */
export const REQUIRED_SPECIALISTS: readonly string[] = ["security-reviewer", "sre-reviewer"];

// 設定・plugin・接続先を、banto が渡したものの外から読み込ませる Claude Code の変数。手代の env から、さらに外す。
// 名指しで外す理由: レビュー役は settingSources を空にし、plugin を写しだけにして、読むものを絞っている。
// これらの変数は、その外から設定や plugin を足したり、API の行き先を変えたりできるため
const REVIEWER_HIDDEN_ENV_KEYS = new Set([
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_PLUGIN_DIRS",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD",
  "CLAUDE_ENV_FILE",
  "CLAUDE_CODE_SHELL_PREFIX",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
]);
const REVIEWER_HIDDEN_ENV_PREFIXES = ["CLAUDE_CODE_EXPERIMENTAL_"];

export function reviewerEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(workerEnv(env)).filter(([key]) => !REVIEWER_HIDDEN_ENV_KEYS.has(key) && !REVIEWER_HIDDEN_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))),
  );
}

/** レビュー役の 1 回の期限。超えたら止めて失敗にする。webapp-review が専門レビュワーを並べて動かしても足りる長さ */
export const REVIEW_TIMEOUT_MS = 30 * 60 * 1000;

const WEBAPP_REVIEW_SKILL = `${REVIEWER_PLUGIN_NAME}:webapp-review`;

// 書き換える道具と Bash を、道具の一覧から外しておく。hook でも断るので二重の守り。
// mcp__banto はサーバーごと外すルール。mcpServers に渡さないので見えないはずだが、名前が同じ MCP をどこかから拾っても使えないようにする
const UNAVAILABLE_TOOLS = ["Bash", "Edit", "Write", "NotebookEdit", "MultiEdit", "WebFetch", "WebSearch", "mcp__banto"];
const READING_TOOLS = ["Read", "Grep", "Glob", "Agent", "Task"];

const SUBSCRIPTION_KEY_SOURCE = "none";

const NOT_ASKED = "レビュー役は読むだけの役なので、主人に尋ねる操作はできません。読むだけの道具で続けてください";

const TIMED_OUT = Symbol("timed-out");
const ABORTED = Symbol("aborted");

type Failure = { ok: false; reason: ReviewFailureReason; error: string };
type RunResult = { ok: true; verdict: ReviewVerdict } | Failure;

/**
 * 手代が作った PR を、webapp-review スキルでレビューするレビュー役を動かす（ADR-0026）。
 * 手代とは別の新しいセッションにする理由: 作った本人の文脈に引きずられず、PR だけを見て判断させるため。
 * signal は banto を止めるときの合図。来たらレビュー役を止めて aborted で返す
 */
export function createReviewRunner(options: ReviewRunnerOptions) {
  const env = reviewerEnv(options.env);
  const newSessionId = options.newSessionId ?? (() => crypto.randomUUID());
  const timeoutMs = options.timeoutMs ?? REVIEW_TIMEOUT_MS;

  return async (pr: PullRequestRef, onEvent: (event: WorkerEvent) => void, signal?: AbortSignal): Promise<ReviewOutcome> => {
    let workspace: ReviewWorkspace;
    try {
      workspace = await options.workspaces.create(pr, signal);
    } catch (error) {
      if (signal?.aborted) return { ok: false, reason: "aborted", error: "checkout を作るあいだに banto が止まりました" };
      return { ok: false, reason: "checkout-failed", error: `PR の head を切り出せませんでした: ${errorLine(errorMessage(error))}` };
    }
    try {
      let materials: ReviewMaterials;
      try {
        materials = await options.materials(workspace.source, pr, signal);
      } catch (error) {
        if (signal?.aborted) return { ok: false, reason: "aborted", error: "差分を取るあいだに banto が止まりました" };
        // レビュー役を起こさない理由: 差分を読めないまま「問題なし」と返されるのを防ぐため
        return { ok: false, reason: "materials-failed", error: `PR の差分を取れませんでした: ${errorLine(errorMessage(error))}` };
      }
      // 差分を取れた時点で決める理由: この先でレビューが失敗しても、機微なパスと差分の大きさは番頭に渡すため
      const known = { files: materials.files, alerts: reviewAlerts(materials) };
      let plugin: ReviewerPlugin;
      try {
        plugin = await options.reviewerPlugin(signal);
      } catch (error) {
        if (signal?.aborted) return { ok: false, reason: "aborted", error: "webapp-review を取るあいだに banto が止まりました", ...known };
        // 前に取った版や主人の入れた版で続けない理由: main より古い手順でレビューした結果を、main の手順で通ったものとして番頭に渡さないため
        return { ok: false, reason: "plugin-fetch-failed", error: `main の webapp-review を取ってこられませんでした: ${errorLine(errorMessage(error))}`, ...known };
      }
      const used = { ...known, pluginCommit: plugin.commit };
      const pluginDir = join(workspace.dir, PLUGIN_DIR);
      let missing: string[];
      try {
        missing = await buildReviewerPlugin(plugin, pluginDir);
      } catch (error) {
        return { ok: false, reason: "plugin-missing", error: `webapp-review を用意できませんでした: ${errorLine(errorMessage(error))}`, ...used };
      }
      const missingRequired = REQUIRED_SPECIALISTS.filter((name) => missing.includes(name));
      // 必須の観点が欠けたら失敗にする理由: banto の変更の多くは信頼の境界と運用に関わり、その観点を通さない結果を、通ったものとして番頭に渡さないため
      if (missingRequired.length > 0) {
        return { ok: false, reason: "plugin-missing", error: `専門レビュワー（${missingRequired.join("・")}）が main（${plugin.commit}）に見つかりませんでした`, ...used };
      }
      if (missing.length > 0) console.warn("specialist reviewers missing from plugin", { missing });
      const paths = await placeMaterials(join(workspace.dir, MATERIALS_DIR), materials);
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
      const result = await runReviewer(workspace, pluginDir, reviewPrompt(pr, paths), guard, onEvent, signal);
      if (!result.ok) return { ...result, ...used, deniedTools };
      // webapp-review を通さずに返した結果を使わない理由: 専門レビュワーの観点を通さない見立てを、webapp-review の結果として番頭に渡さないため
      if (!skillUsed) return { ok: false, reason: "skill-not-used", error: "レビュー役が webapp-review スキルを呼ばずに終わりました", ...used, deniedTools };
      return { ok: true, verdict: confineLocations(result.verdict, materials.files), ...used, deniedTools };
    } finally {
      await options.workspaces.remove(workspace.dir).catch((error: unknown) => console.warn("removing review workspace failed", { dir: workspace.dir, error }));
    }
  };

  async function runReviewer(
    workspace: ReviewWorkspace,
    pluginDir: string,
    prompt: string,
    guard: PreToolUseHook,
    onEvent: (event: WorkerEvent) => void,
    signal: AbortSignal | undefined,
  ): Promise<RunResult> {
    const sessionId = newSessionId();
    const abortController = new AbortController();
    const tracker = new ProgressTracker();
    const messages = options.query({
      prompt,
      options: {
        cwd: workspace.checkout,
        env,
        // auto にしない理由: 分類器が決めきれない操作が主人のカードになる。読むだけの役に主人の判断は要らない。
        // default で尋ねる先の canUseTool は常に断るので、主人には届かない
        permissionMode: "default",
        // ファイルの設定を一つも読まない理由: user を読むと、主人の hook（PermissionRequest・Stop・SessionStart など）と、
        // 入れてあるすべての plugin（その hook・MCP・skill）がレビュー役の中で動く。project を読むと、PR のブランチの
        // .claude の設定や CLAUDE.md が動く。要る webapp-review と専門レビュワーは plugins で明示して渡す
        settingSources: [],
        settings: reviewerSettings(workspace.dir),
        // 主人の plugin を渡さない理由: その hook がレビュー役の中で動くため。checkout の plugins/ を渡さない理由:
        // レビューされる側が自分のレビューの手順を決められるため（ADR-0030）
        plugins: [{ type: "local", path: pluginDir, skipMcpDiscovery: true }],
        skills: [WEBAPP_REVIEW_SKILL],
        allowedTools: READING_TOOLS,
        disallowedTools: UNAVAILABLE_TOOLS,
        // banto の道具（delegate・post・deploy など）を渡さない理由: 指示を装った diff で手代を頼んだり、#main に投稿したり、
        // デプロイを尋ねたりさせないため。strictMcpConfig でほかの MCP も読ませない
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
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<typeof ABORTED>((resolve) => {
      onAbort = () => resolve(ABORTED);
      if (signal?.aborted === true) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
    const iterator = messages[Symbol.asyncIterator]();
    const stop = () => {
      abortController.abort();
      void iterator.return?.()?.catch(() => {});
    };
    try {
      for (;;) {
        // 期限と止める合図と競わせる理由: abort しても次のメッセージを待ち続ける実装があり、そのときもレビューの段を先へ進めるため
        const next = await Promise.race([iterator.next(), timedOut, aborted]);
        if (next === TIMED_OUT) {
          stop();
          return { ok: false, reason: "timeout", error: `期限（${Math.round(timeoutMs / 60_000)} 分）までにレビューが終わらなかったので止めました` };
        }
        if (next === ABORTED) {
          stop();
          return { ok: false, reason: "aborted", error: "banto を止めるため、レビューを途中で止めました" };
        }
        if (next.done === true) return { ok: false, reason: "not-structured", error: "レビュー役が結果を返さずに終わりました" };
        const message = next.value;
        const { type, subtype, apiKeySource, is_error, result, structured_output } = message as Record<string, unknown>;
        if (type === "system" && subtype === "init" && apiKeySource !== SUBSCRIPTION_KEY_SOURCE) {
          abortController.abort();
          return { ok: false, reason: "api-key", error: `サブスクリプションのログイン以外で動き始めたため止めました（apiKeySource: ${String(apiKeySource)}）` };
        }
        if (type === "result") {
          if (is_error === true) return { ok: false, reason: "reviewer-error", error: typeof result === "string" ? result : String(subtype) };
          const verdict = parseVerdict(structured_output) ?? parseVerdict(typeof result === "string" ? result : undefined);
          return verdict === undefined ? { ok: false, reason: "not-structured", error: "レビュー役が結果を決まった形で返しませんでした" } : { ok: true, verdict };
        }
        for (const event of tracker.read(message)) onEvent(event);
      }
    } catch (error) {
      return { ok: false, reason: "reviewer-error", error: errorMessage(error) };
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
    }
  }
}

/**
 * レビュー役の読む範囲。レビュー 1 回分の置き場所（checkout・banto が取ったもの・plugin）の中だけにする。
 * 主人の作業場所や ~/.claude を外す理由: 信頼できない diff を読む役に、PR の外のファイルを読ませないため
 */
function reviewerSettings(dir: string): SessionSettings {
  return {
    permissions: {
      deny: SECRET_ENV_FILE_DENY_RULES,
      allow: [`Read(/${dir}/**)`],
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
      blockReadsExemptPaths: [dir],
    },
  };
}

/**
 * main から読んだ webapp-review の skill と専門レビュワーの agent だけで plugin を作り、読むだけにする。missing は main に無かった専門レビュワー。
 * plugin.json を main から写さずに作る理由: 元の plugin.json は hook や MCP を名指せるので、写すとそれも読まれるため
 */
async function buildReviewerPlugin(plugin: ReviewerPlugin, target: string): Promise<string[]> {
  const manifestDir = join(target, ".claude-plugin");
  const skillDir = join(target, "skills", "webapp-review");
  const agentsDir = join(target, "agents");
  await mkdir(manifestDir, { recursive: true, mode: 0o700 });
  await mkdir(skillDir, { recursive: true, mode: 0o700 });
  await mkdir(agentsDir, { mode: 0o700 });
  await writeFile(
    join(manifestDir, "plugin.json"),
    JSON.stringify({ name: REVIEWER_PLUGIN_NAME, version: "0.0.0-banto-review", description: `banto のレビュー役に渡す webapp-review と専門レビュワーだけの写し（main ${plugin.commit}）` }),
    { mode: 0o400 },
  );
  await writeFile(join(skillDir, "SKILL.md"), plugin.skill, { mode: 0o400 });
  const missing: string[] = [];
  for (const name of SPECIALIST_REVIEWERS) {
    const agent = plugin.agents[name];
    if (agent === undefined) missing.push(name);
    else await writeFile(join(agentsDir, `${name}.md`), agent, { mode: 0o400 });
  }
  // 下から順に読むだけにする理由: 親を先に閉じると、子のディレクトリの mode を変えられなくなるため
  for (const dir of [manifestDir, skillDir, join(target, "skills"), agentsDir, target]) await chmod(dir, 0o500);
  return missing;
}

/** 取ったものを読むだけのファイルとして置く。レビュー役にも専門レビュワーにも、パスで渡せるようにするため */
async function placeMaterials(dir: string, materials: ReviewMaterials): Promise<ReviewMaterialPaths> {
  await mkdir(dir, { mode: 0o700 });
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
