import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, rename, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { bareRepo, LOCAL_GIT_TIMEOUT_MS, NETWORK_GIT_TIMEOUT_MS, type Git } from "../git";
import { errorMessage } from "./error-message";
import { GH_TIMEOUT_MS } from "./pull-request";
import { brokenMirrorReason, createMirror, githubOriginUrl, MISSING_MIRROR, onReviewMirror, removeAbandonedCreations, removeInterruptedFetchLeftovers } from "./review-mirror";

/**
 * 手代のセッションが読むプロジェクト設定（.claude/、.mcp.json、CLAUDE.md）を、起動してよいかの答え（ADR-0029）。
 * ok でないときの error は、スレッドと番頭にそのまま出す
 */
export type ProjectConfigCheck = { ok: true } | { ok: false; error: string };

export type ProjectConfigGuardOptions = {
  /** banto 専用の、既定のブランチを取る bare clone を置く場所。banto の state の下で、手代の sandbox から書けない */
  root: string;
  git: Git;
  /** 作業場所から依頼のリポジトリを引く。worktree の置き場所の形でなければ undefined */
  target: (cwd: string) => { org: string; repo: string } | undefined;
  /** テストで GitHub の代わりを名指すための口 */
  originUrl?: (owner: string, name: string) => string;
  /** 作業場所の走査の期限。既定は WALK_TIMEOUT_MS */
  walkTimeoutMs?: number;
  /** 取った既定のブランチの木を使い回す長さ。既定は TRUSTED_TREE_CACHE_MS */
  trustedTreeCacheMs?: number;
  /** テストで時計の代わりを名指すための口 */
  now?: () => number;
};

/**
 * 取った既定のブランチの木を使い回す長さ。
 * 使い回す理由: 手代を起動するたびに GitHub へ取りに行くと、続けて起動する手代や、GitHub が遅いときのすべての起動を待たせるため。
 * 使い回すのは banto が sandbox の外で取った木だけなので、比べる元の信頼は変わらない。短くする理由: 既定のブランチで設定を変えたら、すぐに比べる元に効かせるため
 */
export const TRUSTED_TREE_CACHE_MS = 60 * 1000;

/**
 * 作業場所の走査の期限。
 * 期限を付ける理由: 走査は同時に動ける手代の枠を握ったまま走るので、大きな作業場所で長引くと、ほかのスレッドの手代も待たせるため
 */
export const WALK_TIMEOUT_MS = 60 * 1000;

/**
 * git の木の 1 つの項目。mode は git の mode（100644・100755・120000 など）、oid は blob の SHA。
 * content は作業場所の通常のファイルの中身で、oid を計算したのと同じもの。設定が名指すファイルを拾うのに使う
 */
type Entry = { mode: string; oid: string; content?: Buffer };

const DEFAULT_REF = "refs/banto/default";
const SYMLINK_MODE = "120000";
// 通常のファイルと symlink のほか（FIFO やデバイスなど）。git の木には無い種類なので、どの版とも一致させない
const UNSUPPORTED_MODE = "unsupported";
// 長い一覧でスレッドを埋めないための上限
const SHOWN_PATHS = 10;
const REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;
const BRANCH_NAME = /^[A-Za-z0-9._/-]+$/;
// 比べる項目の数と、1 つのファイルの大きさの上限。超えるものは、走査を期限の中に収めるため、違うものとして扱う
const MAX_COMPARED_ENTRIES = 20_000;
const MAX_CONFIG_FILE_BYTES = 8 * 1024 * 1024;
// nix の build が作業場所の根に置く、/nix/store を指す結果の名前
const NIX_RESULT_LINK = /^result(-[A-Za-z0-9._+-]+)?$/;
const NIX_STORE = "/nix/store/";
/**
 * 既定のブランチに無ければ辿らない、道具が作る . で始まるディレクトリ。
 * 名前で並べる理由: 辿ると走査が長引き、道具の中身の CLAUDE.md で手代が起動できなくなる一方、
 * . で始まるディレクトリをまとめて外すと、手代が足したディレクトリの下の設定まで比べなくなるため
 */
const TOOL_DIRECTORIES = new Set([".venv", ".direnv", ".cache", ".next", ".nuxt", ".turbo", ".svelte-kit", ".terraform", ".gradle", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".parcel-cache"]);

