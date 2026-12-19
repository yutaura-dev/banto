import type { Dirent } from "node:fs";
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

// これらの下を探さない理由: 依存や git の中身で数が多く、主人や手代が .env*.local を置く場所ではないため。
// ほかの . で始まるディレクトリ（.devcontainer、.claude の下の worktree など）を飛ばさない理由: 手代はその下も読め、
// 実際に .env*.local が置かれていることがあるため。探しても、手元の作業場所で数十 ms で済む
const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);
const SKIPPED_DIRECTORY = (name: string) => SKIPPED_DIRECTORIES.has(name);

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
      denyWrite: gitDir === undefined ? [] : gitMetadataDenyWrite([gitDir]),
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

/**
 * 手代の sandbox で隠す .env*.local を探す根。読めるようにする場所のうち、リポジトリや主人の足した場所を並べる。
 * 自分の checkout だけでなく作業場所ごと探す理由: 手代は作業場所（reposRoot）ごと読めるので、ほかのリポジトリの checkout の
 * .env*.local も読める範囲に入るため。読める範囲を自分の checkout まで狭めない理由: 作業場所ごと読ませるのは主人の要望で
 * 決めたこと（ADR-0019、ADR-0021）で、手代がほかのリポジトリを参照する仕事を断つことになるため。
 * skill・plugin・git と gh の設定・bun・PATH の場所を探さない理由: .env*.local を置く場所ではなく、~/.bun のように数の多い場所もあるため
 */
export function workerSecretEnvRoots(options: Pick<WorkerSandboxOptions, "cwd" | "checkout" | "reposRoot" | "extraReadPaths">): string[] {
  // checkout も根に並べる理由: 根にはまだ無い .env*.local の名前も並べるので、自分の checkout にあとからできたものも隠せるため
  return unique(
    [options.cwd, ...(options.checkout === undefined ? [] : [options.checkout]), options.reposRoot, ...options.extraReadPaths].map((path) => resolve(path)),
  );
}

export type MainSandboxOptions = {
  home: string;
  /** 主人の作業場所の checkout の .git。レビューで fetch し、一時の worktree を切るため */
  gitDirs: string[];
  /** 番頭が図やグラフを書き出す置き場（ADR-0023） */
  imagesDir: string;
  /** チーフと担当の人格ファイルの置き場（ADR-0029）。主人に頼まれたときに、チーフが書き換える */
  personasDir: string;
  secretEnvFiles: string[];
  extraDomains: string[];
};

/**
 * 番頭の Bash の sandbox。番頭は書き換えない役なので、書き込みは作業ディレクトリと一時の場所のほかは、画像の置き場と人格ファイルの置き場と .git とキャッシュだけ。
 * 画像の置き場は作業ディレクトリの下にあり、Claude Code の既定でも書けるが、番頭の作業ディレクトリが変わっても書けるよう名指しする。
 * 読み込みを絞らない理由: 番頭は手代のブランチや PR、banto のログを読んで確かめるため（ADR-0019）
 */
export function mainSandboxSettings(options: MainSandboxOptions): BashSandboxSettings {
  const home = resolve(options.home);
  return {
    ...BASE_SETTINGS,
    filesystem: {
      allowWrite: [resolve(options.imagesDir), resolve(options.personasDir), ...options.gitDirs, ...writableCaches(home)],
      // 手代と同じ場所を書けなくする理由: 番頭も同じ .git に書け、banto のプロセスがそこで git を呼ぶため（ADR-0026）
      denyWrite: gitMetadataDenyWrite(options.gitDirs),
      // banto の env ファイル（~/.config/banto/env）も隠す理由: Slack のトークンが書いてあり、.env*.local の名前ではないため
      denyRead: [join(home, ".config", "banto"), ...options.secretEnvFiles],
    },
    network: { allowedDomains: [...DEFAULT_ALLOWED_DOMAINS, ...options.extraDomains] },
  };
}

/**
 * .git のうち、banto の git が読む設定・hook・info。
 * submodule の gitdir（modules/ の下）を名指さない理由: Linux の sandbox は書き込みのルールの glob を読み飛ばすので 1 つずつ名指すしかなく、
 * 設定を作ったあとに手代が足した submodule には効かない。数を増やすと sandbox が立ち上がらなくなるおそれも増える。
 * submodule の守りは、banto の git が submodule の中に入らないこと（src/git.ts）にまとめる
 */
function gitMetadataDenyWrite(gitDirs: readonly string[]): string[] {
  return gitDirs.flatMap((gitDir) => ["config", "hooks", "info"].map((name) => join(gitDir, name)));
}

// bun install がパッケージを置く場所。ここに書けないと、worktree での bun install が通らない
function writableCaches(home: string): string[] {
  return [join(home, ".bun", "install", "cache")];
}

/**
 * findSecretEnvFiles が同時に読むディレクトリの数。
 * 上限を置く理由: 作業場所ごと探すと 1 万を超えるディレクトリを並べて読むことになり、上限なしでは開いたファイルの数が
 * プロセスの上限（systemd のユーザー unit の既定で soft 1024）に届いて EMFILE で読めないディレクトリが出うるため。
 * 32 にする理由: その上限に対して十分小さく、同じプロセスの Slack の接続や Agent SDK の子プロセスのパイプに余地を残せる。
 * 読み出しは Bun の I/O のスレッドの数より多く並べても速くならないので、これより大きくしても走査は縮まない
 */
