import { join } from "node:path";
import type { MirrorRepo } from "./review-mirror";
import { parseReviewerPluginRepo } from "./reviewer-plugin";

export type WorkerConfig = {
  ownerId: string;
  slack: {
    botToken: string;
    appToken: string;
    channelId: string;
    mainChannelId: string;
    /** 番頭と手代の投稿に出す名前とアイコン（ADR-0014） */
    personas: { main: SlackPersona; worker: SlackPersona };
  };
  reposRoot: string;
  allowedOrgs: ReadonlySet<string>;
  maxConcurrency: number;
  /** 手代が最後に動いてから、worktree を片付けるまでの長さ（ADR-0015） */
  worktreeIdleMs: number;
  /** 番頭が頼んだ手代の PR を、番頭に渡す前に webapp-review にかけるか（ADR-0026） */
  reviewEnabled: boolean;
  sessionStorePath: string;
  worktreesRoot: string;
  /** レビュー役の使い捨ての checkout を置く場所（ADR-0026）。手代の sandbox から読めない state の下 */
  reviewsRoot: string;
  /**
   * レビューの材料と使い捨ての checkout の元にする、banto 専用の bare clone を置く場所（ADR-0026）。
   * reviewsRoot と分ける理由: reviewsRoot は起動のたびに中身をすべて消すが、bare clone は取り直しを減らすために残すため
   */
  reviewMirrorsRoot: string;
  /**
   * レビュー役に渡す webapp-review を取るリポジトリ（owner/name）と、その main を取る bare clone の置き場所（ADR-0030）。
   * repo が無いのは、レビューが off のときだけ。
   * mirrorsRoot を reviewMirrorsRoot の下の . で始まる名前にする理由: GitHub の owner は . で始まらないので、
   * レビューする PR の mirror と場所が重ならず、番頭の書き込みを断る review-mirrors の規則がそのまま効くため
   */
  reviewerPlugin: { repo?: MirrorRepo; mirrorsRoot: string };
  main: { cwd: string; statePath: string };
  /** 起動して接続できたことを監督役に知らせるファイル（ADR-0009） */
  readyPath: string;
  /** 監督役がデプロイの結果を残すファイル。deploy/banto-deploy の result_file と同じ場所（ADR-0012） */
  deployResultPath: string;
  /** 見張っている途中の NixOS の switch。再起動しても見張りを続けるために残す（ADR-0020） */
  nixosSwitchPendingPath: string;
  /** 監督役の置き場所（ADR-0017）。入れる先は deploy/install.sh と同じ */
  supervisor: { dir: string; unitsDir: string; sourceGitDir: string };
  deployRepo?: string;
  /** 主人の NixOS 設定のリポジトリ（ADR-0020）。無ければ番頭に nixos_switch の道具を出さない */
  nixosRepo?: string;
  claudeExecutable?: string;
  /** Bash の sandbox（ADR-0021）。BANTO_BASH_SANDBOX=on のときだけある */
  bashSandbox?: BashSandboxConfig;
};

/** 主人が env で足す、番頭と手代それぞれの sandbox の許可。既定の許可は bash-sandbox.ts が持つ。 */
export type BashSandboxConfig = {
  main: { extraDomains: string[] };
  worker: { extraDomains: string[]; extraReadPaths: string[] };
};

export type SlackPersona = { username: string; iconEmoji: string };

type Env = Record<string, string | undefined>;

const REQUIRED_KEYS = [
  "BANTO_OWNER_SLACK_USER_ID",
  "BANTO_SLACK_BOT_TOKEN",
  "BANTO_SLACK_APP_TOKEN",
  "BANTO_WORKER_SLACK_CHANNEL_ID",
  "BANTO_MAIN_SLACK_CHANNEL_ID",
  "BANTO_WORKER_REPOS_ROOT",
  "BANTO_WORKER_ALLOWED_ORGS",
] as const;

