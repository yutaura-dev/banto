import { describe, expect, it } from "bun:test";
import type { Git, GitRepo } from "../../src/git";
import {
  fetchReviewMaterials,
  findPullRequest,
  GH_TIMEOUT_MS,
  MAX_PROJECT_INSTRUCTIONS_BYTES,
  parseNameStatus,
  parsePullRequestUrl,
  PullRequestMismatchError,
  isBranchPushed,
  type CommandRunner,
} from "../../src/worker/pull-request";

const CHECKOUT_DIR = "/repos/o/r";
const WORKTREE_REPO: GitRepo = { gitDir: "/repos/o/r/.git/worktrees/s-1", commonDir: "/repos/o/r/.git", workTree: "/worktrees/o/r/s-1" };
const WORKTREE = { checkout: CHECKOUT_DIR, repo: WORKTREE_REPO };
const BRANCH = "banto/s-1";
const TARGET = { org: "o", repo: "r" };
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const PR_VIEW = { number: 12, url: "https://github.com/o/r/pull/12", state: "OPEN", headRefOid: HEAD, isCrossRepository: false };

type Call = { command: string; args: string[]; cwd: string; timeout: number | undefined; repo?: GitRepo; signal?: AbortSignal };

/** コマンドと最初の 2 つの引数（gh pr view、git rev-parse HEAD など）で、返す結果を決める */
function runner(results: Record<string, { stdout: string } | Error>) {
  const calls: Call[] = [];
  const answer = (command: string, args: string[]) => {
    const key = [command, ...args.slice(0, 2)].join(" ");
    const result = results[key];
    if (result === undefined) throw new Error(`想定していないコマンド: ${key}`);
    if (result instanceof Error) throw result;
    return result;
  };
  const run: CommandRunner = async (command, args, { cwd, timeout, signal }) => {
    calls.push({ command, args, cwd, timeout, ...(signal === undefined ? {} : { signal }) });
    return answer(command, args);
  };
  const git: Git = async (args, { cwd, timeout, repo, signal }) => {
    calls.push({ command: "git", args, cwd, timeout, ...(repo === undefined ? {} : { repo }), ...(signal === undefined ? {} : { signal }) });
    return answer("git", args).stdout;
  };
  return { run, git, calls };
}

function ghError(stderr: string): Error {
  return Object.assign(new Error("Command failed: gh pr view"), { stderr });
}

function found(view: Record<string, unknown> = PR_VIEW, head = HEAD) {
  return runner({
    "git symbolic-ref --quiet": { stdout: `${BRANCH}\n` },
    "gh pr view": { stdout: JSON.stringify(view) },
    "git rev-parse HEAD": { stdout: `${head}\n` },
  });
}

