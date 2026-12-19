import { describe, expect, it } from "bun:test";
import {
  fetchReviewMaterials,
  findPullRequest,
  GH_TIMEOUT_MS,
  MAX_PROJECT_INSTRUCTIONS_BYTES,
  parseNameStatus,
  PullRequestMismatchError,
  type CommandRunner,
} from "../../src/worker/pull-request";

const CWD = "/worktrees/o/r/s-1";
const TARGET = { org: "o", repo: "r" };
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const PR_VIEW = { number: 12, url: "https://github.com/o/r/pull/12", state: "OPEN", headRefOid: HEAD, isCrossRepository: false };

type Call = { command: string; args: string[]; cwd: string; timeout: number };

/** コマンドと最初の 2 つの引数（gh pr view、git rev-parse HEAD など）で、返す結果を決める */
function runner(results: Record<string, { stdout: string } | Error>) {
  const calls: Call[] = [];
  const run: CommandRunner = async (command, args, { cwd, timeout }) => {
    calls.push({ command, args, cwd, timeout });
    const key = [command, ...args.slice(0, 2)].join(" ");
    const result = results[key];
    if (result === undefined) throw new Error(`想定していないコマンド: ${key}`);
    if (result instanceof Error) throw result;
    return result;
  };
  return { run, calls };
}

function ghError(stderr: string): Error {
  return Object.assign(new Error("Command failed: gh pr view"), { stderr });
}

function found(view: Record<string, unknown> = PR_VIEW, head = HEAD) {
  return runner({ "gh pr view": { stdout: JSON.stringify(view) }, "git rev-parse HEAD": { stdout: `${head}\n` } });
}

