import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ALLOWED_DOMAINS,
  MAX_OPEN_DIRECTORIES,
  commandDirsToReveal,
  findCheckoutGitDirs,
  findSecretEnvFiles,
  mainSandboxSettings,
  missingSandboxCommands,
  sandboxUnavailableMessage,
  workerSandboxSettings,
  workerSecretEnvRoots,
} from "../../src/worker/bash-sandbox";

describe("workerSandboxSettings", () => {
  const base = {
    cwd: "/home/someone/.local/state/banto/worktrees/org/repo/t1",
    checkout: "/home/someone/work/org/repo",
    reposRoot: "/home/someone/work",
    home: "/home/someone",
    pathDirs: ["/home/someone/.local/state/banto/tools/bun/bin", "/run/current-system/sw/bin"],
    secretEnvFiles: ["/home/someone/work/org/repo/.env.local"],
    extraDomains: [],
    extraReadPaths: [],
  };
  const settings = workerSandboxSettings(base);

  it("sandbox を有効にし、使えなければ動き出さず、sandbox の外での実行も許さない", () => {
    expect(settings.enabled).toBe(true);
    expect(settings.failIfUnavailable).toBe(true);
    expect(settings.allowUnsandboxedCommands).toBe(false);
  });

  it("書き込みは、作業ディレクトリのほかに元の checkout の .git と bun のキャッシュだけを足す", () => {
    expect(settings.filesystem.allowWrite).toEqual(["/home/someone/work/org/repo/.git", "/home/someone/.bun/install/cache"]);
  });

  it("元の checkout の .git のうち、banto の git が読む設定・hook・info は書けなくする", () => {
    expect(settings.filesystem.denyWrite).toEqual([
      "/home/someone/work/org/repo/.git/config",
      "/home/someone/work/org/repo/.git/hooks",
      "/home/someone/work/org/repo/.git/info",
    ]);
  });

  it("元の checkout が分からなければ、.git への書き込みは足さない", () => {
    const { checkout, ...rest } = base;
    expect(workerSandboxSettings(rest).filesystem.allowWrite).toEqual(["/home/someone/.bun/install/cache"]);
    expect(workerSandboxSettings(rest).filesystem.denyWrite).toEqual([]);
  });

  it("ホームの下は隠し、見つけた .env*.local も隠す", () => {
    expect(settings.filesystem.denyRead).toEqual(["/home/someone", "/home/someone/work/org/repo/.env.local"]);
  });

  it("ホームの下で読めるのは、作業場所・worktree・skill と plugin・git と gh の設定・bun・PATH のうちホームの下の場所だけ", () => {
    expect(settings.filesystem.allowRead).toEqual([
      "/home/someone/work",
      "/home/someone/.local/state/banto/worktrees/org/repo/t1",
      "/home/someone/.claude/skills",
      "/home/someone/.claude/plugins",
      "/home/someone/.gitconfig",
      "/home/someone/.config/git",
      "/home/someone/.config/gh",
      "/home/someone/.bun",
      "/home/someone/.local/state/banto/tools/bun/bin",
    ]);
  });

  it("同じ場所は 1 度だけ並べる", () => {
    const duplicated = workerSandboxSettings({ ...base, pathDirs: ["/home/someone/bin", "/home/someone/bin/", "/home/someone/.bun"] });
    const allowRead = duplicated.filesystem.allowRead ?? [];
    expect(allowRead.filter((path) => path === "/home/someone/bin")).toHaveLength(1);
    expect(allowRead.filter((path) => path === "/home/someone/.bun")).toHaveLength(1);
  });

  it("主人が足した読み込み先とドメインを、既定のものに加える", () => {
    const extended = workerSandboxSettings({ ...base, extraDomains: ["pypi.org"], extraReadPaths: ["/home/someone/.cargo"] });
    expect(extended.filesystem.allowRead).toContain("/home/someone/.cargo");
    expect(extended.network.allowedDomains).toEqual([...DEFAULT_ALLOWED_DOMAINS, "pypi.org"]);
  });

  it("ネットワークは既定の許可ドメインだけ", () => {
    expect(settings.network.allowedDomains).toEqual([...DEFAULT_ALLOWED_DOMAINS]);
  });
});

