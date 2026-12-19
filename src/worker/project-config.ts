import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, readlink, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { bareRepo, LOCAL_GIT_TIMEOUT_MS, NETWORK_GIT_TIMEOUT_MS, type Git } from "../git";
import { errorMessage } from "./error-message";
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
};

/** git の木の 1 つの項目。mode は git の mode（100644・100755・120000 など）、oid は blob の SHA */
type Entry = { mode: string; oid: string };

const DEFAULT_REF = "refs/banto/default";
const SYMLINK_MODE = "120000";
// 通常のファイルと symlink のほか（FIFO やデバイスなど）。git の木には無い種類なので、どの版とも一致させない
const UNSUPPORTED_MODE = "unsupported";
// 長い一覧でスレッドを埋めないための上限
const SHOWN_PATHS = 10;
const REPO_SEGMENT = /^[A-Za-z0-9_.-]+$/;

/**
 * Claude Code がプロジェクト設定として読むパスか。リポジトリの根からの / 区切りの相対パスで渡す。
 * .claude/ はまるごと比べる理由: hooks・skills・agents・commands・rules など、読むものは Claude Code の版で増えていくため。
 * settings.local.json を外す理由: 手代のセッションは local を読まず（agent.ts の settingSources）、.worktreeinclude で写されうるため。
 * node_modules と、.claude のほかの . で始まるディレクトリの下を外す理由: 依存や道具の中身で、セッションを始めるときには読まれず、
 * 含めると依存を入れただけで既定のブランチと違ってしまうため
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
  return name === "node_modules" || (name.startsWith(".") && name !== ".claude");
}

/**
 * 手代のセッションを起動する前に、作業場所のプロジェクト設定が、そのリポジトリの GitHub 上の既定のブランチの版と同じかを確かめる（ADR-0029）。
 * 比べる元を banto 専用の bare clone に取る理由: 主人の checkout の .git（refs/remotes/origin/*・refs/heads/*・index・objects）は
 * 手代の sandbox から書けるので、そこを元にすると、手代の書いた中身を既定のブランチの版として信じてしまうため。
 * 違えば起動しない（揃えてから起動しない）理由は ADR-0029 に書いた
 */
export function createProjectConfigGuard(options: ProjectConfigGuardOptions): (cwd: string) => Promise<ProjectConfigCheck> {
  return async (cwd) => {
    const target = options.target(cwd);
    if (target === undefined) return { ok: false, error: `${cwd} は worktree の置き場所の中にないため、プロジェクト設定を確かめられませんでした` };
    const name = `${target.org}/${target.repo}`;
    let trusted: Map<string, Entry>;
    try {
      const { mirror, commit } = await syncDefaultBranch(options, target.org, target.repo);
      trusted = await listTree(options.git, mirror, commit);
    } catch (error) {
      // 確かめられないまま起動しない理由: 確かめていない設定を読み込ませることになるため
      return { ok: false, error: `${name} の既定のブランチを取れず、プロジェクト設定を確かめられなかったので、手代を起動しませんでした: ${errorMessage(error)}` };
    }
    const differing = diffProjectConfig(trusted, await readWorktreeConfig(cwd));
    if (differing.length === 0) return { ok: true };
    return { ok: false, error: mismatchMessage(name, differing) };
  };
}

function mismatchMessage(name: string, differing: string[]): string {
  // JSON の文字列にする理由: パスは手代が決められ、改行や記号でスレッドや番頭への文を崩しうるため
  const shown = differing.slice(0, SHOWN_PATHS).map((path) => JSON.stringify(path));
  const rest = differing.length > SHOWN_PATHS ? `（ほか ${differing.length - SHOWN_PATHS} 件）` : "";
  return (
    `作業場所のプロジェクト設定（.claude/、.mcp.json、CLAUDE.md など）が ${name} の既定のブランチの版と違うため、読み込ませずに手代の起動を止めました。` +
    `違うパス: ${shown.join(", ")}${rest}。` +
    "設定の変更を既定のブランチに入れる（PR をマージする）か、作業場所のその設定を既定のブランチの版に戻してから、もう一度送ってください。"
  );
}

/** 既定のブランチの先頭を banto 専用の bare clone に取り、そのコミットの SHA を返す */
async function syncDefaultBranch(options: ProjectConfigGuardOptions, org: string, repo: string): Promise<{ mirror: string; commit: string }> {
  // 名前を確かめる理由: org と repo で state の下の場所を組み立てるので、.. などで外へ出さないため
  for (const segment of [org, repo]) {
    if (!REPO_SEGMENT.test(segment) || segment.startsWith(".")) throw new Error(`リポジトリの名前の形を読めませんでした: ${org}/${repo}`);
  }
  const mirror = join(options.root, org, `${repo}.git`);
  // origin の URL を主人の checkout の remote から読まない理由: 依頼の org と repo から組み立てれば、手代が触れうる場所の値に頼らずに済むため
  const url = (options.originUrl ?? githubOriginUrl)(org, repo);
  const git = options.git;
  const local = { cwd: mirror, repo: bareRepo(mirror), timeout: LOCAL_GIT_TIMEOUT_MS };
  // 同じ mirror への fetch を並べない理由: 並んだ fetch が同じ ref の lock を取り合って、片方の手代の起動が失敗するため
  const commit = await onReviewMirror(mirror, async () => {
    await mkdir(options.root, { recursive: true, mode: 0o700 });
    await chmod(options.root, 0o700);
    await removeAbandonedCreations(mirror);
    const broken = await brokenMirrorReason(mirror, git, local);
    if (broken === undefined) await git(["config", "remote.origin.url", url], local);
    else {
      if (broken !== MISSING_MIRROR) console.warn("config mirror recreated", { mirror, reason: broken });
      await createMirror(mirror, url, git);
    }
    await removeInterruptedFetchLeftovers(mirror);
    // HEAD を取る理由: GitHub の既定のブランチの名前を、手代が書ける checkout の refs/remotes/origin/HEAD から引かずに済むため。
    // --depth=1 と --filter=blob:none にする理由: 比べるのは木に書かれた blob の SHA だけで、履歴も中身も要らないため。
    // 大きなリポジトリでも、手代を起動するたびに待たせる時間を短くする
    await git(
      ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-auto-gc", "--no-auto-maintenance", "--depth=1", "--filter=blob:none", "origin", `+HEAD:${DEFAULT_REF}`],
      { ...local, timeout: NETWORK_GIT_TIMEOUT_MS },
    );
    return (await git(["rev-parse", "--verify", `${DEFAULT_REF}^{commit}`], local)).trim();
  });
  return { mirror, commit };
}

