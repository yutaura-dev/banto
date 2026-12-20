import type { WorkerMessage } from "./message";
import { parseTarget, type RepoTarget } from "./target";

export type WorkerSession = { sessionId: string; cwd: string };

export type RunPlan =
  | { kind: "start"; sessionId: string; target: RepoTarget; prompt: string }
  | { kind: "resume"; session: WorkerSession; prompt: string }
  | { kind: "ask-target"; reason: "missing" | "invalid" }
  | { kind: "refuse-org"; org: string }
  | { kind: "refuse-repo"; org: string; repo: string }
  | { kind: "refuse-unknown-repo" }
  | { kind: "ignore"; reason: "unknown-thread" };

/** 手代を動かすときに渡す、どのセッションをどこで動かすか。 */
export type WorkerRun = { kind: "start" | "resume"; sessionId: string; cwd: string };

export type SessionLookup = { get(threadId: string): WorkerSession | undefined };

export type PlanDeps = {
  sessions: SessionLookup;
  newSessionId: () => string;
  /** 小文字にそろえた org 名 */
  allowedOrgs: ReadonlySet<string>;
  /** 担当の定義の repos（主人が許した値）に入るか。無ければ org の許可リストだけで決める（ADR-0037 段 2） */
  allowsRepo?: (target: { org: string; repo: string }) => boolean;
  /** 再開するセッションの作業場所が、どのリポジトリのものか。repos を狭めたあとに、前に始めたスレッドを外れたリポジトリで動かさないため */
  sessionTarget?: (session: WorkerSession) => { org: string; repo: string } | undefined;
};

export function planRun(message: WorkerMessage, { sessions, newSessionId, allowedOrgs, allowsRepo, sessionTarget }: PlanDeps): RunPlan {
  if (message.startsThread) {
    const parsed = parseTarget(message.text);
    if (parsed.kind !== "target") return { kind: "ask-target", reason: parsed.kind };
    // 手代は worktree の .claude/ や .mcp.json を信頼の確認なしに読み込むため、
    // origin に他人が push できる org を誤って指定しても動かないよう、主人が選んだ org に限る
    if (!allowedOrgs.has(parsed.target.org.toLowerCase())) return { kind: "refuse-org", org: parsed.target.org };
    if (allowsRepo !== undefined && !allowsRepo(parsed.target)) return { kind: "refuse-repo", org: parsed.target.org, repo: parsed.target.repo };
    return { kind: "start", sessionId: newSessionId(), target: parsed.target, prompt: parsed.prompt };
  }
  const session = sessions.get(message.threadId);
  // 対応の無いスレッドで新しいセッションを始めない理由: banto を通さず始まったスレッドの途中から
  // 文脈の無いセッションが動き出すと、主人の意図と違う仕事を進めてしまうため。
  if (session === undefined) return { kind: "ignore", reason: "unknown-thread" };
  if (allowsRepo !== undefined) {
    const target = sessionTarget?.(session);
    // 分からなければ断る理由: repos を確かめずに動かすと、主人が repos から外したリポジトリでも動いてしまうため
    if (target === undefined) return { kind: "refuse-unknown-repo" };
    if (!allowsRepo(target)) return { kind: "refuse-repo", org: target.org, repo: target.repo };
  }
  return { kind: "resume", session, prompt: message.text };
}