describe("mainSandboxSettings", () => {
  const base = {
    home: "/home/someone",
    gitDirs: ["/home/someone/work/org/repo/.git"],
    imagesDir: "/home/someone/.local/state/banto/main/images",
    personasDir: "/home/someone/.local/state/banto/agents",
    secretEnvFiles: ["/home/someone/work/org/repo/.env.local"],
    extraDomains: [],
  };
  const settings = mainSandboxSettings(base);

  it("sandbox を有効にし、使えなければ動き出さず、sandbox の外での実行も許さない", () => {
    expect(settings.enabled).toBe(true);
    expect(settings.failIfUnavailable).toBe(true);
    expect(settings.allowUnsandboxedCommands).toBe(false);
  });

  it("書き込みは、作業ディレクトリと一時の場所のほかに、画像の置き場と人格ファイルの置き場と checkout の .git（fetch と worktree のため）と bun のキャッシュだけを足す", () => {
    expect(settings.filesystem.allowWrite).toEqual([
      "/home/someone/.local/state/banto/main/images",
      "/home/someone/.local/state/banto/agents",
      "/home/someone/work/org/repo/.git",
      "/home/someone/.bun/install/cache",
    ]);
  });

  it("state のほかの場所（状態ファイルや worktree）は書き込みに足さない", () => {
    expect(settings.filesystem.allowWrite).not.toContain("/home/someone/.local/state/banto");
    expect(settings.filesystem.allowWrite.filter((path) => path.startsWith("/home/someone/.local/state/banto/"))).toEqual([
      "/home/someone/.local/state/banto/main/images",
      "/home/someone/.local/state/banto/agents",
    ]);
  });

  it("checkout の .git のうち、banto の git が読む設定・hook・info は書けなくする", () => {
    expect(settings.filesystem.denyWrite).toEqual([
      "/home/someone/work/org/repo/.git/config",
      "/home/someone/work/org/repo/.git/hooks",
      "/home/someone/work/org/repo/.git/info",
    ]);
  });

  it("読み込みは広いまま、.env*.local と banto の env ファイルの置き場所だけを隠す", () => {
    expect(settings.filesystem.denyRead).toEqual(["/home/someone/.config/banto", "/home/someone/work/org/repo/.env.local"]);
    expect(settings.filesystem.allowRead).toBeUndefined();
  });

  it("主人が足したドメインを、既定のものに加える", () => {
    expect(mainSandboxSettings({ ...base, extraDomains: ["example.com"] }).network.allowedDomains).toEqual([...DEFAULT_ALLOWED_DOMAINS, "example.com"]);
  });
});

describe("DEFAULT_ALLOWED_DOMAINS", () => {
  it("GitHub（git、gh、ダウンロード）と npm のレジストリに届く", () => {
    expect(DEFAULT_ALLOWED_DOMAINS).toEqual(["github.com", "api.github.com", "codeload.github.com", "*.githubusercontent.com", "registry.npmjs.org"]);
  });
});

