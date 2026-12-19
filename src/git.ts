import { spawn } from "node:child_process";
import { join } from "node:path";

/**
 * banto のプロセスで git を呼ぶときの、リポジトリの場所。git に探させずに環境変数で名指す。
 * 探させない理由: 手代が書ける場所（worktree の .git のファイルや、.git の中の commondir）で、別の .git とその設定へ向けられうるため
 */
export type GitRepo = { gitDir: string; commonDir?: string; workTree?: string };

/**
 * signal が来たら、期限切れと同じくプロセスグループごと止めて投げる。
 * httpLowSpeedTimeSeconds は HTTP で何も流れないまま待つ秒数（GIT_HTTP_LOW_SPEED_TIME）。渡さなければ既定の 60 秒
 */
export type GitOptions = { cwd: string; repo?: GitRepo; timeout?: number; encoding?: "utf8"; signal?: AbortSignal; httpLowSpeedTimeSeconds?: number };

/** 固めた git を 1 回呼び、stdout を返す。失敗したら stderr を添えて投げる */
export type Git = (args: string[], options: GitOptions) => Promise<string>;

/** git が必ず知っている空のツリー */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * banto が呼ぶ git にいつも付ける設定（ADR-0026）。
 * 手代は sandbox の中から checkout の .git に書けるので、そこの設定や hook が banto のプロセス（sandbox の外）で動かないようにする。
 * LFS の filter を名指しで空にする理由: 主人の設定にある filter で、checkout が git-lfs を動かさないようにするため。
 * ほかの名前の filter は、configuredFilterOverrides で設定から拾って空にする。
 * submodule に入らない理由: submodule の gitdir は手代が決められる場所にあり、その設定の filter の名前はここで拾えないため。
 * diff.ignoreSubmodules=dirty は既定値にすぎず、作業ツリーの .gitmodules の submodule.<name>.ignore で上書きされうる。
 * 上書きされない守りは、createGit が作業ツリーと比べるサブコマンドに付ける --ignore-submodules=dirty（withSubmoduleBoundary）
 */
export const HARDENED_GIT_CONFIG: readonly string[] = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "core.attributesFile=/dev/null",
  "filter.lfs.smudge=",
  "filter.lfs.clean=",
  "filter.lfs.process=",
  "filter.lfs.required=false",
  "protocol.ext.allow=never",
  "diff.ignoreSubmodules=dirty",
  "status.submoduleSummary=false",
  "submodule.recurse=false",
  "fetch.recurseSubmodules=false",
];

export function hardenedGitArgs(args: readonly string[]): string[] {
  return [...HARDENED_GIT_CONFIG.flatMap((pair) => ["-c", pair]), ...args];
}

// banto のプロセスの環境から外す git の変数。リポジトリの場所と設定を、ここで決めた値だけにするため
const LOCATION_AND_CONFIG_ENV = /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG.*|ATTR.*)$/;

// まったく流れないまま 60 秒で git の HTTP が自分で抜ける。下限を上げない理由: GitHub が pack を用意するあいだは何も流れず、その途中で切れるため
const HTTP_LOW_SPEED_ENV = { GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "60" };
// ssh が応えない相手を待ち続けないようにする。繋がるまで 30 秒、繋がったあとは 15 秒おきに 4 回応えなければ抜ける
export const SSH_WITH_TIMEOUTS = "ssh -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4";

export type HardenedGitEnvOptions = {
  /** 設定に core.sshCommand があるか。あれば GIT_SSH_COMMAND で上書きしない（主人の決めた ssh を使わせるため） */
  sshCommandConfigured?: boolean;
  /** HTTP で何も流れないまま待つ秒数。渡さなければ HTTP_LOW_SPEED_ENV の秒数 */
  httpLowSpeedTimeSeconds?: number;
};

/**
 * 固めた git に渡す環境変数。
 * GIT_ATTR_SOURCE を空のツリーにする理由: checkout や status で、木の .gitattributes（手代の書いた PR の中身）を読ませないため。
 * core.attributesFile だけでは、木の .gitattributes と .git/info/attributes が残る。
 * .git/info/attributes は手代の sandbox で書けなくし（bash-sandbox.ts）、そこから名指せる filter は configuredFilterOverrides で空にする
 */