describe("findPullRequest", () => {
  it("gh の返した PR の番号が正の安全な整数でなければ投げる", async () => {
    for (const number of [0, -1, 1.5]) {
      const { run, git } = found({ ...PR_VIEW, number });
      await expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toThrow("番号");
    }
  });

  it("worktree の今のブランチの PR を gh で引き、開いていれば番号と URL と head の SHA を返す", async () => {
    const { run, git, calls } = found();

    const pr = await findPullRequest(WORKTREE, TARGET, run, git);

    expect(calls[0]).toMatchObject({ command: "git", args: ["symbolic-ref", "--quiet", "--short", "HEAD"], repo: WORKTREE_REPO });
    expect(calls[1]).toEqual({
      command: "gh",
      args: ["pr", "view", BRANCH, "--repo", "o/r", "--json", "number,url,state,headRefOid,isCrossRepository"],
      cwd: CHECKOUT_DIR,
      timeout: GH_TIMEOUT_MS,
    });
    expect(calls[2]).toMatchObject({ command: "git", args: ["rev-parse", "HEAD"], repo: WORKTREE_REPO });
    expect(pr).toEqual({ number: 12, url: "https://github.com/o/r/pull/12", headSha: HEAD });
  });

  it("gh と git には期限を付けて呼ぶ", async () => {
    const { run, git, calls } = found();

    await findPullRequest(WORKTREE, TARGET, run, git);

    expect(calls.every((call) => call.timeout === GH_TIMEOUT_MS)).toBe(true);
  });

  it("リポジトリの名前の大文字小文字の違いは同じとみなす", async () => {
    const { run, git } = found({ ...PR_VIEW, url: "https://github.com/O/R/pull/12" });

    expect(await findPullRequest(WORKTREE, TARGET, run, git)).toEqual({ number: 12, url: "https://github.com/O/R/pull/12", headSha: HEAD });
  });

  it("PR の base のリポジトリが依頼の target と違えば投げる", async () => {
    const { run, git } = found({ ...PR_VIEW, url: "https://github.com/other/r/pull/12" });

    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toThrow("依頼のリポジトリ");
    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toBeInstanceOf(PullRequestMismatchError);
  });

  it("head が fork の PR なら投げる", async () => {
    const { run, git } = found({ ...PR_VIEW, isCrossRepository: true });

    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toThrow("fork");
    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toBeInstanceOf(PullRequestMismatchError);
  });

  it("PR の head が worktree の HEAD と違えば投げる", async () => {
    const { run, git } = found(PR_VIEW, "ffffffffffffffffffffffffffffffffffffffff");

    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toThrow("HEAD");
    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toBeInstanceOf(PullRequestMismatchError);
  });

  it("閉じたかマージ済みの PR は無いものとする", async () => {
    const { run, git } = found({ ...PR_VIEW, state: "MERGED" });

    expect(await findPullRequest(WORKTREE, TARGET, run, git)).toBeUndefined();
  });

  it("ブランチに PR が無ければ undefined を返す", async () => {
    const { run, git } = runner({ "git symbolic-ref --quiet": { stdout: BRANCH }, "gh pr view": ghError('no pull requests found for branch "banto/s-1"') });

    expect(await findPullRequest(WORKTREE, TARGET, run, git)).toBeUndefined();
  });

  it("それ以外の失敗は、PR の有無が分からないので投げる", async () => {
    const { run, git } = runner({ "git symbolic-ref --quiet": { stdout: BRANCH }, "gh pr view": ghError("error connecting to api.github.com") });

    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toThrow("api.github.com");
    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.not.toBeInstanceOf(PullRequestMismatchError);
  });

  it("形の読めない出力は投げる", async () => {
    const { run, git } = runner({ "git symbolic-ref --quiet": { stdout: BRANCH }, "gh pr view": { stdout: "{}" } });

    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toThrow();
  });

  it("HEAD がブランチに無ければ、gh に尋ねずに undefined を返す", async () => {
    const { run, git, calls } = runner({ "git symbolic-ref --quiet": new Error("not a symbolic ref") });

    expect(await findPullRequest(WORKTREE, TARGET, run, git)).toBeUndefined();
    expect(calls.some((call) => call.command === "gh")).toBe(false);
  });

  it("ブランチの名前が - で始まるなど形が読めなければ、gh に渡さずに投げる", async () => {
    const { run, git, calls } = runner({ "git symbolic-ref --quiet": { stdout: "--upload-pack=x" } });

    expect(findPullRequest(WORKTREE, TARGET, run, git)).rejects.toThrow("ブランチ");
    expect(calls.some((call) => call.command === "gh")).toBe(false);
  });
});

describe("parsePullRequestUrl", () => {
  it("GitHub の PR の URL から、owner と repo の名前と番号を読む", () => {
    expect(parsePullRequestUrl("https://github.com/some-org/some.repo_1/pull/12")).toEqual({ owner: "some-org", name: "some.repo_1", number: 12 });
  });

  it.each([
    ["owner が . で始まる", "https://github.com/../r/pull/1"],
    ["repo が . で始まる", "https://github.com/o/.git/pull/1"],
    ["名前に使えない文字がある", "https://github.com/o/r%2F/pull/1"],
    ["GitHub でない", "https://example.com/o/r/pull/1"],
    ["PR の URL でない", "https://github.com/o/r/issues/1"],
  ])("%s URL は読まない", (_label, url) => {
    expect(parsePullRequestUrl(url)).toBeUndefined();
  });
});

describe("isBranchPushed", () => {
  it("今のブランチが origin にあれば true を返す。origin は元の checkout の設定で引く", async () => {
    const { git, calls } = runner({ "git symbolic-ref --quiet": { stdout: BRANCH }, "git ls-remote --heads": { stdout: `${HEAD}\trefs/heads/${BRANCH}\n` } });

    expect(await isBranchPushed(WORKTREE, git)).toBe(true);
    expect(calls[1]).toMatchObject({ args: ["ls-remote", "--heads", "origin", `refs/heads/${BRANCH}`], repo: { gitDir: "/repos/o/r/.git" } });
  });

  it("origin に無ければ false を返す", async () => {
    const { git } = runner({ "git symbolic-ref --quiet": { stdout: BRANCH }, "git ls-remote --heads": { stdout: "" } });

    expect(await isBranchPushed(WORKTREE, git)).toBe(false);
  });

  it("HEAD がブランチに無ければ false を返す", async () => {
    const { git } = runner({ "git symbolic-ref --quiet": new Error("not a symbolic ref") });

    expect(await isBranchPushed(WORKTREE, git)).toBe(false);
  });

  it("origin に届かなければ投げる", async () => {
    const { git } = runner({ "git symbolic-ref --quiet": { stdout: BRANCH }, "git ls-remote --heads": ghError("could not read from remote") });

    expect(isBranchPushed(WORKTREE, git)).rejects.toThrow("remote");
  });
});