/**
 * Claude Code がプロジェクト設定として読むパスか。リポジトリの根からの / 区切りの相対パスで渡す。
 * .claude/ はまるごと比べる理由: hooks・skills・agents・commands・rules など、読むものは Claude Code の版で増えていくため。
 * settings.local.json を外す理由: 手代のセッションは local を読まず（agent.ts の settingSources）、.worktreeinclude で写されうるため。
 * .claude の外の node_modules の下を外す理由: 依存の中身で、含めると依存を入れただけで既定のブランチと違ってしまうため。
 * . で始まるディレクトリ（.github など）は外さない。その下のファイルに触れたときに CLAUDE.md が読まれうるため。
 * ただし作業場所の走査は、既定のブランチに無い道具のディレクトリ（TOOL_DIRECTORIES）を辿らない
 */
export function isProjectConfigPath(path: string): boolean {
  const parts = path.split("/");
  const claudeAt = parts.indexOf(".claude");
  const leadingDirs = parts.slice(0, claudeAt === -1 ? -1 : claudeAt);
  if (leadingDirs.some(skippedDirectory)) return false;
  if (claudeAt !== -1) return path !== ".claude/settings.local.json";
  const name = parts.at(-1);
  if (parts.length === 1 && name === ".mcp.json") return true;
  return name === "CLAUDE.md" || name === "CLAUDE.local.md";
}

function skippedDirectory(name: string): boolean {
  return name === "node_modules" || name === ".git";
}

/**
 * 手代のセッションを起動する前に、作業場所のプロジェクト設定が、そのリポジトリの GitHub 上の既定のブランチの版と同じかを確かめる（ADR-0029）。
 * 比べる元を banto 専用の bare clone に取る理由: 主人の checkout の .git（refs/remotes/origin/*・refs/heads/*・index・objects）は
 * 手代の sandbox から書けるので、そこを元にすると、手代の書いた中身を既定のブランチの版として信じてしまうため。
 * 違えば起動しない（揃えてから起動しない）理由は ADR-0029 に書いた
 */
export function createProjectConfigGuard(options: ProjectConfigGuardOptions): (cwd: string) => Promise<ProjectConfigCheck> {
  const cache = new Map<string, { at: number; tree: TrustedTree }>();
  return async (cwd) => {
    const target = options.target(cwd);
    if (target === undefined) return { ok: false, error: `${cwd} は worktree の置き場所の中にないため、プロジェクト設定を確かめられませんでした` };
    const name = `${target.org}/${target.repo}`;
    const startedAt = Date.now();
    const log = (result: string, fields: Record<string, unknown> = {}) =>
      console.log("project config checked", { repo: name, cwd, result, elapsedMs: Date.now() - startedAt, ...fields });
    let trusted: TrustedTree;
    try {
      trusted = await trustedDefaultTree(options, target.org, target.repo, cache);
    } catch (error) {
      log("unverified", { reason: errorMessage(error) });
      // 確かめられないまま起動しない理由: 確かめていない設定を読み込ませることになるため
      const reason = error instanceof DefaultBranchChangedError ? error.message : `既定のブランチを取れませんでした: ${errorMessage(error)}`;
      return { ok: false, error: `${name} のプロジェクト設定を確かめられなかったので、手代を起動しませんでした。${reason}` };
    }
    let differing: Difference[];
    try {
      const deadline = Date.now() + (options.walkTimeoutMs ?? WALK_TIMEOUT_MS);
      const trackedDirs = trackedDirectories(trusted.entries);
      const worktree = await readWorktreeConfig(cwd, deadline, trackedDirs);
      differing = diffProjectConfig(trusted.entries, worktree);
      // 設定が一致してから名指すファイルを拾う理由: 拾う元の設定の中身が、既定のブランチの版と同じであると確かめてからにするため
      if (differing.length === 0) differing = await diffReferencedFiles(trusted.entries, trackedDirs, worktree, deadline);
    } catch (error) {
      log("unverified", { commit: trusted.commit, reason: errorMessage(error) });
      return { ok: false, error: `作業場所のプロジェクト設定を読み切れなかったので、手代を起動しませんでした: ${errorMessage(error)}` };
    }
    // パスをログに出さない理由: 手代が決められる文字列で、数だけで足りるため
    log(differing.length === 0 ? "matched" : "differs", { commit: trusted.commit, differing: differing.length });
    if (differing.length === 0) return { ok: true };
    return { ok: false, error: mismatchMessage(name, trusted, differing) };
  };
}

/** 違い。worktree-only は作業場所にだけある、default-only は既定のブランチにだけある、changed は両方にあって種類か中身が違う */
type Difference = { path: string; kind: "worktree-only" | "default-only" | "changed" };

const DIFFERENCE_LABEL: Record<Difference["kind"], string> = { "worktree-only": "作業場所にだけある", "default-only": "既定のブランチにだけある", changed: "中身が違う" };

/** 作り直してやり直しても同じ結果になる失敗 */
class NotRetriedError extends Error {}

