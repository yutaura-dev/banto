import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { createSlackAdapter } from "@chat-adapter/slack";
import { createMemoryState } from "@chat-adapter/state-memory";
import { Chat, type Message, type Thread } from "chat";
import { z } from "zod";
import { ChatConversation, DEFAULT_MESSAGE_LIMIT, type ChatThread } from "./adapters/chat/conversation";
import { fetchMessagesSince } from "./adapters/chat/history";
import { APPROVE_ACTION_ID, DENY_ACTION_ID, INPUT_PREVIEW_LIMIT } from "./adapters/chat/render";
import { postInPieces, splitForMessage } from "./adapters/chat/split-text";
import { isThreadInChannel, toMainMessage, toWorkerMessage, type IncomingChatMessage } from "./adapters/chat/translate";
import { MAX_BLOCKS_PER_MESSAGE, postBlocks, slackBlocksSchema } from "./adapters/slack/blocks-message";
import { slackMessageUrl } from "./adapters/slack/permalink";
import { asPersonaChatApi, chatSdkWebClient, personaFrom, SlackPersonas, type Speaker } from "./adapters/slack/persona";
import { slackImageUploader, type SlackFilesApi } from "./adapters/slack/file-upload";
import { slackOutgoingMessage } from "./adapters/slack/message-link";
import { planStatusSurface } from "./adapters/slack/status-message";
import { nativeStreamReply } from "./adapters/slack/stream";
import { createContinueHandler } from "./main/continue";
import { createDelegateHandler } from "./main/delegate";
import { createDeployHandler, deployCardInput } from "./main/deploy";
import { SupervisorInstaller } from "./main/supervisor";
import { DeployResultWatcher } from "./main/deploy-report";
import { createNixosSwitchHandler } from "./main/nixos-switch";
import { FilePendingSwitchStore, NixosSwitchWatcher, parseUnitState } from "./main/nixos-switch-watcher";
import { redactSecrets } from "./main/redact";
import { MainInbox } from "./main/inbox";
import { mainImagesDir, sweepOldImages } from "./main/images";
import { mainInstructions } from "./main/instructions";
import { workerInstructions } from "./worker/instructions";
import { loadAgentDefinitions } from "./agent-definition";
import { BANTO_TOOL_LIMITS, bantoAllowedTools, chiefBantoTools, developerBantoTools, keepTools } from "./banto-tools";
import { AppliedDefinitionStore, DEFINITION_BASELINE, DEFINITION_MINIMUM, DefinitionGate, definitionSource } from "./agent-definition-gate";
import { RestartLatch, restartForChiefTools, restartForRecovery, watchUnreadableRecord, type RestartDeps, type RestartResult } from "./definition-restart";
import { WebClient } from "@slack/web-api";
import { slackChannelLookup, type ChannelsClient } from "./adapters/slack/channels";
import type { MainMessage } from "./main/message";
import { MainSession, type MainQuery } from "./main/session";
import { MainStatus } from "./main/status";
import { FileMainState } from "./main/state-store";
import { createPostImageHandler } from "./main/post-image";
import { createChangeSettingsHandler, createShowSettingsHandler, takeSettingsApplied } from "./main/settings-tool";
import { acknowledgeSettingsEdit, applySettings, checkReadPathOnDisk, clearSettingsRecovery, findEditOutsideTool, settingsEditedOutsideNotice, settingsEditedOutsideOwnerMessage, settingsIgnoredOwnerMessage, loadSettingsAtStartup, overriddenKeys, settingsFilePath, settingsPolicyFor, settingsRecoveryNotice, settingsRecoveryOwnerMessage, workerReadPathsToUse } from "./settings";
import { createMainToolHandlers } from "./main/tools";
import { DelegatedWorkers } from "./main/worker-reports";
import { createAgentRunner, type ApprovalRequest, type WorkerTools } from "./worker/agent";
import { ApprovalBook, type ApprovalOutcome } from "./worker/approval";
import {
  commandDirsToReveal,
  findCheckoutGitDirs,
  findSecretEnvFiles,
  mainSandboxSettings,
  missingSandboxCommands,
  sandboxUnavailableMessage,
  workerSandboxSettings,
  workerSecretEnvRoots,
} from "./worker/bash-sandbox";
import { loadWorkerConfig, stateDir } from "./worker/config";
import { createEnvKeysHandler } from "./worker/env-keys";
import type { WorkerRun } from "./worker/plan";
import { createGit, remoteMainHead } from "./git";
import { fetchReviewMaterials, findPullRequest, isBranchPushed, type CommandRunner, type WorkerWorktree } from "./worker/pull-request";
import { loadBantoReviewSkill } from "./worker/banto-review";
import { errorMessage } from "./worker/error-message";
import { createReviewRunner, type ReviewQuery } from "./worker/review-agent";
import { onReviewMirror, syncReviewMirror } from "./worker/review-mirror";
import { cleanupReviewLeftovers, createReviewWorkspace, installedPluginPath, listReviewLeftovers, removeReviewWorkspace } from "./worker/review-workspace";
import { REVIEWER_PLUGIN_NAME } from "./worker/reviewer-guard";
import { WorkerRouter, type RecoveredRun } from "./worker/router";
import { backfillDelegatedRuns } from "./worker/backfill";
import { FileRunJournal } from "./worker/run-journal";
import type { MainStateLocations } from "./worker/file-access";
import { FileSessionStore, sessionStoreCorruptionNotice, type SessionStoreCorruption } from "./worker/session-store";
import { WorkQueue } from "./worker/work-queue";
import { WorkspacePreparer } from "./worker/workspace";
import { summarizeSweep, WorktreeSweeper, type SweepResult } from "./worker/worktree-sweeper";
import { installProcessGuards } from "./process-guard";
import { stopDescendants } from "./process-tree";
import { stopWorkers } from "./shutdown";
import { identityCardInput, personaChangeNotice, PersonaFiles, personaRejectNotice, withPersona, type Persona, type PersonaRejection, type PersonaRole } from "./persona";
import { slackReservedNames } from "./adapters/slack/reserved-names";
import { createPersonaReviewer, type PersonaReviewQuery } from "./persona-review";

// 承認待ちの手代は同時実行の枠を使い続けるので、主人が離れている間に枠が埋まりきらない長さにする
const APPROVAL_TIMEOUT_MS = 60 * 60 * 1000;
const MAIN_RESTART_DELAY_MS = 5_000;
const DEPLOY_RESULT_POLL_MS = 5_000;
const NIXOS_SWITCH_POLL_MS = 5_000;
// 3 時間: 大きな更新でビルドが長くかかっても待てるが、止まった switch を番頭が延々と待たない長さ
const NIXOS_SWITCH_TIMEOUT_MS = 3 * 60 * 60 * 1000;
// 失敗の原因が分かるだけの行数。多すぎると #main が読みにくくなる
const NIXOS_SWITCH_JOURNAL_LINES = 40;
// 番頭の様子を書き換える間隔。chat.update は Tier 3（毎分 50 回ほど）なので、それより十分に少なくする
const MAIN_STATUS_INTERVAL_MS = 3_000;
/**
 * 担当を止める時間の区切り（ADR-0032）。子の片付けと合わせて 1 分に収め、TimeoutStopSec（90 秒）より短くする。
 * 30 秒: 承認や相談を取り消された担当が短い報告を書き終えられる長さ。止めた担当は再開するので run の最後までは待たない。
 * 15 秒: SDK が中断のあと約 2 秒で SIGTERM、さらに 5 秒で SIGKILL を送り終える長さ
 */
const SHUTDOWN_TIMINGS = { drainMs: 30_000, abortMs: 15_000 };
// SDK が SIGKILL を送るまでの待ちと同じ長さ。SIGTERM で片付けられる子には片付けさせる
const CHILD_STOP_GRACE_MS = 5_000;
// 1 時間おきにする理由: 片付けまでの期間は日の単位なので、これより細かく見ても片付く時刻はほとんど変わらないため
const WORKTREE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
// 7 日: 主人がその週のうちに見返す図は残り、置き場が際限なく膨らまない長さ。Slack に上げた画像は Slack に残る
const MAIN_IMAGE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const run = promisify(execFile);
const BLOCKS_TOOL_NOTE = `blocks（任意）は Slack の Block Kit のブロックの配列（${MAX_BLOCKS_PER_MESSAGE} 個まで）で、渡すと text は通知と代わりの文になる。Slack に断られたら text だけで送り直す`;

