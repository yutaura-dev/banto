import type { WorkerMessage } from "./message";
import { parseTarget, type RepoTarget } from "./target";

export type WorkerSession = { sessionId: string; cwd: string };

export type RunPlan =
  | { kind: "start"; sessionId: string; target: RepoTarget; prompt: string }
  | { kind: "resume"; session: WorkerSession; prompt: string }
  | { kind: "ask-target"; reason: "missing" | "invalid" }
  | { kind: "refuse-org"; org: string }
  | { kind: "ignore"; reason: "unknown-thread" };

/** 手代を動かすときに渡す、どのセッションをどこで動かすか。 */
export type WorkerRun = { kind: "start" | "resume"; sessionId: string; cwd: string };

export type SessionLookup = { get(threadId: string): WorkerSession | undefined };

export type PlanDeps = {
  sessions: SessionLookup;
  newSessionId: () => string;
  /** 小文字にそろえた org 名 */
  allowedOrgs: ReadonlySet<string>;
};

export function planRun(message: WorkerMessage, { sessions, newSessionId, allowedOrgs }: PlanDeps): RunPlan {
  if (message.startsThread) {
    const parsed = parseTarget(message.text);
    if (parsed.kind !== "target") return { kind: "ask-target", reason: parsed.kind };
    // 手代は origin の既定のブランチにある .claude/ や .mcp.json を信じて読み込むため（ADR-0029）、
    // origin に他人が push できる org を誤って指定しても動かないよう、主人が選んだ org に限る
    if (!allowedOrgs.has(parsed.target.org.toLowerCase())) return { kind: "refuse-org", org: parsed.target.org };
    return { kind: "start", sessionId: newSessionId(), target: parsed.target, prompt: parsed.prompt };
  }
  const session = sessions.get(message.threadId);
  // 対応の無いスレッドで新しいセッションを始めない理由: banto を通さず始まったスレッドの途中から
  // 文脈の無いセッションが動き出すと、主人の意図と違う仕事を進めてしまうため。
  return session === undefined ? { kind: "ignore", reason: "unknown-thread" } : { kind: "resume", session, prompt: message.text };
}
