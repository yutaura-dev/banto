import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkoutRepo, createGit, linkedWorktreeRepo, type Git, type GitRepo } from "../git";
import type { RepoTarget } from "./target";

export type WorkspaceResult = { ok: true; cwd: string } | { ok: false; error: string };

export type RestoreResult = { ok: true; recreated: boolean } | { ok: false; error: string };

/**
 * worktree を片付けた結果。
 * kept: 未コミットの変更があり、消すと失うので残した。absent: すでに無かった。
 */
export type RemoveResult =
  | { kind: "removed"; unpushedCommits: number }
  | { kind: "kept"; reason: "uncommitted-changes" }
  | { kind: "absent" }
  | { kind: "failed"; error: string };

/** git は banto の固めた git（src/git.ts）。テストで差し替えられるようにする */
export type WorkspacePreparerOptions = { reposRoot: string; worktreesRoot: string; git?: Git };

/** スレッドの worktree の場所。checkout は元の checkout、id はスレッドの ID（.git/worktrees の下の名前でもある） */
export type WorktreeLocation = { cwd: string; checkout: string; id: string };

const WORKTREE_INCLUDE_FILE = ".worktreeinclude";

/**
 * worktree の add と remove の期限。
 * ローカルの既定（30 秒）にしない理由: node_modules の多い worktree の remove や大きなリポジトリの add は 30 秒を超えうり、
 * 途中で切れると半端な worktree と登録が残って、片付けも作り直しも通らなくなるため
 */
export const WORKTREE_GIT_TIMEOUT_MS = 10 * 60 * 1000;

export class WorkspacePreparer {
  private readonly git: Git;

  constructor(private readonly options: WorkspacePreparerOptions) {
    this.git = options.git ?? createGit();
  }

  async prepare(target: RepoTarget, id: string): Promise<WorkspaceResult> {
    const name = `${target.org}/${target.repo}`;
    const checkout = join(this.options.reposRoot, target.org, target.repo);
    if (!(await isDirectory(join(checkout, ".git")))) return { ok: false, error: `${name} が見つかりません` };
    const cwd = join(this.options.worktreesRoot, target.org, target.repo, id);
    try {
      await this.inCheckout(checkout, "fetch", "--quiet", "origin");
      const base = target.base ?? (await this.defaultBranch(checkout));
      await mkdir(dirname(cwd), { recursive: true });
      await this.worktreeCommand(checkout, "add", "--quiet", "--no-track", "-b", `banto/${id}`, cwd, `refs/remotes/origin/${base}`);
      await this.copyWorktreeIncludes(checkout, cwd);
      return { ok: true, cwd };
    } catch (error) {
      return { ok: false, error: `${name} の worktree を用意できませんでした: ${errorMessage(error)}` };
    }
  }

  /**
   * スレッドの worktree を消す。ブランチ banto/<id> は残すので、コミットした作業は失わない（ADR-0015）。
   * 未コミットの変更（まだ add していないファイルを含む）があれば消さない。
   */
  async remove(cwd: string): Promise<RemoveResult> {
    const location = this.locate(cwd);
    if (location === undefined) return { kind: "failed", error: `${cwd} は worktree の置き場所の中にありません` };
    try {
      if (!(await isDirectory(cwd))) return { kind: "absent" };
      const repo = this.worktreeRepo(location);
      // --ignore-submodules=dirty にする理由: submodule の中で status を走らせず、その gitdir の設定を読ませないため（ADR-0026）。
      // gitlink の追加や付け替えは見えたまま
      if ((await this.git(["status", "--porcelain", "--ignore-submodules=dirty"], { cwd, repo })).trim() !== "") return { kind: "kept", reason: "uncommitted-changes" };
      const unpushedCommits = Number((await this.git(["rev-list", "--count", "HEAD", "--not", "--remotes"], { cwd, repo })).trim());
      // --force を付けない理由: 確かめたあとに変更が入っても、git の側でもう一度止めてもらうため
      await this.worktreeCommand(location.checkout, "remove", cwd);
      return { kind: "removed", unpushedCommits };
    } catch (error) {
      return { kind: "failed", error: errorMessage(error) };
    }
  }

