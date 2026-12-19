import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { checkoutRepo, createGit, defaultGitTimeout, LOCAL_GIT_TIMEOUT_MS, linkedWorktreeRepo, NETWORK_GIT_TIMEOUT_MS, remoteMainHead, type Git, type GitOptions } from "../src/git";

const exec = promisify(execFile);

let base = "";
let checkout = "";
let markers = "";

async function plainGit(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd })).stdout.trim();
}

/** 動いたら markers に name のファイルを作るコマンド */
function marking(name: string): string {
  return `touch '${join(markers, name)}'; cat`;
}

async function planted(): Promise<string[]> {
  return readdir(markers);
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "git-test-"));
  markers = join(base, "markers");
  await mkdir(markers);
  const origin = join(base, "origin.git");
  await exec("git", ["init", "--quiet", "--bare", origin]);
  checkout = join(base, "checkout");
  await exec("git", ["init", "--quiet", "-b", "main", checkout]);
  await writeFile(join(checkout, ".gitattributes"), "* filter=tree\n");
  await writeFile(join(checkout, "a.txt"), "a\n");
  await plainGit(checkout, "add", ".");
  await plainGit(checkout, "commit", "--quiet", "-m", "x");
  await plainGit(checkout, "remote", "add", "origin", origin);
  await plainGit(checkout, "push", "--quiet", "origin", "main");
  await plainGit(checkout, "worktree", "add", "--quiet", "-b", "banto/w1", join(base, "w1"), "main");

  // 手代が .git に仕込んだものの例: fsmonitor、filter（木の .gitattributes と info/attributes の両方から）、hook
  await plainGit(checkout, "config", "core.fsmonitor", join(markers, "..", "fsmonitor.sh"));
  await writeFile(join(base, "fsmonitor.sh"), `#!/bin/sh\ntouch '${join(markers, "fsmonitor")}'\n`);
  await chmod(join(base, "fsmonitor.sh"), 0o755);
  await plainGit(checkout, "config", "filter.tree.smudge", marking("tree-smudge"));
  await plainGit(checkout, "config", "filter.tree.clean", marking("tree-clean"));
  await mkdir(join(checkout, ".git", "info"), { recursive: true });
  await writeFile(join(checkout, ".git", "info", "attributes"), "* filter=info\n");
  await plainGit(checkout, "config", "filter.info.smudge", marking("info-smudge"));
  await plainGit(checkout, "config", "filter.info.clean", marking("info-clean"));
  for (const hook of ["post-checkout", "reference-transaction", "post-index-change"]) {
    await writeFile(join(checkout, ".git", "hooks", hook), `#!/bin/sh\ntouch '${join(markers, hook)}'\n`);
    await chmod(join(checkout, ".git", "hooks", hook), 0o755);
  }
  // 確かめる前に、仕込んだものが素の git では動くことを確かめておく（動かなければこのテストは何も確かめていない）
  await plainGit(checkout, "worktree", "add", "--quiet", "--detach", join(base, "probe"), "main");
  await writeFile(join(base, "w1", "a.txt"), "changed\n");
  await plainGit(join(base, "w1"), "status", "--porcelain");
  expect((await planted()).sort()).toEqual(expect.arrayContaining(["fsmonitor", "post-checkout", "info-smudge"]));
  await rm(markers, { recursive: true });
  await mkdir(markers);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("createGit", () => {
  const git = createGit();

  it("checkout を作っても、.git に仕込んだ hook・fsmonitor・filter は動かない", async () => {
    await git(["worktree", "add", "--quiet", "--detach", join(base, "review"), "main"], { cwd: checkout, repo: checkoutRepo(checkout) });

    expect(await planted()).toEqual([]);
  });

  it("手代の worktree の状態を見ても、仕込んだ fsmonitor・filter は動かない", async () => {
    const worktree = join(base, "w1");
    await writeFile(join(worktree, "a.txt"), "changed\n");

    const status = await git(["status", "--porcelain"], { cwd: worktree, repo: linkedWorktreeRepo(checkout, "w1", worktree) });

    expect(status).toContain("a.txt");
    expect(await planted()).toEqual([]);
  });

  it("fetch で ref を書き換えても、仕込んだ hook は動かない", async () => {
    await plainGit(join(base, "w1"), "commit", "--quiet", "--allow-empty", "-m", "y");
    await plainGit(join(base, "w1"), "push", "--quiet", "origin", "banto/w1");
    await rm(markers, { recursive: true });
    await mkdir(markers);

    await git(["fetch", "--quiet", "origin"], { cwd: checkout, repo: checkoutRepo(checkout) });

    expect(await plainGit(checkout, "rev-parse", "--verify", "refs/remotes/origin/banto/w1")).toMatch(/^[0-9a-f]{40}$/);
    expect(await planted()).toEqual([]);
  });

  it("checkout の .git に置いた commondir で、別の .git の設定へ向けられても、その設定を読まない", async () => {
    const fake = join(base, "fake.git");
    await exec("git", ["init", "--quiet", "--bare", fake]);
    await exec("git", ["config", "--file", join(fake, "config"), "banto.planted", "yes"]);
    await writeFile(join(checkout, ".git", "commondir"), fake);

    const planted = git(["config", "--get", "banto.planted"], { cwd: checkout, repo: checkoutRepo(checkout) });

    await expect(planted).rejects.toThrow();
  });

  describe("手代の worktree に submodule がある", () => {
    let worktree = "";

    // 手代が worktree の中に submodule を作り、その gitdir（.git/config という名前ではない場所）に filter を仕込んだ形
    beforeEach(async () => {
      worktree = join(base, "w1");
      const sub = join(worktree, "sub");
      const subGitDir = join(base, "sub-gitdir");
      await exec("git", ["init", "--quiet", "-b", "main", `--separate-git-dir=${subGitDir}`, sub]);
      await writeFile(join(sub, "s.txt"), "s\n");
      await plainGit(sub, "add", ".");
      await plainGit(sub, "commit", "--quiet", "-m", "s");
      await plainGit(worktree, "add", "sub");
      await plainGit(worktree, "commit", "--quiet", "-m", "add sub");
      await mkdir(join(subGitDir, "info"), { recursive: true });
      await writeFile(join(subGitDir, "info", "attributes"), "* filter=sub\n");
      await plainGit(sub, "config", "filter.sub.clean", marking("sub-clean"));
      await plainGit(sub, "config", "filter.sub.smudge", marking("sub-smudge"));
      await writeFile(join(base, "sub-fsmonitor.sh"), `#!/bin/sh\ntouch '${join(markers, "sub-fsmonitor")}'\n`);
      await chmod(join(base, "sub-fsmonitor.sh"), 0o755);
      await plainGit(sub, "config", "core.fsmonitor", join(base, "sub-fsmonitor.sh"));
      // 大きさを変えずに中身を変え、git が clean filter で中身を比べ直すようにする
      await writeFile(join(sub, "s.txt"), "t\n");
      await plainGit(worktree, "status", "--porcelain");
      expect(await planted()).toEqual(expect.arrayContaining(["sub-clean", "sub-fsmonitor"]));
      await rm(markers, { recursive: true });
      await mkdir(markers);
    });

    it("status を見ても、submodule に仕込んだ filter・fsmonitor は動かない", async () => {
      await git(["status", "--porcelain"], { cwd: worktree, repo: linkedWorktreeRepo(checkout, "w1", worktree) });

      expect((await planted()).filter((name) => name.startsWith("sub-"))).toEqual([]);
      expect(await planted()).toEqual([]);
    });

    it("submodule の付け替えは、status に見えたまま", async () => {
      await plainGit(join(worktree, "sub"), "commit", "--quiet", "--allow-empty", "-m", "moved");

      const status = await git(["status", "--porcelain", "--ignore-submodules=dirty"], { cwd: worktree, repo: linkedWorktreeRepo(checkout, "w1", worktree) });

      expect(status).toContain("sub");
    });

    // 今の git は submodule のある worktree を消すのを断るが、断らなくなったときに気づけるよう残す
    it("worktree を消そうとしても、submodule に仕込んだ filter・fsmonitor は動かない", async () => {
      await git(["worktree", "remove", worktree], { cwd: checkout, repo: checkoutRepo(checkout) }).catch(() => {});

      expect(await planted()).toEqual([]);
    });

    it("diff --quiet で比べても、submodule に仕込んだ filter・fsmonitor は動かない", async () => {
      await git(["diff", "--quiet"], { cwd: worktree, repo: linkedWorktreeRepo(checkout, "w1", worktree) }).catch(() => {});

      expect(await planted()).toEqual([]);
    });
  });

  it("git が失敗したら、stderr を添えて投げる", async () => {
    await expect(git(["rev-parse", "--verify", "refs/heads/none"], { cwd: checkout, repo: checkoutRepo(checkout) })).rejects.toThrow();
  });
});