/** GitHub の既定のブランチが、最初に確かめたときのブランチから変わった */
class DefaultBranchChangedError extends NotRetriedError {}

function mismatchMessage(name: string, trusted: TrustedTree, differing: Difference[]): string {
  // JSON の文字列にする理由: パスは手代が決められ、改行や記号でスレッドや番頭への文を崩しうるため
  const shown = differing.slice(0, SHOWN_PATHS).map(({ path, kind }) => `${JSON.stringify(path)}（${DIFFERENCE_LABEL[kind]}）`);
  const rest = differing.length > SHOWN_PATHS ? `（ほか ${differing.length - SHOWN_PATHS} 件）` : "";
  return (
    `作業場所のプロジェクト設定（.claude/、.mcp.json、CLAUDE.md など）が ${name} の既定のブランチ（${trusted.branch} の ${trusted.commit.slice(0, 7)}）の版と違うため、読み込ませずに手代の起動を止めました。` +
    `違うパス: ${shown.join(", ")}${rest}。` +
    "手代が設定を変えたのなら、その PR をマージしてから続けてください。既定のブランチで設定が変わったのなら、作業場所のブランチに既定のブランチを取り込んで（merge か rebase）から続けてください。" +
    "どちらでもないファイル（依存や道具が置いたものなど）なら、作業場所から消してから、もう一度送ってください。"
  );
}

/** 比べる元。branch は GitHub の既定のブランチの名前、commit はその先頭、entries はその木の全部の項目 */
type TrustedTree = { branch: string; commit: string; entries: Map<string, Entry> };

/** 既定のブランチの先頭を banto 専用の bare clone に取り、その木を返す */
async function trustedDefaultTree(
  options: ProjectConfigGuardOptions,
  org: string,
  repo: string,
  cache: Map<string, { at: number; tree: TrustedTree }>,
): Promise<TrustedTree> {
  // 名前を確かめる理由: org と repo で state の下の場所を組み立てるので、.. などで外へ出さないため
  for (const segment of [org, repo]) {
    if (!REPO_SEGMENT.test(segment) || segment.startsWith(".")) throw new Error(`リポジトリの名前の形を読めませんでした: ${org}/${repo}`);
  }
  const mirror = join(options.root, org, `${repo}.git`);
  // origin の URL を主人の checkout の remote から読まない理由: 依頼の org と repo から組み立てれば、手代が触れうる場所の値に頼らずに済むため
  const url = (options.originUrl ?? githubOriginUrl)(org, repo);
  // 同じ mirror への取得と読み取りを並べない理由: 並んだ fetch が同じ ref の lock を取り合って片方の手代の起動が失敗し、
  // 作り直した mirror の上で鎖の外の読み取りが走ると、git が自分で取りに行くため
  const now = options.now ?? Date.now;
  const cacheMs = options.trustedTreeCacheMs ?? TRUSTED_TREE_CACHE_MS;
  // 鎖の中で使い回しを確かめる理由: 同時に起動した同じリポジトリの手代が、前の手代の取得の結果を待って使い回せるようにするため
  return onReviewMirror(mirror, async () => {
    const cached = cache.get(mirror);
    if (cached !== undefined && now() - cached.at < cacheMs) return cached.tree;
    const tree = await syncWithRetry(options, mirror, url);
    cache.set(mirror, { at: now(), tree });
    return tree;
  });
}

async function syncWithRetry(options: ProjectConfigGuardOptions, mirror: string, url: string): Promise<TrustedTree> {
  await mkdir(options.root, { recursive: true, mode: 0o700 });
  await chmod(options.root, 0o700);
  try {
    return await syncAndList(options.git, mirror, url, false);
  } catch (error) {
    if (error instanceof NotRetriedError) throw error;
    // 1 度だけ作り直してやり直す理由: この mirror は浅く中身も持たないので作り直しは安く、止まった取得が残した lock や
    // 壊れた shallow で、そのリポジトリの手代がずっと起動できなくなるのを避けるため。一時的なネットワークの失敗もここで取り直す
    console.warn("config mirror: retrying with a fresh mirror", { mirror, reason: errorMessage(error) });
    return syncAndList(options.git, mirror, url, true);
  }
}