describe("findSecretEnvFiles", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "banto-sandbox-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("見つけた .env*.local と、まだ無いがよく作られる名前を、根と .env のあるディレクトリについて並べる", async () => {
    await mkdir(join(root, "apps", "web"), { recursive: true });
    await writeFile(join(root, ".env.local"), "A=1");
    await writeFile(join(root, "apps", "web", ".env"), "B=");
    await writeFile(join(root, "apps", "web", ".env.staging.local"), "C=1");
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "docs", "README.md"), "");

    const found = await findSecretEnvFiles([root]);

    expect(found).toEqual(
      [
        join(root, ".env.local"),
        join(root, ".env.development.local"),
        join(root, ".env.test.local"),
        join(root, ".env.production.local"),
        join(root, "apps", "web", ".env.local"),
        join(root, "apps", "web", ".env.development.local"),
        join(root, "apps", "web", ".env.test.local"),
        join(root, "apps", "web", ".env.production.local"),
        join(root, "apps", "web", ".env.staging.local"),
      ].sort(),
    );
  });

  it("node_modules と .git の中は探さない", async () => {
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(root, "node_modules", "pkg", ".env.local"), "A=1");
    await mkdir(join(root, ".git"));
    await writeFile(join(root, ".git", ".env.local"), "A=1");

    const found = await findSecretEnvFiles([root]);

    expect(found.some((path) => path.includes("node_modules") || path.includes(".git"))).toBe(false);
  });

  it(".git 以外の . で始まるディレクトリの中も探す", async () => {
    await mkdir(join(root, ".devcontainer"), { recursive: true });
    await writeFile(join(root, ".devcontainer", ".env.local"), "A=1");
    await mkdir(join(root, ".claude", "worktrees", "a"), { recursive: true });
    await writeFile(join(root, ".claude", "worktrees", "a", ".env.development.local"), "B=1");

    const found = await findSecretEnvFiles([root]);

    expect(found).toContain(join(root, ".devcontainer", ".env.local"));
    expect(found).toContain(join(root, ".claude", "worktrees", "a", ".env.development.local"));
  });

  it("無い根は飛ばす", async () => {
    expect(await findSecretEnvFiles([join(root, "missing")])).toEqual([]);
  });

  it("ディレクトリでない根は飛ばす", async () => {
    await writeFile(join(root, "file"), "");

    expect(await findSecretEnvFiles([join(root, "file")])).toEqual([]);
  });

  it("走査のあいだに消えたディレクトリは飛ばし、ほかは探し続ける", async () => {
    await mkdir(join(root, "gone"));
    await mkdir(join(root, "kept"));
    await writeFile(join(root, "kept", ".env.local"), "A=1");
    const readDirectory = failingFor(join(root, "gone"), "ENOENT");

    const found = await findSecretEnvFiles([root], readDirectory);

    expect(found).toContain(join(root, "kept", ".env.local"));
  });

  it("ENOENT 以外の理由で読めないディレクトリがあれば、そのパスを添えて投げる", async () => {
    await mkdir(join(root, "busy"));
    const readDirectory = failingFor(join(root, "busy"), "EMFILE");

    await expect(findSecretEnvFiles([root], readDirectory)).rejects.toThrow(join(root, "busy"));
  });

  it.each(["EIO", "ENOTDIR", "ELOOP"])("根の下に待っても直らない理由（%s）で読めないディレクトリがあれば、投げずにそのディレクトリごと隠す", async (code) => {
    await mkdir(join(root, "broken"));
    const readDirectory = failingFor(join(root, "broken"), code);

    const found = await findSecretEnvFiles([root], readDirectory);

    expect(found).toContain(join(root, "broken"));
  });

  it("根の下にパスが長すぎて読めないディレクトリがあれば、投げずに一つ上のディレクトリごと隠す", async () => {
    await mkdir(join(root, "deep", "nested"), { recursive: true });
    const readDirectory = failingFor(join(root, "deep", "nested"), "ENAMETOOLONG");

    const found = await findSecretEnvFiles([root], readDirectory);

    expect(found).toContain(join(root, "deep"));
    expect(found).not.toContain(join(root, "deep", "nested"));
  });

  it("根のすぐ下がパスが長すぎて読めなければ、根を隠せないので投げる", async () => {
    await mkdir(join(root, "long"));
    const readDirectory = failingFor(join(root, "long"), "ENAMETOOLONG");

    await expect(findSecretEnvFiles([root], readDirectory)).rejects.toThrow("ENAMETOOLONG");
  });

  it("読めないディレクトリが別の根の祖先なら、その根を隠すことになるので投げる", async () => {
    await mkdir(join(root, "a", "b"), { recursive: true });
    const readDirectory = failingFor(join(root, "a"), "EACCES");

    await expect(findSecretEnvFiles([root, join(root, "a", "b")], readDirectory)).rejects.toThrow(join(root, "a"));
  });

  it("パスが長すぎて一つ上を隠すとき、それが別の根の祖先なら投げる", async () => {
    await mkdir(join(root, "a", "b"), { recursive: true });
    await mkdir(join(root, "a", "c"));
    const readDirectory = failingFor(join(root, "a", "c"), "ENAMETOOLONG");

    await expect(findSecretEnvFiles([root, join(root, "a", "b")], readDirectory)).rejects.toThrow("ENAMETOOLONG");
  });

  it.each(["EMFILE", "ENFILE", "ENOMEM", "EAGAIN", "EINTR"])("一時の失敗（%s）で読めないディレクトリがあれば投げる", async (code) => {
    await mkdir(join(root, "busy"));
    const readDirectory = failingFor(join(root, "busy"), code);

    await expect(findSecretEnvFiles([root], readDirectory)).rejects.toThrow(code);
  });

  it.each(["EACCES", "EPERM"])("根の下に権限が無く（%s）読めないディレクトリがあれば、投げずにそのディレクトリごと隠す", async (code) => {
    await mkdir(join(root, "other-owner"));
    await mkdir(join(root, "kept"));
    await writeFile(join(root, "kept", ".env.local"), "A=1");
    const readDirectory = failingFor(join(root, "other-owner"), code);

    const found = await findSecretEnvFiles([root], readDirectory);

    expect(found).toContain(join(root, "other-owner"));
    expect(found).toContain(join(root, "kept", ".env.local"));
  });

  it("ENOENT 以外の理由で読めない根があれば投げる", async () => {
    const readDirectory = failingFor(root, "EACCES");

    await expect(findSecretEnvFiles([root], readDirectory)).rejects.toThrow("EACCES");
  });

  it("同時に開くディレクトリは MAX_OPEN_DIRECTORIES までに抑える", async () => {
    for (let i = 0; i < MAX_OPEN_DIRECTORIES * 3; i++) await mkdir(join(root, `d${i}`, "sub"), { recursive: true });
    let open = 0;
    let maxOpen = 0;
    const readDirectory = async (dir: string) => {
      open++;
      maxOpen = Math.max(maxOpen, open);
      try {
        await Bun.sleep(1);
        return await readdir(dir, { withFileTypes: true });
      } finally {
        open--;
      }
    };

    await findSecretEnvFiles([root], readDirectory);

    expect(maxOpen).toBe(MAX_OPEN_DIRECTORIES);
  });
});

