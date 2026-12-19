import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createGit, type Git, type GitOptions } from "../../src/git";
import { WORKTREE_GIT_TIMEOUT_MS, WorkspacePreparer } from "../../src/worker/workspace";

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
  it("checkout の .git に仕込まれた hook と fsmonitor を、worktree を作るときにも片付けるときにも動かさない", async () => {
    const markers = join(root, "markers");
    await run("mkdir", [markers]);
    const script = join(root, "mark.sh");
    await writeFile(script, `#!/bin/sh\ntouch "${markers}/$(basename "$0")-$$"\n`);
    await chmod(script, 0o755);
    for (const hook of ["post-checkout", "reference-transaction"]) {
      await writeFile(join(checkout, ".git", "hooks", hook), `#!/bin/sh\ntouch "${markers}/${hook}"\n`);
      await chmod(join(checkout, ".git", "hooks", hook), 0o755);
    }
    await git(checkout, "config", "core.fsmonitor", script);

    const result = await preparer.prepare({ org: "some-org", repo: "some-repo" }, "thread-1");
    if (!result.ok) throw new Error(result.error);
    await preparer.remove(result.cwd);

    expect(await readdir(markers)).toEqual([]);
  });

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

const exists = (path: string) => stat(path).then(() => true, () => false);

async function prepared(id = "thread-1"): Promise<string> {
  const result = await preparer.prepare({ org: "some-org", repo: "some-repo" }, id);
  if (!result.ok) throw new Error(result.error);
  return result.cwd;
}

describe("WorkspacePreparer.remove", () => {
  it("未コミットの変更が無い worktree は消し、ブランチと push していないコミットは残す", async () => {
    const cwd = await prepared();
    const head = await commit(cwd, "local-only");

    const result = await preparer.remove(cwd);

    expect(result).toEqual({ kind: "removed", unpushedCommits: 1 });
    expect(await exists(cwd)).toBe(false);
    expect(await git(checkout, "rev-parse", "banto/thread-1")).toBe(head);
    expect(await git(checkout, "worktree", "list")).not.toContain(cwd);
  });

  it("追跡しているファイルに未コミットの変更があれば、消さずに残す", async () => {
    const cwd = await prepared();
    await writeFile(join(cwd, "on-develop"), "changed");

    const result = await preparer.remove(cwd);

    expect(result).toEqual({ kind: "kept", reason: "uncommitted-changes" });
    expect(await readFile(join(cwd, "on-develop"), "utf8")).toBe("changed");
  });

  it("まだ add していない新しいファイルがあれば、消さずに残す", async () => {
    const cwd = await prepared();
    await writeFile(join(cwd, "draft.md"), "draft");

    const result = await preparer.remove(cwd);

    expect(result).toEqual({ kind: "kept", reason: "uncommitted-changes" });
    expect(await exists(join(cwd, "draft.md"))).toBe(true);
  });

  it("すでに無い worktree は、消したものとして数えない", async () => {
    const cwd = await prepared();
    await rm(cwd, { recursive: true, force: true });

    expect(await preparer.remove(cwd)).toEqual({ kind: "absent" });
  });

  it("worktree の置き場所の外は、消さずに失敗を返す", async () => {
    const outside = join(root, "seed");

    const result = await preparer.remove(outside);

    expect(result.kind).toBe("failed");
    expect(await exists(outside)).toBe(true);
  });
});

describe("WorkspacePreparer.prune", () => {
  it("git を通さずに消えた worktree の登録を、元の checkout から片付ける", async () => {
    const cwd = await prepared();
    await rm(cwd, { recursive: true, force: true });

    await preparer.prune([cwd, join(root, "outside")]);

    expect(await git(checkout, "worktree", "list")).not.toContain(cwd);
  });
});

describe("WorkspacePreparer.restore", () => {
  it("片付けた worktree を、同じ場所にスレッドのブランチから作り直す", async () => {
    const cwd = await prepared();
    const head = await commit(cwd, "local-only");
    await preparer.remove(cwd);

    const result = await preparer.restore(cwd);

    expect(result).toEqual({ ok: true, recreated: true });
    expect(await git(cwd, "branch", "--show-current")).toBe("banto/thread-1");
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(head);
    expect(await readFile(join(cwd, ".env.local"), "utf8")).toBe("SECRET=1");
  });

  it("git を通さずに消えた worktree も作り直す", async () => {
    const cwd = await prepared();
    await rm(cwd, { recursive: true, force: true });

    const result = await preparer.restore(cwd);

    expect(result).toEqual({ ok: true, recreated: true });
    expect(await git(cwd, "branch", "--show-current")).toBe("banto/thread-1");
  });

  it("worktree が残っていれば、何もしない", async () => {
    const cwd = await prepared();
    await writeFile(join(cwd, "draft.md"), "draft");

    const result = await preparer.restore(cwd);

    expect(result).toEqual({ ok: true, recreated: false });
    expect(await readFile(join(cwd, "draft.md"), "utf8")).toBe("draft");
  });

  it("スレッドのブランチが無くなっていれば、失敗を返す", async () => {
    const cwd = await prepared();
    await preparer.remove(cwd);
    await git(checkout, "branch", "-D", "banto/thread-1");

    const result = await preparer.restore(cwd);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("banto/thread-1");
  });
});

describe("WorkspacePreparer の git の期限", () => {
  it("worktree の add・remove には、node_modules の多い worktree でも終わる長い期限を渡す", async () => {
    const real = createGit();
    const seen: { args: string[]; options: GitOptions }[] = [];
    const recording: Git = (args, options) => {
      seen.push({ args, options });
      return real(args, options);
    };
    const recorded = new WorkspacePreparer({ reposRoot: join(root, "repos"), worktreesRoot: join(root, "worktrees"), git: recording });

    const prepared = await recorded.prepare({ org: "some-org", repo: "some-repo" }, "thread-1");
    if (!prepared.ok) throw new Error(prepared.error);
    await rm(prepared.cwd, { recursive: true });
    await recorded.restore(prepared.cwd);
    await recorded.remove(prepared.cwd);

    const worktreeCalls = seen.filter(({ args }) => args[0] === "worktree" && (args[1] === "add" || args[1] === "remove"));
    expect(worktreeCalls.map(({ args }) => args[1])).toEqual(["add", "add", "remove"]);
    for (const { options } of worktreeCalls) expect(options.timeout).toBe(WORKTREE_GIT_TIMEOUT_MS);
    expect(WORKTREE_GIT_TIMEOUT_MS).toBeGreaterThanOrEqual(5 * 60 * 1000);
    expect(WORKTREE_GIT_TIMEOUT_MS).toBeLessThanOrEqual(10 * 60 * 1000);
  });
});

describe("WorkspacePreparer.checkoutOf", () => {
  it("worktree の場所から、元の checkout を引く", () => {
    expect(preparer.checkoutOf(join(root, "worktrees", "some-org", "some-repo", "thread-1"))).toBe(checkout);
  });

  it("worktree の置き場所の形でない場所には、checkout を返さない", () => {
    expect(preparer.checkoutOf(join(root, "elsewhere"))).toBeUndefined();
  });
});

describe("WorkspacePreparer.locate", () => {
  it("worktree の場所から、依頼のリポジトリの org と repo を引く", () => {
    const location = preparer.locate(join(root, "worktrees", "some-org", "some-repo", "thread-1"));

    expect(location?.org).toBe("some-org");
    expect(location?.repo).toBe("some-repo");
    expect(location?.id).toBe("thread-1");
  });
});
