import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { createGit } from "../../src/git";
import { syncReviewMirror } from "../../src/worker/review-mirror";

const exec = promisify(execFile);
const git = createGit();

let base = "";
let origin = "";
let checkout = "";
let root = "";
let head = "";
let blob = "";

async function plainGit(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd })).stdout.trim();
}

function pr(headSha = head) {
  return { number: 7, url: "https://github.com/o/r/pull/7", headSha };
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "review-mirror-test-"));
  origin = join(base, "origin.git");
  root = join(base, "state", "review-mirrors");
  await exec("git", ["init", "--quiet", "--bare", "-b", "main", origin]);
  const seed = join(base, "seed");
  await exec("git", ["clone", "--quiet", origin, seed]);
  await writeFile(join(seed, "a.txt"), "本当の中身\n");
  await plainGit(seed, "add", "a.txt");
  await plainGit(seed, "commit", "--quiet", "-m", "x");
  await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/heads/main");
  head = await plainGit(seed, "rev-parse", "HEAD");
  blob = await plainGit(seed, "rev-parse", "HEAD:a.txt");
  // GitHub が PR の head を置く場所
  await plainGit(origin, "update-ref", "refs/pull/7/head", head);
  checkout = join(base, "repos", "o", "r");
  // --no-local にする理由: ローカルの clone は objects を origin と hardlink で分け合い、checkout の object を書き換えると origin も変わるため
  await exec("git", ["clone", "--quiet", "--no-local", origin, checkout]);
});

afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("syncReviewMirror", () => {
  it("state の下に banto 専用の bare clone を作り、PR の head を origin から取る", async () => {
    const mirror = await syncReviewMirror(root, checkout, pr(), git);

    expect(mirror).toBe(join(root, "o", "r.git"));
    expect(await plainGit(mirror, "rev-parse", "--is-bare-repository")).toBe("true");
    expect(await plainGit(mirror, "rev-parse", "refs/banto/pull/7/head")).toBe(head);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
  });

  it("2 回目は同じ bare clone に取り直す", async () => {
    await syncReviewMirror(root, checkout, pr(), git);
    const seed = join(base, "seed");
    await plainGit(seed, "commit", "--quiet", "--allow-empty", "-m", "y");
    const moved = await plainGit(seed, "rev-parse", "HEAD");
    await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/pull/7/head");

    const mirror = await syncReviewMirror(root, checkout, pr(moved), git);

    expect(await plainGit(mirror, "rev-parse", "refs/banto/pull/7/head")).toBe(moved);
  });

  it("取った head が PR の headRefOid と違えば投げる", async () => {
    await expect(syncReviewMirror(root, checkout, pr("f".repeat(40)), git)).rejects.toThrow("head");
  });

  it("元の checkout の objects を差し替えても、bare clone の中身は origin のまま", async () => {
    // 元の checkout の loose object を、同じ名前で別の中身にする（git は読むときに名前と中身を突き合わせない）
    const forged = Buffer.from("偽の中身\n");
    const objectPath = join(checkout, ".git", "objects", blob.slice(0, 2), blob.slice(2));
    await mkdir(join(checkout, ".git", "objects", blob.slice(0, 2)), { recursive: true });
    await chmod(objectPath, 0o644).catch(() => {});
    await writeFile(objectPath, deflateSync(Buffer.concat([Buffer.from(`blob ${forged.length}\0`), forged])));
    await writeFile(join(checkout, ".git", "objects", "info", "alternates"), `${join(base, "elsewhere")}\n`);
    expect(await plainGit(checkout, "cat-file", "blob", blob)).toBe("偽の中身");

    const mirror = await syncReviewMirror(root, checkout, pr(), git);

    expect(await plainGit(mirror, "cat-file", "blob", blob)).toBe("本当の中身");
    expect(await readFile(join(mirror, "objects", "info", "alternates"), "utf8").catch(() => "")).toBe("");
  });
});
