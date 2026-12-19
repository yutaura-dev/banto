import { lstat, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { SECRET_ENV_FILE_PATTERN } from "./file-access";

/**
 * Claude Code の Bash の sandbox（bubblewrap）の設定のうち、banto が使うもの（ADR-0021）。
 * Agent SDK の settings（--settings の層）の sandbox に渡す。
 */
export type BashSandboxSettings = {
  enabled: true;
  failIfUnavailable: true;
  allowUnsandboxedCommands: false;
  filesystem: { allowWrite: string[]; denyWrite?: string[]; denyRead: string[]; allowRead?: string[] };
  network: { allowedDomains: string[] };
};

/**
 * 番頭と手代の Bash が既定で届くホスト。主人は env で足せる（BANTO_MAIN_BASH_SANDBOX_DOMAINS など）。
 * Anthropic の API と nix のキャッシュを入れない理由: Claude Code 本体は sandbox の外で動くので API に届き、
 * nix は sandbox の中では nix-daemon のソケットに繋げず（Unix ソケットを seccomp が止める）、キャッシュまで行き着かないため
 */
export const DEFAULT_ALLOWED_DOMAINS: readonly string[] = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  // release の添付やソースの tarball の行き先（objects. / release-assets. / raw. など）
  "*.githubusercontent.com",
  "registry.npmjs.org",
];

// 新しくできた .env*.local も隠せるように、まだ無いうちから並べておく名前。
// 並べておけば効く理由: sandbox はコマンドのたびに作り直され、そのときあるファイルを隠すため
const LIKELY_SECRET_ENV_FILES = [".env.local", ".env.development.local", ".env.test.local", ".env.production.local"];

// これらの下を探さない理由: 依存や git の中身で数が多く、主人や手代が .env*.local を置く場所ではないため
const SKIPPED_DIRECTORY = (name: string) => name === "node_modules" || name.startsWith(".");

const SANDBOX_COMMANDS = ["bwrap", "socat"] as const;

const BASE_SETTINGS = { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } as const;

export type WorkerSandboxOptions = {
  /** スレッドの worktree */
  cwd: string;
  /** worktree の元の checkout。commit や fetch で、その .git に書き込む */
  checkout?: string;
  reposRoot: string;
  home: string;
  /** banto の PATH。ホームの下のものは、そこにあるコマンド（bun など）を動かせるよう読めるようにする */
  pathDirs: string[];
  secretEnvFiles: string[];
  extraDomains: string[];
  extraReadPaths: string[];
  /** 元の checkout の .git の下にある submodule の gitdir（findSubmoduleGitDirs） */
  submoduleGitDirs?: string[];
};

/**
 * 手代の Bash の sandbox。書き込みは worktree（と一時の場所）、読み込みはホームの下では主人の作業場所と worktree などに限る。
 * ホームの外（/nix/store、/etc など）は、コマンドを動かすのに要るので読めるまま。
 */
export function workerSandboxSettings(options: WorkerSandboxOptions): BashSandboxSettings {
  const home = resolve(options.home);
  const underHome = (path: string) => path === home || path.startsWith(`${home}/`);
  const gitDir = options.checkout === undefined ? undefined : join(resolve(options.checkout), ".git");
  return {
    ...BASE_SETTINGS,
    filesystem: {
      allowWrite: [...(gitDir === undefined ? [] : [gitDir]), ...writableCaches(home)],
      // .git の中でもここを書けなくする理由: banto のプロセス（sandbox の外）が同じ .git で git を呼ぶので、手代が設定・hook・
      // info/attributes を書けると、banto の git の中で手代の決めたコマンドが動きうるため（ADR-0026）。banto の git も設定で固めるが、
      // ここでも止めて二重にする。commit や fetch で書く objects と refs は書けるまま
      denyWrite: gitDir === undefined ? [] : gitMetadataDenyWrite([gitDir], options.submoduleGitDirs ?? []),
      denyRead: [home, ...options.secretEnvFiles],
      allowRead: unique([
        resolve(options.reposRoot),
        resolve(options.cwd),
        // ~/.claude ごと許さない理由は file-access.ts と同じ: ログインの資格情報が同じ場所にあるため
        join(home, ".claude", "skills"),
        join(home, ".claude", "plugins"),
        // git と gh の設定を読めるようにする理由: commit の名前と、push や gh の認証に要るため
        join(home, ".gitconfig"),
        join(home, ".config", "git"),
        join(home, ".config", "gh"),
        join(home, ".bun"),
        ...options.pathDirs.map((dir) => resolve(dir)).filter(underHome),
        ...options.extraReadPaths,
      ]),
    },
    network: { allowedDomains: [...DEFAULT_ALLOWED_DOMAINS, ...options.extraDomains] },
  };
}