export function hardenedGitEnv(env: Record<string, string | undefined>, repo?: GitRepo, overrides: readonly [string, string][] = [], options: HardenedGitEnvOptions = {}): Record<string, string> {
  const base = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !LOCATION_AND_CONFIG_ENV.test(entry[0])));
  const ownSsh = options.sshCommandConfigured === true || base.GIT_SSH_COMMAND !== undefined || base.GIT_SSH !== undefined;
  return {
    ...base,
    ...HTTP_LOW_SPEED_ENV,
    ...(options.httpLowSpeedTimeSeconds === undefined ? {} : { GIT_HTTP_LOW_SPEED_TIME: String(options.httpLowSpeedTimeSeconds) }),
    ...(ownSsh ? {} : { GIT_SSH_COMMAND: SSH_WITH_TIMEOUTS }),
    // C にする理由: "is not a working tree" などの英語のメッセージで分岐するので、主人のロケールで訳されると判定が外れるため
    LC_ALL: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_ATTR_SOURCE: EMPTY_TREE,
    GIT_TERMINAL_PROMPT: "0",
    ...(repo === undefined ? {} : repoEnv(repo)),
    // GIT_CONFIG_COUNT で渡す理由: filter の名前は手代が決めうるので、-c の「名前=値」の形では = や改行を含む名前を正しく渡せないため
    GIT_CONFIG_COUNT: String(overrides.length),
    ...Object.fromEntries(overrides.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
  };
}

function repoEnv({ gitDir, commonDir, workTree }: GitRepo): Record<string, string> {
  return { GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir ?? gitDir, ...(workTree === undefined ? {} : { GIT_WORK_TREE: workTree }) };
}

/** 主人の作業場所の checkout（.git がディレクトリのもの） */
export function checkoutRepo(checkout: string): GitRepo {
  const gitDir = join(checkout, ".git");
  return { gitDir, commonDir: gitDir, workTree: checkout };
}

export function bareRepo(gitDir: string): GitRepo {
  return { gitDir, commonDir: gitDir };
}

/** checkout から git worktree add で作った worktree。name は .git/worktrees の下の名前（作った場所の basename） */
export function linkedWorktreeRepo(checkout: string, name: string, worktree: string): GitRepo {
  const commonDir = join(checkout, ".git");
  return { gitDir: join(commonDir, "worktrees", name), commonDir, workTree: worktree };
}

const FILTER_COMMAND_KEY = /^filter\.(.+)\.(?:smudge|clean|process)$/is;

/**
 * 設定にあるすべての filter のコマンドを空にする上書き。
 * 名前を拾ってすべて空にする理由: filter の名前は .gitattributes で自由に名指せるので、LFS のように名前を決め打ちしても足りないため。
 * 空の値の filter は、git が何もしない filter として扱う
 */
export function filterOverrides(configNames: string): [string, string][] {
  const drivers = new Set<string>();
  for (const name of configNames.split("\0")) {
    const matched = FILTER_COMMAND_KEY.exec(name);
    if (matched?.[1] !== undefined) drivers.add(matched[1]);
  }
  return [...drivers].flatMap((driver) => [
    [`filter.${driver}.smudge`, ""],
    [`filter.${driver}.clean`, ""],
    [`filter.${driver}.process`, ""],
    [`filter.${driver}.required`, "false"],
  ]);
}

/** origin と話す git（fetch・ls-remote・clone・push）の既定の期限。GitHub が応えないときに、呼んだ側がいつまでも止まらないようにする */
export const NETWORK_GIT_TIMEOUT_MS = 5 * 60 * 1000;
export const LOCAL_GIT_TIMEOUT_MS = 30 * 1000;
// filter の名前を拾う前段の期限。設定を読むだけなので短くし、残りを本体に渡す
const CONFIG_LOOKUP_TIMEOUT_MS = 10 * 1000;

const NETWORK_SUBCOMMANDS = new Set(["fetch", "ls-remote", "clone", "push", "pull"]);
// 値を次の引数に取る git の全体の option
const GLOBAL_OPTIONS_WITH_VALUE = new Set(["-C", "-c"]);

/**
 * サブコマンドの位置。-C と -c のほかの全体の option は、--git-dir=/x のように = の形だけを受け付け、それ以外は投げる。
 * 投げる理由: --git-dir /x のように値を次の引数に取る option を知らないと、値をサブコマンドと読み違え、
 * 作業ツリーと比べるサブコマンドに --ignore-submodules=dirty を付けそこなうため
 */
function subcommandIndex(args: readonly string[]): number {
  let index = 0;
  while (index < args.length && (args[index] ?? "").startsWith("-")) {
    const option = args[index] ?? "";
    if (GLOBAL_OPTIONS_WITH_VALUE.has(option)) index += 2;
    else if (option.startsWith("--") && option.includes("=")) index += 1;
    else throw new Error(`git の全体の option（${option}）は、-C・-c か、= の形でしか渡せません`);
  }
  return index;
}