// 起動のときの env（unit が env ファイルから入れた値と、リリースの .env の既定）。設定のファイルを重ねる前の値として持つ（ADR-0033）
const baselineEnv: Record<string, string | undefined> = { ...process.env };
// env だけで先に読む理由: env の不備はこれまでどおりここで起動を止め、設定のファイルのせいにして退避しないため
const baselineConfig = loadWorkerConfig(baselineEnv);
const settingsPath = settingsFilePath(stateDir(baselineEnv));
const settingsPolicy = settingsPolicyFor({
  home: homedir(),
  configHome: baselineEnv.XDG_CONFIG_HOME || join(homedir(), ".config"),
  stateDir: stateDir(baselineEnv),
  installDir: join(baselineEnv.XDG_STATE_HOME || join(homedir(), ".local", "state"), "banto"),
  reposRoot: baselineConfig.reposRoot,
});
// 壊れた設定のファイルで起動を止めない理由と、戻し方は loadSettingsAtStartup に書いた。戻したことはチーフに知らせる
// BANTO_BASH_SANDBOX は設定のファイルでは変えられないので、env だけで決まる
const settingsFileEnabled = baselineConfig.bashSandbox !== undefined;
const {
  settings: fileSettings,
  recovery: settingsRecovery,
  ignored: settingsFileIgnored,
} = await loadSettingsAtStartup({
  path: settingsPath,
  policy: settingsPolicy,
  validateBaseline: () => void loadWorkerConfig(baselineEnv),
  validate: (settingsEnv) => void loadWorkerConfig({ ...baselineEnv, ...settingsEnv }),
  enabled: settingsFileEnabled,
});
if (settingsFileIgnored) console.error("settings file ignored because BANTO_BASH_SANDBOX is off", { path: settingsPath });
if (settingsRecovery !== undefined) console.error("settings file rejected at startup", { kind: settingsRecovery.kind, rejected: settingsRecovery.rejectedPath, reason: settingsRecovery.reason, revertedKeys: settingsRecovery.revertedKeys ?? [] });
// 退避や戻しのあとは、承認の記録と中身がずれるのは banto 自身のせいで、退避の知らせが伝えるので、今の中身を承認の記録にする
const settingsEditedOutside = !settingsFileEnabled
  ? undefined
  : settingsRecovery === undefined
    ? await findEditOutsideTool(settingsPath).catch((error: unknown) => void console.error("checking settings edits outside change_settings failed", { error }))
    : await acknowledgeSettingsEdit(settingsPath).then(
      () => undefined,
      (error: unknown) => void console.error("settings approved record not written after recovery", { error }),
    );
if (settingsEditedOutside !== undefined) console.error("settings file edited outside change_settings", { keys: settingsEditedOutside, path: settingsPath });
const overridden = overriddenKeys(baselineEnv, fileSettings);
if (overridden.length > 0) console.log("settings file overrides env", { keys: overridden, path: settingsPath });
const config = loadWorkerConfig(applySettings(baselineEnv, fileSettings));
// 起動の前に確かめる理由: 無いまま動き出すと、番頭も手代も Claude Code が sandbox を作れずに断り、原因が分かりにくいため
if (config.bashSandbox !== undefined) {
  const missing = missingSandboxCommands((name) => Bun.which(name));
  if (missing.length > 0) throw new Error(sandboxUnavailableMessage(missing));
}
/**
 * 番頭に書き換えさせない banto の置き場所（ADR-0028）。
 * XDG の値と、unit が使う %h 決め打ちの場所の両方を並べる理由: XDG_* を既定以外にすると、unit が実際に使う場所とずれるため
 */
function mainStateLocations(): MainStateLocations {
  const home = homedir();
  const env = process.env;
  const userUnitDirs = (root: string) => [join(root, "systemd", "user"), join(root, "systemd", "user.control")];
  return {
    stateDir: dirname(config.sessionStorePath),
    supervisorDir: config.supervisor.dir,
    installDir: dirname(config.supervisor.dir),
    // unitsDir は <XDG_CONFIG_HOME>/systemd/user。env ファイルは unit と同じく <XDG_CONFIG_HOME>/banto/env
    configDir: join(dirname(dirname(config.supervisor.unitsDir)), "banto"),
    unitsDirs: [
      ...userUnitDirs(dirname(dirname(config.supervisor.unitsDir))),
      ...userUnitDirs(join(home, ".config")),
      join(env.XDG_DATA_HOME || join(home, ".local", "share"), "systemd", "user"),
      join(home, ".local", "share", "systemd", "user"),
      ...(env.XDG_RUNTIME_DIR ? userUnitDirs(env.XDG_RUNTIME_DIR) : []),
      // ユーザーマネージャ全体の環境。unit の環境を変えられるため
      join(dirname(dirname(config.supervisor.unitsDir)), "environment.d"),
      join(home, ".config", "environment.d"),
      // unit が %h で決め打ちしている env ファイルと bun の置き場
      join(home, ".config", "banto"),
      join(home, ".local", "state", "banto", "tools"),
      // 回復の時刻と劣化の知らせの窓。書き換えられると、回復の立ち上げ直しを止めたり、劣化の知らせを黙らせたりできるため
      ...(env.XDG_RUNTIME_DIR ? [join(env.XDG_RUNTIME_DIR, "banto")] : []),
    ],
    reposRoot: config.reposRoot,
    mainCwd: config.main.cwd,
    home,
    configHome: env.XDG_CONFIG_HOME || join(home, ".config"),
  };
}

