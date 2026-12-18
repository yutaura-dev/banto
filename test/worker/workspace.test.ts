import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { WorkspacePreparer } from "../../src/worker/workspace";

const run = promisify(execFile);
const git = async (cwd: string, ...args: string[]) => (await run("git", args, { cwd })).stdout.trim();

let root: string;
let origin: string;
let checkout: string;
let preparer: WorkspacePreparer;

async function commit(dir: string, name: string): Promise<string> {
  await writeFile(join(dir, name), name);
  await git(dir, "add", name);
  await git(dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", name);
  return git(dir, "rev-parse", "HEAD");
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "banto-workspace-"));
  origin = join(root, "origin.git");
  const seed = join(root, "seed");
  await run("git", ["init", "-q", "--bare", "-b", "develop", origin]);
  await run("git", ["clone", "-q", origin, seed]);
  await git(seed, "checkout", "-qb", "main");
  await commit(seed, "on-main");
  await git(seed, "push", "-q", "origin", "main");
  await git(seed, "checkout", "-qb", "develop");
  await writeFile(join(seed, ".gitignore"), ".env.local\n");
  await writeFile(join(seed, ".worktreeinclude"), ".env.local\n");
  await git(seed, "add", ".gitignore", ".worktreeinclude");
  await commit(seed, "on-develop");
  await git(seed, "push", "-q", "origin", "develop");

  checkout = join(root, "repos", "some-org", "some-repo");
  await run("git", ["clone", "-q", origin, checkout]);
  await writeFile(join(checkout, ".env.local"), "SECRET=1");
  preparer = new WorkspacePreparer({ reposRoot: join(root, "repos"), worktreesRoot: join(root, "worktrees") });

  // 手元の checkout を取ったあとに origin が進んだ状態にする
  await commit(seed, "after-clone");
  await git(seed, "push", "-q", "origin", "develop");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("WorkspacePreparer", () => {
  it("origin を fetch し、既定のブランチの最新から、スレッド用のブランチの worktree を切る", async () => {
    const result = await preparer.prepare({ org: "some-org", repo: "some-repo" }, "thread-1");

    expect(result).toEqual({ ok: true, cwd: join(root, "worktrees", "some-org", "some-repo", "thread-1") });
    if (!result.ok) return;
    expect(await git(result.cwd, "rev-parse", "HEAD")).toBe(await git(origin, "rev-parse", "develop"));
    expect(await git(result.cwd, "branch", "--show-current")).toBe("banto/thread-1");
  });

  it("base を指定したときは、そのブランチの最新から切る", async () => {
    const result = await preparer.prepare({ org: "some-org", repo: "some-repo", base: "main" }, "thread-1");

    if (!result.ok) throw new Error(result.error);
    expect(await git(result.cwd, "rev-parse", "HEAD")).toBe(await git(origin, "rev-parse", "main"));
  });

  it(".worktreeinclude に書かれた gitignore 対象のファイルを、元の checkout からコピーする", async () => {
    const result = await preparer.prepare({ org: "some-org", repo: "some-repo" }, "thread-1");

    if (!result.ok) throw new Error(result.error);
    expect(await readFile(join(result.cwd, ".env.local"), "utf8")).toBe("SECRET=1");
  });

  it("リポジトリが無ければ、理由を添えて失敗を返す", async () => {
    const result = await preparer.prepare({ org: "some-org", repo: "missing" }, "thread-1");

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("some-org/missing");
  });

  it("origin に無いブランチを base にしたら、失敗を返す", async () => {
    const result = await preparer.prepare({ org: "some-org", repo: "some-repo", base: "no-such-branch" }, "thread-1");

    expect(result.ok).toBe(false);
  });
});