export type MainSandboxOptions = {
  home: string;
  /** 主人の作業場所の checkout の .git。レビューで fetch し、一時の worktree を切るため */
  gitDirs: string[];
  /** 番頭が図やグラフを書き出す置き場（ADR-0023） */
  imagesDir: string;
  secretEnvFiles: string[];
  extraDomains: string[];
  /** gitDirs の下にある submodule の gitdir（findSubmoduleGitDirs） */
  submoduleGitDirs?: string[];
};

/**
 * 番頭の Bash の sandbox。番頭は書き換えない役なので、書き込みは作業ディレクトリと一時の場所のほかは、画像の置き場と .git とキャッシュだけ。
 * 画像の置き場は作業ディレクトリの下にあり、Claude Code の既定でも書けるが、番頭の作業ディレクトリが変わっても書けるよう名指しする。
 * 読み込みを絞らない理由: 番頭は手代のブランチや PR、banto のログを読んで確かめるため（ADR-0019）
 */
export function mainSandboxSettings(options: MainSandboxOptions): BashSandboxSettings {
  const home = resolve(options.home);
  return {
    ...BASE_SETTINGS,
    filesystem: {
      allowWrite: [resolve(options.imagesDir), ...options.gitDirs, ...writableCaches(home)],
      // 手代と同じ場所を書けなくする理由: 番頭も同じ .git に書け、banto のプロセスがそこで git を呼ぶため（ADR-0026）
      denyWrite: gitMetadataDenyWrite(options.gitDirs, options.submoduleGitDirs ?? []),
      // banto の env ファイル（~/.config/banto/env）も隠す理由: Slack のトークンが書いてあり、.env*.local の名前ではないため
      denyRead: [join(home, ".config", "banto"), ...options.secretEnvFiles],
    },
    network: { allowedDomains: [...DEFAULT_ALLOWED_DOMAINS, ...options.extraDomains] },
  };
}

/**
 * .git のうち、banto の git が読む設定・hook・info と、submodule の gitdir の設定・info。
 * submodule を 1 つずつ名指す理由: Linux の sandbox は書き込みのルールの glob を読み飛ばし、modules/*\/config では何も止まらないため。
 * 名指せるのは設定を作った時点の submodule だけだが、banto の git は submodule の中に入らないので（src/git.ts）、こちらは二重の守り
 */
function gitMetadataDenyWrite(gitDirs: readonly string[], submoduleGitDirs: readonly string[]): string[] {
  return [
    ...gitDirs.flatMap((gitDir) => ["config", "hooks", "info"].map((name) => join(gitDir, name))),
    ...submoduleGitDirs.flatMap((gitDir) => ["config", "info"].map((name) => join(gitDir, name))),
  ];
}

/**
 * gitDirs の modules と worktrees/<名前>/modules の下にある submodule の gitdir を、入れ子も含めて並べる。
 * submodule の名前は / を含みうるので、HEAD のあるディレクトリを gitdir とみなして下りていく
 */
export async function findSubmoduleGitDirs(gitDirs: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  const visitModules = async (modulesDir: string): Promise<void> => {
    // subdirectories を使わない理由: submodule の名前は . で始まりうるため
    const entries = await readdir(modulesDir, { withFileTypes: true }).catch(() => []);
    for (const dir of entries.filter((entry) => entry.isDirectory()).map((entry) => join(modulesDir, entry.name))) {
      if (await isFile(join(dir, "HEAD"))) {
        found.push(dir);
        await visitModules(join(dir, "modules"));
      } else {
        await visitModules(dir);
      }
    }
  };
  for (const gitDir of gitDirs) {
    await visitModules(join(gitDir, "modules"));
    for (const worktree of await subdirectories(join(gitDir, "worktrees"))) await visitModules(join(worktree, "modules"));
  }
  return found.sort();
}

