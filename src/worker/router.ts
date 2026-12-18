import { acceptsMessage } from "./accept";
import type { ApprovalRequest, RunHooks, WorkerOutcome } from "./agent";
import type { ApprovalBook, ApprovalOutcome } from "./approval";
import type { WorkerMessage } from "./message";
import { planRun, type RunnablePlan, type SessionLookup } from "./plan";
import type { WorkerEvent } from "./progress";
import type { WorkQueue } from "./work-queue";

export type SessionStore = SessionLookup & { set(threadId: string, sessionId: string): Promise<void> };

export type ReplyStream = { push(event: WorkerEvent): void; finish(): Promise<void> };

export type ApprovalCard = { settle(outcome: ApprovalOutcome): Promise<void> };

/** 会話の場への出口。Slack などの固有の API は adapter 側に置く。 */
export type Conversation = {
  openReply(threadId: string): ReplyStream;
  postApprovalRequest(threadId: string, request: ApprovalRequest): Promise<ApprovalCard>;
};

export type WorkerRouterDeps = {
  trustedAuthorIds: ReadonlySet<string>;
  sessions: SessionStore;
  newSessionId: () => string;
  runWorker: (plan: RunnablePlan, prompt: string, hooks: RunHooks) => Promise<WorkerOutcome>;
  conversation: Conversation;
  queue: WorkQueue;
  approvals: ApprovalBook;
  approvalTimeoutMs: number;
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
      const reply = new LazyReply(this.deps.conversation, message.threadId);
      const outcome = await this.deps
        .runWorker(plan, message.text, {
          onEvent: (event) => reply.push(event),
          askApproval: async (request, signal) => {
            // カードの前で返信を閉じる理由: 開いたままだと、判断のあとの報告がカードより上の古い返信に書き足され、見落とされるため
            await reply.finish();
            return this.askOwner(message.threadId, request, signal);
          },
        })
        .catch((error: unknown): WorkerOutcome => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
      if (!outcome.ok) reply.push({ kind: "text", text: `手代が失敗しました: ${outcome.error}` });
      await reply.finish();
    });
  }

  private async askOwner(threadId: string, request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalOutcome> {
    const card = await this.deps.conversation.postApprovalRequest(threadId, request);
    const outcome = await this.deps.approvals.wait(request.id, { timeoutMs: this.deps.approvalTimeoutMs, signal });
    // 判断をカードに残す理由: 押せるボタンが残ると二重の操作を招き、誰がどう判断したかの記録も残らないため。
    await card.settle(outcome);
    return outcome;
  }
}

/** 最初の途中経過が届いたときに返信を開き、閉じたあとに届いた分は新しい返信に流す。 */
class LazyReply {
  private current: ReplyStream | undefined;

  constructor(
    private readonly conversation: Conversation,
    private readonly threadId: string,
  ) {}

  push(event: WorkerEvent): void {
    this.current ??= this.conversation.openReply(this.threadId);
    this.current.push(event);
  }

  async finish(): Promise<void> {
    const closing = this.current;
    this.current = undefined;
    await closing?.finish();
  }
}
