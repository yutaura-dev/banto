import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { createGit, type Git, type GitOptions } from "../../src/git";
import { GH_TIMEOUT_MS } from "../../src/worker/pull-request";
import { githubOriginUrl, MIRROR_FIRST_FETCH_TIMEOUT_MS, onReviewMirror, syncReviewMirror } from "../../src/worker/review-mirror";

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

/** テストの origin を GitHub の代わりにする */
function sync(pullRequest = pr(), options: { git?: Git; signal?: AbortSignal } = {}) {
  return syncReviewMirror(root, pullRequest, options.git ?? git, { originUrl: () => origin, ...(options.signal === undefined ? {} : { signal: options.signal }) });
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
    const mirror = await sync();

    expect(mirror).toBe(join(root, "o", "r.git"));
    expect(await plainGit(mirror, "rev-parse", "--is-bare-repository")).toBe("true");
    expect(await plainGit(mirror, "rev-parse", "refs/banto/pull/7/head")).toBe(head);
    expect((await stat(root)).mode & 0o777).toBe(0o700);
  });

  it("2 回目は同じ bare clone に取り直す", async () => {
    await sync();
    const seed = join(base, "seed");
    await plainGit(seed, "commit", "--quiet", "--allow-empty", "-m", "y");
    const moved = await plainGit(seed, "rev-parse", "HEAD");
    await plainGit(seed, "push", "--quiet", "origin", "HEAD:refs/pull/7/head");

    const mirror = await sync(pr(moved));

    expect(await plainGit(mirror, "rev-parse", "refs/banto/pull/7/head")).toBe(moved);
  });

  it("取った head が PR の headRefOid と違えば投げる", async () => {
    await expect(sync(pr("f".repeat(40)))).rejects.toThrow("head");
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

    const mirror = await sync();

    expect(await plainGit(mirror, "cat-file", "blob", blob)).toBe("本当の中身");
    expect(await readFile(join(mirror, "objects", "info", "alternates"), "utf8").catch(() => "")).toBe("");
  });

  it("origin の URL は、PR の owner と name から GitHub の URL を組み立てる", async () => {
    const asked: string[][] = [];

    await syncReviewMirror(root, pr(), git, { originUrl: (owner, name) => (asked.push([owner, name]), origin) });

    expect(asked).toEqual([["o", "r"]]);
    expect(githubOriginUrl("some-org", "some.repo")).toBe("https://github.com/some-org/some.repo.git");
  });

  it("毎回 origin の URL を設定し直す", async () => {
    const mirror = await sync();
    await plainGit(mirror, "config", "remote.origin.url", join(base, "elsewhere.git"));

    await sync();

    expect(await plainGit(mirror, "config", "--get", "remote.origin.url")).toBe(origin);
  });

  it("repository でなくなった mirror は、消して作り直す", async () => {
    const mirror = await sync();
    await rm(join(mirror, "HEAD"));
    await rm(join(mirror, "objects"), { recursive: true });

    await sync();

    expect(await plainGit(mirror, "rev-parse", "refs/banto/pull/7/head")).toBe(head);
  });

  it("origin を設定する前に止まった mirror は、作り直す", async () => {
    const mirror = join(root, "o", "r.git");
    await mkdir(join(root, "o"), { recursive: true });
    await exec("git", ["init", "--quiet", "--bare", mirror]);

    await sync();

    expect(await plainGit(mirror, "rev-parse", "refs/banto/pull/7/head")).toBe(head);
    expect(await plainGit(mirror, "config", "--get", "remote.origin.url")).toBe(origin);
  });

  it("作りかけで残った一時の置き場所を、次の sync で片付ける", async () => {
    await mkdir(join(root, "o", ".r.git.creating-abc"), { recursive: true });

    await sync();

    expect(await readdir(join(root, "o"))).toEqual(["r.git"]);
  });

  it("止められた fetch の残骸を、次の fetch の前に消す", async () => {
    const mirror = await sync();
    await writeFile(join(mirror, "objects", "pack", "tmp_pack_abc"), "x");
    await writeFile(join(mirror, "objects", "pack", "tmp_idx_abc"), "x");
    await mkdir(join(mirror, "objects", "incoming-abc"));

    await sync();

    expect((await readdir(join(mirror, "objects", "pack"))).filter((name) => name.startsWith("tmp_"))).toEqual([]);
    expect((await readdir(join(mirror, "objects"))).filter((name) => name.startsWith("incoming-"))).toEqual([]);
  });

  it("まだ何も取れていない mirror の fetch だけ、初回の長い期限にする", async () => {
    const timeouts: (number | undefined)[] = [];
    const recording: Git = (args, options: GitOptions) => {
      if (args[0] === "fetch") timeouts.push(options.timeout);
      return git(args, options);
    };

    await sync(pr(), { git: recording });
    await sync(pr(), { git: recording });

    expect(timeouts).toEqual([MIRROR_FIRST_FETCH_TIMEOUT_MS, GH_TIMEOUT_MS]);
    expect(MIRROR_FIRST_FETCH_TIMEOUT_MS).toBeGreaterThanOrEqual(15 * 60 * 1000);
    expect(MIRROR_FIRST_FETCH_TIMEOUT_MS).toBeLessThanOrEqual(30 * 60 * 1000);
  });

  it("PR の番号が正の安全な整数でなければ、git を呼ばずに投げる", async () => {
    let called = false;
    const never: Git = async () => {
      called = true;
      return "";
    };

    for (const number of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(syncReviewMirror(root, { ...pr(), number }, never, { originUrl: () => origin })).rejects.toThrow("番号");
    }
    expect(called).toBe(false);
  });

  it("中断されたら、前の sync を待たずに抜ける", async () => {
    let release = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const slow: Git = async (args, options) => {
      if (args[0] === "fetch") await blocked;
      return git(args, options);
    };
    const first = sync(pr(), { git: slow });
    const controller = new AbortController();
    const second = sync(pr(), { signal: controller.signal });

    controller.abort();

    await expect(second).rejects.toThrow();
    release();
    await first;
  });
});

describe("onReviewMirror", () => {
  it("同じ mirror の sync と並べずに走らせる", async () => {
    const order: string[] = [];
    let release = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const slow: Git = async (args, options) => {
      if (args[0] === "fetch") {
        order.push("fetch-start");
        await blocked;
        order.push("fetch-end");
      }
      return git(args, options);
    };
    const syncing = sync(pr(), { git: slow });
    await Bun.sleep(100);

    const task = onReviewMirror(join(root, "o", "r.git"), async () => order.push("task"));
    await Bun.sleep(50);
    release();
    await Promise.all([syncing, task]);

    expect(order).toEqual(["fetch-start", "fetch-end", "task"]);
  });
});