// bun install がパッケージを置く場所。ここに書けないと、worktree での bun install が通らない
function writableCaches(home: string): string[] {
  return [join(home, ".bun", "install", "cache")];
}

/**
 * roots の下の .env*.local と、根と .env* のあるディレクトリに、まだ無いがよく作られる .env*.local の名前を並べる。
 * glob で済ませない理由: Linux の sandbox は denyRead の glob を末尾の /** しか読まず、`**\/.env*.local` は何も隠さないため
 */
export async function findSecretEnvFiles(roots: string[]): Promise<string[]> {
  const found = new Set<string>();
  const visit = async (dir: string, isRoot: boolean): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      // 走査の途中で消えたディレクトリや、無い根は飛ばす
      return;
    }
    const hasEnvFile = entries.some((entry) => !entry.isDirectory() && entry.name.startsWith(".env"));
    if (isRoot || hasEnvFile) for (const name of LIKELY_SECRET_ENV_FILES) found.add(join(dir, name));
    for (const entry of entries) {
      if (!entry.isDirectory() && SECRET_ENV_FILE_PATTERN.test(entry.name)) found.add(join(dir, entry.name));
    }
    await Promise.all(entries.filter((entry) => entry.isDirectory() && !SKIPPED_DIRECTORY(entry.name)).map((entry) => visit(join(dir, entry.name), false)));
  };
  const existingRoots = [];
  for (const root of roots) if (await isDirectory(root)) existingRoots.push(resolve(root));
  await Promise.all(existingRoots.map((root) => visit(root, true)));
  return [...found].sort();
}

/**
 * PATH のうちホームの下の場所を、手代の sandbox で読めるようにする形にして返す。
 * 途中に symlink があれば、その symlink を置いたディレクトリにする。ホームを隠すと symlink ごと見えなくなり、
 * 行き先（/nix/store など）が読めてもコマンドが見つからなくなるため（banto の bun がこの形）
 */
export async function commandDirsToReveal(pathDirs: string[], home: string): Promise<string[]> {
  const root = resolve(home);
  const revealed: string[] = [];
  for (const dir of pathDirs.map((path) => resolve(path))) {
    const rel = relative(root, dir);
    if (rel === "" || rel.startsWith("..") || rel.startsWith("/")) continue;
    revealed.push(await firstSymlinkParent(root, rel.split("/")) ?? dir);
  }
  return [...new Set(revealed)];
}

async function firstSymlinkParent(root: string, parts: string[]): Promise<string | undefined> {
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink()) return dirname(current);
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/** 主人の作業場所（<reposRoot>/<org>/<repo>）の checkout の .git のディレクトリ。worktree（.git がファイル）は含めない。 */
export async function findCheckoutGitDirs(reposRoot: string): Promise<string[]> {
  const gitDirs: string[] = [];
  for (const org of await subdirectories(reposRoot)) {
    for (const repo of await subdirectories(org)) {
      const gitDir = join(repo, ".git");
      if (await isDirectory(gitDir)) gitDirs.push(gitDir);
    }
  }
  return gitDirs.sort();
}

/** sandbox に要るコマンドのうち、PATH に無いもの。 */
export function missingSandboxCommands(which: (name: string) => string | null): string[] {
  return SANDBOX_COMMANDS.filter((name) => which(name) === null);
}

export function sandboxUnavailableMessage(missing: string[]): string {
  return [
    `BANTO_BASH_SANDBOX=on ですが、Bash の sandbox に要るコマンドが PATH にありません: ${missing.join(", ")}`,
    "ホストに bubblewrap と socat を入れてから起動し直してください（docs/decisions/0021-bash-sandbox-per-session.md）。",
    "入れるまで sandbox なしで動かすときは、BANTO_BASH_SANDBOX を off にしてください。",
  ].join("\n");
}

function unique(paths: string[]): string[] {
  return [...new Set(paths)];
}

async function subdirectories(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isFile(), () => false);
}

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
