import { execFile } from "node:child_process";
import { copyFile, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type { RepoTarget } from "./target";

const execFileAsync = promisify(execFile);

export type WorkspaceResult = { ok: true; cwd: string } | { ok: false; error: string };

export type WorkspacePreparerOptions = { reposRoot: string; worktreesRoot: string };

const WORKTREE_INCLUDE_FILE = ".worktreeinclude";

export class WorkspacePreparer {
  constructor(private readonly options: WorkspacePreparerOptions) {}

  async prepare(target: RepoTarget, id: string): Promise<WorkspaceResult> {
    const name = `${target.org}/${target.repo}`;
    const checkout = join(this.options.reposRoot, target.org, target.repo);
    if (!(await isDirectory(join(checkout, ".git")))) return { ok: false, error: `${name} が見つかりません` };
    const cwd = join(this.options.worktreesRoot, target.org, target.repo, id);
    try {
      await git(checkout, "fetch", "--quiet", "origin");
      const base = target.base ?? (await defaultBranch(checkout));
      await mkdir(dirname(cwd), { recursive: true });
      await git(checkout, "worktree", "add", "--quiet", "--no-track", "-b", `banto/${id}`, cwd, `refs/remotes/origin/${base}`);
      await copyWorktreeIncludes(checkout, cwd);
      return { ok: true, cwd };
    } catch (error) {
      return { ok: false, error: `${name} の worktree を用意できませんでした: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd })).stdout;
}

// origin/HEAD を見ない理由: clone の仕方によっては手元に設定されておらず、origin で既定のブランチを変えても追従しないため
async function defaultBranch(checkout: string): Promise<string> {
  const output = await git(checkout, "ls-remote", "--symref", "origin", "HEAD");
  const matched = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(output);
  if (matched?.[1] === undefined) throw new Error("origin の既定のブランチがわかりません");
  return matched[1];
}

async function copyWorktreeIncludes(checkout: string, worktree: string): Promise<void> {
  if (!(await isFile(join(checkout, WORKTREE_INCLUDE_FILE)))) return;
  const listed = await git(checkout, "ls-files", "--others", "--ignored", `--exclude-from=${WORKTREE_INCLUDE_FILE}`, "-z");
  for (const path of listed.split("\0").filter((entry) => entry.length > 0)) {
    await mkdir(dirname(join(worktree, path)), { recursive: true });
    await copyFile(join(checkout, path), join(worktree, path));
  }
}

async function isDirectory(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isDirectory(), () => false);
}

async function isFile(path: string): Promise<boolean> {
  return stat(path).then((s) => s.isFile(), () => false);
}
