import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { checkoutRepo, createGit, defaultGitTimeout, LOCAL_GIT_TIMEOUT_MS, linkedWorktreeRepo, NETWORK_GIT_TIMEOUT_MS, remoteMainHead, withSubmoduleBoundary, type Git, type GitOptions } from "../src/git";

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

  it("担当の worktree の状態を見ても、仕込んだ fsmonitor・filter は動かない", async () => {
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

  describe("担当の worktree に submodule がある", () => {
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
      // ignore = none は、banto が設定で渡す diff.ignoreSubmodules より強い。呼び出し側の指定に頼らずに守れることを確かめる
      await writeFile(join(worktree, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');
      await plainGit(worktree, "add", "sub", ".gitmodules");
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

describe("withSubmoduleBoundary", () => {
  it("作業ツリーと比べるサブコマンドには、submodule に入らない指定を付ける", () => {
    expect(withSubmoduleBoundary(["status", "--porcelain"])).toEqual(["status", "--ignore-submodules=dirty", "--porcelain"]);
    expect(withSubmoduleBoundary(["-C", "/x", "diff", "--quiet", "--", "a"])).toEqual(["-C", "/x", "diff", "--ignore-submodules=dirty", "--quiet", "--", "a"]);
    expect(withSubmoduleBoundary(["diff-index", "HEAD"])).toEqual(["diff-index", "--ignore-submodules=dirty", "HEAD"]);
  });

  it("作業ツリーと比べないサブコマンドは変えない", () => {
    expect(withSubmoduleBoundary(["rev-parse", "HEAD"])).toEqual(["rev-parse", "HEAD"]);
  });

  it("submodule の中に入る指定を渡されたら投げる", () => {
    expect(() => withSubmoduleBoundary(["status", "--ignore-submodules=none"])).toThrow("submodule");
    expect(() => withSubmoduleBoundary(["diff", "--ignore-submodules=untracked"])).toThrow("submodule");
  });

  it("略した形や打ち消す形の --ignore-submodules は、受け付ける形でなければ投げる", () => {
    for (const option of ["--ignore-sub=none", "--ign=none", "--ignore-submodule=untracked", "--no-ignore-submodules", "--no-ign"]) {
      expect(() => withSubmoduleBoundary(["diff", option])).toThrow("submodule");
    }
    expect(withSubmoduleBoundary(["status", "--ignore-submodules=dirty"])).toEqual(["status", "--ignore-submodules=dirty", "--ignore-submodules=dirty"]);
  });

  it("-C と -c のほかの全体の option は、= の形だけを受け付ける", () => {
    expect(withSubmoduleBoundary(["--git-dir=/x", "status"])).toEqual(["--git-dir=/x", "status", "--ignore-submodules=dirty"]);
    expect(() => withSubmoduleBoundary(["--git-dir", "/x", "status"])).toThrow("全体の option");
    expect(() => withSubmoduleBoundary(["--no-pager", "status"])).toThrow("全体の option");
    expect(() => defaultGitTimeout(["--work-tree", "/x", "fetch"])).toThrow("全体の option");
  });

  it("-- のあとのパスは指定として読まない", () => {
    expect(withSubmoduleBoundary(["diff", "--", "--ignore-submodules=none"])).toEqual(["diff", "--ignore-submodules=dirty", "--", "--ignore-submodules=none"]);
  });
});

describe("createGit の失敗", () => {
  it("git が失敗したら、どの repo で失敗したかをエラーに入れる", async () => {
    const error = await rejection(createGit()(["rev-parse", "--verify", "refs/heads/no-such-branch"], { cwd: checkout, repo: checkoutRepo(checkout) }));

    expect(error.message).toContain("git rev-parse が失敗しました");
    expect(error.message).toContain(checkout);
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

  it("本体が期限切れなら、どの git がどの repo でどれだけの期限で切れたかの分かるエラーにする", async () => {
    // 前段の config の読み取りはすぐ終わり、本体だけ遅い git
    await writeFile(join(fakeBin, "git"), '#!/bin/sh\ncase "$*" in *--get-regexp*) exit 1;; esac\nsleep 0.4\n');
    const slow = createGit({ env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` } });

    const error = await rejection(slow(["fetch", "origin"], { cwd: base, timeout: 300 }));

    expect(error.message).toContain("git fetch が 300ms で期限切れ");
    expect(error.message).toContain(base);
    expect(error.message).not.toContain("前段");
  });

  it("前段の config の読み取りが期限切れなら、本体の期限切れと見分けられるエラーにする", async () => {
    const slow = createGit({ env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` } });

    const error = await rejection(slow(["fetch", "origin"], { cwd: base, timeout: 300 }));

    expect(error.message).toContain("git fetch の前段");
    expect(error.message).toContain("期限切れ");
    expect(error.message).toContain(base);
  });

  it("期限で止めた git が抜けたら、猶予のあとの SIGKILL を送らない", async () => {
    const slow = createGit({ env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` }, killGraceMs: 100 });
    const sent: unknown[] = [];
    const originalKill = process.kill;
    process.kill = ((pid: number, signal?: string | number) => {
      sent.push(signal);
      return originalKill(pid, signal);
    }) as typeof process.kill;
    try {
      await expect(slow(["status"], { cwd: base, timeout: 200 })).rejects.toThrow();
      await Bun.sleep(300);
    } finally {
      process.kill = originalKill;
    }

    expect(sent).toContain("SIGTERM");
    expect(sent).not.toContain("SIGKILL");
  });

  it("期限切れなら、git が起こした子のプロセス（ssh など）も止める", async () => {
    const pids = join(base, "pids");
    // ssh や git-remote-https の代わりに、子を起こして待つ git
    await writeFile(join(fakeBin, "git"), `#!/bin/sh\nsleep 30 &\necho $! >> '${pids}'\nwait\n`);
    const slow = createGit({ env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` } });

    await expect(slow(["fetch", "origin"], { cwd: base, timeout: 300 })).rejects.toThrow();
    await Bun.sleep(300);

    const children = (await readFile(pids, "utf8")).trim().split("\n");
    expect(children.length).toBeGreaterThan(0);
    for (const pid of children) expect(await isRunning(pid)).toBe(false);
  });
});

async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error(`Error でないものが投げられました: ${String(error)}`);
  }
  throw new Error("投げられませんでした");
}

/** ps で見て、止まっていない（無い・ゾンビでない）か */
async function isRunning(pid: string): Promise<boolean> {
  const state = await exec("ps", ["-o", "stat=", "-p", pid]).then(({ stdout }) => stdout.trim(), () => "");
  return state !== "" && !state.startsWith("Z");
}

describe("createGit が git に渡す環境", () => {
  let fakeBin = "";

  beforeEach(async () => {
    fakeBin = join(base, "fake-bin");
    await mkdir(fakeBin);
  });

  async function envSeenByGit(env: Record<string, string | undefined>, configured = "", options: Partial<GitOptions> = {}): Promise<Record<string, string>> {
    // 前段（設定の名前を拾う）には configured を返し、本体では受け取った環境を出す git
    await writeFile(join(fakeBin, "git"), `#!/bin/sh\ncase "$*" in *--get-regexp*) printf '${configured}'; exit 0;; esac\nenv -0\n`);
    await chmod(join(fakeBin, "git"), 0o755);
    const output = await createGit({ env: { ...env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` } })(["fetch", "origin"], { ...options, cwd: base });
    return Object.fromEntries(output.split("\0").filter((line) => line.includes("=")).map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
  }

  it("ロケールを C に固め、git のメッセージの判定が主人のロケールで変わらないようにする", async () => {
    const seen = await envSeenByGit({ LANG: "ja_JP.UTF-8", LC_ALL: "ja_JP.UTF-8" });

    expect(seen.LC_ALL).toBe("C");
  });

  it("HTTP と ssh で、応えない相手から git が自分でも抜けるようにする", async () => {
    const seen = await envSeenByGit({});

    expect(seen.GIT_HTTP_LOW_SPEED_LIMIT).toBe("1");
    expect(Number(seen.GIT_HTTP_LOW_SPEED_TIME)).toBeGreaterThan(0);
    expect(seen.GIT_SSH_COMMAND).toContain("ConnectTimeout=");
    expect(seen.GIT_SSH_COMMAND).toContain("ServerAliveInterval=");
    expect(seen.GIT_SSH_COMMAND).toContain("ServerAliveCountMax=");
  });

  it("流れない時間の上限を呼び出しごとに延ばせる", async () => {
    const seen = await envSeenByGit({}, "", { httpLowSpeedTimeSeconds: 300 });

    expect(seen.GIT_HTTP_LOW_SPEED_LIMIT).toBe("1");
    expect(seen.GIT_HTTP_LOW_SPEED_TIME).toBe("300");
  });

  it("主人が ssh のコマンドを決めていれば、上書きしない", async () => {
    expect((await envSeenByGit({ GIT_SSH_COMMAND: "my-ssh" })).GIT_SSH_COMMAND).toBe("my-ssh");
    expect((await envSeenByGit({}, "core.sshcommand\\0")).GIT_SSH_COMMAND).toBeUndefined();
  });
});