/** 呼び出しに期限を渡さなかったときの期限。サブコマンドが origin と話すかで決める */
export function defaultGitTimeout(args: readonly string[]): number {
  return NETWORK_SUBCOMMANDS.has(args[subcommandIndex(args)] ?? "") ? NETWORK_GIT_TIMEOUT_MS : LOCAL_GIT_TIMEOUT_MS;
}

// 作業ツリーと比べるサブコマンド。submodule の中で status を走らせ、その gitdir の設定を読みうる
const WORKTREE_COMPARING_SUBCOMMANDS = new Set(["status", "diff", "diff-files", "diff-index"]);
// 呼び出し側が付けてもよいもの。dirty より広く無視するだけで、submodule の中には入らない
const ACCEPTED_IGNORE_SUBMODULES = new Set(["--ignore-submodules", "--ignore-submodules=dirty", "--ignore-submodules=all"]);

/**
 * 作業ツリーと比べるサブコマンドに --ignore-submodules=dirty を付ける。
 * 呼び出し側に任せない理由: 付け忘れると、.gitmodules の submodule.<name>.ignore=none が設定の diff.ignoreSubmodules に勝ち、
 * submodule の中で手代の決めた filter や fsmonitor が動くため。コマンドラインの指定は .gitmodules に負けない。
 * 呼び出し側が submodule の中に入りうる指定（none・untracked や、その略記・打ち消し）を付けていたら、黙って上書きせずに投げる。
 * 受け付ける形のほかは、--ignore-space-change のような submodule と関係のない --ign で始まる option も投げる（banto は使わない）
 */
export function withSubmoduleBoundary(args: readonly string[]): string[] {
  const index = subcommandIndex(args);
  if (!WORKTREE_COMPARING_SUBCOMMANDS.has(args[index] ?? "")) return [...args];
  const separator = args.indexOf("--", index);
  const options = args.slice(index + 1, separator === -1 ? undefined : separator);
  // --ign で始まるものをすべて見る理由: git は option の略記（--ignore-sub=none など）と打ち消し（--no-ignore-submodules）を受け付けるため
  const entering = options.find((arg) => /^--(?:no-)?ign/.test(arg) && !ACCEPTED_IGNORE_SUBMODULES.has(arg));
  if (entering !== undefined) throw new Error(`git ${args[index]} に submodule の中に入る指定（${entering}）は渡せません`);
  return [...args.slice(0, index + 1), "--ignore-submodules=dirty", ...args.slice(index + 1)];
}

/** どのリポジトリの中でもない、決まった場所。リポジトリを要らない git（URL への ls-remote など）の cwd にする */
export const OUTSIDE_ANY_REPO = "/";

/**
 * url の main の先頭の SHA。
 * cwd を banto の作業ディレクトリにしない理由: git がそこから上へリポジトリを探し、見つけたリポジトリの設定を読むため
 */
export async function remoteMainHead(git: Git, url: string): Promise<string> {
  return (await git(["ls-remote", url, "refs/heads/main"], { cwd: OUTSIDE_ANY_REPO, timeout: NETWORK_GIT_TIMEOUT_MS })).split("\t")[0] ?? "";
}

/** killGraceMs はテストで猶予を縮めるための口 */
export type CreateGitOptions = { env?: Record<string, string | undefined>; maxBuffer?: number; killGraceMs?: number };

/** git が期限までに終わらなかったときに投げる */
export class GitTimeoutError extends Error {}

// 期限で SIGTERM を送ってから、まだ残っている子を SIGKILL で止めるまでの猶予
const KILL_GRACE_MS = 2000;

type ExecResult = { code: number; stdout: string; stderr: string };

/**
 * git を自分のプロセスグループで動かし、期限が来たらグループごと止める。
 * execFile の timeout を使わない理由: 止まるのは親の git だけで、git が起こした ssh や git-remote-https が残り続けるため。
 * what はエラーの文に出す、何をしていたか。shownTimeout はエラーの文に出す期限（呼び出し側が渡した期限）
 */
