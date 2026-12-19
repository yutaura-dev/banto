import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { createGit, type Git } from "../../src/git";
import { cleanupReviewLeftovers, createReviewWorkspace, listReviewLeftovers, installedPluginPath, removeReviewWorkspace } from "../../src/worker/review-workspace";

const exec = promisify(execFile);
const run: Git = createGit();

let base = "";
let worker = "";
let source = "";
let root = "";
let head = "";

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd })).stdout.trim();
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "review-workspace-test-"));
  worker = join(base, "worker");
  root = join(base, "state", "reviews");
  await mkdir(worker);
  await git(worker, "init", "--quiet");
  await writeFile(join(worker, "a.txt"), "head の中身\n");
  await git(worker, "add", "a.txt");
  await git(worker, "commit", "--quiet", "-m", "x");
  head = await git(worker, "rev-parse", "HEAD");
  // 切り出す元は banto 専用の bare clone（review-mirror.ts）
  source = join(base, "state", "review-mirrors", "o", "r.git");
  await exec("git", ["clone", "--quiet", "--bare", "--no-local", worker, source]);
  // 手代の worktree にだけある、コミットしていない変更
  await writeFile(join(worker, "a.txt"), "手代の手元の中身\n");
  await writeFile(join(worker, "untracked.txt"), "x");
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function worktrees(): Promise<string[]> {
  return (await git(source, "worktree", "list", "--porcelain")).split("\n").filter((line) => line.startsWith("worktree "));
}

describe("createReviewWorkspace", () => {
  it("state の下に、head の SHA を切り出した使い捨ての checkout を作る。手代の手元の変更は入らない", async () => {
    const workspace = await createReviewWorkspace(root, source, head, run);

    expect(workspace.dir.startsWith(`${root}/`)).toBe(true);
    expect(await readFile(join(workspace.checkout, "a.txt"), "utf8")).toBe("head の中身\n");
    expect(await readdir(workspace.checkout)).not.toContain("untracked.txt");
    expect(await git(workspace.checkout, "rev-parse", "HEAD")).toBe(head);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
  });

  it("手代が .git に仕込んだ hook・fsmonitor と、PR の .gitattributes や info/attributes で名指した filter を動かさない", async () => {
    const markers = join(base, "markers");
    await mkdir(markers);
    await writeFile(join(worker, "a.txt"), "head の中身\n");
    await writeFile(join(worker, ".gitattributes"), "*.txt filter=tree\n");
    await git(worker, "add", ".gitattributes");
    await git(worker, "commit", "--quiet", "-m", "attributes");
    const planted = await git(worker, "rev-parse", "HEAD");
    await git(source, "fetch", "--quiet", worker, "HEAD");
    const mark = (name: string) => `touch '${join(markers, name)}'; cat`;
    await git(source, "config", "filter.tree.smudge", mark("tree-smudge"));
    await git(source, "config", "filter.info.smudge", mark("info-smudge"));
    await mkdir(join(source, "info"), { recursive: true });
    await writeFile(join(source, "info", "attributes"), "* filter=info\n");
    await writeFile(join(source, "hooks", "post-checkout"), `#!/bin/sh\ntouch '${join(markers, "post-checkout")}'\n`);
    await chmod(join(source, "hooks", "post-checkout"), 0o755);
    await writeFile(join(base, "fsmonitor.sh"), `#!/bin/sh\ntouch '${join(markers, "fsmonitor")}'\n`);
    await chmod(join(base, "fsmonitor.sh"), 0o755);
    await git(source, "config", "core.fsmonitor", join(base, "fsmonitor.sh"));

    const workspace = await createReviewWorkspace(root, source, planted, run);

    expect(await readFile(join(workspace.checkout, "a.txt"), "utf8")).toBe("head の中身\n");
    expect(await readdir(markers)).toEqual([]);
  });

  it("checkout を作る途中で失敗したら、置き場所と git の登録を片付けてから投げる", async () => {
    const failing: Git = async (args, options) => {
      const stdout = await run(args, options);
      if (args[0] === "worktree" && args[1] === "add") throw new Error("途中で失敗");
      return stdout;
    };

    await expect(createReviewWorkspace(root, source, head, failing)).rejects.toThrow("途中で失敗");

    expect(await readdir(root)).toEqual([]);
    expect(await worktrees()).toHaveLength(1);
  });
});

