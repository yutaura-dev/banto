import type { SessionEntry } from "./session-store";
import type { RemoveResult } from "./workspace";

export type WorktreeSweeperDeps = {
  sessions: { entries(): SessionEntry[] };
  queue: { isBusy(key: string): boolean; run<T>(key: string, task: () => Promise<T>): Promise<T> };
  workspaces: { remove(cwd: string): Promise<RemoveResult>; prune(cwds: readonly string[]): Promise<void> };
  /** 手代が最後に動いてから、これだけ経ったスレッドの worktree を片付ける */
  idleMs: number;
  now: () => number;
};

export type SweepResult = { threadId: string; cwd: string; result: Exclude<RemoveResult, { kind: "absent" }> };

export type SweepSummary = { removed: number; kept: number; failed: number };

/** 1 回の片付けの数。kept が増え続けると片付けられない worktree が溜まっているので、ログで追えるようにする */
export function summarizeSweep(results: readonly SweepResult[]): SweepSummary {
  const summary: SweepSummary = { removed: 0, kept: 0, failed: 0 };
  for (const { result } of results) summary[result.kind] += 1;
  return summary;
}

/** 動きの無いスレッドの worktree を片付ける（ADR-0015）。対応表の対応は残し、返信が来たら router が作り直す。 */
export class WorktreeSweeper {
  private sweeping: Promise<SweepResult[]> | undefined;
  private stopped = false;

  constructor(private readonly deps: WorktreeSweeperDeps) {}

  sweep(): Promise<SweepResult[]> {
    // 重ねない理由: 前の片付けがキューで手代を待っているうちに次が始まると、同じ worktree を二重に片付けようとするため
    this.sweeping ??= this.sweepOnce().finally(() => (this.sweeping = undefined));
    return this.sweeping;
  }

  /** 新しく片付けを始めないようにする。再起動の前に呼ぶ。 */
  stop(): void {
    this.stopped = true;
  }

  private async sweepOnce(): Promise<SweepResult[]> {
    const results: SweepResult[] = [];
    for (const { threadId } of this.deps.sessions.entries()) {
      if (this.stopped) break;
      const candidate = this.find(threadId);
      if (candidate === undefined || !this.isIdle(candidate) || this.deps.queue.isBusy(threadId)) continue;
      // スレッドのキューの中で消す理由: 確かめたあとに返信が届いても、手代が消している途中の worktree で動き出さないようにするため。
      // 中でもう一度確かめる理由: 順番を待つあいだに手代が動いていたら、そのスレッドはまだ使われているため
      const result = await this.deps.queue.run(threadId, async () => {
        const current = this.find(threadId);
        if (this.stopped || current === undefined || !this.isIdle(current)) return undefined;
        return { cwd: current.session.cwd, result: await this.deps.workspaces.remove(current.session.cwd) };
      });
      if (result !== undefined && result.result.kind !== "absent") results.push({ threadId, cwd: result.cwd, result: result.result });
    }
    if (!this.stopped) await this.deps.workspaces.prune(this.deps.sessions.entries().map((entry) => entry.session.cwd));
    return results;
  }

  private find(threadId: string): SessionEntry | undefined {
    return this.deps.sessions.entries().find((entry) => entry.threadId === threadId);
  }

  private isIdle(entry: SessionEntry): boolean {
    return this.deps.now() - entry.lastActiveAt >= this.deps.idleMs;
  }
}
