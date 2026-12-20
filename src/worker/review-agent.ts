import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { activeTasks, BACKGROUND_TASKS_CHANGED, BACKGROUND_TOOLS, NO_BACKGROUND_ENV } from "./agent";
import { BANTO_REVIEW_PLUGIN_NAME, BANTO_REVIEW_SKILL, isBantoPullRequest } from "./banto-review";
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
import { SpecialistLedger } from "./review-specialists";
import { MATERIALS_DIR, type ReviewWorkspace } from "./review-workspace";
import { isSubagentTool, isWebappReviewSkill, REVIEWER_PLUGIN_NAME, reviewerToolDecision, SPECIALIST_REVIEWERS } from "./reviewer-guard";

type DenyDecision = { hookSpecificOutput: { hookEventName: "PreToolUse"; permissionDecision: "deny"; permissionDecisionReason: string } };
type PreToolUseHook = (input: { tool_name?: unknown; tool_input?: unknown; agent_id?: unknown }, toolUseId: string | undefined, options: { signal: AbortSignal }) => Promise<DenyDecision | { hookSpecificOutput?: undefined }>;
type PostToolUseHook = (input: { tool_name?: unknown; tool_input?: unknown; tool_response?: unknown; error?: unknown }, toolUseId: string | undefined, options: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: undefined }>;
type ReviewerHooks = { PreToolUse: { hooks: PreToolUseHook[] }[]; PostToolUse?: { hooks: PostToolUseHook[] }[]; PostToolUseFailure?: { hooks: PostToolUseHook[] }[] };