function failingFor(target: string, code: string) {
  return async (dir: string) => {
    if (dir === target) throw Object.assign(new Error(`${code}: ${dir}`), { code });
    return readdir(dir, { withFileTypes: true });
  };
}

describe("workerSecretEnvRoots", () => {
  let root: string;
  let reposRoot: string;
  let checkout: string;
  let cwd: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "banto-sandbox-"));
    reposRoot = join(root, "work");
    checkout = join(reposRoot, "org", "repo");
    cwd = join(root, "worktrees", "org", "repo", "t1");
    await mkdir(checkout, { recursive: true });
    await mkdir(cwd, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function settingsFor(extraReadPaths: string[] = []) {
    const options = { cwd, checkout, reposRoot, home: root, pathDirs: [], extraDomains: [], extraReadPaths };
    const secretEnvFiles = await findSecretEnvFiles(workerSecretEnvRoots(options));
    return workerSandboxSettings({ ...options, secretEnvFiles });
  }

  it("ほかのリポジトリの checkout にある .env*.local も隠す", async () => {
    await mkdir(join(reposRoot, "other-org", "other"), { recursive: true });
    await writeFile(join(reposRoot, "other-org", "other", ".env.local"), "A=1");
    await writeFile(join(reposRoot, "other-org", "other", ".env.staging.local"), "B=1");

    const settings = await settingsFor();

    expect(settings.filesystem.denyRead).toContain(join(reposRoot, "other-org", "other", ".env.local"));
    expect(settings.filesystem.denyRead).toContain(join(reposRoot, "other-org", "other", ".env.staging.local"));
  });

  it("自分の worktree と checkout の .env*.local は、まだ無い名前も含めて隠す", async () => {
    const settings = await settingsFor();

    expect(settings.filesystem.denyRead).toContain(join(cwd, ".env.local"));
    expect(settings.filesystem.denyRead).toContain(join(checkout, ".env.local"));
  });

  it("主人が足した読み込み先の .env*.local も隠す", async () => {
    const extra = join(root, "extra");
    await mkdir(extra);
    await writeFile(join(extra, ".env.local"), "A=1");

    const settings = await settingsFor([extra]);

    expect(settings.filesystem.denyRead).toContain(join(extra, ".env.local"));
  });

  it("ほかのリポジトリの .env*.local でないファイルは、作業場所ごと読めるまま", async () => {
    await mkdir(join(reposRoot, "other-org", "other"), { recursive: true });
    await writeFile(join(reposRoot, "other-org", "other", ".env.local"), "A=1");
    await writeFile(join(reposRoot, "other-org", "other", "README.md"), "");

    const settings = await settingsFor();

    expect(settings.filesystem.allowRead).toContain(reposRoot);
    expect(settings.filesystem.allowRead).toContain(cwd);
    const denied = settings.filesystem.denyRead.filter((path) => path !== root);
    expect(denied.every((path) => /\/\.env[^/]*\.local$/.test(path))).toBe(true);
  });
});

