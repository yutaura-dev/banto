import { describe, expect, it } from "bun:test";
import type { SessionEntry } from "../../src/worker/session-store";
import { WorkQueue } from "../../src/worker/work-queue";
import type { RemoveResult } from "../../src/worker/workspace";
import { summarizeSweep, WorktreeSweeper } from "../../src/worker/worktree-sweeper";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-19T00:00:00Z");

function entry(threadId: string, idleDays: number): SessionEntry {
  return { threadId, session: { sessionId: `session-${threadId}`, cwd: `/worktrees/o/r/session-${threadId}` }, lastActiveAt: NOW - idleDays * DAY };
}

function setup(entries: SessionEntry[], removeResult: (cwd: string) => RemoveResult = () => ({ kind: "removed", unpushedCommits: 0 })) {
  const removed: string[] = [];
  const pruned: string[][] = [];
  const queue = new WorkQueue(3);
  const sweeper = new WorktreeSweeper({
    sessions: { entries: () => entries },
    queue,
    workspaces: {
      remove: async (cwd) => {
        removed.push(cwd);
        return removeResult(cwd);
      },
      prune: async (cwds) => void pruned.push([...cwds]),
    },
    idleMs: 3 * DAY,
    now: () => NOW,
  });
  return { sweeper, removed, pruned, queue };
}

describe("WorktreeSweeper", () => {
  it("動きの無い期間が決めた長さを過ぎたスレッドの worktree だけを片付ける", async () => {
    const { sweeper, removed } = setup([entry("old", 4), entry("recent", 1), entry("edge", 3)]);

    const results = await sweeper.sweep();

    expect(removed).toEqual(["/worktrees/o/r/session-old", "/worktrees/o/r/session-edge"]);
    expect(results.map((result) => result.threadId)).toEqual(["old", "edge"]);
  });

  it("手代が動いているか待っているスレッドの worktree は、古くても片付けない", async () => {
    const { sweeper, removed, queue } = setup([entry("busy", 10)]);
    let release!: () => void;
    const running = queue.run("busy", () => new Promise<void>((resolve) => (release = resolve)));

    await sweeper.sweep();
    release();
    await running;

    expect(removed).toEqual([]);
  });

  it("順番を待つあいだに手代が動いたスレッドは、片付けない", async () => {
    const entries = [entry("thread-1", 10)];
    const { sweeper, removed, queue } = setup(entries);
    // 片付けを確かめたあと、片付けの順番が来る前に、手代が動いて時刻が進んだ状態を作る
    const originalRun = queue.run.bind(queue);
    queue.run = (key, task) => {
      entries[0] = { ...entries[0]!, lastActiveAt: NOW };
      return originalRun(key, task);
    };

    await sweeper.sweep();

    expect(removed).toEqual([]);
  });

  it("すでに無かった worktree は結果に含めない", async () => {
    const { sweeper } = setup([entry("gone", 10), entry("dirty", 10)], (cwd) =>
      cwd.endsWith("gone") ? { kind: "absent" } : { kind: "kept", reason: "uncommitted-changes" },
    );

    const results = await sweeper.sweep();

    expect(results).toEqual([{ threadId: "dirty", cwd: "/worktrees/o/r/session-dirty", result: { kind: "kept", reason: "uncommitted-changes" } }]);
  });

  it("最後に、対応表にあるすべての worktree の checkout で、消えた worktree の登録を片付ける", async () => {
    const { sweeper, pruned } = setup([entry("old", 10), entry("recent", 0)]);

    await sweeper.sweep();

    expect(pruned).toEqual([["/worktrees/o/r/session-old", "/worktrees/o/r/session-recent"]]);
  });

  it("stop のあとは、残りを片付けない", async () => {
    const { sweeper, removed } = setup([entry("a", 10), entry("b", 10)]);

    sweeper.stop();
    await sweeper.sweep();

    expect(removed).toEqual([]);
  });

  it("片付けの途中で次の片付けを頼まれても、重ねて走らせない", async () => {
    const { sweeper, removed } = setup([entry("a", 10)]);

    await Promise.all([sweeper.sweep(), sweeper.sweep()]);

    expect(removed).toEqual(["/worktrees/o/r/session-a"]);
  });
});

describe("summarizeSweep", () => {
  it("片付けた・残した・失敗した worktree の数を数える", () => {
    const summary = summarizeSweep([
      { threadId: "a", cwd: "/a", result: { kind: "removed", unpushedCommits: 0 } },
      { threadId: "b", cwd: "/b", result: { kind: "kept", reason: "uncommitted-changes" } },
      { threadId: "c", cwd: "/c", result: { kind: "kept", reason: "uncommitted-changes" } },
      { threadId: "d", cwd: "/d", result: { kind: "failed", error: "x" } },
    ]);

    expect(summary).toEqual({ removed: 1, kept: 2, failed: 1 });
  });
});