async function syncAndList(git: Git, mirror: string, url: string, fresh: boolean): Promise<TrustedTree> {
  const local = { cwd: mirror, repo: bareRepo(mirror), timeout: LOCAL_GIT_TIMEOUT_MS };
  await removeAbandonedCreations(mirror);
  const broken = fresh ? "作り直す" : await brokenMirrorReason(mirror, git, local);
  if (broken === undefined) await git(["config", "remote.origin.url", url], local);
  else {
    if (broken !== MISSING_MIRROR) console.warn("config mirror recreated", { mirror, reason: broken });
    await createMirror(mirror, url, git);
  }
  await removeInterruptedFetchLeftovers(mirror);
  const branch = await defaultBranch(git, mirror, local);
  await checkPinnedBranch(mirror, branch).catch((error: unknown) => {
    if (error instanceof NotRetriedError) throw error;
    throw new NotRetriedError(`既定のブランチの固定を読み書きできませんでした: ${errorMessage(error)}`);
  });
  // 名前を付けて取る理由: 確かめた名前のブランチを取り、名前を確かめたあとで GitHub の HEAD が変わっても、確かめていないブランチを取らないため。
  // --depth=1 と --filter=blob:none にする理由: 比べるのは木に書かれた blob の SHA だけで、履歴も中身も要らないため。
  // 大きなリポジトリでも、手代を起動するたびに待たせる時間を短くする
  await git(
    ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-gc", "--no-auto-maintenance", "--depth=1", "--filter=blob:none", "origin", `+refs/heads/${branch}:${DEFAULT_REF}`],
    { ...local, timeout: NETWORK_GIT_TIMEOUT_MS },
  );
  const commit = (await git(["rev-parse", "--verify", `${DEFAULT_REF}^{commit}`], local)).trim();
  const entries = await listTree(git, local, commit).catch((error: unknown) => {
    throw new NotRetriedError(`既定のブランチの木を読めませんでした: ${errorMessage(error)}`);
  });
  return { branch, commit, entries };
}

// origin/HEAD を見ない理由: 手代が書ける checkout の refs/remotes/origin/HEAD ではなく、GitHub に既定のブランチを尋ねるため
async function defaultBranch(git: Git, mirror: string, local: Parameters<Git>[1]): Promise<string> {
  const output = await git(["ls-remote", "--symref", "origin", "HEAD"], { ...local, timeout: GH_TIMEOUT_MS });
  const branch = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(output)?.[1];
  if (branch === undefined || !BRANCH_NAME.test(branch) || branch.startsWith("-") || branch.split("/").includes("..")) {
    throw new Error(`${mirror} の origin の既定のブランチがわかりません`);
  }
  return branch;
}

/**
 * 既定のブランチの名前を、最初に確かめたときのものに固定する。変わっていれば投げる。
 * 固定する理由: 既定のブランチの名前は GitHub の設定で変えられ、手代のブランチに向け替えられると、手代の書いた設定を既定のブランチの版として信じてしまうため。
 * mirror の外に置く理由: mirror を作り直しても固定を失わないため。変わったことが正しいなら、主人がこのファイルを消す
 */