// 退避したことを覚える理由: 起動は正常に見えるので、番頭が動き出したあとに知らせ、主人が気づけるようにするため
let sessionStoreCorruption: SessionStoreCorruption | undefined;
const sessions = await FileSessionStore.open(config.sessionStorePath, {
  onCorrupt: (report) => {
    console.error("worker sessions file is broken; moved it aside and started empty", { event: "session-store-corrupt", ...report });
    sessionStoreCorruption = report;
  },
});
const mainState = await FileMainState.open(config.main.statePath);
const workerRuns = await FileRunJournal.open(join(dirname(config.sessionStorePath), "worker-runs.json"), {
  // 前の版は番頭の側に、番頭が頼んだ run だけを残していた（ADR-0016）。入れ替えの直前に止まった run を取りこぼさないよう取り込む
  legacyDelegatedPath: join(dirname(config.main.statePath), "delegated-runs.json"),
});
await mkdir(config.main.cwd, { recursive: true });
const imagesDir = mainImagesDir(config.main.cwd);
await mkdir(imagesDir, { recursive: true });
// 置き場だけ先に作る理由: チーフの Bash の sandbox が書ける場所に名指すので、無いと sandbox を作れないため。
// 既定のファイルを写さない理由: 無いときは warn を出して既定で動く、と決めたため（ADR-0029）
await mkdir(config.personasDir, { recursive: true });
// 人格のレビュー役を動かす空の場所。チーフが書ける人格ファイルの置き場とは分ける
const personaReviewDir = join(dirname(config.sessionStorePath), "persona-review");
await mkdir(personaReviewDir, { recursive: true });
const reviewPersona = createPersonaReviewer({
  env: process.env,
  query: query as unknown as PersonaReviewQuery,
  cwd: personaReviewDir,
  ...(config.claudeExecutable === undefined ? {} : { claudeExecutable: config.claudeExecutable }),
});
// 役割の文と既定の人格は、リポジトリの agents/<id>/ の定義から組み立てる（ADR-0037 の段 1）。
// 壊れていれば投げて起動を止める（理由は loadAgentDefinitions）
const agentDefinitions = await loadAgentDefinitions();
// 権限の欄は、基盤が守る線で検査し、最後に効いた定義と比べて効かせる（ADR-0037 の段 2）。
// 狭める変更はここで効かせ、広げる変更は Slack につながってから主人のカードに出し、許されるまで前の値のまま動く。
// 名前とアイコンは、このカードではなく人格ファイルと同じ persona-seen.json のカードで尋ねる（PersonaFiles の identity）
// 1 回の呼び出しの締め切り。リトライ 2 回と合わせても、ゲートの全体の締め切り（60 秒）に収まる長さにする
const CHANNEL_LOOKUP_TIMEOUT_MS = 15_000;
const definitionStore = new AppliedDefinitionStore(
  join(dirname(config.sessionStorePath), "agent-definitions-applied.json"),
  join(dirname(config.sessionStorePath), "agent-definitions-written.json"),
  (message, fields) => console.warn(message, fields),
);
// チーフの道具用と回復用の立ち上げ直しで共有し、二重に頼まないための印
const restartLatch = new RestartLatch();
// 劣化の知らせを抑える窓。回復の時刻と同じく state の外に置く（理由は DefinitionGateDeps の noticeWindow）
const noticeWindowPath = runtimePath("agent-definitions-state-notice.json");
const definitionGate = await DefinitionGate.open({
  definitions: agentDefinitions,
  reload: async (id) => (await loadAgentDefinitions())[id],
  baseline: DEFINITION_BASELINE,
  minimum: DEFINITION_MINIMUM,
  toolLimits: BANTO_TOOL_LIMITS,
  allowedOrgs: config.allowedOrgs,
  // 管理用の app だけのチャンネルは、app を分ける段 6 までは無い。今は承認のカードもチーフの #main に出るので、ここで #main を断ると今の二人の定義が組めない
  managementChannelIds: new Set(),
  resolveChannels: async () => {
    await slackConnected;
    // 引き当て専用の client を作る理由: 共有の client は失敗を長くリトライし続け（既定で約 30 分）、許した変更の記録が Slack の遅さで止まるため。
    // 共有の client の設定は、投稿などほかの呼び出しに効くので変えない
    const client = new WebClient(config.slack.botToken, { timeout: CHANNEL_LOOKUP_TIMEOUT_MS, retryConfig: { retries: 2 }, rejectRateLimitedCalls: true });
    // 型の代入でなく包む理由: WebClient の返り値の型は banto が使う形より広く、そのままでは代入できないため
    return slackChannelLookup({ conversations: { list: (args) => client.conversations.list(args) as ReturnType<ChannelsClient["conversations"]["list"]> } });
  },
  store: definitionStore,
  // リリースから動くときはディレクトリの名前で決まり、git は呼ばない。git を呼ぶのは手元の checkout から動かすときだけ
  source: await definitionSource(join(import.meta.dir, ".."), () => createGit()(["rev-parse", "HEAD"], { cwd: join(import.meta.dir, "..") })),
  labels: { chief: "チーフ", developer: "担当" },
  ask: async (_id, input) => {
    await slackConnected;
    return askOwner(mainChannelConversation, mainChannelId, { id: crypto.randomUUID(), toolName: "agent の定義の変更", input }, new AbortController().signal);
  },
  // チーフを通さず #main に出す理由: 人格ファイルの知らせと同じく、チーフの判断を通さずに主人へ見せるため
  notify: async (_id, text) => {
    await slackConnected;
    await personas.speakAs(mainPersona, () => postMarkdown(bot.channel(mainChannelId), text));
  },
  onApplied: (id) => {
    console.log("agent definition applied after the owner's approval", { id, effective: definitionGate.effective(id) });
    // チーフの道具は、セッションを始めるときにしか渡せないので、変わったら banto を立ち上げ直して効かせる。担当は run ごとに読むので、次の run から効く。
    // 待たない理由: onApplied は許しを効かせる鎖の中で呼ばれ、立ち上げ直しはその鎖が空になるのを待つため
    if (id === "chief" && JSON.stringify(definitionGate.effective("chief").tools) !== JSON.stringify(chiefToolsAtStart)) {
      void restartForChiefTools(restartDeps())
        .then((result) => console.log("restarting banto to apply the chief's tools", { result }))
        .catch((error: unknown) => console.error("restarting banto to apply the chief's tools failed", { error }));
    }
    // 保留した担当の run は、同じプロセスの中では再開せず、立ち上げ直したあとの recover に任せる（確かめ直しを含むため）。待たない理由: 許しを効かせる鎖の中で呼ばれるため
    if (!stopping && !definitionGate.reposUncertain("developer") && router.hasHeldRuns()) {
      void restartToRecover()
        .then((result) => console.log("restarting banto to resume held workers", { result }))
        .catch((error: unknown) => console.error("restarting banto to resume held workers failed", { error }));
    }
  },
  warn: (message, fields) => console.warn(message, fields),
  ...(noticeWindowPath === undefined
    ? {}
    : {
        noticeWindow: {
          read: async () => {
            const parsed: unknown = JSON.parse(await readFile(noticeWindowPath, "utf8"));
            const { hash, at } = (parsed ?? {}) as Record<string, unknown>;
            return typeof hash === "string" && typeof at === "number" ? { hash, at } : undefined;
          },
          write: async (entry) => {
            await mkdir(dirname(noticeWindowPath), { recursive: true });
            await writeFile(noticeWindowPath, JSON.stringify(entry));
          },
        },
      }),
});
const chiefToolsAtStart = definitionGate.effective("chief").tools;
const personaFiles = new PersonaFiles({
  dir: config.personasDir,
  seenPath: join(dirname(config.sessionStorePath), "persona-seen.json"),
  defaults: { chief: agentDefinitions.chief.persona, developer: agentDefinitions.developer.persona },
  warn: (message, fields) => console.warn(message, fields),
  // チーフを通さず #main に出す理由: チーフが誘導されて書き換えたときに、チーフの判断を通さずに主人へ見せるため
  onChange: (role, persona) => {
    console.warn("persona file changed", { role, name: persona.name, iconEmoji: persona.iconEmoji });
    // 失敗を返す理由: 送れなかった知らせを記録せず、次に読むときに送り直させるため
    return postPersonaChange(role, persona);
  },
  // チーフのセッションの外（banto のプロセス）でレビューする理由: 書き換えたチーフ自身に、通すかどうかを決めさせないため
  review: (_role, persona) => reviewPersona(persona),
  onReject: (role, rejection) => {
    console.warn("persona file not used", { role, kind: rejection.kind });
    return postPersonaRejection(role, rejection);
  },
  // 名前とアイコンは見分けに使う線なので、変えるときは効かせる前に主人のカードに出す（ADR-0037 の段 1）
  identity: {
    ask: async (role, { before, after }) => {
      await slackConnected;
      return askOwner(
        mainChannelConversation,
        mainChannelId,
        { id: crypto.randomUUID(), toolName: "人格の名前とアイコンの変更", input: identityCardInput(role, before, after) },
        new AbortController().signal,
      );
    },
    reservedNames: async () => {
      await slackConnected;
      return slackReservedNames(
        {
          auth: { test: () => slack.client.auth.test({ token: config.slack.botToken }) },
          users: { info: (args) => slack.client.users.info({ ...args, token: config.slack.botToken }) },
          bots: { info: (args) => slack.client.bots.info({ ...args, token: config.slack.botToken }) },
        },
        config.ownerId,
      );
    },
  },
});
if (config.retiredEnvKeys.length > 0) {
  console.warn("these env keys are no longer read; set the name and icon in the persona files instead (ADR-0029)", {
    keys: config.retiredEnvKeys,
    dir: config.personasDir,
  });
}
const approvals = new ApprovalBook(new Set([config.ownerId]));
const trustedAuthorIds = new Set([config.ownerId]);