  /** worktree を持つ checkout ごとに 1 回、git を通さずに消えた worktree の登録を片付ける（git worktree prune）。 */
  async prune(cwds: readonly string[]): Promise<void> {
    const checkouts = new Set(cwds.map((cwd) => this.locate(cwd)?.checkout).filter((checkout) => checkout !== undefined));
    for (const checkout of checkouts) {
      if (await isDirectory(join(checkout, ".git"))) await this.inCheckout(checkout, "worktree", "prune");
    }
  }

  /**
   * 片付けた worktree を、同じ場所にスレッドのブランチから作り直す。
   * 同じ場所にする理由: セッションの記録は作業ディレクトリごとに保存され、違う場所では再開できないため（ADR-0005）。
   */
  async restore(cwd: string): Promise<RestoreResult> {
    if (await isDirectory(cwd)) return { ok: true, recreated: false };
    const location = this.locate(cwd);
    if (location === undefined) return { ok: false, error: `${cwd} は worktree の置き場所の中にありません` };
    const branch = `banto/${location.id}`;
    try {
      // 先に prune する理由: git を通さずに消えた worktree が登録に残っていると、同じ場所に add できないため
      await this.inCheckout(location.checkout, "worktree", "prune");
      const hasBranch = await this.inCheckout(location.checkout, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).then(() => true, () => false);
      if (!hasBranch) return { ok: false, error: `ブランチ ${branch} が見つからないので、作業場所を作り直せません` };
      await mkdir(dirname(cwd), { recursive: true });
      await this.worktreeCommand(location.checkout, "add", "--quiet", cwd, branch);
      await this.copyWorktreeIncludes(location.checkout, cwd);
      return { ok: true, recreated: true };
    } catch (error) {
      return { ok: false, error: `作業場所を作り直せませんでした: ${errorMessage(error)}` };
    }
  }

  /** スレッドの worktree の元になった checkout。worktree の置き場所の形でなければ undefined。 */
  checkoutOf(cwd: string): string | undefined {
    return this.locate(cwd)?.checkout;
  }

  /** prepare が切る <worktreesRoot>/<org>/<repo>/<id> の形から、元の checkout とスレッドの ID を引く。 */
  locate(cwd: string): WorktreeLocation | undefined {
    const path = relative(resolve(this.options.worktreesRoot), resolve(cwd));
    const parts = path.split(sep);
    if (isAbsolute(path) || parts.length !== 3 || parts.some((part) => part === "" || part === "..")) return undefined;
    const [org, repo, id] = parts as [string, string, string];
    return { cwd: resolve(cwd), checkout: join(this.options.reposRoot, org, repo), id };
  }

  /**
   * 手代の worktree を、git に .git のファイルから探させずに名指す。
   * 探させない理由: worktree の中は手代が書けるので、.git のファイルで別の .git とその設定へ向けられうるため
   */
  worktreeRepo(location: WorktreeLocation): GitRepo {
    return linkedWorktreeRepo(location.checkout, location.id, location.cwd);
  }

  private inCheckout(checkout: string, ...args: string[]): Promise<string> {
    return this.git(args, { cwd: checkout, repo: checkoutRepo(checkout) });
  }

  private worktreeCommand(checkout: string, ...args: string[]): Promise<string> {
    return this.git(["worktree", ...args], { cwd: checkout, repo: checkoutRepo(checkout), timeout: WORKTREE_GIT_TIMEOUT_MS });
  }

  // origin/HEAD を見ない理由: clone の仕方によっては手元に設定されておらず、origin で既定のブランチを変えても追従しないため
  private async defaultBranch(checkout: string): Promise<string> {
    const output = await this.inCheckout(checkout, "ls-remote", "--symref", "origin", "HEAD");
    const matched = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(output);
    if (matched?.[1] === undefined) throw new Error("origin の既定のブランチがわかりません");
    return matched[1];
  }

  private async copyWorktreeIncludes(checkout: string, worktree: string): Promise<void> {
    if (!(await isFile(join(checkout, WORKTREE_INCLUDE_FILE)))) return;
    const listed = await this.inCheckout(checkout, "ls-files", "--others", "--ignored", `--exclude-from=${WORKTREE_INCLUDE_FILE}`, "-z");
    for (const path of listed.split("\0").filter((entry) => entry.length > 0)) {
      await mkdir(dirname(join(worktree, path)), { recursive: true });
      await copyFile(join(checkout, path), join(worktree, path));
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isDirectory(), () => false);
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isFile(), () => false);
}