describe("parseNameStatus", () => {
  it("-z の出力から、名前を変えたファイルの元の名前と新しい名前、mode だけの変更、引用の要る名前を拾う", () => {
    const output = ["M", "src/a.ts", "R100", "old.ts", ".github/new.yml", "C075", "src/c.ts", "src/d.ts", "T", "link", "M", "bin/x.png", "A", 'odd "name"\ttab.ts', ""].join("\0");

    expect(parseNameStatus(output)).toEqual(["src/a.ts", "old.ts", ".github/new.yml", "src/c.ts", "src/d.ts", "link", "bin/x.png", 'odd "name"\ttab.ts']);
  });

  it("形の読めない出力は投げる", () => {
    expect(() => parseNameStatus(["R100", "only-one", ""].join("\0"))).toThrow();
    expect(() => parseNameStatus(["??", "a", ""].join("\0"))).toThrow();
  });
});

describe("fetchReviewMaterials", () => {
  const CHECKOUT = "/state/review-mirrors/o/r.git";
  const PR = { number: 12, url: "https://github.com/o/r/pull/12", headSha: HEAD };
  const BASE = "fedcba9876543210fedcba9876543210fedcba98";
  const MERGE_BASE = "1111111111111111111111111111111111111111";
  const BLOB = "2222222222222222222222222222222222222222";
  const DIFF = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a\n+b\n";
  const NAME_STATUS = ["M", "src/a.ts", "R100", "old.ts", ".github/new.yml", ""].join("\0");
  const DETAILS = { title: "t", body: "b", baseRefName: "main", baseRefOid: BASE, headRefName: "banto/s-1", headRefOid: HEAD };

  function materialsRunner(overrides: Record<string, { stdout: string } | Error> = {}, details: Record<string, unknown> = DETAILS) {
    return runner({
      "gh pr view": { stdout: JSON.stringify(details) },
      "git fetch --quiet": { stdout: "" },
      [`git merge-base ${BASE}`]: { stdout: `${MERGE_BASE}\n` },
      "git diff --name-status": { stdout: NAME_STATUS },
      "git diff --patch": { stdout: DIFF },
      "git ls-tree -l": { stdout: "" },
      "git cat-file blob": { stdout: "# 指示" },
      ...overrides,
    });
  }

  it("PR の情報を gh で、差分と変えたファイルを banto 専用の bare clone の git で、merge-base から head までで取る", async () => {
    const { run, git, calls } = materialsRunner();

    const materials = await fetchReviewMaterials(CHECKOUT, PR, run, git);

    expect(calls.map(({ command, args }) => [command, ...args].join(" "))).toEqual([
      "gh pr view 12 --repo o/r --json title,body,baseRefName,baseRefOid,headRefName,headRefOid",
      "git fetch --quiet --no-tags --no-write-fetch-head --no-auto-gc --no-auto-maintenance origin refs/heads/main",
      `git merge-base ${BASE} ${HEAD}`,
      `git diff --name-status -z --find-renames --no-ext-diff ${MERGE_BASE} ${HEAD}`,
      `git diff --patch --find-renames --no-ext-diff --no-textconv ${MERGE_BASE} ${HEAD}`,
      `git ls-tree -l -z ${HEAD} -- CLAUDE.md`,
    ]);
    expect(calls.every((call) => call.timeout === GH_TIMEOUT_MS && call.cwd === CHECKOUT)).toBe(true);
    expect(calls.filter((call) => call.command === "git").every((call) => call.repo?.gitDir === CHECKOUT && call.repo.commonDir === CHECKOUT && call.repo.workTree === undefined)).toBe(true);
    expect(materials.diff).toBe(DIFF);
    expect(materials.files).toEqual(["src/a.ts", "old.ts", ".github/new.yml"]);
    expect(materials.diffLines).toBe(DIFF.split("\n").length);
    expect(JSON.parse(materials.details)).toEqual({ ...DETAILS, changedFiles: ["src/a.ts", "old.ts", ".github/new.yml"] });
    expect(materials.projectInstructions).toBeUndefined();
  });

  it("gh は mirror の鎖の外で呼び、git だけを鎖に並べる", async () => {
    const { run, git, calls } = materialsRunner();
    const order: string[] = [];
    const onMirror = async <T>(task: () => Promise<T>): Promise<T> => {
      order.push(`enter after ${calls.length} calls`);
      const result = await task();
      order.push(`leave after ${calls.length} calls`);
      return result;
    };

    await fetchReviewMaterials(CHECKOUT, PR, run, git, { onMirror });

    expect(calls[0]?.command).toBe("gh");
    expect(order).toEqual(["enter after 1 calls", `leave after ${calls.length} calls`]);
  });

  it("止める合図を gh と git のすべての呼び出しに渡す", async () => {
    const { run, git, calls } = materialsRunner();
    const signal = new AbortController().signal;

    await fetchReviewMaterials(CHECKOUT, PR, run, git, { signal });

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.signal === signal)).toBe(true);
  });

  it("PR の番号が正の安全な整数でなければ、gh も git も呼ばずに投げる", async () => {
    const { run, git, calls } = materialsRunner();

    for (const number of [0, -3, 2.5]) await expect(fetchReviewMaterials(CHECKOUT, { ...PR, number }, run, git)).rejects.toThrow("番号");
    expect(calls).toEqual([]);
  });

  it("head の CLAUDE.md が普通のファイルなら、git の中身として写しを持つ", async () => {
    const { run, git, calls } = materialsRunner({ "git ls-tree -l": { stdout: `100644 blob ${BLOB}     120\tCLAUDE.md\0` } });

    const materials = await fetchReviewMaterials(CHECKOUT, PR, run, git);

    expect(calls.at(-1)?.args).toEqual(["cat-file", "blob", BLOB]);
    expect(materials.projectInstructions).toBe("# 指示");
  });

  it("CLAUDE.md が symlink なら、リンク先の文字列も含めて読まない", async () => {
    const { run, git, calls } = materialsRunner({ "git ls-tree -l": { stdout: `120000 blob ${BLOB}      11\tCLAUDE.md\0` } });

    const materials = await fetchReviewMaterials(CHECKOUT, PR, run, git);

    expect(calls.some((call) => call.args[0] === "cat-file")).toBe(false);
    expect(materials.projectInstructions).toBeUndefined();
  });

  it("CLAUDE.md が上限より大きければ読まない", async () => {
    const { run, git, calls } = materialsRunner({ "git ls-tree -l": { stdout: `100644 blob ${BLOB} ${MAX_PROJECT_INSTRUCTIONS_BYTES + 1}\tCLAUDE.md\0` } });

    const materials = await fetchReviewMaterials(CHECKOUT, PR, run, git);

    expect(calls.some((call) => call.args[0] === "cat-file")).toBe(false);
    expect(materials.projectInstructions).toBeUndefined();
  });

  it("変えたファイルの一覧を取れなければ投げる", async () => {
    const { run, git } = materialsRunner({ "git diff --name-status": ghError("fatal: bad object") });

    expect(fetchReviewMaterials(CHECKOUT, PR, run, git)).rejects.toThrow("bad object");
  });

  it("変えたファイルが無ければ投げる", async () => {
    const { run, git } = materialsRunner({ "git diff --name-status": { stdout: "" } });

    expect(fetchReviewMaterials(CHECKOUT, PR, run, git)).rejects.toThrow("変えたファイル");
  });

  it("取るあいだに PR の head が動いたら投げる", async () => {
    const { run, git } = materialsRunner({}, { ...DETAILS, headRefOid: "ffff" });

    expect(fetchReviewMaterials(CHECKOUT, PR, run, git)).rejects.toThrow("head");
  });

  it("base の名前や SHA の形が読めなければ、git に渡さずに投げる", async () => {
    const bad = materialsRunner({}, { ...DETAILS, baseRefName: "--upload-pack=x" });
    const badSha = materialsRunner({}, { ...DETAILS, baseRefOid: "HEAD~1" });

    expect(fetchReviewMaterials(CHECKOUT, PR, bad.run, bad.git)).rejects.toThrow("base");
    expect(fetchReviewMaterials(CHECKOUT, PR, badSha.run, badSha.git)).rejects.toThrow("base");
  });
});