const slack = createSlackAdapter({ mode: "socket", botToken: config.slack.botToken, appToken: config.slack.appToken });
const bot = new Chat({
  userName: "banto",
  adapters: { slack },
  // Chat SDK の購読（subscribe）は使わず、始めるか続けるかは banto の状態ファイルで決めるので、
  // メモリの状態が再起動で消えても失うのは重複排除の記録だけ
  state: createMemoryState(),
  logger: "warn",
});
// 番頭と手代の投稿を名前とアイコンで見分ける（ADR-0014）。名前とアイコンは人格ファイルから読む（ADR-0029）。
// 付けられないときは今の表示（app の名前）のまま投稿する
const personas = new SlackPersonas({
  onUnavailable: (error) => console.warn("chat:write.customize is not granted; posting without the main/worker names", { error }),
  onPersonaError: (error) => console.warn("could not read the persona; posting without the main/worker names", { error }),
});
// Chat SDK の投稿と、番頭の様子（slack.client から直接送る）とで WebClient が別なので、両方に付ける
for (const [name, client] of [
  ["Chat SDK", chatSdkWebClient(slack)],
  ["status", asPersonaChatApi(slack.client)],
] as const) {
  if (client === undefined) console.warn("could not reach a Slack client; posting without the main/worker names", { client: name });
  else personas.install(client);
}
const mainPersona = personaFrom(personaFiles, "chief");
const workerPersona = personaFrom(personaFiles, "developer");

// 起動のときに読んだ人格の知らせは、Slack につながってから出す
let slackReady: () => void = () => {};
const slackConnected = new Promise<void>((resolve) => (slackReady = resolve));

async function postPersonaChange(role: PersonaRole, persona: Persona): Promise<void> {
  await slackConnected;
  return personas.speakAs(mainPersona, () => postMarkdown(bot.channel(mainChannelId), personaChangeNotice(role, persona)));
}

async function postPersonaRejection(role: PersonaRole, rejection: PersonaRejection): Promise<void> {
  await slackConnected;
  return personas.speakAs(mainPersona, () => postMarkdown(bot.channel(mainChannelId), personaRejectNotice(role, rejection)));
}

function postMarkdown(where: { post(message: { markdown: string }): Promise<unknown> }, text: string): Promise<void> {
  return postInPieces(text, DEFAULT_MESSAGE_LIMIT, async (piece) => void (await where.post({ markdown: piece })));
}

// 番頭の post / reply だけに使う理由: 主人がスマホで押すリンク（承認のカードへのリンクなど）を書くのは番頭の返事で、
// 手代への依頼やログは markdown のまま見た目を保ちたいため
function postMainText(where: { post(message: { markdown: string } | { raw: string }): Promise<unknown> }, text: string): Promise<void> {
  return postInPieces(text, DEFAULT_MESSAGE_LIMIT, async (piece) => void (await where.post(slackOutgoingMessage(piece))));
}

function threadAs(persona: Speaker, threadId: string): ChatThread {
  const thread = bot.thread(threadId);
  return { post: personas.speaking(persona, (content: Parameters<ChatThread["post"]>[0]) => thread.post(content)) };
}

// 起動して auth.test で分かるまでは undefined。分からないあいだの返信は、ネイティブの流し方を使わずに投稿で流す
let slackTeamId: string | undefined;
const conversation = new ChatConversation((threadId) => threadAs(workerPersona, threadId), config.ownerId, {
  messageUrl: slackMessageUrl(slack),
  streamReply: personas.speaking(
    workerPersona,
    nativeStreamReply(slack, () => ({ userId: config.ownerId, teamId: slackTeamId }), (threadId, chunks) => bot.thread(threadId).post(chunks)),
  ),
});

