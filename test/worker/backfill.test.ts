import { describe, expect, it } from "bun:test";
import { backfillDelegatedRuns, type BackfillDeps } from "../../src/worker/backfill";
import type { WorkerSession } from "../../src/worker/plan";
import type { RunRecord, RunTarget } from "../../src/worker/run-journal";

const ROOT = "/state/worktrees";
const TARGET = { org: "Some-Org", repo: "some-repo" };

function setup(records: RunRecord[], sessions: Record<string, WorkerSession>, marks: Record<string, RunTarget> = {}) {
  const journal = new Map(records.map((record) => [record.threadId, record]));
  const delegated = new Map(Object.entries(marks));
  const takenOver = new Set<string>();
  const events: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const deps: BackfillDeps = {
    runs: {
      list: () => [...journal.values()],
      add: async (record) => {
        await Promise.resolve();
        journal.set(record.threadId, record);
        events.push(`run-saved-${record.threadId}`);
      },
    },
    sessions: {
      get: (threadId) => sessions[threadId],
      markDelegated: async (threadId, target) => {
        if (sessions[threadId] === undefined || delegated.has(threadId) || takenOver.has(threadId)) return false;
        await Promise.resolve();
        delegated.set(threadId, target);
        events.push(`marked-${threadId}`);
        return true;
      },
    },
    allowedOrgs: new Set(["some-org"]),
    worktreesRoot: ROOT,
    log: (fields) => void logs.push(fields),
  };
  return { deps, journal, delegated, takenOver, events, logs };
}

describe("backfillDelegatedRuns（前の版の記録を補う、ADR-0028）", () => {
  it("起点がチーフで依頼のリポジトリがある記録に、対応表のチーフが始めた印を補い、保存を待ってから終わる", async () => {
    const context = setup([{ threadId: "t-1", origin: "delegate", resumes: 0, target: TARGET }], { "t-1": { sessionId: "s-1", cwd: `${ROOT}/Some-Org/some-repo/s-1` } });

    await backfillDelegatedRuns(context.deps);

    expect(context.delegated.get("t-1")).toEqual(TARGET);
    expect(context.events).toEqual(["marked-t-1"]);
  });

  it("依頼のリポジトリが無い記録は、作業ディレクトリのパスから補い、印も補う", async () => {
    const context = setup([{ threadId: "t-1", origin: "delegate", resumes: 0, prompt: "直して" }], { "t-1": { sessionId: "s-1", cwd: `${ROOT}/Some-Org/some-repo/s-1` } });

    await backfillDelegatedRuns(context.deps);

    expect(context.journal.get("t-1")).toEqual({ threadId: "t-1", origin: "delegate", resumes: 0, prompt: "直して", target: TARGET });
    expect(context.delegated.get("t-1")).toEqual(TARGET);
    expect(context.events).toEqual(["run-saved-t-1", "marked-t-1"]);
  });

  it("パスの org が許可リストに無ければ、リポジトリも印も補わない", async () => {
    const context = setup([{ threadId: "t-1", origin: "delegate", resumes: 0 }], { "t-1": { sessionId: "s-1", cwd: `${ROOT}/other-org/some-repo/s-1` } });

    await backfillDelegatedRuns(context.deps);

    expect(context.journal.get("t-1")?.target).toBeUndefined();
    expect(context.delegated.size).toBe(0);
  });

  it.each([
    ["worktree の置き場の外", "/elsewhere/Some-Org/some-repo/s-1"],
    ["置き場の中でも形が違う", `${ROOT}/Some-Org/some-repo`],
    ["置き場の外へ出るパス", `${ROOT}/Some-Org/../../x/s-1`],
  ])("作業ディレクトリが%sなら、リポジトリを補わない", async (_label, cwd) => {
    const context = setup([{ threadId: "t-1", origin: "delegate", resumes: 0 }], { "t-1": { sessionId: "s-1", cwd } });

    await backfillDelegatedRuns(context.deps);

    expect(context.journal.get("t-1")?.target).toBeUndefined();
    expect(context.delegated.size).toBe(0);
  });

  it("起点が主人の記録には、リポジトリも印も補わない", async () => {
    const context = setup([{ threadId: "t-1", origin: "owner", resumes: 0 }], { "t-1": { sessionId: "s-1", cwd: `${ROOT}/Some-Org/some-repo/s-1` } });

    await backfillDelegatedRuns(context.deps);

    expect(context.journal.get("t-1")).toEqual({ threadId: "t-1", origin: "owner", resumes: 0 });
    expect(context.delegated.size).toBe(0);
  });

  it("前の版で主人が引き取ったスレッドには印を戻さない（対応表が断る）", async () => {
    const context = setup([{ threadId: "t-1", origin: "delegate", resumes: 0, target: TARGET }], { "t-1": { sessionId: "s-1", cwd: `${ROOT}/Some-Org/some-repo/s-1` } });
    context.takenOver.add("t-1");

    await backfillDelegatedRuns(context.deps);

    expect(context.delegated.size).toBe(0);
  });

  it("補ったものを、スレッドと補った中身の決まった名前でログに出す", async () => {
    const context = setup([{ threadId: "t-1", origin: "delegate", resumes: 0 }], { "t-1": { sessionId: "s-1", cwd: `${ROOT}/Some-Org/some-repo/s-1` } });

    await backfillDelegatedRuns(context.deps);

    expect(context.logs).toEqual([{ threadId: "t-1", filled: ["target", "delegated"] }]);
  });

  it("1 件の保存に失敗しても投げず、ほかの件を補い、失敗をスレッドと段の決まった名前でログに出す", async () => {
    const context = setup(
      [
        { threadId: "t-1", origin: "delegate", resumes: 0 },
        { threadId: "t-2", origin: "delegate", resumes: 0, target: TARGET },
      ],
      { "t-1": { sessionId: "s-1", cwd: `${ROOT}/Some-Org/some-repo/s-1` }, "t-2": { sessionId: "s-2", cwd: `${ROOT}/Some-Org/some-repo/s-2` } },
    );
    context.deps.runs.add = async () => {
      throw new Error("ENOSPC");
    };

    await backfillDelegatedRuns(context.deps);

    expect(context.delegated.get("t-2")).toEqual(TARGET);
    expect(context.logs).toContainEqual({ threadId: "t-1", failed: "target", error: expect.stringContaining("ENOSPC") });
  });
});
