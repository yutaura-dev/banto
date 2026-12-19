import { isAbsolute, relative, resolve, sep } from "node:path";
import type { WorkerSession } from "./plan";
import type { RunRecord, RunTarget } from "./run-journal";

export type BackfillDeps = {
  runs: { list(): readonly RunRecord[]; add(record: RunRecord): Promise<void> };
  sessions: {
    get(threadId: string): WorkerSession | undefined;
    /** 印・続けた回数・前の版で主人が引き取った印のどれも無い行にだけ、番頭が始めた印を付ける。付けたら true */
    markDelegated(threadId: string, target: RunTarget): Promise<boolean>;
  };
  allowedOrgs: ReadonlySet<string>;
  worktreesRoot: string;
  /** 補ったスレッドと、補ったもの（target・delegated）。依頼の本文は渡さない */
  log?: (fields: Record<string, unknown>) => void;
};

/**
 * この版より前に始まった、番頭の依頼の run の記録を補う（ADR-0028）。
 * 前の版の記録には依頼のリポジトリ（target）が無いことがあり、対応表には番頭が始めた印（delegated）が無い。
 * そのままだと、再開した run のレビューの段が no-target で終わり、continue も断られる。
 *
 * 起動時に、手代の受け付けを始める前に、保存を待って全件を補う。
 * continue の確かめの経路に入れない理由: 確かめから積むまでのあいだに await を挟むと、同じスレッドへの continue が 2 つ通りうるため
 */
export async function backfillDelegatedRuns({ runs, sessions, allowedOrgs, worktreesRoot, log = defaultLog }: BackfillDeps): Promise<void> {
  for (const record of runs.list()) {
    if (record.origin !== "delegate") continue;
    const filled: string[] = [];
    let step = "target";
    // 1 件ごとに受ける理由: 1 件の保存の失敗で、ほかのスレッドを補えないまま起動を進めないため
    try {
      let target = record.target;
      if (target === undefined) {
        const session = sessions.get(record.threadId);
        target = session === undefined ? undefined : targetFromWorktree(worktreesRoot, session.cwd, allowedOrgs);
        if (target === undefined) continue;
        await runs.add({ ...record, target });
        filled.push("target");
      }
      step = "delegated";
      if (await sessions.markDelegated(record.threadId, target)) filled.push("delegated");
    } catch (error) {
      log({ threadId: record.threadId, failed: step, error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (filled.length > 0) log({ threadId: record.threadId, filled });
  }
}

/**
 * 手代の worktree の場所（<worktreesRoot>/<org>/<repo>/<id>）から依頼のリポジトリを引く。形が違うか、org が許可リストに無ければ undefined。
 * 許可リストと照らす理由: パスは対応表の中身なので、それだけで許可していない org の run として扱わせないため
 */
export function targetFromWorktree(worktreesRoot: string, cwd: string, allowedOrgs: ReadonlySet<string>): RunTarget | undefined {
  const path = relative(resolve(worktreesRoot), resolve(cwd));
  const parts = path.split(sep);
  if (isAbsolute(path) || parts.length !== 3 || parts.some((part) => part === "" || part === "." || part === "..")) return undefined;
  const [org, repo] = parts as [string, string, string];
  return allowedOrgs.has(org.toLowerCase()) ? { org, repo } : undefined;
}

function defaultLog(fields: Record<string, unknown>): void {
  console.log("worker runs backfilled", fields);
}