async function checkPinnedBranch(mirror: string, branch: string): Promise<void> {
  const pinFile = `${mirror.replace(/\.git$/, "")}.default-branch`;
  const pinned = await readFile(pinFile, "utf8").then(
    (text) => text.trim(),
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  if (pinned === undefined) {
    const writing = `${pinFile}.${process.pid}.tmp`;
    await writeFile(writing, `${branch}\n`, { mode: 0o600 });
    await rename(writing, pinFile);
    return;
  }
  if (pinned !== branch) {
    throw new DefaultBranchChangedError(
      `GitHub の既定のブランチが、最初に確かめた ${JSON.stringify(pinned)} から ${JSON.stringify(branch)} に変わっています。` +
        `変えたのが主人なら、${pinFile} を消してから、もう一度送ってください。`,
    );
  }
}

async function listTree(git: Git, local: Parameters<Git>[1], commit: string): Promise<Map<string, Entry>> {
  const listing = await git(["ls-tree", "-r", "-z", "--full-tree", commit], local);
  const entries = new Map<string, Entry>();
  for (const record of listing.split("\0")) {
    const tab = record.indexOf("\t");
    if (tab === -1) continue;
    const [mode = "", , oid = ""] = record.slice(0, tab).split(" ");
    entries.set(record.slice(tab + 1), { mode, oid });
  }
  return entries;
}

/**
 * 作業場所のプロジェクト設定。entries は比べるパスの項目。
 * followed は、設定の symlink が一段ずつ指す作業場所の中のパス。行き先の中身も比べる（CLAUDE.md → AGENTS.md のように、行き先が読まれるため）。
 * escaping は、作業場所の外か作業場所そのものを指す設定の symlink と、作業場所の外か node_modules・.git の下のディレクトリを指す symlink。
 * 既定のブランチの版では中身を保証できず、その下の CLAUDE.md が読まれうるので、違うものとして扱う
 */
type WorktreeConfig = { root: string; entries: Map<string, Entry>; followed: Set<string>; escaping: string[] };

/** 既定のブランチの木にあるディレクトリ。. で始まるディレクトリは、ここにあるものだけを辿る */
function trackedDirectories(entries: ReadonlyMap<string, Entry>): Set<string> {
  const dirs = new Set<string>();
  for (const path of entries.keys()) {
    for (let slash = path.indexOf("/"); slash !== -1; slash = path.indexOf("/", slash + 1)) dirs.add(path.slice(0, slash));
  }
  return dirs;
}

function checkDeadline(deadline: number): void {
  if (Date.now() >= deadline) throw new Error("作業場所の走査が期限までに終わりませんでした");
}

async function readWorktreeConfig(cwd: string, deadline: number, trackedDirs: ReadonlySet<string>): Promise<WorktreeConfig> {
  const root = await realpath(cwd);
  const config: WorktreeConfig = { root, entries: new Map(), followed: new Set(), escaping: [] };
  const links: string[] = [];
  const inside = (absolute: string): string | undefined => {
    const path = relative(root, absolute);
    return path === "" || path.startsWith("..") || isAbsolute(path) ? undefined : path;
  };
  const record = async (path: string): Promise<void> => {
    if (config.entries.size >= MAX_COMPARED_ENTRIES) throw new Error(`比べる設定のファイルが ${MAX_COMPARED_ENTRIES} 件を超えました`);
    const entry = await entryOf(join(root, path));
    config.entries.set(path, entry);
    if (entry.mode === SYMLINK_MODE) links.push(path);
  };
  const visit = async (path: string, isLink: boolean): Promise<void> => {
    if (isProjectConfigPath(path)) return record(path);
    if (isLink && (await linksToUnwalkedDirectory(root, path, inside, trackedDirs, deadline))) config.escaping.push(path);
  };
  await walk(root, "", { everything: false, trackedDirs }, visit, deadline);
  for (let index = 0; index < links.length; index++) {
    checkDeadline(deadline);
    const link = links[index] ?? "";
    const hop = await nextHop(root, link);
    // 行き先の無い symlink は、Claude Code も読めないので、symlink そのものだけを比べる
    if (hop === undefined) continue;
    const target = hop === UNRESOLVABLE ? undefined : inside(hop);
    if (hop === UNRESOLVABLE || target === undefined) {
      config.escaping.push(link);
      continue;
    }
    if (config.followed.has(target)) continue;
    config.followed.add(target);
    const stats = await lstat(hop).catch(() => undefined);
    if (stats === undefined) continue;
    if (stats.isDirectory()) await walk(root, target, { everything: true, trackedDirs }, (path) => record(path), deadline);
    else await record(target);
  }
  return config;
}

const UNRESOLVABLE = Symbol("unresolvable");

/**
 * symlink の一段先を返す。途中に .. を含み、字面で行き先を決められないときは UNRESOLVABLE。途中のディレクトリは解決し、最後の名前は解決しない。行き先のディレクトリが無ければ undefined。
 * 一段ずつにする理由: 最後まで解決すると、途中の symlink（CLAUDE.md → AGENTS.md → 別のファイル）を比べずに飛ばしてしまうため
 */
async function nextHop(root: string, link: string): Promise<string | typeof UNRESOLVABLE | undefined> {
  const absolute = join(root, link);
  const text = await readlink(absolute);
  // 途中の .. を字面で畳まない理由: その手前の名前が symlink なら、OS は行き先の親へ戻るので、字面の行き先と実際に読む場所がずれるため
  const parts = text.split("/");
  if (parts.some((part, index) => part === ".." && parts.slice(0, index).some((before) => before !== ".." && before !== "" && before !== "."))) return UNRESOLVABLE;
  const pointed = resolve(dirname(absolute), text);
  const parent = await realpath(dirname(pointed)).catch(() => undefined);
  return parent === undefined ? undefined : join(parent, basename(pointed));
}

/**
 * 設定でない symlink が、走査しないディレクトリ（作業場所の外、node_modules・.git・既定のブランチに無い道具のディレクトリの下）を指すか。
 * 指していれば、その下の CLAUDE.md を比べられないので違いとして扱う。
 * 例外は根の nix の結果（result → /nix/store）で、行き先に設定の形のファイルが無いと確かめたときだけ許す
 */
async function linksToUnwalkedDirectory(
  root: string,
  link: string,
  inside: (absolute: string) => string | undefined,
  trackedDirs: ReadonlySet<string>,
  deadline: number,
): Promise<boolean> {
  const resolved = await realpath(join(root, link)).catch(() => undefined);
  if (resolved === undefined) return false;
  const isDirectory = await lstat(resolved).then((stats) => stats.isDirectory(), () => false);
  if (!isDirectory) return false;
  if (resolved.startsWith(NIX_STORE) && NIX_RESULT_LINK.test(link)) return containsConfigShapedPath(resolved, deadline);
  const target = inside(resolved);
  return target === undefined || isUnwalkedPath(target, trackedDirs);
}

async function containsConfigShapedPath(dir: string, deadline: number): Promise<boolean> {
  let found = false;
  await walk(dir, "", { everything: true, trackedDirs: new Set() }, async (path, isLink) => {
    const parts = path.split("/");
    // 中の symlink も見つけたことにする理由: 走査は symlink の先を辿らないので、その先にある設定を確かめられないため
    if (isLink || parts.includes(".claude") || parts.at(-1) === "CLAUDE.md" || parts.at(-1) === "CLAUDE.local.md") found = true;
  }, deadline);
  return found;
}

/** 作業場所の走査が辿らないディレクトリか。dir はそのディレクトリのパス（root からの相対） */
function isUnwalkedDirectory(dir: string, trackedDirs: ReadonlySet<string>): boolean {
  const name = dir.slice(dir.lastIndexOf("/") + 1);
  return skippedDirectory(name) || (TOOL_DIRECTORIES.has(name) && !trackedDirs.has(dir));
}

/** path の途中に、作業場所の走査が辿らないディレクトリがあるか。.claude の下は辿るので、そこで見るのをやめる */
function isUnwalkedPath(path: string, trackedDirs: ReadonlySet<string>): boolean {
  const parts = path.split("/");
  for (let index = 0; index < parts.length; index++) {
    if (parts[index] === ".claude") return false;
    if (isUnwalkedDirectory(parts.slice(0, index + 1).join("/"), trackedDirs)) return true;
  }
  return false;
}

/**
 * dir の下のファイルと symlink を、root からの相対パスで visit に渡す。.git は辿らない。symlink の先は辿らない。
 * everything でなければ、.claude の外の node_modules（isProjectConfigPath と同じ線引き）と、既定のブランチに無い道具のディレクトリ（TOOL_DIRECTORIES）も辿らない。
 * deadline を過ぎたら投げる
 */
async function walk(
  root: string,
  dir: string,
  scope: { everything: boolean; trackedDirs: ReadonlySet<string> },
  visit: (path: string, isLink: boolean) => Promise<void>,
  deadline: number,
  insideClaude = false,
): Promise<void> {
  checkDeadline(deadline);
  let entries;
  try {
    entries = await readdir(join(root, dir), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    checkDeadline(deadline);
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (!entry.isDirectory()) {
      await visit(path, entry.isSymbolicLink());
      continue;
    }
    if (entry.name === ".git") continue;
    const inside = insideClaude || entry.name === ".claude";
    if (!scope.everything && !inside && isUnwalkedDirectory(path, scope.trackedDirs)) continue;
    await walk(root, path, scope, visit, deadline, inside);
  }
}

/** git が木に書くのと同じ形の項目を作る。中身は blob の SHA-1 にして比べる */
async function entryOf(path: string): Promise<Entry> {
  const stats = await lstat(path);
  if (stats.isSymbolicLink()) return { mode: SYMLINK_MODE, oid: blobOid(await readlink(path, { encoding: "buffer" })) };
  // hardlink を一致させない理由: 作業場所の外のファイルとつながっていると、確かめたあとに外から中身を書き換えられるため。
  // git の checkout が作るファイルは hardlink にならない
  if (!stats.isFile() || stats.nlink > 1 || stats.size > MAX_CONFIG_FILE_BYTES) return { mode: UNSUPPORTED_MODE, oid: "" };
  // git は実行の権限を所有者の x で決める
  const content = await readFile(path);
  return { mode: stats.mode & 0o100 ? "100755" : "100644", oid: blobOid(content), content };
}

function blobOid(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** 既定のブランチの木（trusted）と作業場所で、プロジェクト設定として比べるパスのうち違うものを返す */
function diffProjectConfig(trusted: ReadonlyMap<string, Entry>, worktree: WorktreeConfig): Difference[] {
  const underFollowed = (path: string) => [...worktree.followed].some((target) => path === target || path.startsWith(`${target}/`));
  const compared = new Set([...worktree.entries.keys()]);
  for (const path of trusted.keys()) if (isProjectConfigPath(path) || underFollowed(path)) compared.add(path);
  const differing = new Map<string, Difference>(worktree.escaping.map((path) => [path, { path, kind: "changed" }]));
  for (const path of compared) {
    const expected = trusted.get(path);
    const actual = worktree.entries.get(path);
    if (expected?.mode === actual?.mode && expected?.oid === actual?.oid) continue;
    if (!differing.has(path)) differing.set(path, { path, kind: expected === undefined ? "worktree-only" : actual === undefined ? "default-only" : "changed" });
  }
  return [...differing.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * パッケージや作業を動かすコマンドの名前と、そのコマンドが読む作業場所のファイル。
 * hook が `bun run lint` のように動かすと、名指したファイルではなく、このファイルに書いた中身が動くため
 */
const RUNNER_MANIFESTS: Record<string, readonly string[]> = {
  npm: ["package.json"],
  npx: ["package.json"],
  pnpm: ["package.json"],
  pnpx: ["package.json"],
  yarn: ["package.json"],
  bun: ["package.json", "bunfig.toml"],
  bunx: ["package.json", "bunfig.toml"],
  node: ["package.json"],
  deno: ["deno.json", "deno.jsonc"],
  make: ["Makefile", "GNUmakefile", "makefile"],
  just: ["justfile", "Justfile", ".justfile"],
  task: ["Taskfile.yml", "Taskfile.yaml"],
};

// コマンドの文字列を、パスとコマンドの名前に切り分ける区切り
const COMMAND_SEPARATORS = /[\s"'`=;|&(){}<>,[\]]+/;
const PROJECT_DIR_PREFIX = /^\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)\/?/;
// CLAUDE.md などの @ で取り込むパス
const MARKDOWN_IMPORT = /(?:^|\s)@([^\s`'"()<>]+)/g;
// skill やコマンドの本文で、読み込んだときに動くコマンド（!`...`）
const MARKDOWN_COMMAND = /!`([^`]+)`/g;

/**
 * 一致を確かめた設定の中身が名指す作業場所のファイルを拾い、既定のブランチの版と比べる。
 * 名指されたファイルがさらに名指すファイルも辿る（hook のスクリプトが別のスクリプトを呼ぶなど）。
 * 拾うもの: JSON の設定（settings・.mcp.json）の文字列の中のパスとコマンドの名前、文字列そのものが指すディレクトリ（ローカルの plugin の置き場所など）、
 * スクリプトの中のパスとコマンドの名前、Markdown の @ の取り込みと !`...` のコマンド。
 * Markdown の地の文のパスを拾わない理由: CLAUDE.md や skill は作業するコードのパスに触れるのが普通で、拾うとコードを直しただけで手代が続けられなくなるため
 */
async function diffReferencedFiles(trusted: ReadonlyMap<string, Entry>, trackedDirs: ReadonlySet<string>, worktree: WorktreeConfig, deadline: number): Promise<Difference[]> {
  const root = await realpath(worktree.root);
  const seen = new Set(worktree.entries.keys());
  const pending: [string, Entry][] = [...worktree.entries];
  const referenced = new Map<string, Entry | undefined>();
  const add = async (candidate: string, allowDirectory: boolean): Promise<void> => {
    const path = normalizeReference(candidate);
    if (path === undefined || seen.has(path)) return;
    if (trackedDirs.has(path)) {
      if (!allowDirectory) return;
      seen.add(path);
      for (const tracked of trusted.keys()) if (tracked.startsWith(`${path}/`)) await add(tracked, false);
      return;
    }
    seen.add(path);
    if (seen.size > MAX_COMPARED_ENTRIES) throw new Error(`比べる設定のファイルが ${MAX_COMPARED_ENTRIES} 件を超えました`);
    const entry = await entryOf(join(root, path)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      throw error;
    });
    // 作業場所にだけあるディレクトリは、ファイルの名前でないので比べない
    if (entry !== undefined && entry.mode === UNSUPPORTED_MODE && (await lstat(join(root, path))).isDirectory()) return;
    referenced.set(path, entry);
    if (entry !== undefined) pending.push([path, entry]);
  };
  for (let item = pending.shift(); item !== undefined; item = pending.shift()) {
    checkDeadline(deadline);
    const [path, entry] = item;
    // symlink は行き先も比べる理由: symlink そのものが既定のブランチと同じでも、行き先のファイルを手代が書き換えうるため
    const references =
      entry.mode === SYMLINK_MODE
        ? linkReference(path, await readlink(join(root, path)))
        : entry.content === undefined
          ? []
          : referencesIn(path, entry.content);
    for (const reference of references) {
      for (const candidate of resolveReference(path, reference)) await add(candidate, reference.allowDirectory);
    }
  }
  const differing: Difference[] = [];
  for (const [path, actual] of referenced) {
    const expected = trusted.get(path);
    if (expected?.mode === actual?.mode && expected?.oid === actual?.oid) continue;
    differing.push({ path, kind: expected === undefined ? "worktree-only" : actual === undefined ? "default-only" : "changed" });
  }
  return differing.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * 設定やスクリプトの中で見つけた参照。allowDirectory は、ディレクトリを指すならその中身を比べるか。
 * module は、./ や ../ で始まり、参照する側のファイルのディレクトリから解決されうるもの（import や require の形）
 */
type Reference = { path: string; allowDirectory: boolean; module: boolean };

// 拡張子なしの module の参照を、実際に読まれうるファイルに広げるときの候補
const MODULE_SUFFIXES = [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json", ".sh", ".py", "/index.ts", "/index.js", "/index.mjs"];
// JSON の値そのものをディレクトリの参照とみなす形。名前だけ（"src"・"test"）を外す理由: env などの値がたまたま同じ名前でも、
// そのディレクトリをまるごと比べ、コードを直しただけで手代が続けられなくなるため
const DIRECTORY_REFERENCE = /^(?:\.\/|\$\{?CLAUDE_PROJECT_DIR)|\//;

/** symlink の行き先を、リンクのあるディレクトリから解決した参照にする。作業場所の外を指す絶対パスは参照にしない */
function linkReference(link: string, target: string): Reference[] {
  if (target.startsWith("/")) return [];
  return [{ path: posix.join(posix.dirname(link), target), allowDirectory: true, module: false }];
}

/**
 * 参照を、作業場所の根からの相対パスの候補にする。
 * 根から解決するほかに、module の形なら参照する側のファイルのディレクトリからも解決し、拡張子が無ければ拡張子を付けた候補も足す。
 * 作業場所の外を指すものは捨てる
 */
function resolveReference(source: string, reference: Reference): string[] {
  const raw = reference.path;
  const fromProjectDir = PROJECT_DIR_PREFIX.test(raw);
  const bases = reference.module && !fromProjectDir ? ["", posix.dirname(source)] : [""];
  const candidates = new Set<string>();
  for (const base of bases) {
    const joined = posix.normalize(posix.join(base, raw.replace(PROJECT_DIR_PREFIX, "")));
    const path = normalizeReference(joined);
    if (path === undefined) continue;
    candidates.add(path);
    if (reference.module && !posix.basename(path).includes(".")) for (const suffix of MODULE_SUFFIXES) candidates.add(`${path}${suffix}`);
  }
  return [...candidates];
}

function referencesIn(path: string, content: Buffer): Reference[] {
  const text = content.toString("utf8");
  if (path.endsWith(".md")) {
    const imports = [...text.matchAll(MARKDOWN_IMPORT)].map((matched) => ({ path: matched[1] ?? "", allowDirectory: false, module: true }));
    const commands = [...text.matchAll(MARKDOWN_COMMAND)].flatMap((matched) => commandReferences(matched[1] ?? ""));
    return [...imports, ...commands];
  }
  if (path.endsWith(".json")) {
    try {
      // 文字列そのものがディレクトリを指すときだけ、ディレクトリの中身を比べる。コマンドの中のディレクトリ（`bun test src` など）まで比べると、
      // コードを直しただけで手代が続けられなくなるため
      return jsonStrings(JSON.parse(text)).flatMap((value) => [
        ...(DIRECTORY_REFERENCE.test(value.trim()) ? [{ path: value.trim(), allowDirectory: true, module: false }] : []),
        ...commandReferences(value),
      ]);
    } catch {
      // 読めない JSON は、Claude Code も設定として読めないので、スクリプトと同じく文字列として拾う
    }
  }
  return commandReferences(text);
}

function commandReferences(command: string): Reference[] {
  const references: Reference[] = [];
  // クォートを先に外す理由: シェルは "$CLAUDE_PROJECT_DIR"/scripts/x.sh のようにつながった引数を 1 つのパスとして読むため
  for (const token of command.replace(/["']/g, "").split(COMMAND_SEPARATORS)) {
    const name = token.replace(PROJECT_DIR_PREFIX, "");
    for (const manifest of RUNNER_MANIFESTS[basename(name)] ?? []) references.push({ path: manifest, allowDirectory: false, module: false });
    references.push({ path: name, allowDirectory: false, module: name.startsWith("./") || name.startsWith("../") });
  }
  return references;
}

function jsonStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(jsonStrings);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(jsonStrings);
  return [];
}

/** 作業場所の根からの相対パスにそろえる。作業場所の外を指すものと、パスの形でないものは undefined */
function normalizeReference(candidate: string): string | undefined {
  let path = candidate.replace(PROJECT_DIR_PREFIX, "").replace(/[.:]+$/, "");
  while (path.startsWith("./")) path = path.slice(2);
  path = path.replace(/\/+$/, "");
  if (path === "" || path.startsWith("/") || path.startsWith("-") || path.startsWith("~") || path.includes("$")) return undefined;
  if (path.split("/").some((part) => part === ".." || part === "." || part === "")) return undefined;
  return path;
}