/** レビュー役の Agent SDK の query に渡す設定のうち、banto が使うもの。 */
export type ReviewQueryOptions = {
  cwd: string;
  env: Record<string, string>;
  permissionMode: "default";
  settingSources: [];
  settings: SessionSettings;
  plugins: { type: "local"; path: string; skipMcpDiscovery: true }[];
  skills: string[];
  tools: string[];
  allowedTools: string[];
  disallowedTools: string[];
  mcpServers: Record<string, never>;
  strictMcpConfig: true;
  hooks: ReviewerHooks;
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
  /** 主人の入れた yutaura-toolkit の plugin のディレクトリ。見つからなければ undefined */
  pluginSource: () => Promise<string | undefined>;
  /**
   * banto の決まりの skill の中身（ADR-0030）。banto 自身の PR のときだけ呼ぶ。読めなければ投げる。
   * 動いているリリースから起動のときに読んだものを返す。PR の checkout や担当の作業場所からは読まない
   */
  bantoReviewSkill: () => Promise<string>;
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
// 背景の仕事を作る道具も外す（ADR-0038）。変数（NO_BACKGROUND_ENV）では止まらないため
const UNAVAILABLE_TOOLS = ["Bash", "Edit", "Write", "NotebookEdit", "MultiEdit", "WebFetch", "WebSearch", "mcp__banto", ...BACKGROUND_TOOLS];
const READING_TOOLS = ["Read", "Grep", "Glob", "Agent", "Task"];
// レビュー役に見せる組み込みの道具の許可リスト（ADR-0038）。StructuredOutput は outputFormat を渡すと CLI が足す（同梱の CLI 2.1.347 で確かめた）。
// disallowedTools だけに頼らない理由: SDK を上げて背景の仕事を作る道具などが増えても、レビュー役には見えないようにするため
const REVIEWER_TOOLS = ["Read", "Grep", "Glob", "Agent", "Skill"];
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
const NO_SPECIALISTS_AFTER_CONCLUSION = "まとめ（結果を返す道具）を受け付けたあとは、専門レビュワーを新しく頼めません";
const NO_NESTED_SPECIALISTS = "専門レビュワーの中から、ほかの専門レビュワーは頼めません";
const NO_TOOL_USE_ID = "呼び出しの ID が無く、専門レビュワーとまとめが別の応答かを確かめられないため、受け付けられません";

const SUBSCRIPTION_KEY_SOURCE = "none";

const NOT_ASKED = "レビュー役は読むだけの役なので、主人に尋ねる操作はできません。読むだけの道具で続けてください";

const TIMED_OUT = Symbol("timed-out");
const ABORTED = Symbol("aborted");
const GAVE_UP = Symbol("gave-up");

type Failure = { ok: false; reason: ReviewFailureReason; error: string };
type RunResult = { ok: true; verdict: ReviewVerdict } | Failure;

/**
 * 手代が作った PR を、webapp-review スキルでレビューするレビュー役を動かす（ADR-0026）。
 * 手代とは別の新しいセッションにする理由: 作った本人の文脈に引きずられず、PR だけを見て判断させるため。
 * signal は banto を止めるときの合図。来たらレビュー役を止めて aborted で返す
 */
export function createReviewRunner(options: ReviewRunnerOptions) {
  // 背景の仕事を止める変数を後ろに置く理由: Agent は既定で背景で動き、レビュー役が専門レビュワーの結果を待たずに
  // まとめを返せてしまう（ADR-0038）。banto の環境や主人のシェルの値で打ち消されないようにする
  const env = { ...reviewerEnv(options.env), ...NO_BACKGROUND_ENV };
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
      const source = await options.pluginSource().catch(() => undefined);
      if (source === undefined) return { ok: false, reason: "plugin-missing", error: "主人の入れた yutaura-toolkit の plugin が見つかりませんでした", ...known };
      let pluginDir: string;
      let missing: string[];
      try {
        ({ dir: pluginDir, missing } = await buildReviewerPlugin(source, join(workspace.dir, "plugin")));
      } catch (error) {
        return { ok: false, reason: "plugin-missing", error: `webapp-review を用意できませんでした: ${errorLine(errorMessage(error))}`, ...known };
      }
      const missingRequired = REQUIRED_SPECIALISTS.filter((name) => missing.includes(name));
      // 必須の観点が欠けたら失敗にする理由: banto の変更の多くは信頼の境界と運用に関わり、その観点を通さない結果を、通ったものとして番頭に渡さないため
      if (missingRequired.length > 0) {
        return { ok: false, reason: "plugin-missing", error: `専門レビュワー（${missingRequired.join("・")}）が plugin に見つかりませんでした`, ...known };
      }
      if (missing.length > 0) console.warn("specialist reviewers missing from plugin", { missing });
      const plugins = [pluginDir];
      const bantoRules = isBantoPullRequest(pr);
      if (bantoRules) {
        try {
          plugins.push(await buildBantoReviewPlugin(await options.bantoReviewSkill(), join(workspace.dir, "banto-plugin")));
        } catch (error) {
          // webapp-review だけで続けない理由: banto の決まりを確かめないまま、確かめたものとしてチーフに渡さないため
          return { ok: false, reason: "banto-rules-missing", error: `banto の決まりの skill を用意できませんでした: ${errorLine(errorMessage(error))}`, ...known };
        }
      }
      const paths = await placeMaterials(join(workspace.dir, MATERIALS_DIR), materials);
      const deniedTools: string[] = [];
      let skillUsed = false;
      let bantoSkillUsed = false;
      const specialists = new SpecialistLedger();
      // 断るときだけ決定を返す理由: allow を返すと、設定の deny ルールや読む範囲の制限より先に通してしまうため
      const guard: PreToolUseHook = async ({ tool_name, tool_input, agent_id }, toolUseId) => {
        const toolName = typeof tool_name === "string" ? tool_name : "";
        const input = typeof tool_input === "object" && tool_input !== null ? (tool_input as Record<string, unknown>) : {};
        // banto の PR のときだけ通す理由: ほかの PR のレビュー役には、banto の決まりの skill を渡していないため
        if (bantoRules && isBantoReviewSkill(toolName, input)) return {};
        // まとめを受け付ける前に確かめる理由: 結果のあとで数を突き合わせるだけでは、Agent と StructuredOutput を同じメッセージで
        // 並べて呼ばれると、結果を見ないまま書いたまとめでも数がそろってしまうため（ADR-0038）
        // まとめを受け付けたあとの起動を断る理由: 同じメッセージで StructuredOutput を Agent より先に並べると、まとめは
        // あとから足した専門レビュワーの結果を見ないまま確定するため
        const refusal = toolName !== STRUCTURED_OUTPUT_TOOL ? undefined : toolUseId === undefined ? NO_TOOL_USE_ID : specialists.refusalReason(toolUseId);
        // 断った回数を数える理由: CLI はまとめを重ねて促すので、救えないまま断り続けると期限まで空回りするため
        if (refusal !== undefined) specialists.refuse(refusal);
        // 入れ子の起動を断る理由: subagent の中の tool_use は parent_tool_use_id 付きで流れの組から外れ、数えると
        // 組が常に確かめられないものになるため。ledger に数えるのはレビュー役（メインのスレッド）の呼び出しだけにする
        const nested = agent_id !== undefined && isSubagentTool(toolName);
        const decision =
          refusal !== undefined
            ? { allow: false as const, reason: refusal }
            : nested
              ? { allow: false as const, reason: NO_NESTED_SPECIALISTS }
              : isSubagentTool(toolName) && !specialists.canLaunch()
              ? { allow: false as const, reason: NO_SPECIALISTS_AFTER_CONCLUSION }
              : reviewerToolDecision(toolName, input);
        if (decision.allow) {
          // ID が無いときも数える理由: 結果と突き合わせられないものを、結果が返ったものとして扱わないため
          if (isSubagentTool(toolName)) specialists.launch(toolUseId ?? crypto.randomUUID(), input);
          if (toolName === STRUCTURED_OUTPUT_TOOL && toolUseId !== undefined) specialists.conclude(toolUseId);
          return {};
        }
        if (!deniedTools.includes(toolName)) deniedTools.push(toolName);
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: decision.reason } };
      };
      // 呼んだかを PreToolUse でなく PostToolUse で数える理由: PostToolUse は呼び出しが成功したときだけ来る。
      // 読み込めていない skill を呼ぶと入力の検査で失敗し、決まりの中身がレビュー役に渡らないまま「呼んだ」ことになるため
      // webapp-review も同じく数える。写した plugin が読み込まれなかったときに、呼び出しの失敗を「呼んだ」と数えないため
      // 専門レビュワーは、結果が completed のものだけを返ったと数える。背景で起動されると、PostToolUse は
      // 結果を待たずに async_launched で来るため
      const confirmTools: PostToolUseHook = async ({ tool_name, tool_input, tool_response }, toolUseId) => {
        const toolName = typeof tool_name === "string" ? tool_name : "";
        const input = typeof tool_input === "object" && tool_input !== null ? (tool_input as Record<string, unknown>) : {};
        if (isWebappReviewSkill(toolName, input)) skillUsed = true;
        if (bantoRules && isBantoReviewSkill(toolName, input)) bantoSkillUsed = true;
        if (isSubagentTool(toolName)) specialists.finish(toolUseId, tool_response);
        return {};
      };
      // 失敗した呼び出しを区別する理由: 結果が来ていないもの（まだ走っている）と分け、同じ種類のやり直しで救えるようにするため
      const recordFailure: PostToolUseHook = async ({ tool_name }, toolUseId) => {
        if (typeof tool_name === "string" && isSubagentTool(tool_name)) specialists.fail(toolUseId);
        return {};
      };
      const hooks: ReviewerHooks = { PreToolUse: [{ hooks: [guard] }], PostToolUse: [{ hooks: [confirmTools] }], PostToolUseFailure: [{ hooks: [recordFailure] }] };
      const run = await runReviewer(workspace, plugins, bantoRules, reviewPrompt(pr, paths, bantoRules ? BANTO_REVIEW_SKILL : undefined), hooks, specialists, onEvent, signal);
      const result = run.ok ? run : { ...run, specialists: specialists.report() };
      if (!result.ok) return { ...result, ...known, deniedTools };
      // webapp-review を通さずに返した結果を使わない理由: 専門レビュワーの観点を通さない見立てを、webapp-review の結果として番頭に渡さないため
      if (!skillUsed) return { ok: false, reason: "skill-not-used", error: "レビュー役が webapp-review スキルを呼ばずに終わりました", ...known, deniedTools };
      if (bantoRules && !bantoSkillUsed) {
        return { ok: false, reason: "skill-not-used", error: `レビュー役が banto の決まりのスキル（${BANTO_REVIEW_SKILL}）を呼ばずに終わりました`, ...known, deniedTools };
      }
      // StructuredOutput の守りに加えて、結果のあとでも数で確かめる（二重の守り）。
      // まとめの文から「待っている」の印を探さない理由: 文の言い回しは版やモデルで変わり、印が無いだけで黙って通るため
      const unfinished = specialists.unfinished();
      if (unfinished !== undefined) return { ok: false, reason: "specialists-unfinished", error: unfinished, ...known, deniedTools, specialists: specialists.report() };
      return { ok: true, verdict: confineLocations(result.verdict, materials.files), ...known, deniedTools, specialists: specialists.report() };
    } finally {
      await options.workspaces.remove(workspace.dir).catch((error: unknown) => console.warn("removing review workspace failed", { dir: workspace.dir, error }));
    }
  };

  async function runReviewer(
    workspace: ReviewWorkspace,
    pluginDirs: readonly string[],
    bantoRules: boolean,
    prompt: string,
    hooks: ReviewerHooks,
    specialists: SpecialistLedger,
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
        // 主人の plugin をそのまま渡さない理由: 同じ plugin に hook（PR の見張り・言語の言い直しなど）があり、
        // 渡すとレビュー役の中で動くため。webapp-review と専門レビュワーだけを写した plugin を渡す
        // banto の PR では、動いているリリースの banto の決まりの skill だけを持つ plugin も渡す（ADR-0030）
        plugins: pluginDirs.map((path) => ({ type: "local", path, skipMcpDiscovery: true })),
        skills: bantoRules ? [WEBAPP_REVIEW_SKILL, BANTO_REVIEW_SKILL] : [WEBAPP_REVIEW_SKILL],
        tools: REVIEWER_TOOLS,
        allowedTools: READING_TOOLS,
        disallowedTools: UNAVAILABLE_TOOLS,
        // banto の道具（delegate・post・deploy など）を渡さない理由: 指示を装った diff で手代を頼んだり、#main に投稿したり、
        // デプロイを尋ねたりさせないため。strictMcpConfig でほかの MCP も読ませない
        mcpServers: {},
        strictMcpConfig: true,
        // hook にする理由: subagent の呼び出しも含めて必ず通るため
        hooks,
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
    // SDK の、生きている背景の仕事の一覧。届くたびに置き換える（ADR-0027 の安全網と同じ読み方）
    let liveBackgroundTasks: string[] = [];
    const stop = () => {
      abortController.abort();
      void iterator.return?.()?.catch(() => {});
    };
    try {
      for (;;) {
        // 期限と止める合図と競わせる理由: abort しても次のメッセージを待ち続ける実装があり、そのときもレビューの段を先へ進めるため。
        // 打ち切りの合図と競わせる理由: 救えないと分かった run を、期限まで空回りさせないため（ADR-0038）
        const next = await Promise.race([iterator.next(), timedOut, aborted, specialists.gaveUp.then((): typeof GAVE_UP => GAVE_UP)]);
        if (next === GAVE_UP) {
          stop();
          return { ok: false, reason: "specialists-unfinished", error: specialists.giveUpError() };
        }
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
        const { type, subtype, apiKeySource, is_error, result, structured_output, skills } = message as Record<string, unknown>;
        if (type === "system" && subtype === "init" && apiKeySource !== SUBSCRIPTION_KEY_SOURCE) {
          abortController.abort();
          return { ok: false, reason: "api-key", error: `サブスクリプションのログイン以外で動き始めたため止めました（apiKeySource: ${String(apiKeySource)}）` };
        }
        // 最初に確かめる理由: 頼む skill が読み込まれていないまま進めると、その skill を通さない見立てになるのに、
        // レビュー役の時間を使い切ってから失敗に気づくため（ADR-0030）
        if (type === "system" && subtype === "init" && !(Array.isArray(skills) && skills.includes(WEBAPP_REVIEW_SKILL))) {
          stop();
          return { ok: false, reason: "plugin-missing", error: `レビュー役が webapp-review の skill（${WEBAPP_REVIEW_SKILL}）を読み込めませんでした` };
        }
        if (type === "system" && subtype === "init" && bantoRules && !(Array.isArray(skills) && skills.includes(BANTO_REVIEW_SKILL))) {
          stop();
          return { ok: false, reason: "banto-rules-missing", error: `レビュー役が banto の決まりの skill（${BANTO_REVIEW_SKILL}）を読み込めませんでした` };
        }
        if (type === "system" && subtype === BACKGROUND_TASKS_CHANGED) liveBackgroundTasks = activeTasks((message as Record<string, unknown>).tasks);
        if (type === "result") {
          if (is_error === true) return { ok: false, reason: "reviewer-error", error: typeof result === "string" ? result : String(subtype) };
          specialists.backgroundTasksLeftAtResult(liveBackgroundTasks.length);
          // 結果を読む前に確かめる理由: 背景の仕事が残ったままのまとめは、その仕事の結果を入れずに書かれているため
          if (liveBackgroundTasks.length > 0) {
            stop();
            return { ok: false, reason: "specialists-unfinished", error: specialists.unfinished() ?? "背景の仕事が残ったまま、レビュー役が結果を返しました" };
          }
          // 最後の文の JSON を拾わない理由: StructuredOutput を通らない結果は、専門レビュワーの結果がそろうまで断る守り（ADR-0038）を通らないため
          const verdict = parseVerdict(structured_output);
          return verdict === undefined ? { ok: false, reason: "not-structured", error: "レビュー役が結果を決まった形で返しませんでした" } : { ok: true, verdict };
        }
        // 流れの中では assistant のメッセージが result より必ず先に届くので、hook の呼ばれる時機に関係なく、事後の突き合わせに間に合う
        if (type === "assistant" && (message as { parent_tool_use_id?: unknown }).parent_tool_use_id == null) {
          const body = (message as { message?: { id?: unknown; content?: unknown } }).message;
          if (Array.isArray(body?.content)) specialists.observeAssistantMessage(typeof body.id === "string" ? body.id : undefined, body.content);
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
 * 主人の yutaura-toolkit から、webapp-review の skill と専門レビュワーの agent だけを写した plugin を作る。
 * plugin.json も写さずに作る理由: 元の plugin.json は hook や MCP を名指せるので、写すとそれも読まれるため
 */
export async function buildReviewerPlugin(source: string, target: string): Promise<{ dir: string; missing: string[] }> {
  await mkdir(join(target, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(target, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: REVIEWER_PLUGIN_NAME, version: "0.0.0-banto-review", description: "banto のレビュー役に渡す webapp-review と専門レビュワーだけの写し" }),
  );
  await mkdir(join(target, "skills", "webapp-review"), { recursive: true });
  await writeFile(join(target, "skills", "webapp-review", "SKILL.md"), await readFile(join(source, "skills", "webapp-review", "SKILL.md"), "utf8"));
  await mkdir(join(target, "agents"));
  const missing: string[] = [];
  for (const name of SPECIALIST_REVIEWERS) {
    const agent = await readFile(join(source, "agents", `${name}.md`), "utf8").catch(() => undefined);
    if (agent === undefined) missing.push(name);
    else await writeFile(join(target, "agents", `${name}.md`), agent);
  }
  return { dir: target, missing };
}

/**
 * 動いているリリースから読んだ banto の決まりの skill だけを持つ plugin を作る（ADR-0030）。
 * 中身を引数で受け取る理由: レビュー 1 回分の置き場所の隣にある PR の checkout から、同じ名前のファイルを拾わないため
 */
export async function buildBantoReviewPlugin(skill: string, target: string): Promise<string> {
  await mkdir(join(target, ".claude-plugin"), { recursive: true });
  await writeFile(
    join(target, ".claude-plugin", "plugin.json"),
    JSON.stringify({ name: BANTO_REVIEW_PLUGIN_NAME, version: "0.0.0-banto-review", description: "動いている banto のリリースにある、banto だけの決まりのレビュー" }),
  );
  await mkdir(join(target, "skills", "banto-review"), { recursive: true });
  await writeFile(join(target, "skills", "banto-review", "SKILL.md"), skill);
  return target;
}

const BANTO_REVIEW_SKILLS: ReadonlySet<string> = new Set([BANTO_REVIEW_SKILL, "banto-review"]);

function isBantoReviewSkill(toolName: string, input: Record<string, unknown>): boolean {
  return toolName === "Skill" && typeof input.skill === "string" && BANTO_REVIEW_SKILLS.has(input.skill);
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