const DEFAULT_MAX_CONCURRENCY = 3;
// 3 日: PR のレビューが返るまでの数日は残したいが、片付けても作り直して続けられるので長くは要らない
const DEFAULT_WORKTREE_IDLE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export function loadWorkerConfig(env: Env): WorkerConfig {
  const missing = REQUIRED_KEYS.filter((key) => !env[key]);
  if (missing.length > 0) throw new Error(`missing required env: ${missing.join(", ")}`);
  const required = (key: (typeof REQUIRED_KEYS)[number]) => env[key] as string;

  return {
    ownerId: required("BANTO_OWNER_SLACK_USER_ID"),
    slack: {
      botToken: required("BANTO_SLACK_BOT_TOKEN"),
      appToken: required("BANTO_SLACK_APP_TOKEN"),
      channelId: required("BANTO_WORKER_SLACK_CHANNEL_ID"),
      mainChannelId: required("BANTO_MAIN_SLACK_CHANNEL_ID"),
      personas: {
        main: persona(env, "BANTO_MAIN_SLACK", { username: "番頭", iconEmoji: ":older_man:" }),
        worker: persona(env, "BANTO_WORKER_SLACK", { username: "手代", iconEmoji: ":boy:" }),
      },
    },
    reposRoot: required("BANTO_WORKER_REPOS_ROOT"),
    allowedOrgs: parseAllowedOrgs(required("BANTO_WORKER_ALLOWED_ORGS")),
    maxConcurrency: parseMaxConcurrency(env.BANTO_WORKER_MAX_CONCURRENCY),
    worktreeIdleMs: parseWorktreeIdleDays(env.BANTO_WORKER_WORKTREE_IDLE_DAYS) * DAY_MS,
    reviewEnabled: parseReviewSwitch(env.BANTO_WORKER_REVIEW),
    sessionStorePath: join(stateDir(env), "worker-sessions.json"),
    worktreesRoot: join(stateDir(env), "worktrees"),
    reviewsRoot: join(stateDir(env), "reviews"),
    reviewMirrorsRoot: join(stateDir(env), "review-mirrors"),
    reviewerPlugin: {
      ...reviewerPluginRepo(env.BANTO_REVIEWER_PLUGIN_REPO, parseReviewSwitch(env.BANTO_WORKER_REVIEW)),
      mirrorsRoot: join(stateDir(env), "review-mirrors", ".reviewer-plugin"),
    },
    // 番頭の作業ディレクトリをリポジトリの外の動かない場所に置く理由: セッションの記録は作業ディレクトリごとに保存され、同じ場所でないと再開できないため
    main: { cwd: join(stateDir(env), "main"), statePath: join(stateDir(env), "main-state.json") },
    readyPath: join(stateDir(env), "ready.json"),
    deployResultPath: join(stateDir(env), "deploy-result.json"),
    nixosSwitchPendingPath: join(stateDir(env), "nixos-switch-pending.json"),
    supervisor: {
      // BANTO_STATE_DIR に従わない理由: unit が監督役を %h/.local/state/banto/supervisor から起こし、install.sh も XDG_STATE_HOME だけを見るため
      dir: join(env.XDG_STATE_HOME || join(env.HOME ?? "", ".local", "state"), "banto", "supervisor"),
      unitsDir: join(env.XDG_CONFIG_HOME || join(env.HOME ?? "", ".config"), "systemd", "user"),
      // 監督役の bare repo を使い回す理由: 同じ origin を二重に clone しないため
      sourceGitDir: join(stateDir(env), "source.git"),
    },
    ...(env.BANTO_DEPLOY_REPO ? { deployRepo: env.BANTO_DEPLOY_REPO } : {}),
    ...(env.BANTO_NIXOS_REPO ? { nixosRepo: env.BANTO_NIXOS_REPO } : {}),
    ...(env.BANTO_CLAUDE_EXECUTABLE ? { claudeExecutable: env.BANTO_CLAUDE_EXECUTABLE } : {}),
    ...(parseBashSandboxSwitch(env.BANTO_BASH_SANDBOX) ? { bashSandbox: bashSandboxConfig(env) } : {}),
  };
}