describe("defaultGitTimeout", () => {
  it("origin と話す fetch・ls-remote・clone・push は長めの期限にする", () => {
    for (const args of [["fetch", "origin"], ["ls-remote", "origin"], ["clone", "--bare", "x", "y"], ["push", "origin"], ["-C", "/x", "fetch"]]) {
      expect(defaultGitTimeout(args)).toBe(NETWORK_GIT_TIMEOUT_MS);
    }
    expect(NETWORK_GIT_TIMEOUT_MS).toBeGreaterThanOrEqual(2 * 60 * 1000);
    expect(NETWORK_GIT_TIMEOUT_MS).toBeLessThanOrEqual(5 * 60 * 1000);
  });

  it("ローカルだけで済む操作は 30 秒", () => {
    expect(defaultGitTimeout(["status", "--porcelain"])).toBe(LOCAL_GIT_TIMEOUT_MS);
    expect(defaultGitTimeout(["-C", "/x", "rev-parse", "HEAD"])).toBe(LOCAL_GIT_TIMEOUT_MS);
    expect(LOCAL_GIT_TIMEOUT_MS).toBe(30 * 1000);
  });
});

describe("remoteMainHead", () => {
  it("リポジトリの外の決まった場所で ls-remote し、main の先頭の SHA を返す", async () => {
    const seen: { args: string[]; options: GitOptions }[] = [];
    const fake: Git = async (args, options) => {
      seen.push({ args, options });
      return `${"a".repeat(40)}\trefs/heads/main\n`;
    };

    const head = await remoteMainHead(fake, "https://github.com/o/r.git");

    expect(head).toBe("a".repeat(40));
    expect(seen).toEqual([{ args: ["ls-remote", "https://github.com/o/r.git", "refs/heads/main"], options: { cwd: "/", timeout: NETWORK_GIT_TIMEOUT_MS } }]);
  });
});

describe("createGit の期限", () => {
  let fakeBin = "";

  beforeEach(async () => {
    fakeBin = join(base, "fake-bin");
    await mkdir(fakeBin);
    // 呼ばれるたびに 0.4 秒かかる git
    await writeFile(join(fakeBin, "git"), "#!/bin/sh\nsleep 0.4\n");
    await chmod(join(fakeBin, "git"), 0o755);
  });

  it("filter の名前を拾う前段と本体を合わせて、渡した期限の中で打ち切る", async () => {
    const slow = createGit({ env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` } });

    await expect(slow(["status"], { cwd: base, timeout: 600 })).rejects.toThrow();
  });
});
