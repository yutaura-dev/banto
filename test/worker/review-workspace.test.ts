import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { CommandRunner } from "../../src/worker/pull-request";
import { cleanupReviewLeftovers, createReviewWorkspace, installedPluginPath, removeReviewWorkspace } from "../../src/worker/review-workspace";

const exec = promisify(execFile);
const run: CommandRunner = (command, args, options) => exec(command, args, { ...options, encoding: "utf8" });

let base = "";
let source = "";
let root = "";
let head = "";

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd })).stdout.trim();
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "review-workspace-test-"));
  source = join(base, "worker");
  root = join(base, "state", "reviews");
  await mkdir(source);
  await git(source, "init", "--quiet");
  await writeFile(join(source, "a.txt"), "head の中身\n");
  await git(source, "add", "a.txt");
  await git(source, "commit", "--quiet", "-m", "x");
  head = await git(source, "rev-parse", "HEAD");
  // 手代の worktree にだけある、コミットしていない変更
  await writeFile(join(source, "a.txt"), "手代の手元の中身\n");
  await writeFile(join(source, "untracked.txt"), "x");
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

    const removed = await cleanupReviewLeftovers(root, run);

    expect(removed).toBe(2);
    expect(await readdir(root)).toEqual([]);
    expect(await worktrees()).toHaveLength(1);
  });

  it("置き場所が無ければ何もしない", async () => {
    expect(await cleanupReviewLeftovers(join(base, "none"), run)).toBe(0);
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

  it("ファイルが無いか読めなければ undefined を返す", async () => {
    expect(await installedPluginPath(join(base, "none.json"), "yutaura-toolkit")).toBeUndefined();
    await writeFile(join(base, "broken.json"), "{");
    expect(await installedPluginPath(join(base, "broken.json"), "yutaura-toolkit")).toBeUndefined();
  });
});
