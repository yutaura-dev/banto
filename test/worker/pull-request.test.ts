import { describe, expect, it } from "bun:test";
import { findPullRequest, type CommandRunner } from "../../src/worker/pull-request";

const CWD = "/worktrees/o/r/s-1";

function runner(result: { stdout: string } | Error) {
  const calls: { command: string; args: string[]; cwd: string }[] = [];
  const run: CommandRunner = async (command, args, { cwd }) => {
    calls.push({ command, args, cwd });
    if (result instanceof Error) throw result;
    return result;
  };
  return { run, calls };
}

function ghError(stderr: string): Error {
  return Object.assign(new Error("Command failed: gh pr view"), { stderr });
}

describe("findPullRequest", () => {
  it("worktree の今のブランチの PR を gh で引き、開いていれば番号と URL を返す", async () => {
    const { run, calls } = runner({ stdout: JSON.stringify({ number: 12, url: "https://github.com/o/r/pull/12", state: "OPEN" }) });

    const pr = await findPullRequest(CWD, run);

    expect(calls).toEqual([{ command: "gh", args: ["pr", "view", "--json", "number,url,state"], cwd: CWD }]);
    expect(pr).toEqual({ number: 12, url: "https://github.com/o/r/pull/12" });
  });

  it("閉じたかマージ済みの PR は無いものとする", async () => {
    const { run } = runner({ stdout: JSON.stringify({ number: 12, url: "https://github.com/o/r/pull/12", state: "MERGED" }) });

    expect(await findPullRequest(CWD, run)).toBeUndefined();
  });

  it("ブランチに PR が無ければ undefined を返す", async () => {
    const { run } = runner(ghError('no pull requests found for branch "banto/s-1"'));

    expect(await findPullRequest(CWD, run)).toBeUndefined();
  });

  it("それ以外の失敗は、PR の有無が分からないので投げる", async () => {
    const { run } = runner(ghError("error connecting to api.github.com"));

    expect(findPullRequest(CWD, run)).rejects.toThrow("api.github.com");
  });

  it("形の読めない出力は投げる", async () => {
    const { run } = runner({ stdout: "{}" });

    expect(findPullRequest(CWD, run)).rejects.toThrow();
  });
});