describe("commandDirsToReveal", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "banto-sandbox-home-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("ホームの下の PATH の場所を返し、ホームの外は返さない", async () => {
    await mkdir(join(home, ".local", "bin"), { recursive: true });

    expect(await commandDirsToReveal([join(home, ".local", "bin"), "/run/current-system/sw/bin"], home)).toEqual([join(home, ".local", "bin")]);
  });

  it("途中に symlink があれば、その symlink を置いたディレクトリを返す。ホームを隠すと symlink ごと見えなくなるため", async () => {
    const store = await mkdtemp(join(tmpdir(), "banto-sandbox-store-"));
    await mkdir(join(store, "bin"));
    await mkdir(join(home, "tools"));
    await symlink(store, join(home, "tools", "bun"));

    expect(await commandDirsToReveal([join(home, "tools", "bun", "bin")], home)).toEqual([join(home, "tools")]);
    await rm(store, { recursive: true, force: true });
  });

  it("無い場所はそのまま返す", async () => {
    expect(await commandDirsToReveal([join(home, "missing", "bin")], home)).toEqual([join(home, "missing", "bin")]);
  });
});

describe("findCheckoutGitDirs", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "banto-sandbox-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("<作業場所>/<org>/<repo>/.git のディレクトリを並べ、.git がファイル（worktree）のものは含めない", async () => {
    await mkdir(join(root, "org", "repo", ".git"), { recursive: true });
    await mkdir(join(root, "org", "plain"), { recursive: true });
    await mkdir(join(root, "other", "wt"), { recursive: true });
    await writeFile(join(root, "other", "wt", ".git"), "gitdir: /x");

    expect(await findCheckoutGitDirs(root)).toEqual([join(root, "org", "repo", ".git")]);
  });

  it("作業場所が無ければ空", async () => {
    expect(await findCheckoutGitDirs(join(root, "missing"))).toEqual([]);
  });
});

describe("missingSandboxCommands", () => {
  it("bubblewrap と socat のうち、PATH に無いものを返す", () => {
    const which = (name: string) => (name === "socat" ? "/usr/bin/socat" : null);
    expect(missingSandboxCommands(which)).toEqual(["bwrap"]);
  });

  it("どちらもあれば空", () => {
    expect(missingSandboxCommands((name) => `/usr/bin/${name}`)).toEqual([]);
  });
});

describe("sandboxUnavailableMessage", () => {
  it("足りないコマンドと、止める方法を書く", () => {
    const message = sandboxUnavailableMessage(["bwrap", "socat"]);
    expect(message).toContain("bwrap, socat");
    expect(message).toContain("BANTO_BASH_SANDBOX");
  });
});
