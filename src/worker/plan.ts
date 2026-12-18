import type { WorkerMessage } from "./message";

export type RunPlan =
  | { kind: "start"; sessionId: string }
  | { kind: "resume"; sessionId: string }
  | { kind: "ignore"; reason: "unknown-thread" };

export type RunnablePlan = Exclude<RunPlan, { kind: "ignore" }>;

export type SessionLookup = { get(threadId: string): string | undefined };

export function planRun(message: WorkerMessage, sessions: SessionLookup, newSessionId: () => string): RunPlan {
  if (message.startsThread) {
    return { kind: "start", sessionId: newSessionId() };
  }
  const sessionId = sessions.get(message.threadId);
  // 対応の無いスレッドで新しいセッションを始めない理由: banto を通さず始まったスレッドの途中から
  // 文脈の無いセッションが動き出すと、主人の意図と違う仕事を進めてしまうため。
  return sessionId === undefined ? { kind: "ignore", reason: "unknown-thread" } : { kind: "resume", sessionId };
}