async function listTree(git: Git, mirror: string, commit: string): Promise<Map<string, Entry>> {
  const listing = await git(["ls-tree", "-r", "-z", "--full-tree", commit], { cwd: mirror, repo: bareRepo(mirror), timeout: LOCAL_GIT_TIMEOUT_MS });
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
 * followed は、設定の symlink が指す作業場所の中のパス。行き先の中身も比べる（CLAUDE.md → AGENTS.md のように、行き先が読まれるため）。
 * escaping は、作業場所の外か作業場所そのものを指す symlink。既定のブランチの版では中身を保証できないので、違うものとして扱う
 */
type WorktreeConfig = { entries: Map<string, Entry>; followed: Set<string>; escaping: string[] };

async function readWorktreeConfig(cwd: string): Promise<WorktreeConfig> {
  const root = await realpath(cwd);
  const config: WorktreeConfig = { entries: new Map(), followed: new Set(), escaping: [] };
  const links: string[] = [];
  const record = async (path: string): Promise<void> => {
    const entry = await entryOf(join(root, path));
    config.entries.set(path, entry);
    if (entry.mode === SYMLINK_MODE) links.push(path);
  };
  await walk(root, "", false, async (path) => {
    if (isProjectConfigPath(path)) await record(path);
  });
  for (let link = links.shift(); link !== undefined; link = links.shift()) {
    const resolved = await realpath(join(root, link)).catch(() => undefined);
    // 行き先の無い symlink は、Claude Code も読めないので、symlink そのものだけを比べる
    if (resolved === undefined) continue;
    const target = relative(root, resolved);
    if (target === "" || target.startsWith("..") || isAbsolute(target)) {
      config.escaping.push(link);
      continue;
    }
    if (config.followed.has(target)) continue;
    config.followed.add(target);
    if ((await stat(resolved)).isDirectory()) await walk(root, target, true, record);
    else await record(target);
  }
  return config;
}

/**
 * dir の下のファイルと symlink を、root からの相対パスで visit に渡す。.git は辿らない。symlink の先は辿らない。
 * everything でなければ、.claude の外の node_modules と . で始まるディレクトリも辿らない（isProjectConfigPath と同じ線引き）
 */
async function walk(root: string, dir: string, everything: boolean, visit: (path: string) => Promise<void>, insideClaude = false): Promise<void> {
  let entries;
  try {
    entries = await readdir(join(root, dir), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (!entry.isDirectory()) {
      await visit(path);
      continue;
    }
    if (entry.name === ".git") continue;
    const inside = insideClaude || entry.name === ".claude";
    if (!everything && !inside && skippedDirectory(entry.name)) continue;
    await walk(root, path, everything, visit, inside);
  }
}

/** git が木に書くのと同じ形の項目を作る。中身は blob の SHA-1 にして比べる */
async function entryOf(path: string): Promise<Entry> {
  const stats = await lstat(path);
  if (stats.isSymbolicLink()) return { mode: SYMLINK_MODE, oid: blobOid(await readlink(path, { encoding: "buffer" })) };
  if (!stats.isFile()) return { mode: UNSUPPORTED_MODE, oid: "" };
  // git は実行の権限を所有者の x で決める
  return { mode: stats.mode & 0o100 ? "100755" : "100644", oid: blobOid(await readFile(path)) };
}

function blobOid(content: Buffer): string {
  return createHash("sha1").update(`blob ${content.length}\0`).update(content).digest("hex");
}

/** 既定のブランチの木（trusted）と作業場所で、プロジェクト設定として比べるパスのうち違うものを返す */
function diffProjectConfig(trusted: ReadonlyMap<string, Entry>, worktree: WorktreeConfig): string[] {
  const underFollowed = (path: string) => [...worktree.followed].some((target) => path === target || path.startsWith(`${target}/`));
  const compared = new Set([...worktree.entries.keys()]);
  for (const path of trusted.keys()) if (isProjectConfigPath(path) || underFollowed(path)) compared.add(path);
  const differing = new Set(worktree.escaping);
  for (const path of compared) {
    const expected = trusted.get(path);
    const actual = worktree.entries.get(path);
    if (expected?.mode !== actual?.mode || expected?.oid !== actual?.oid) differing.add(path);
  }
  return [...differing].sort();
}