function execGroup(
  args: string[],
  cwd: string,
  env: Record<string, string>,
  timing: { timeout: number; shownTimeout: number; killGraceMs: number },
  maxBuffer: number,
  what: string,
  signal?: AbortSignal,
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error(`${what} を始める前に中断されました（${cwd}）`));
    const child = spawn("git", args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const signalGroup = (kind: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, kind);
      } catch {
        // グループがもう無いだけ
      }
    };
    const stop = (error: Error) => {
      if (failure !== undefined) return;
      failure = error;
      signalGroup("SIGTERM");
      killTimer = setTimeout(() => signalGroup("SIGKILL"), timing.killGraceMs);
      killTimer.unref();
    };
    const timer = setTimeout(() => stop(new GitTimeoutError(`${what} が ${timing.shownTimeout}ms で期限切れになりました（${cwd}）`)), timing.timeout);
    const onAbort = () => stop(new Error(`${what} を中断しました（${cwd}）`));
    signal?.addEventListener("abort", onAbort, { once: true });
    // 抜けたら SIGKILL も止める理由: グループの番号が使い回され、関係のないプロセスを止めうるため
    const cleanUp = () => {
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
    };
    const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBuffer) return stop(new Error(`${what} の出力が ${maxBuffer} バイトを超えました（${cwd}）`));
      chunks.push(chunk);
    };
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.on("error", (error) => {
      cleanUp();
      reject(error);
    });
    child.on("close", (code, killedBy) => {
      cleanUp();
      const errorText = Buffer.concat(stderr).toString("utf8");
      if (failure !== undefined) return reject(Object.assign(failure, { stderr: errorText }));
      if (code === null) return reject(Object.assign(new Error(`${what} が ${killedBy ?? "シグナル"} で止まりました（${cwd}）`), { stderr: errorText }));
      resolve({ code, stdout: Buffer.concat(stdout).toString("utf8"), stderr: errorText });
    });
  });
}

// 前段で拾う設定の名前。filter のコマンドと、主人が決めた ssh のコマンド
const LOOKUP_CONFIG_PATTERN = "^filter\\.|^core\\.sshcommand$";

/**
 * banto が呼ぶ git の入口。banto のプロセスで動く git は、すべてここを通す（ADR-0026）。
 * 呼ぶたびに設定から filter の名前を拾い直す理由: 拾った名前を覚えておくと、そのあとに主人が足した filter を空にできないため。
 * 期限は前段と本体を合わせたもの。渡さなければ defaultGitTimeout で決める
 */
export function createGit(options: CreateGitOptions = {}): Git {
  const env = options.env ?? process.env;
  const maxBuffer = options.maxBuffer ?? 64 * 1024 * 1024;
  const killGraceMs = options.killGraceMs ?? KILL_GRACE_MS;
  return async (args, { cwd, repo, timeout, signal, httpLowSpeedTimeSeconds }) => {
    const bounded = withSubmoduleBoundary(args);
    const label = args[subcommandIndex(args)] ?? "";
    const total = timeout ?? defaultGitTimeout(args);
    const started = Date.now();
    // 1 は「当てはまる設定が無い」
    const lookupTimeout = Math.min(CONFIG_LOOKUP_TIMEOUT_MS, total);
    const listed = await execGroup(
      hardenedGitArgs(["config", "--null", "--name-only", "--get-regexp", LOOKUP_CONFIG_PATTERN]),
      cwd,
      hardenedGitEnv(env, repo),
      { timeout: lookupTimeout, shownTimeout: lookupTimeout, killGraceMs },
      maxBuffer,
      `git ${label} の前段（filter の設定の読み取り）`,
      signal,
    );
    if (listed.code !== 0 && listed.code !== 1) throw gitError(`${label} の前段の config`, cwd, listed.code, listed.stderr);
    const sshCommandConfigured = listed.stdout.split("\0").includes("core.sshcommand");
    const remaining = Math.max(total - (Date.now() - started), 1);
    const childEnv = hardenedGitEnv(env, repo, filterOverrides(listed.stdout), { sshCommandConfigured, ...(httpLowSpeedTimeSeconds === undefined ? {} : { httpLowSpeedTimeSeconds }) });
    const result = await execGroup(hardenedGitArgs(bounded), cwd, childEnv, { timeout: remaining, shownTimeout: total, killGraceMs }, maxBuffer, `git ${label}`, signal);
    if (result.code !== 0) throw gitError(label, cwd, result.code, result.stderr);
    return result.stdout;
  };
}

/** git が終わりまで動き、0 でない終了コードで抜けたときに投げる。期限切れ・中断・起動の失敗はこれでない */
export class GitExitError extends Error {
  constructor(
    message: string,
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(message);
  }
}

function gitError(subcommand: string, cwd: string, code: number, stderr: string): GitExitError {
  return new GitExitError(`git ${subcommand} が失敗しました（${cwd}）: ${stderr.trim()}`, code, stderr);
}
