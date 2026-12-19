import { describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { worktreeState } from "../../src/worker/worktree-state";

const run = promisify(execFile);

async function repo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "banto-worktree-state-"));
  const git = (...args: string[]) => run("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  await git("init", "-q");
  await writeFile(join(dir, "a.txt"), "1");
  await git("add", "a.txt");
  await git("commit", "-q", "-m", "first");
  return dir;
}

describe("worktreeState", () => {
  it("何も変わっていなければ、同じ値を返す", async () => {
    const dir = await repo();

    expect(await worktreeState(dir)).toBe(await worktreeState(dir));
  });

  it("作業ツリーのファイルが変わると、違う値を返す", async () => {
    const dir = await repo();
    const before = await worktreeState(dir);

    await writeFile(join(dir, "a.txt"), "2");

    expect(await worktreeState(dir)).not.toBe(before);
  });

  it("変更済みのファイルの中身がさらに変わっても、違う値を返す", async () => {
    const dir = await repo();
    await writeFile(join(dir, "a.txt"), "2");
    const before = await worktreeState(dir);

    await writeFile(join(dir, "a.txt"), "3");

    expect(await worktreeState(dir)).not.toBe(before);
  });

  it("新しいファイルが増えると、違う値を返す", async () => {
    const dir = await repo();
    const before = await worktreeState(dir);

    await writeFile(join(dir, "b.txt"), "x");

    expect(await worktreeState(dir)).not.toBe(before);
  });

  it("git のリポジトリでなければ、読めなかったことを表す値を返す", async () => {
    const dir = await mkdtemp(join(tmpdir(), "banto-not-a-repo-"));

    expect(await worktreeState(dir)).toBe("unavailable");
  });
});
