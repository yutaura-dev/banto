import { acceptsMessage } from "./accept";
import type { ClaudeOutcome, RunnablePlan } from "./claude";
import type { WorkerMessage } from "./message";
import { planRun, type SessionLookup } from "./plan";
import type { WorkQueue } from "./work-queue";

export type SessionStore = SessionLookup & { set(threadId: string, sessionId: string): Promise<void> };

/** 会話の場への出口。Slack などの固有の API は adapter 側に置く。 */
export type Conversation = { reply(threadId: string, text: string): Promise<void> };

export type WorkerRouterDeps = {
  trustedAuthorIds: ReadonlySet<string>;
  sessions: SessionStore;
  newSessionId: () => string;
  runClaude: (plan: RunnablePlan, prompt: string) => Promise<ClaudeOutcome>;
  conversation: Conversation;
  queue: WorkQueue;
};

export class WorkerRouter {
  constructor(private readonly deps: WorkerRouterDeps) {}

  async handle(message: WorkerMessage): Promise<void> {
    if (!acceptsMessage(message, this.deps.trustedAuthorIds)) return;
    const plan = planRun(message, this.deps.sessions, this.deps.newSessionId);
    if (plan.kind === "ignore") return;
    // 手代を動かす前に対応を保存する理由: 実行中に届いた返信を、同じセッションの続きとして並べるため。
    // 失敗しても残すのは、どこで失敗したかを同じスレッドで続けて尋ねられるようにするため。
    if (plan.kind === "start") await this.deps.sessions.set(message.threadId, plan.sessionId);

    await this.deps.queue.run(message.threadId, async () => {
      const outcome = await this.deps.runClaude(plan, message.text).catch(
        (error: unknown): ClaudeOutcome => ({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
      await this.deps.conversation.reply(message.threadId, formatOutcome(outcome));
    });
  }
}

function formatOutcome(outcome: ClaudeOutcome): string {
  if (!outcome.ok) return `手代が失敗しました: ${outcome.error}`;
  if (outcome.deniedTools.length === 0) return outcome.text;
  return `${outcome.text}\n\n（承認が要るため実行されなかった操作: ${outcome.deniedTools.join(", ")}）`;
}