describe("findPullRequest", () => {
  it("worktree の今のブランチの PR を gh で引き、開いていれば番号と URL と head の SHA を返す", async () => {
    const { run, calls } = found();

    const pr = await findPullRequest(CWD, TARGET, run);

    expect(calls[0]).toEqual({ command: "gh", args: ["pr", "view", "--json", "number,url,state,headRefOid,isCrossRepository"], cwd: CWD, timeout: GH_TIMEOUT_MS });
    expect(pr).toEqual({ number: 12, url: "https://github.com/o/r/pull/12", headSha: HEAD });
  });

  it("gh と git には期限を付けて呼ぶ", async () => {
    const { run, calls } = found();

    await findPullRequest(CWD, TARGET, run);

    expect(calls.every((call) => call.timeout === GH_TIMEOUT_MS)).toBe(true);
  });

  it("リポジトリの名前の大文字小文字の違いは同じとみなす", async () => {
    const { run } = found({ ...PR_VIEW, url: "https://github.com/O/R/pull/12" });

    expect(await findPullRequest(CWD, TARGET, run)).toEqual({ number: 12, url: "https://github.com/O/R/pull/12", headSha: HEAD });
  });

  it("PR の base のリポジトリが依頼の target と違えば投げる", async () => {
    const { run } = found({ ...PR_VIEW, url: "https://github.com/other/r/pull/12" });

    expect(findPullRequest(CWD, TARGET, run)).rejects.toThrow("依頼のリポジトリ");
    expect(findPullRequest(CWD, TARGET, run)).rejects.toBeInstanceOf(PullRequestMismatchError);
  });

  it("head が fork の PR なら投げる", async () => {
    const { run } = found({ ...PR_VIEW, isCrossRepository: true });

    expect(findPullRequest(CWD, TARGET, run)).rejects.toThrow("fork");
    expect(findPullRequest(CWD, TARGET, run)).rejects.toBeInstanceOf(PullRequestMismatchError);
  });

  it("PR の head が worktree の HEAD と違えば投げる", async () => {
    const { run } = found(PR_VIEW, "ffffffffffffffffffffffffffffffffffffffff");

    expect(findPullRequest(CWD, TARGET, run)).rejects.toThrow("HEAD");
    expect(findPullRequest(CWD, TARGET, run)).rejects.toBeInstanceOf(PullRequestMismatchError);
  });

  it("閉じたかマージ済みの PR は無いものとする", async () => {
    const { run } = found({ ...PR_VIEW, state: "MERGED" });

    expect(await findPullRequest(CWD, TARGET, run)).toBeUndefined();
  });

  it("ブランチに PR が無ければ undefined を返す", async () => {
    const { run } = runner({ "gh pr view": ghError('no pull requests found for branch "banto/s-1"') });

    expect(await findPullRequest(CWD, TARGET, run)).toBeUndefined();
  });

  it("それ以外の失敗は、PR の有無が分からないので投げる", async () => {
    const { run } = runner({ "gh pr view": ghError("error connecting to api.github.com") });

    expect(findPullRequest(CWD, TARGET, run)).rejects.toThrow("api.github.com");
    expect(findPullRequest(CWD, TARGET, run)).rejects.not.toBeInstanceOf(PullRequestMismatchError);
  });

  it("形の読めない出力は投げる", async () => {
    const { run } = runner({ "gh pr view": { stdout: "{}" } });

    expect(findPullRequest(CWD, TARGET, run)).rejects.toThrow();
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
  const CHECKOUT = "/state/reviews/r-1/checkout";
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

  it("PR の情報を gh で、差分と変えたファイルを使い捨ての checkout の git で、merge-base から head までで取る", async () => {
    const { run, calls } = materialsRunner();

    const materials = await fetchReviewMaterials(CHECKOUT, PR, run);

    expect(calls.map(({ command, args }) => [command, ...args].join(" "))).toEqual([
      "gh pr view 12 --json title,body,baseRefName,baseRefOid,headRefName,headRefOid",
      "git fetch --quiet --no-tags origin refs/heads/main",
      `git merge-base ${BASE} ${HEAD}`,
      `git diff --name-status -z --find-renames --no-ext-diff ${MERGE_BASE} ${HEAD}`,
      `git diff --patch --find-renames --no-ext-diff --no-textconv ${MERGE_BASE} ${HEAD}`,
      `git ls-tree -l -z ${HEAD} -- CLAUDE.md`,
    ]);
    expect(calls.every((call) => call.timeout === GH_TIMEOUT_MS && call.cwd === CHECKOUT)).toBe(true);
    expect(materials.diff).toBe(DIFF);
    expect(materials.files).toEqual(["src/a.ts", "old.ts", ".github/new.yml"]);
    expect(materials.diffLines).toBe(DIFF.split("\n").length);
    expect(JSON.parse(materials.details)).toEqual({ ...DETAILS, changedFiles: ["src/a.ts", "old.ts", ".github/new.yml"] });
    expect(materials.projectInstructions).toBeUndefined();
  });

  it("head の CLAUDE.md が普通のファイルなら、git の中身として写しを持つ", async () => {
    const { run, calls } = materialsRunner({ "git ls-tree -l": { stdout: `100644 blob ${BLOB}     120\tCLAUDE.md\0` } });

    const materials = await fetchReviewMaterials(CHECKOUT, PR, run);

    expect(calls.at(-1)?.args).toEqual(["cat-file", "blob", BLOB]);
    expect(materials.projectInstructions).toBe("# 指示");
  });

  it("CLAUDE.md が symlink なら、リンク先の文字列も含めて読まない", async () => {
    const { run, calls } = materialsRunner({ "git ls-tree -l": { stdout: `120000 blob ${BLOB}      11\tCLAUDE.md\0` } });

    const materials = await fetchReviewMaterials(CHECKOUT, PR, run);

    expect(calls.some((call) => call.args[0] === "cat-file")).toBe(false);
    expect(materials.projectInstructions).toBeUndefined();
  });

  it("CLAUDE.md が上限より大きければ読まない", async () => {
    const { run, calls } = materialsRunner({ "git ls-tree -l": { stdout: `100644 blob ${BLOB} ${MAX_PROJECT_INSTRUCTIONS_BYTES + 1}\tCLAUDE.md\0` } });

    const materials = await fetchReviewMaterials(CHECKOUT, PR, run);

    expect(calls.some((call) => call.args[0] === "cat-file")).toBe(false);
    expect(materials.projectInstructions).toBeUndefined();
  });

  it("変えたファイルの一覧を取れなければ投げる", async () => {
    const { run } = materialsRunner({ "git diff --name-status": ghError("fatal: bad object") });

    expect(fetchReviewMaterials(CHECKOUT, PR, run)).rejects.toThrow("bad object");
  });

  it("変えたファイルが無ければ投げる", async () => {
    const { run } = materialsRunner({ "git diff --name-status": { stdout: "" } });

    expect(fetchReviewMaterials(CHECKOUT, PR, run)).rejects.toThrow("変えたファイル");
  });

  it("取るあいだに PR の head が動いたら投げる", async () => {
    const { run } = materialsRunner({}, { ...DETAILS, headRefOid: "ffff" });

    expect(fetchReviewMaterials(CHECKOUT, PR, run)).rejects.toThrow("head");
  });

  it("base の名前や SHA の形が読めなければ、git に渡さずに投げる", async () => {
    const bad = materialsRunner({}, { ...DETAILS, baseRefName: "--upload-pack=x" });
    const badSha = materialsRunner({}, { ...DETAILS, baseRefOid: "HEAD~1" });

    expect(fetchReviewMaterials(CHECKOUT, PR, bad.run)).rejects.toThrow("base");
    expect(fetchReviewMaterials(CHECKOUT, PR, badSha.run)).rejects.toThrow("base");
  });
});
