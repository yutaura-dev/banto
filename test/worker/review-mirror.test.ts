import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";
import { createGit, type Git, type GitOptions, GitTimeoutError } from "../../src/git";
import { GH_TIMEOUT_MS } from "../../src/worker/pull-request";
import { FETCH_LEFTOVER_MIN_AGE_MS, githubOriginUrl, MIRROR_FIRST_FETCH_LOW_SPEED_TIME_S, MIRROR_FIRST_FETCH_RETRY_AFTER_MS, MIRROR_FIRST_FETCH_SLOW_FAILURE_MS, MIRROR_FIRST_FETCH_TIMEOUT_MS, onReviewMirror, syncReviewMirror } from "../../src/worker/review-mirror";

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
function sync(pullRequest = pr(), options: { git?: Git; signal?: AbortSignal; now?: () => number } = {}) {
  return syncReviewMirror(root, pullRequest, options.git ?? git, {
    originUrl: () => origin,
    ...(options.signal === undefined ? {} : { signal: options.signal }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

/** console の出力を拾う。拾うあいだは出さない */
async function capture(kind: "log" | "warn", body: () => Promise<unknown>): Promise<unknown[][]> {
  const seen: unknown[][] = [];
  const original = console[kind];
  console[kind] = (...args: unknown[]) => void seen.push(args);
  try {
    await body();
  } finally {
    console[kind] = original;
  }
  return seen;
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

  it("作りかけで残った一時の置き場所と、退けた古い mirror を、次の sync で片付ける", async () => {
    await mkdir(join(root, "o", ".r.git.creating-abc123"), { recursive: true });
    await mkdir(join(root, "o", ".r.git.trash-a1b2c3"), { recursive: true });

    await sync();

    expect(await readdir(join(root, "o"))).toEqual(["r.git"]);
  });

  it("接頭辞が同じでも、一時の名前の形でないものは消さない", async () => {
    await mkdir(join(root, "o", ".r.git.creating-abc"), { recursive: true });
    await mkdir(join(root, "o", ".r.git.creating-abc123-other"), { recursive: true });

    await sync();

    expect((await readdir(join(root, "o"))).sort()).toEqual([".r.git.creating-abc", ".r.git.creating-abc123-other", "r.git"]);
  });

  it("origin を読む git が中断や期限切れで失敗したら、mirror を作り直さずに投げる", async () => {
    const mirror = await sync();
    const failing: Git = async (args, options) => {
      if (args[0] === "config" && args[1] === "--get") throw new Error("git config が 30000ms で期限切れになりました");
      return git(args, options);
    };

    await expect(sync(pr(), { git: failing })).rejects.toThrow("期限切れ");

    expect(await plainGit(mirror, "rev-parse", "refs/banto/pull/7/head")).toBe(head);
  });

  it("作り直したら、理由をログに出す", async () => {
    const mirror = join(root, "o", "r.git");
    await mkdir(join(root, "o"), { recursive: true });
    await exec("git", ["init", "--quiet", "--bare", mirror]);
    const warned: unknown[][] = [];
    const original = console.warn;
    console.warn = (...args: unknown[]) => void warned.push(args);
    try {
      await sync();
    } finally {
      console.warn = original;
    }

    expect(warned).toContainEqual(["review mirror recreated", { mirror, reason: expect.any(String) }]);
  });

  it("作り直す途中で中断されたら、元の mirror を消さない", async () => {
    const mirror = join(root, "o", "r.git");
    await mkdir(join(root, "o"), { recursive: true });
    await exec("git", ["init", "--quiet", "--bare", mirror]);
    await writeFile(join(mirror, "marker"), "x");
    const controller = new AbortController();
    const abortingAfterSetup: Git = async (args, options) => {
      const output = await git(args, options);
      if (args[0] === "config" && args[1] === "remote.origin.url" && options.cwd.includes(".creating-")) controller.abort();
      return output;
    };

    await expect(sync(pr(), { git: abortingAfterSetup, signal: controller.signal })).rejects.toThrow();
    await onReviewMirror(mirror, async () => {});

    expect(await readFile(join(mirror, "marker"), "utf8")).toBe("x");
  });

  it("止められた fetch の古い残骸を、次の fetch の前に消す", async () => {
    const mirror = await sync();
    const old = new Date(Date.now() - FETCH_LEFTOVER_MIN_AGE_MS - 60_000);
    for (const path of [join(mirror, "objects", "pack", "tmp_pack_abc"), join(mirror, "objects", "pack", "tmp_idx_abc")]) {
      await writeFile(path, "x");
      await utimes(path, old, old);
    }
    await mkdir(join(mirror, "objects", "incoming-abc"));
    await utimes(join(mirror, "objects", "incoming-abc"), old, old);

    await sync();

    expect((await readdir(join(mirror, "objects", "pack"))).filter((name) => name.startsWith("tmp_"))).toEqual([]);
    expect((await readdir(join(mirror, "objects"))).filter((name) => name.startsWith("incoming-"))).toEqual([]);
  });

  it("新しい残骸は、別のプロセスが書いている途中かもしれないので消さない", async () => {
    const mirror = await sync();
    await writeFile(join(mirror, "objects", "pack", "tmp_pack_new"), "x");
    await mkdir(join(mirror, "objects", "incoming-new"));

    await sync();

    expect((await readdir(join(mirror, "objects", "pack"))).filter((name) => name.startsWith("tmp_"))).toEqual(["tmp_pack_new"]);
    expect((await readdir(join(mirror, "objects"))).filter((name) => name.startsWith("incoming-"))).toEqual(["incoming-new"]);
  });

  it("fetch のあとに gc や maintenance を走らせない", async () => {
    const fetches: string[][] = [];
    const recording: Git = (args, options) => {
      if (args[0] === "fetch") fetches.push(args);
      return git(args, options);
    };

    await sync(pr(), { git: recording });

    expect(fetches.length).toBe(1);
    expect(fetches[0]).toContain("--no-auto-gc");
    expect(fetches[0]).toContain("--no-auto-maintenance");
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

  it("最初の取得だけ、流れない時間の上限を延ばす（GitHub が pack を用意するあいだに切れないように）", async () => {
    const lowSpeed: (number | undefined)[] = [];
    const recording: Git = (args, options: GitOptions) => {
      if (args[0] === "fetch") lowSpeed.push(options.httpLowSpeedTimeSeconds);
      return git(args, options);
    };

    await sync(pr(), { git: recording });
    await sync(pr(), { git: recording });

    expect(lowSpeed).toEqual([MIRROR_FIRST_FETCH_LOW_SPEED_TIME_S, undefined]);
    expect(MIRROR_FIRST_FETCH_LOW_SPEED_TIME_S).toBe(300);
  });

  it("最初の取得がすぐに落ちたときは覚えず、次のレビューで取り直す", async () => {
    const realOrigin = origin;
    origin = join(base, "missing.git");
    await expect(sync()).rejects.toThrow();
    origin = realOrigin;

    expect(await plainGit(await sync(), "rev-parse", "refs/banto/pull/7/head")).toBe(head);
  });

  it("最初の取得が期限切れで落ちた repo は、30 分は取り直さずに理由を添えてすぐ投げ、断ったことをログに出す", async () => {
    let now = 1_000_000;
    const timingOut: Git = async (args, options) => {
      if (args[0] === "fetch") throw new GitTimeoutError("git fetch が期限切れになりました");
      return git(args, options);
    };
    await expect(sync(pr(), { git: timingOut, now: () => now })).rejects.toThrow(GitTimeoutError);
    const fetches: string[][] = [];
    const recording: Git = (args, options) => {
      if (args[0] === "fetch") fetches.push(args);
      return git(args, options);
    };

    now += MIRROR_FIRST_FETCH_RETRY_AFTER_MS - 1;
    const warned = await capture("warn", async () => {
      await expect(sync(pr(), { git: recording, now: () => now })).rejects.toThrow(/最初の取得.*失敗.*期限切れ/);
    });
    expect(fetches).toEqual([]);
    expect(warned).toContainEqual(["review mirror: first fetch suppressed", { mirror: join(root, "o", "r.git"), remainingMs: 1 }]);

    now += 1;
    expect(await plainGit(await sync(pr(), { git: recording, now: () => now }), "rev-parse", "refs/banto/pull/7/head")).toBe(head);
    expect(MIRROR_FIRST_FETCH_RETRY_AFTER_MS).toBe(30 * 60 * 1000);
  });

  it("最初の取得が長くかかってから落ちた repo も、しばらく取り直さない", async () => {
    let now = 1_000_000;
    const slowFailing: Git = async (args, options) => {
      if (args[0] !== "fetch") return git(args, options);
      now += MIRROR_FIRST_FETCH_SLOW_FAILURE_MS + 1;
      throw new Error("remote end hung up");
    };
    await expect(sync(pr(), { git: slowFailing, now: () => now })).rejects.toThrow("hung up");

    await expect(sync(pr(), { now: () => now })).rejects.toThrow(/最初の取得.*失敗.*hung up/);
    expect(MIRROR_FIRST_FETCH_SLOW_FAILURE_MS).toBe(5 * 60 * 1000);
  });

  it("最初の取得の始まりと終わりを、かかった時間とともにログに出す", async () => {
    const logged = await capture("log", () => sync());

    expect(logged).toContainEqual(["review mirror: first fetch", expect.objectContaining({ mirror: join(root, "o", "r.git") })]);
    expect(logged).toContainEqual(["review mirror: first fetch done", { mirror: join(root, "o", "r.git"), elapsedMs: expect.any(Number) }]);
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
  it("前の task を待ったときは、待ち始めと抜けたときを、経った時間とともにログに出す", async () => {
    const mirror = join(root, "o", "r.git");
    let release = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));

    const logged = await capture("log", async () => {
      const first = onReviewMirror(mirror, () => blocked);
      const second = onReviewMirror(mirror, async () => {});
      await Bun.sleep(20);
      release();
      await Promise.all([first, second]);
    });

    expect(logged).toContainEqual(["review mirror: waiting", { mirror }]);
    expect(logged).toContainEqual(["review mirror: left", { mirror, waitedMs: expect.any(Number), heldMs: expect.any(Number) }]);
  });

  it("待つあいだに中断されたら、待った時間をログに出して抜ける", async () => {
    const mirror = join(root, "o", "r.git");
    let release = () => {};
    const blocked = new Promise<void>((resolve) => (release = resolve));
    const controller = new AbortController();

    const logged = await capture("log", async () => {
      const first = onReviewMirror(mirror, () => blocked);
      const second = onReviewMirror(mirror, async () => {}, controller.signal);
      controller.abort();
      await expect(second).rejects.toThrow();
      release();
      await first;
    });

    expect(logged).toContainEqual(["review mirror: gave up waiting", { mirror, waitedMs: expect.any(Number) }]);
  });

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