async function askOwner(where: ChatConversation, threadId: string, request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalOutcome> {
  const card = await where.postApprovalRequest(threadId, request);
  const outcome = await approvals.wait(request.id, { timeoutMs: APPROVAL_TIMEOUT_MS, signal });
  await card.settle(outcome);
  return outcome;
}

const mainChannelId = `slack:${config.slack.mainChannelId}`;
const workerChannelId = `slack:${config.slack.channelId}`;
const delegatedWorkers = new DelegatedWorkers({
  push: (text) => mainSession.push(text, mainChannelId),
  isMainRunning: () => mainSession.isRunning(),
});

// banto のプロセスで動く git は、すべてこの固めた git を通す（ADR-0026）。手代が書ける .git の設定や hook を動かさないため
const git = createGit();
const workspaces = new WorkspacePreparer({ reposRoot: config.reposRoot, worktreesRoot: config.worktreesRoot, git });
const workQueue = new WorkQueue(config.maxConcurrency);

function workerTools(run: WorkerRun): WorkerTools {
  const checkout = workspaces.checkoutOf(run.cwd);
  const envKeys = createEnvKeysHandler({ cwd: run.cwd, roots: checkout === undefined ? [run.cwd] : [run.cwd, checkout] });
  // 担当の定義の tools.banto（主人が許した値）で絞る。run ごとに読むので、カードで許されたら次の run から効く
  const tools = keepTools(developerBantoTools({ envKeys }), definitionGate.effective("developer").tools.banto);
  const server = createSdkMcpServer({ name: "banto", tools });
  // env_keys を尋ねずに使わせる理由: 値を返さず、読める範囲も worktree と元の checkout に限っているため
  return { mcpServers: { banto: server }, allowedTools: bantoAllowedTools(tools) };
}
const bashSandbox = config.bashSandbox;
// banto の PATH にあるコマンド（bun など）を、ホームを隠した手代の sandbox でも動かせるようにする
const pathDirs = bashSandbox === undefined ? [] : await commandDirsToReveal((process.env.PATH ?? "").split(":").filter((dir) => dir.startsWith("/")), homedir());
// 同じ場所を担当が動くたびに #main へ出さないよう、知らせた場所を覚える
const notifiedSkippedReadPaths = new Set<string>();
const workerSandbox =
  bashSandbox === undefined
    ? undefined
    : async (run: WorkerRun) => {
        const checkout = workspaces.checkoutOf(run.cwd);
        // 設定のファイルの場所を毎回ディスクの上で確かめ直す理由: 承認のあとに symlink へ差し替えられても、その先を読ませないため
        const extraReadPaths = await workerReadPathsToUse(bashSandbox.worker.extraReadPaths, {
          fromSettingsFile: fileSettings.has("BANTO_WORKER_BASH_SANDBOX_READ_PATHS"),
          check: checkReadPathOnDisk,
          onSkip: (path, problem) => {
            console.warn("worker read path skipped", { path, problem });
            if (notifiedSkippedReadPaths.has(path)) return;
            notifiedSkippedReadPaths.add(path);
            // #main にも出す理由: 主人が承認した読ませる場所が、主人の知らないうちに読めなくならないようにするため
            void personas
              .speakAs(mainPersona, () =>
                postMarkdown(bot.channel(mainChannelId), `⚠️ 担当に読ませる場所 \`${path}\` を外して担当を動かしました: ${problem}。設定を直すときは、チーフに change_settings で頼んでください`),
              )
              .catch((error: unknown) => console.error("worker read path notice failed", { error }));
          },
        });
        return workerSandboxSettings({
          cwd: run.cwd,
          ...(checkout === undefined ? {} : { checkout }),
          reposRoot: config.reposRoot,
          home: homedir(),
          pathDirs,
          secretEnvFiles: await findSecretEnvFiles(workerSecretEnvRoots({ cwd: run.cwd, checkout, reposRoot: config.reposRoot, extraReadPaths })),
          ...bashSandbox.worker,
          extraReadPaths,
        });
      };
const mainSandbox =
  bashSandbox === undefined
    ? undefined
    : async () => {
        const gitDirs = await findCheckoutGitDirs(config.reposRoot);
        return mainSandboxSettings({
          home: homedir(),
          gitDirs,
          imagesDir,
          personasDir: config.personasDir,
          secretEnvFiles: await findSecretEnvFiles([config.reposRoot, config.worktreesRoot, process.cwd()]),
          ...bashSandbox.main,
        });
      };
// 64 MB にする理由: 大きな PR の差分でも execFile の既定（1 MB）で切れて、差分を読めないまま失敗にならないようにするため
const GH_MAX_BUFFER = 64 * 1024 * 1024;
const runGh: CommandRunner = (command, args, options) => run(command, args, { ...options, encoding: "utf8", maxBuffer: GH_MAX_BUFFER });
/** 手代の worktree を、元の checkout と、git に探させずに名指した場所に引く。置き場所の形でなければ投げる */
function workerWorktree(cwd: string): WorkerWorktree {
  const location = workspaces.locate(cwd);
  if (location === undefined) throw new Error(`${cwd} は worktree の置き場所の中にありません`);
  return { checkout: location.checkout, repo: workspaces.worktreeRepo(location) };
}
// 起動のときに、このプロセスが動かしているリリースの根（src/ の一つ上）から読んで持ち続ける（ADR-0030）。
// レビューのたびに current から読み直さない理由: デプロイで current が次のリリースに付け替わると、まだ動いていない版の決まりを読みうるため
const bantoReviewSkill = loadBantoReviewSkill(join(import.meta.dir, ".."));
// 読めなくても起動は止めない。banto の PR のレビューだけを failed にし、ほかの PR のレビューとチーフ・担当は動かし続けるため
bantoReviewSkill.catch((error: unknown) => console.warn("banto review skill unavailable", { error: errorMessage(error) }));
const reviewPullRequest = createReviewRunner({
  env: process.env,
  query: query as unknown as ReviewQuery,
  claudeExecutable: config.claudeExecutable,
  workspaces: {
    create: async (pr, signal) =>
      createReviewWorkspace(config.reviewsRoot, await syncReviewMirror(config.reviewMirrorsRoot, pr, git, signal === undefined ? {} : { signal }), pr.headSha, git),
    remove: (dir) => removeReviewWorkspace(dir, git),
  },
  // git の操作を mirror の鎖に並べる理由: base の fetch が、同じ mirror の sync が消す fetch の残骸と取り違えられないようにするため
  materials: (source, pr, signal) =>
    fetchReviewMaterials(source, pr, runGh, git, { ...(signal === undefined ? {} : { signal }), onMirror: (task) => onReviewMirror(source, task, signal) }),
  pluginSource: () => installedPluginPath(join(homedir(), ".claude", "plugins", "installed_plugins.json"), REVIEWER_PLUGIN_NAME),
  bantoReviewSkill: () => bantoReviewSkill,
});
const router = new WorkerRouter({
  trustedAuthorIds,
  allowedOrgs: config.allowedOrgs,
  allowsRepo: (target) => definitionGate.allowsRepo("developer", target.org, target.repo),
  reposUncertain: () => definitionGate.reposUncertain("developer"),
  // 作業場所は <worktreesRoot>/<org>/<repo>/<セッション ID>（src/worker/workspace.ts）。形が違えば引けないとして、repos を確かめられないので再開しない
  sessionTarget: (session) => {
    const [org, repo, id, ...rest] = relative(config.worktreesRoot, session.cwd).split(sep);
    return org === undefined || repo === undefined || id === undefined || rest.length > 0 || org === ".." ? undefined : { org, repo };
  },
  sessions,
  newSessionId: () => crypto.randomUUID(),
  workspaces,
  runWorker: createAgentRunner({
    env: process.env,
    query,
    claudeExecutable: config.claudeExecutable,
    fileAccess: { reposRoot: config.reposRoot, home: homedir() },
    tools: workerTools,
    disallowedTools: () => definitionGate.effective("developer").tools.disallow,
    instructions: workerInstructions(agentDefinitions.developer),
    persona: () => personaFiles.get("developer"),
    ...(workerSandbox === undefined ? {} : { sandbox: workerSandbox }),
  }),
  conversation,
  queue: workQueue,
  approvals,
  approvalTimeoutMs: APPROVAL_TIMEOUT_MS,
  observer: delegatedWorkers.observer,
  questions: delegatedWorkers.questions,
  runs: workerRuns,
  // 番頭が頼んだ手代の PR は、番頭に渡す前に webapp-review にかけ、直させる（ADR-0026）。BANTO_WORKER_REVIEW=off なら通らない
  ...(config.reviewEnabled
    ? {
        reviewer: {
          find: async (cwd: string, target: { org: string; repo: string }) => findPullRequest(workerWorktree(cwd), target, runGh, git),
          pushed: async (cwd: string) => isBranchPushed(workerWorktree(cwd), git),
          review: reviewPullRequest,
        },
      }
    : {}),
});

// 番頭の承認カードをチャンネルに出す理由: 主人は #main をチャンネルのまま読むので、スレッドの中のカードは見落とされるため
const mainChannelConversation = new ChatConversation(() => {
  const channel = bot.channel(mainChannelId);
  return { post: personas.speaking(mainPersona, (content: Parameters<ChatThread["post"]>[0]) => channel.post(content)) };
}, config.ownerId);
const mainTools = createMainToolHandlers({
  conversation: {
    post: personas.speaking(mainPersona, (text: string) => postMainText(bot.channel(mainChannelId), text)),
    reply: personas.speaking(mainPersona, (threadId: string, text: string) => postMainText(bot.thread(threadId), text)),
    // slack.client から送る理由: personas を入れてあるので、Chat SDK を通らなくても番頭の名前とアイコンが付くため
    postLayout: personas.speaking(mainPersona, (text: string, layout: unknown[]) =>
      postBlocks(slack.client, config.slack.botToken, { channel: config.slack.mainChannelId }, text, layout),
    ),
    replyLayout: personas.speaking(mainPersona, (threadId: string, text: string, layout: unknown[]) =>
      postBlocks(slack.client, config.slack.botToken, slack.decodeThreadId(threadId), text, layout),
    ),
  },
  isMainThread: (threadId) => isThreadInChannel(threadId, mainChannelId),
  onLayoutRejected: (reason) => console.warn("Slack rejected the main's blocks; posted the text instead", { reason }),
});
const postImage = createPostImageHandler({
  imagesDir,
  upload: slackImageUploader({
    // 型の代入でなく包む理由: WebClient の引数の型は banto が使う形より広く、そのままでは代入できないため
    client: slack.client as unknown as SlackFilesApi,
    token: config.slack.botToken,
    mainChannel: config.slack.mainChannelId,
    target: (threadId) => slack.decodeThreadId(threadId),
    fetch: (url, init) => fetch(url, init),
  }),
  isMainThread: (threadId) => isThreadInChannel(threadId, mainChannelId),
});
const deployRepo = config.deployRepo;
const deploy =
  deployRepo === undefined
    ? undefined
    : createDeployHandler({
        mainHead: () => remoteMainHead(git, deployRepo),
        // --no-block で頼むだけにする理由: 監督役は banto 自身を再起動するので、終わりを待つと自分の停止を待つことになるため
        startDeploy: async (sha) => void (await run("systemctl", ["--user", "start", "--no-block", `banto-deploy@${sha}.service`])),
        supervisor: new SupervisorInstaller({
          repo: deployRepo,
          sourceGitDir: config.supervisor.sourceGitDir,
          supervisorDir: config.supervisor.dir,
          unitsDir: config.supervisor.unitsDir,
          reloadUnits: async () => void (await run("systemctl", ["--user", "daemon-reload"])),
        }),
        askOwner: (sha, supervisorChanges) =>
          askOwner(
            mainChannelConversation,
            mainChannelId,
            { id: crypto.randomUUID(), toolName: "mcp__banto__deploy", input: deployCardInput(sha, supervisorChanges) },
            new AbortController().signal,
          ),
      });
const nixosRepo = config.nixosRepo;
const nixosSwitchUnit = (sha: string) => `nixos-switch@${sha}.service`;
const nixosSwitchWatcher =
  nixosRepo === undefined
    ? undefined
    : new NixosSwitchWatcher({
        unit: {
          state: async (sha) =>
            parseUnitState((await run("systemctl", ["show", "-p", "ActiveState", "-p", "Result", "-p", "InvocationID", nixosSwitchUnit(sha)])).stdout),
          // --no-block で頼むだけにする理由: switch は数分かかり、そのあいだ道具を塞ぐと番頭が止まるため。終わりは見張りが確かめる
          start: async (sha) => void (await run("systemctl", ["start", "--no-block", nixosSwitchUnit(sha)])),
          journalTail: async (sha, invocationId) => {
            const filter = invocationId === "" ? ["-u", nixosSwitchUnit(sha)] : [`_SYSTEMD_INVOCATION_ID=${invocationId}`];
            return (await run("journalctl", ["--no-pager", "-q", "-o", "cat", "-n", String(NIXOS_SWITCH_JOURNAL_LINES), ...filter])).stdout;
          },
        },
        store: new FilePendingSwitchStore(config.nixosSwitchPendingPath),
        push: (text) => mainSession.push(text, mainChannelId),
        reportFailure: personas.speaking(mainPersona, async (sha: string, log: string) => {
          const sent = await bot.channel(mainChannelId).post({ markdown: `❌ NixOS の switch（${sha.slice(0, 7)}）に失敗しました。journal の末尾をスレッドに出します` });
          // ログの中の ``` でコードブロックが閉じないよう、間を空けておく
          await postMarkdown(bot.thread(sent.threadId), ["```", log.replaceAll("```", "` ` `"), "```"].join("\n"));
        }),
        redact: (text) => redactSecrets(text, process.env),
        clock: { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
        intervalMs: NIXOS_SWITCH_POLL_MS,
        timeoutMs: NIXOS_SWITCH_TIMEOUT_MS,
      });
const nixosSwitch =
  nixosRepo === undefined || nixosSwitchWatcher === undefined
    ? undefined
    : createNixosSwitchHandler({
        mainHead: () => remoteMainHead(git, nixosRepo),
        askOwner: (sha) =>
          askOwner(
            mainChannelConversation,
            mainChannelId,
            { id: crypto.randomUUID(), toolName: "mcp__banto__nixos_switch", input: { sha } },
            new AbortController().signal,
          ),
        switcher: nixosSwitchWatcher,
      });
const BANTO_UNIT = "banto.service";
async function restartBanto(): Promise<void> {
  await run("systemctl", ["--user", "restart", "--no-block", BANTO_UNIT]);
}
function notifyMain(text: string): Promise<void> {
  return personas
    .speakAs(mainPersona, () => postMarkdown(bot.channel(mainChannelId), text))
    .then(() => {})
    .catch((error: unknown) => console.error("notifying #main about the agent definitions failed", { error }));
}
function restartDeps(): RestartDeps {
  return {
    idle: () => definitionGate.idle(),
    deployRunning,
    restart: restartBanto,
    notify: notifyMain,
    stopping: () => stopping,
    sleep: (ms) => Bun.sleep(ms),
    now: () => Date.now(),
    latch: restartLatch,
    log: (message, fields) => console.warn(message, fields),
  };
}
function restartToRecover(): Promise<RestartResult> {
  return restartForRecovery(restartDeps());
}
async function deployRunning(): Promise<boolean> {
  const { stdout } = await run("systemctl", ["--user", "list-units", "--no-legend", "--plain", "--state=active,activating,deactivating", "banto-deploy@*.service"]);
  return stdout.trim() !== "";
}
const showSettings = createShowSettingsHandler({ path: settingsPath, baseline: baselineEnv, policy: settingsPolicy, bashSandboxEnabled: settingsFileEnabled });
const changeSettings = createChangeSettingsHandler({
  path: settingsPath,
  appliedPath: join(dirname(config.sessionStorePath), "settings-applied.json"),
  baseline: baselineEnv,
  policy: settingsPolicy,
  validateConfig: (env) => void loadWorkerConfig(env),
  checkReadPath: checkReadPathOnDisk,
  log: (message, fields) => console.log(message, fields),
  deployRunning,
  askOwner: (input) =>
    askOwner(mainChannelConversation, mainChannelId, { id: crypto.randomUUID(), toolName: "mcp__banto__change_settings", input }, new AbortController().signal),
  // --no-block で頼むだけにする理由: 立ち上げ直しは banto 自身を止めるので、終わりを待つと自分の停止を待つことになるため。
  // 止めるのは SIGTERM で、デプロイのときと同じ停止（担当を待って、承認待ちを取り消す）と、立ち上がったあとの再開に乗る
  restart: async () => void (await run("systemctl", ["--user", "restart", "--no-block", BANTO_UNIT])),
  maxCardChars: INPUT_PREVIEW_LIMIT,
  bashSandboxEnabled: settingsFileEnabled,
});
const delegate = createDelegateHandler({
  postRequest: personas.speaking(mainPersona, async (text: string) => {
    // 長い依頼は頭だけをトップレベルに出し、続きをそのスレッドに書く。依頼 1 つにつきスレッドを 1 つにするため
    const [head = "", ...rest] = splitForMessage(text, DEFAULT_MESSAGE_LIMIT);
    const sent = await bot.channel(workerChannelId).post({ markdown: head });
    // スレッドの ID が取れないと、手代を記録の投稿と別の場所で動かすことになるので、始めずに止める
    if (!isThreadInChannel(sent.threadId, workerChannelId)) throw new Error(`#worker の投稿からスレッドを特定できませんでした: ${sent.threadId}`);
    for (const piece of rest) await bot.thread(sent.threadId).post({ markdown: piece });
    return sent.threadId;
  }),
  noteInThread: personas.speaking(mainPersona, (threadId: string, text: string) => postMarkdown(bot.thread(threadId), text)),
  delegate: (threadId, target, prompt) => router.delegate(threadId, target, prompt),
  track: (threadId) => delegatedWorkers.track(threadId),
});
const continueWorker = createContinueHandler({
  check: (threadId) => router.checkContinue(threadId),
  noteInThread: personas.speaking(mainPersona, (threadId: string, text: string) => postMarkdown(bot.thread(threadId), text)),
  continueThread: (threadId, prompt) => router.continueDelegated(threadId, prompt),
  track: (threadId) => delegatedWorkers.track(threadId),
});
const chiefTools = keepTools(chiefBantoTools({
  reply: mainTools.reply,
  post: mainTools.post,
  postImage,
  delegate,
  continueWorker,
  answer: delegatedWorkers.answer,
  showSettings,
  changeSettings,
  ...(deploy === undefined ? {} : { deploy }),
  ...(nixosSwitch === undefined ? {} : { nixosSwitch }),
  blocks: { schema: slackBlocksSchema, note: BLOCKS_TOOL_NOTE },
}), chiefToolsAtStart.banto);
const bantoTools = createSdkMcpServer({ name: "banto", tools: chiefTools });
// 担当の人格も起動のときに読む理由: 止まっていたあいだの書き換えを、担当が最初に動くのを待たずに主人へ知らせるため
const [chiefPersona] = await Promise.all([personaFiles.get("chief"), personaFiles.get("developer")]);
const mainStatus = new MainStatus({
  surface: { post: personas.speaking(mainPersona, planStatusSurface(slack.client, { channel: config.slack.mainChannelId, token: config.slack.botToken }).post) },
  minIntervalMs: MAIN_STATUS_INTERVAL_MS,
  clock: { now: () => Date.now(), sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
  // 様子の表示は補助なので、出せなくても番頭は止めない
  onError: (error) => console.warn("main status failed", { error }),
});
const mainSession = new MainSession({
  // SDK の型は banto が使わない項目まで持つため、使う部分だけを MainQuery として渡す
  query: query as unknown as MainQuery,
  env: process.env,
  cwd: config.main.cwd,
  stateLocations: mainStateLocations(),

  state: { sessionId: mainState.sessionId, saveSessionId: (sessionId) => mainState.saveSessionId(sessionId) },
  newSessionId: () => crypto.randomUUID(),
  mcpServers: { banto: bantoTools },
  // deploy と nixos_switch も入れる理由: どちらも道具の中で主人に尋ねるので、SDK の側でも尋ねるとカードが 2 枚出て、分類器に断られることもあるため
  // delegate と continue を入れる理由: 依頼そのものは手代を動かすだけで、手代の操作はそれぞれ手代のスレッドで承認を通るため。
  // continue で番頭ができることは、delegate で新しい手代に同じ文を渡すのと変わらない（ADR-0028）
  // answer を入れる理由: 相談への答えは手代の操作を許すものではないため（ADR-0007）。
  // 手代は auto で動き、分類器が通した操作は主人のカードを通らないので、答えの値と手代の役割の文で「主人の承認ではない」と示している
  // （MAIN_ANSWER_MARK、WORKER_BASE_INSTRUCTIONS）
  // post_image を入れる理由: 上げられるのは番頭の画像の置き場の中の画像だけで、それ以外は道具の中で断るため（ADR-0023）
  // settings を入れる理由: 許可リストの鍵の値を読むだけで、何も書き換えないため。change_settings を入れる理由は deploy と同じ（道具の中で主人に尋ねる。ADR-0033）
  allowedTools: bantoAllowedTools(chiefTools),
  disallowedTools: [...chiefToolsAtStart.disallow],
  // 起動のときに一度だけ読む理由: チーフは 1 つの長いセッションで、役割の文はセッションを始めるときにしか渡せないため
  appendSystemPrompt: withPersona(mainInstructions(agentDefinitions.chief), chiefPersona, { editableDir: config.personasDir }),
  askApproval: (request, signal) => askOwner(mainChannelConversation, mainChannelId, request, signal),
  claudeExecutable: config.claudeExecutable,
  status: mainStatus,
  ...(mainSandbox === undefined ? {} : { sandbox: mainSandbox }),
});
const inbox = new MainInbox({ trustedAuthorIds, session: mainSession, state: mainState });
const deployResults = new DeployResultWatcher({ path: config.deployResultPath, push: (text) => mainSession.push(text, mainChannelId) });

function incoming(channelId: string, threadId: string, message: Message): IncomingChatMessage {
  return {
    channelId,
    threadId,
    messageId: message.id,
    authorId: message.author.userId,
    authorIsBot: message.author.isBot,
    authorIsMe: message.author.isMe,
    text: message.text,
  };
}

async function catchUpMain(): Promise<void> {
  const cursor = mainState.cursor;
  // 初めて動くときに取り戻さない理由: 番頭が生まれる前の投稿は、番頭に宛てたものではないため
  if (cursor === undefined) return;
  const missed = await fetchMessagesSince(slack, mainChannelId, cursor);
  const messages = missed
    .map((message) => toMainMessage(incoming(mainChannelId, message.threadId, message), mainChannelId))
    .filter((message): message is MainMessage => message !== undefined);
  await inbox.receive(messages);
}

let caughtUp: Promise<void> = Promise.resolve();

function onMessage(thread: Thread, message: Message): void {
  const chatMessage = incoming(thread.channelId, thread.id, message);
  const mainMessage = toMainMessage(chatMessage, mainChannelId);
  if (mainMessage !== undefined) {
    // 取り戻しのあとに渡す理由: 止まっていた間の投稿より先に新しい投稿が届くと、番頭が順番を取り違え、読んだ位置も巻き戻るため
    caughtUp.then(() => inbox.receive([mainMessage])).catch((error: unknown) => console.error("main inbox failed", { error }));
    return;
  }
  const workerMessage = toWorkerMessage(chatMessage, workerChannelId);
  if (workerMessage === undefined) return;
  // 待たずに戻る理由: 手代は数分かかることがあり、その間ハンドラを塞ぐと同じスレッドの返信が後回しや取りこぼしになるため。
  // 同じスレッドの直列化は WorkQueue が持つ。
  router.handle(workerMessage).catch((error: unknown) => console.error("worker failed", { threadId: workerMessage.threadId, error }));
}

async function keepMainRunning(): Promise<void> {
  while (true) {
    const outcome = await mainSession.run();
    if (outcome.kind === "stopped") return;
    console.error("main session ended", outcome);
    if (outcome.kind === "refused") return;
    await new Promise((resolve) => setTimeout(resolve, MAIN_RESTART_DELAY_MS));
  }
}

bot.onNewMessage(onMessage);
bot.onNewMention(onMessage);
bot.onAction([APPROVE_ACTION_ID, DENY_ACTION_ID], async (event) => {
  if (event.value === undefined) return;
  const result = approvals.decide(event.value, event.user.userId, event.actionId === APPROVE_ACTION_ID ? "allow" : "deny");
  if (result !== "accepted") console.warn("approval action ignored", { result, userId: event.user.userId });
});

// 手代と同じキューを使う理由: 動いている・承認や相談を待っている手代の worktree を消さず、片付け中に届いた返信を後に回すため
const worktreeSweeper = new WorktreeSweeper({ sessions, queue: workQueue, workspaces, idleMs: config.worktreeIdleMs, now: () => Date.now() });

let stopping = false;
let deployResultTimer: ReturnType<typeof setInterval> | undefined;
let worktreeSweepTimer: ReturnType<typeof setInterval> | undefined;

function logSweepResult({ threadId, cwd, result }: SweepResult): void {
  if (result.kind === "removed") console.log("worktree removed; the branch is kept", { threadId, cwd, unpushedCommits: result.unpushedCommits });
  else if (result.kind === "kept") console.log("worktree kept", { threadId, cwd, reason: result.reason });
  else console.warn("worktree sweep failed", { threadId, cwd, error: result.error });
}

function sweepWorktrees(): void {
  worktreeSweeper
    .sweep()
    .then((results) => {
      results.forEach(logSweepResult);
      if (results.length > 0) console.log("worktree sweep finished", summarizeSweep(results));
    })
    .catch((error: unknown) => console.error("worktree sweep failed", { error }));
}

/**
 * 最後に回復のために立ち上げ直した時刻を置く場所。state の外（$XDG_RUNTIME_DIR の下）に置く理由: state が読めないときにも読み書きでき、再起動のたびに消える場所で十分なため。
 * 無ければ undefined を返し、呼び出し側は立ち上げ直さない（周期的な立ち上げ直しを確かめられないため）
 */
function recoveryStampPath(): string | undefined {
  return runtimePath("agent-definitions-recovered-at");
}

/** $XDG_RUNTIME_DIR/banto/ の下のパス。無ければ undefined */
function runtimePath(name: string): string | undefined {
  const runtime = process.env.XDG_RUNTIME_DIR;
  return runtime === undefined || runtime === "" ? undefined : join(runtime, "banto", name);
}

function logRecoveredRun(run: RecoveredRun): void {
  if (run.kind === "reported") {
    console.warn("worker stopped in review; reported without resuming", { threadId: run.threadId });
    return;
  }
  if (run.kind === "held") {
    console.warn("interrupted worker held; the agent definitions record is broken or unreadable", { threadId: run.threadId });
    return;
  }
  if (run.kind === "interrupted") {
    console.warn("interrupted worker not resumed", { threadId: run.threadId, reason: run.reason });
    return;
  }
  console.log("interrupted worker resumed", { threadId: run.threadId });
  run.done.catch((error: unknown) => console.error("worker failed", { threadId: run.threadId, error }));
}

function sweepImages(): void {
  sweepOldImages(imagesDir, { now: Date.now(), maxAgeMs: MAIN_IMAGE_MAX_AGE_MS })
    .then((removed) => removed.length > 0 && console.log("old images removed", { count: removed.length }))
    .catch((error: unknown) => console.error("image sweep failed", { error }));
}

function checkDeployResult(): void {
  deployResults.check().catch((error: unknown) => console.error("deploy result check failed", { error }));
}

async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log("banto stopping", { signal });
  clearInterval(deployResultTimer);
  // 見張りの記録は残すので、立ち上がり直したあとに続きを見張る
  nixosSwitchWatcher?.stop();
  clearInterval(worktreeSweepTimer);
  worktreeSweeper.stop();
  await rm(config.readyPath, { force: true });
  const drained = router.shutdown();
  // 承認待ちを取り消す理由: 主人がいないと承認は決まらず、待つと再起動が止まったままになるため。取り消した操作は実行しない
  approvals.cancelAll();
  delegatedWorkers.cancelQuestions();
  mainSession.stop();
  const result = await stopWorkers(
    {
      drain: drained,
      abortWorkers: () => {
        console.warn("workers did not stop in time; aborting them", { waitedMs: SHUTDOWN_TIMINGS.drainMs });
        router.abortWorkers();
      },
      stopChildren: async () => {
        const stopped = await stopDescendants(process.pid, { graceMs: CHILD_STOP_GRACE_MS });
        if (stopped.terminated > 0) console.log("child processes stopped", stopped);
      },
    },
    SHUTDOWN_TIMINGS,
  );
  // 打ち切りを error にする理由: 終了コードは 0 のままなので、中断に応じない担当がいたことを journald の優先度で拾えるようにするため
  if (result === "forced") console.error("banto stopped without waiting for some workers", { workers: result });
  else console.log("banto stopped", { workers: result });
  process.exit(0);
}

installProcessGuards(process, { log: (message, error) => console.error(message, { error }), exit: (code) => process.exit(code) });
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// Slack の受信より前に、待って補う理由: 補う前に continue や主人の返信が届くと、前の版のスレッドを印が無いまま扱うため。
// 補いを continue の確かめの経路に入れない理由は backfill.ts に書いた
// 失敗しても起動を止めない理由: 止めると監督役が再起動を繰り返すだけで、補えなかった分は次の起動でまた補えるため
await backfillDelegatedRuns({ runs: workerRuns, sessions, allowedOrgs: config.allowedOrgs, worktreesRoot: config.worktreesRoot }).catch((error: unknown) =>
  console.error("backfilling worker runs failed", { error }),
);
await bot.initialize();
slackReady();
// 待たない理由: カードの答えは主人がいるときにしか出ず、起動を止めないため。許されるまでは前の値のまま動く
void definitionGate.review().catch((error: unknown) => console.error("reviewing the agent definitions failed", { error }));
// 記録が読めないあいだは、書かずに読み直し、読めるようになったら立ち上げ直す。ここで始める理由: stopping を宣言したあとに呼ぶため
if ((await definitionStore.load().catch(() => undefined))?.kind === "unreadable") {
  void watchUnreadableRecord({
    probe: () => definitionStore.probe(),
    sleep: (ms) => Bun.sleep(ms),
    stopping: () => stopping,
    now: () => Date.now(),
    readLastRecovery: async () => {
      const path = recoveryStampPath();
      if (path === undefined) return "unavailable";
      const text = await readFile(path, "utf8").catch(() => undefined);
      const at = text === undefined ? Number.NaN : Number(text);
      return Number.isFinite(at) ? at : undefined;
    },
    writeLastRecovery: async (at) => {
      const path = recoveryStampPath();
      if (path === undefined) throw new Error("XDG_RUNTIME_DIR is not set");
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, String(at));
    },
    restartForRecovery: restartToRecover,
    notify: notifyMain,
    log: (message, fields) => console.warn(message, fields),
  })
    .then((result) => console.warn("probing the unreadable agent definitions record ended", { result }))
    .catch((error: unknown) => console.error("probing the unreadable agent definitions record failed", { error }));
}
try {
  slackTeamId = (await slack.client.auth.test({ token: config.slack.botToken })).team_id;
} catch (error) {
  console.warn("could not resolve the Slack team; worker progress cards are disabled", { error });
}
// 前の banto がレビューの途中で止まると、使い捨ての checkout と git の worktree の登録が残る。
// 再開より先に一覧だけ取る理由: 再開したレビューが作る置き場所を、片付けに巻き込まないため
const reviewLeftovers = await listReviewLeftovers(config.reviewsRoot).catch((error: unknown) => {
  console.error("listing review leftovers failed", { error });
  return [];
});
// 番頭を動かす前に再開する理由: 番頭が動き出してすぐ、待っていた手代を再開したか止まったかを踏まえて主人と話せるようにするため
await router
  .recover()
  .then((recovered) => recovered.forEach(logRecoveredRun))
  .catch((error: unknown) => console.error("recovering interrupted workers failed", { error }));
if (sessionStoreCorruption !== undefined) mainSession.push(sessionStoreCorruptionNotice(sessionStoreCorruption), mainChannelId);
if (settingsRecovery !== undefined) {
  mainSession.push(settingsRecoveryNotice(settingsRecovery), mainChannelId);
  // チーフを通さず #main にも出し、届いてから記録を消す理由: push はメモリに積むだけで、チーフが読む前に banto が落ちると知らせが消えるため。
  // 届かなければ記録を残し、次に立ち上がったときにもう一度知らせる
  void personas
    .speakAs(mainPersona, () => postMarkdown(bot.channel(mainChannelId), settingsRecoveryOwnerMessage(settingsRecovery)))
    .then(() => clearSettingsRecovery(settingsPath))
    .catch((error: unknown) => console.error("settings recovery notice failed; will retry on next start", { error }));
}
if (settingsFileIgnored) {
  void personas
    .speakAs(mainPersona, () => postMarkdown(bot.channel(mainChannelId), settingsIgnoredOwnerMessage(settingsPath)))
    .catch((error: unknown) => console.error("settings ignored notice failed", { error }));
}
if (settingsEditedOutside !== undefined) {
  mainSession.push(settingsEditedOutsideNotice(settingsEditedOutside), mainChannelId);
  // 退避の知らせと同じく、#main に届いてから承認の記録を今の中身にする。届かなければ次の起動でもう一度知らせる
  void personas
    .speakAs(mainPersona, () => postMarkdown(bot.channel(mainChannelId), settingsEditedOutsideOwnerMessage(settingsEditedOutside)))
    .then(() => acknowledgeSettingsEdit(settingsPath))
    .catch((error: unknown) => console.error("settings edited-outside notice failed; will retry on next start", { error }));
}
// 立ち上げ直しの前に change_settings が残した記録。道具の結果がチーフに届く前に止まっても、反映したことを知らせるため
await takeSettingsApplied(join(dirname(config.sessionStorePath), "settings-applied.json"))
  .then((notice) => notice !== undefined && mainSession.push(notice, mainChannelId))
  .catch((error: unknown) => console.error("settings applied notice failed", { error }));
caughtUp = catchUpMain().catch((error: unknown) => console.error("main catch-up failed", { error }));
void keepMainRunning();
// 起動時に一度読むだけにしない理由: 監督役が結果を書くのは本体が ready を書いて 30 秒様子を見たあとで、起動した時点ではまだ無いため。
// fs.watch を使わない理由: まだ無いファイルは見張れず、state のディレクトリを見張ると番頭の状態ファイルの書き換えでも起きるため。5 秒おきに 1 回読むだけなら軽い
checkDeployResult();
deployResultTimer = setInterval(checkDeployResult, DEPLOY_RESULT_POLL_MS);
// switch の途中で banto が再起動しても（switch が banto を入れ替えることもある）、終わりを番頭に知らせるため
void nixosSwitchWatcher
  ?.resume()
  .then((watches) => watches.forEach((done) => done.catch((error: unknown) => console.error("nixos switch watch failed", { error }))))
  .catch((error: unknown) => console.error("resuming nixos switch watches failed", { error }));
// 起動時にも走らせる理由: デプロイで頻繁に再起動しても、止まっていた間に期限を過ぎた分をすぐ片付けられるようにするため
sweepWorktrees();
sweepImages();
// 画像の片付けも同じ間隔で回す理由: 期限が日の単位なので、1 時間より細かく見ても消える時刻はほとんど変わらないため
worktreeSweepTimer = setInterval(() => {
  sweepWorktrees();
  sweepImages();
}, WORKTREE_SWEEP_INTERVAL_MS);
await mkdir(dirname(config.readyPath), { recursive: true });
await writeFile(config.readyPath, JSON.stringify({ pid: process.pid, cwd: process.cwd(), startedAt: new Date().toISOString() }));
console.log("banto started");
// ready のあとで片付ける理由: git が止まると片付けが長引き、監督役が ready を待つ期限を超えて、起動の失敗とみなされうるため
void cleanupReviewLeftovers(reviewLeftovers, git)
  .then((removed) => removed > 0 && console.log("review leftovers removed", { count: removed }))
  .catch((error: unknown) => console.error("cleaning up review leftovers failed", { error }));