describe("createReviewWorkspace の片付けのログ", () => {
  it("checkout を作る前に失敗したときは、消すものが無いだけなので warn を出さない", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const failing: Git = async (args, options) => {
      if (args[0] === "worktree" && args[1] === "add") throw new Error("作る前に失敗");
      return run(args, options);
    };

    await expect(createReviewWorkspace(root, source, head, failing)).rejects.toThrow("作る前に失敗");

    expect(warn.mock.calls.filter(([message]) => message === "removing half-made review checkout failed")).toEqual([]);
    warn.mockRestore();
  });
});

describe("removeReviewWorkspace", () => {
  it("checkout と置き場所を消し、git の worktree の登録も消す", async () => {
    const workspace = await createReviewWorkspace(root, source, head, run);

    await removeReviewWorkspace(workspace.dir, run);

    expect(await readdir(root)).toEqual([]);
    expect(await worktrees()).toHaveLength(1);
  });

  it("読むだけにした中のディレクトリがあっても消す", async () => {
    const workspace = await createReviewWorkspace(root, source, head, run);
    const materials = join(workspace.dir, "materials");
    await mkdir(materials, { mode: 0o500 });

    await removeReviewWorkspace(workspace.dir, run);

    expect(await readdir(root)).toEqual([]);
  });
});

describe("cleanupReviewLeftovers", () => {
  it("前の banto が残した使い捨ての checkout をすべて消し、消した数を返す", async () => {
    await createReviewWorkspace(root, source, head, run);
    await createReviewWorkspace(root, source, head, run);

    const removed = await cleanupReviewLeftovers(await listReviewLeftovers(root), run);

    expect(removed).toBe(2);
    expect(await readdir(root)).toEqual([]);
    expect(await worktrees()).toHaveLength(1);
  });

  it("一覧を取ったあとに作った置き場所は消さない", async () => {
    await createReviewWorkspace(root, source, head, run);
    const leftovers = await listReviewLeftovers(root);
    const fresh = await createReviewWorkspace(root, source, head, run);

    await cleanupReviewLeftovers(leftovers, run);

    expect(await readdir(root)).toEqual([basename(fresh.dir)]);
  });

  it("置き場所が無ければ、一覧は空", async () => {
    expect(await listReviewLeftovers(join(base, "none"))).toEqual([]);
  });

  it("1 件を片付けられなくても、ほかの置き場所は片付ける", async () => {
    await createReviewWorkspace(root, source, head, run);
    await createReviewWorkspace(root, source, head, run);
    let calls = 0;
    const flaky: Git = async (args, options) => {
      calls += 1;
      if (calls === 1) throw new Error("prune に失敗");
      return run(args, options);
    };

    const removed = await cleanupReviewLeftovers(await listReviewLeftovers(root), flaky);

    expect(removed).toBe(2);
    expect(await readdir(root)).toEqual([]);
  });

  it("前の版が残した、主人の checkout から切り出した置き場所も、その checkout の登録まで片付ける", async () => {
    const dir = join(root, "review-old");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "source"), worker);
    await git(worker, "worktree", "add", "--quiet", "--detach", join(dir, "checkout"), head);

    await cleanupReviewLeftovers(await listReviewLeftovers(root), run);

    expect(await readdir(root)).toEqual([]);
    expect((await git(worker, "worktree", "list", "--porcelain")).split("\n").filter((line) => line.startsWith("worktree "))).toHaveLength(1);
  });
});

describe("installedPluginPath", () => {
  it("主人の installed_plugins.json から、名前の合う plugin の入った場所を引く", async () => {
    const file = join(base, "installed_plugins.json");
    await writeFile(
      file,
      JSON.stringify({ version: 2, plugins: { "other@m": [{ installPath: "/x/other" }], "yutaura-toolkit@some-marketplace": [{ scope: "user", installPath: "/x/toolkit/1.0.0" }] } }),
    );

    expect(await installedPluginPath(file, "yutaura-toolkit")).toBe("/x/toolkit/1.0.0");
    expect(await installedPluginPath(file, "missing")).toBeUndefined();
  });

  it("無いのではなく読めないときは、理由ごと warn で出す", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await installedPluginPath(base, "yutaura-toolkit")).toBeUndefined();
      expect(warn).toHaveBeenCalledWith("reading installed plugins failed", expect.objectContaining({ error: expect.objectContaining({ code: "EISDIR" }) }));
      warn.mockClear();
      expect(await installedPluginPath(join(base, "none.json"), "yutaura-toolkit")).toBeUndefined();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("ファイルが無いか読めなければ undefined を返す", async () => {
    expect(await installedPluginPath(join(base, "none.json"), "yutaura-toolkit")).toBeUndefined();
    await writeFile(join(base, "broken.json"), "{");
    expect(await installedPluginPath(join(base, "broken.json"), "yutaura-toolkit")).toBeUndefined();
  });
});