// 無いか形の違う値で起動をやめる理由: そのまま動くと、レビューがすべて失敗になってから気づくことになるため
function reviewerPluginRepo(value: string | undefined, reviewEnabled: boolean): { repo?: MirrorRepo } {
  if (!value) {
    if (reviewEnabled) throw new Error("BANTO_REVIEWER_PLUGIN_REPO is required while BANTO_WORKER_REVIEW is on");
    return {};
  }
  const repo = parseReviewerPluginRepo(value);
  if (repo === undefined) throw new Error(`BANTO_REVIEWER_PLUGIN_REPO must be owner/name: ${value}`);
  return { repo };
}

// 既定を on にする理由: 主人の方針で、手代の PR は主人に見せる前に必ず webapp-review を通すため。
// off にできるようにする理由: レビューの段が壊れたときに、デプロイし直さずに env だけで止めて、番頭のレビューに戻すため
function parseReviewSwitch(value: string | undefined): boolean {
  if (!value || value === "on") return true;
  if (value === "off") return false;
  throw new Error(`BANTO_WORKER_REVIEW must be on or off: ${value}`);
}

// 既定を off にする理由: ホストに bubblewrap と socat が入るまで、番頭も手代も動かなくなるため（ADR-0021）
function parseBashSandboxSwitch(value: string | undefined): boolean {
  if (!value || value === "off") return false;
  if (value === "on") return true;
  throw new Error(`BANTO_BASH_SANDBOX must be on or off: ${value}`);
}

function bashSandboxConfig(env: Env): BashSandboxConfig {
  const readPaths = commaList(env.BANTO_WORKER_BASH_SANDBOX_READ_PATHS);
  // ~ や相対パスを断る理由: sandbox の設定では ~ や相対の意味が設定の層ごとに変わり、思った場所を指さないことがあるため
  const relative = readPaths.filter((path) => !path.startsWith("/"));
  if (relative.length > 0) throw new Error(`BANTO_WORKER_BASH_SANDBOX_READ_PATHS must list absolute paths: ${relative.join(", ")}`);
  return {
    main: { extraDomains: commaList(env.BANTO_MAIN_BASH_SANDBOX_DOMAINS) },
    worker: { extraDomains: commaList(env.BANTO_WORKER_BASH_SANDBOX_DOMAINS), extraReadPaths: readPaths },
  };
}

function commaList(value: string | undefined): string[] {
  return (value ?? "").split(",").map((item) => item.trim()).filter((item) => item !== "");
}

function parseAllowedOrgs(value: string): ReadonlySet<string> {
  const orgs = value.split(",").map((org) => org.trim().toLowerCase()).filter((org) => org !== "");
  if (orgs.length === 0) throw new Error(`BANTO_WORKER_ALLOWED_ORGS must list at least one org: ${value}`);
  return new Set(orgs);
}

// Slack の絵文字の名前に使える文字。囲みのコロンが無いと Slack はアイコンとして読まないので、起動時に気づけるようにする
const ICON_EMOJI_PATTERN = /^:[a-z0-9_+'-]+:$/;

function persona(env: Env, prefix: string, fallback: SlackPersona): SlackPersona {
  const iconKey = `${prefix}_ICON_EMOJI`;
  const iconEmoji = env[iconKey] || fallback.iconEmoji;
  if (!ICON_EMOJI_PATTERN.test(iconEmoji)) throw new Error(`${iconKey} must look like :emoji_name:: ${iconEmoji}`);
  return { username: env[`${prefix}_USERNAME`] || fallback.username, iconEmoji };
}

function parseMaxConcurrency(value: string | undefined): number {
  if (!value) return DEFAULT_MAX_CONCURRENCY;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`BANTO_WORKER_MAX_CONCURRENCY must be a positive integer: ${value}`);
  return parsed;
}

function parseWorktreeIdleDays(value: string | undefined): number {
  if (!value) return DEFAULT_WORKTREE_IDLE_DAYS;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`BANTO_WORKER_WORKTREE_IDLE_DAYS must be a positive number: ${value}`);
  return parsed;
}

function stateDir(env: Env): string {
  if (env.BANTO_STATE_DIR) return env.BANTO_STATE_DIR;
  if (env.XDG_STATE_HOME) return join(env.XDG_STATE_HOME, "banto");
  return join(env.HOME ?? "", ".local", "state", "banto");
}
