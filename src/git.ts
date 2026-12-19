import { execFile } from "node:child_process";
import { join } from "node:path";

/**
 * banto のプロセスで git を呼ぶときの、リポジトリの場所。git に探させずに環境変数で名指す。
 * 探させない理由: 手代が書ける場所（worktree の .git のファイルや、.git の中の commondir）で、別の .git とその設定へ向けられうるため
 */
export type GitRepo = { gitDir: string; commonDir?: string; workTree?: string };

export type GitOptions = { cwd: string; repo?: GitRepo; timeout?: number; encoding?: "utf8" };

/** 固めた git を 1 回呼び、stdout を返す。失敗したら stderr を添えて投げる */
export type Git = (args: string[], options: GitOptions) => Promise<string>;

/** git が必ず知っている空のツリー */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/**
 * banto が呼ぶ git にいつも付ける設定（ADR-0026）。
 * 手代は sandbox の中から checkout の .git に書けるので、そこの設定や hook が banto のプロセス（sandbox の外）で動かないようにする。
 * LFS の filter を名指しで空にする理由: 主人の設定にある filter で、checkout が git-lfs を動かさないようにするため。
 * ほかの名前の filter は、configuredFilterOverrides で設定から拾って空にする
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
];

export function hardenedGitArgs(args: readonly string[]): string[] {
  return [...HARDENED_GIT_CONFIG.flatMap((pair) => ["-c", pair]), ...args];
}

/**
 * 固めた git に渡す環境変数。
 * GIT_ATTR_SOURCE を空のツリーにする理由: checkout や status で、木の .gitattributes（手代の書いた PR の中身）を読ませないため。
 * core.attributesFile だけでは、木の .gitattributes と .git/info/attributes が残る。
 * .git/info/attributes は手代の sandbox で書けなくし（bash-sandbox.ts）、そこから名指せる filter は configuredFilterOverrides で空にする
 */
// banto のプロセスの環境から外す git の変数。リポジトリの場所と設定を、ここで決めた値だけにするため
const LOCATION_AND_CONFIG_ENV = /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|DISCOVERY_ACROSS_FILESYSTEM|CONFIG.*|ATTR.*)$/;

export function hardenedGitEnv(env: Record<string, string | undefined>, repo?: GitRepo, overrides: readonly [string, string][] = []): Record<string, string> {
  const base = Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined && !LOCATION_AND_CONFIG_ENV.test(entry[0])));
  return {
    ...base,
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

export type CreateGitOptions = { env?: Record<string, string | undefined>; maxBuffer?: number };

/**
 * banto が呼ぶ git の入口。banto のプロセスで動く git は、すべてここを通す（ADR-0026）。
 * 呼ぶたびに設定から filter の名前を拾い直す理由: 拾った名前を覚えておくと、そのあとに主人が足した filter を空にできないため
 */
export function createGit(options: CreateGitOptions = {}): Git {
  const env = options.env ?? process.env;
  const maxBuffer = options.maxBuffer ?? 64 * 1024 * 1024;
  const exec = (args: string[], cwd: string, childEnv: Record<string, string>, timeout?: number) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      execFile("git", args, { cwd, env: childEnv, maxBuffer, encoding: "utf8", ...(timeout === undefined ? {} : { timeout }) }, (error, stdout, stderr) => {
        if (error === null) return resolve({ code: 0, stdout, stderr });
        const code = (error as { code?: unknown }).code;
        if (typeof code === "number") return resolve({ code, stdout, stderr });
        reject(Object.assign(error, { stderr }));
      });
    });
  return async (args, { cwd, repo, timeout }) => {
    // 1 は「当てはまる設定が無い」
    const listed = await exec(hardenedGitArgs(["config", "--null", "--name-only", "--get-regexp", "^filter\\."]), cwd, hardenedGitEnv(env, repo), timeout);
    if (listed.code !== 0 && listed.code !== 1) throw gitError(["config"], listed.stderr);
    const result = await exec(hardenedGitArgs(args), cwd, hardenedGitEnv(env, repo, filterOverrides(listed.stdout)), timeout);
    if (result.code !== 0) throw gitError(args, result.stderr);
    return result.stdout;
  };
}

function gitError(args: readonly string[], stderr: string): Error {
  return Object.assign(new Error(`git ${args[0] ?? ""} が失敗しました: ${stderr.trim()}`), { stderr });
}