export const MAX_OPEN_DIRECTORIES = 32;

const TRANSIENT_ERROR_CODES = new Set(["EMFILE", "ENFILE", "ENOMEM", "EAGAIN", "EINTR"]);

export type ReadDirectory = (dir: string) => Promise<Dirent[]>;

const readDirectoryEntries: ReadDirectory = (dir) => readdir(dir, { withFileTypes: true });

/**
 * roots の下の .env*.local と、根と .env* のあるディレクトリに、まだ無いがよく作られる .env*.local の名前を並べる。
 * glob で済ませない理由: Linux の sandbox は denyRead の glob を末尾の /** しか読まず、`**\/.env*.local` は何も隠さないため。
 * 読めないディレクトリの扱い:
 * - 走査のあいだに消えたもの（ENOENT）は飛ばす
 * - 一時の失敗（EMFILE・ENFILE・ENOMEM・EAGAIN・EINTR）は投げる。番頭も手代も sandbox を組み立てられず、run が失敗として主人に見え、
 *   次の run で読み直せる。隠して続けない理由: 開いたファイルが尽きている間はどこでも起こりうるので、根ごと隠すことになりかねないため
 * - 根の下でそれ以外の理由（権限・EIO・読む間にファイルへ差し替え・深すぎる入れ子など）で読めないものは、そのディレクトリごと隠す。
 *   投げない理由: 待っても直らず、1 つあるだけで番頭も全部の手代も、主人が手で直すまで動けなくなるため。手代は自分の worktree に
 *   深い入れ子を作れ、そこは番頭の走査の根の下にもある。ごと隠してよい理由: 読めないので手代の仕事には使えず、x だけ許されていて
 *   名前を当てれば開ける形でも隠れるため。パスが長すぎるものは、そのパスを sandbox に渡せないので一つ上を隠す
 * - 根が読めないとき、隠すことになるディレクトリが根そのものか根の祖先のときは投げる。それを denyRead に入れて続けない理由: 根は
 *   手代の worktree や読ませる場所そのもの（allowRead と同じパス）で、その祖先を deny すると、どちらが勝つかが sandbox の実装次第になり、
 *   隠れる保証が無いうえ、deny が勝てば主人の承認した読ませる場所が知らせなく読めなくなるため
 */
export async function findSecretEnvFiles(roots: string[], readDirectory: ReadDirectory = readDirectoryEntries): Promise<string[]> {
  const found = new Set<string>();
  const limited = concurrencyLimiter(MAX_OPEN_DIRECTORIES);
  const rootDirs = new Set(roots.map((root) => resolve(root)));
  const visit = async (dir: string, isRoot: boolean): Promise<void> => {
    let entries;
    try {
      entries = await limited(() => readDirectory(dir));
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return;
      // 根がファイルのときも飛ばす理由: 主人の足す読ませる場所はファイルのこともあり、その下に探すものが無いため
      if (isRoot && code === "ENOTDIR") return;
      const hidden = isRoot ? undefined : unreadableDirectoryToHide(dir, code);
      if (hidden !== undefined && ![...rootDirs].some((root) => isSameOrAncestor(hidden, root))) {
        found.add(hidden);
        return;
      }
      throw new Error(`${dir} を読めず、その下の .env*.local を隠せません（${code ?? String(error)}）`, { cause: error });
    }
    const hasEnvFile = entries.some((entry) => !entry.isDirectory() && entry.name.startsWith(".env"));
    if (isRoot || hasEnvFile) for (const name of LIKELY_SECRET_ENV_FILES) found.add(join(dir, name));
    for (const entry of entries) {
      if (!entry.isDirectory() && SECRET_ENV_FILE_PATTERN.test(entry.name)) found.add(join(dir, entry.name));
    }
    await Promise.all(entries.filter((entry) => entry.isDirectory() && !SKIPPED_DIRECTORY(entry.name)).map((entry) => visit(join(dir, entry.name), false)));
  };
  await Promise.all([...rootDirs].map((root) => visit(root, true)));
  return [...found].sort();
}

function unreadableDirectoryToHide(dir: string, code: string | undefined): string | undefined {
  if (code === undefined || TRANSIENT_ERROR_CODES.has(code)) return undefined;
  return code === "ENAMETOOLONG" ? dirname(dir) : dir;
}

function isSameOrAncestor(dir: string, path: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

function concurrencyLimiter(limit: number): <T>(task: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (task) => {
    if (running >= limit) await new Promise<void>((resume) => waiting.push(resume));
    else running++;
    try {
      return await task();
    } finally {
      // 待っている読み出しに枠をそのまま渡す（running を減らさない）。減らしてから渡すと、その間に来た読み出しが割り込み上限を超えうるため
      const next = waiting.shift();
      if (next === undefined) running--;
      else next();
    }
  };
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;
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

async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}
