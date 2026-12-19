import { describe, expect, it } from "bun:test";
import { fetchReviewMaterials, findPullRequest, GH_TIMEOUT_MS, type CommandRunner } from "../../src/worker/pull-request";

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
  });

  it("head が fork の PR なら投げる", async () => {
    const { run } = found({ ...PR_VIEW, isCrossRepository: true });

    expect(findPullRequest(CWD, TARGET, run)).rejects.toThrow("fork");
  });

  it("PR の head が worktree の HEAD と違えば投げる", async () => {
    const { run } = found(PR_VIEW, "ffffffffffffffffffffffffffffffffffffffff");

    expect(findPullRequest(CWD, TARGET, run)).rejects.toThrow("HEAD");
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
  });

  it("形の読めない出力は投げる", async () => {
    const { run } = runner({ "gh pr view": { stdout: "{}" } });

    expect(findPullRequest(CWD, TARGET, run)).rejects.toThrow();
  });
});

describe("fetchReviewMaterials", () => {
  const PR = { number: 12, url: "https://github.com/o/r/pull/12", headSha: HEAD };
  const DIFF = [
    "diff --git a/src/a.ts b/src/a.ts",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/old.ts b/.github/new.yml",
    "rename from old.ts",
    "rename to .github/new.yml",
    "",
  ].join("\n");
  const DETAILS = { title: "t", body: "b", files: [{ path: "src/a.ts" }, { path: ".github/new.yml" }], baseRefName: "main", headRefName: "banto/s-1", headRefOid: HEAD };

  function materialsRunner(details: Record<string, unknown> = DETAILS, diff: { stdout: string } | Error = { stdout: DIFF }) {
    return runner({ "gh pr diff": diff, "gh pr view": { stdout: JSON.stringify(details) } });
  }

  it("差分と PR の情報を gh で取り、変えたファイルと差分の行数を数える", async () => {
    const { run, calls } = materialsRunner();

    const materials = await fetchReviewMaterials(CWD, PR, run, async () => undefined);

    expect(calls.map(({ command, args }) => [command, ...args].join(" "))).toEqual(["gh pr diff 12", "gh pr view 12 --json title,body,files,baseRefName,headRefName,headRefOid"]);
    expect(calls.every((call) => call.timeout === GH_TIMEOUT_MS && call.cwd === CWD)).toBe(true);
    expect(materials.diff).toBe(DIFF);
    expect(materials.files.toSorted()).toEqual([".github/new.yml", "old.ts", "src/a.ts"]);
    expect(materials.diffLines).toBe(DIFF.split("\n").length);
    expect(JSON.parse(materials.details)).toEqual(DETAILS);
  });

  it("リポジトリの CLAUDE.md があれば、データとして写しを持つ", async () => {
    const { run } = materialsRunner();
    const read: string[] = [];

    const materials = await fetchReviewMaterials(CWD, PR, run, async (path) => {
      read.push(path);
      return "# 指示";
    });

    expect(read).toEqual([`${CWD}/CLAUDE.md`]);
    expect(materials.projectInstructions).toBe("# 指示");
  });

  it("差分を取れなければ投げる", async () => {
    const { run } = materialsRunner(DETAILS, ghError("HTTP 502"));

    expect(fetchReviewMaterials(CWD, PR, run, async () => undefined)).rejects.toThrow("502");
  });

  it("差分が空なら投げる", async () => {
    const { run } = materialsRunner(DETAILS, { stdout: "" });

    expect(fetchReviewMaterials(CWD, PR, run, async () => undefined)).rejects.toThrow("空");
  });

  it("取るあいだに PR の head が動いたら投げる", async () => {
    const { run } = materialsRunner({ ...DETAILS, headRefOid: "ffff" });

    expect(fetchReviewMaterials(CWD, PR, run, async () => undefined)).rejects.toThrow("head");
  });
});
