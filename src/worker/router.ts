import { acceptsMessage } from "./accept";
import type { ApprovalRequest, RunHooks, WorkerOutcome } from "./agent";
import type { ApprovalBook, ApprovalOutcome } from "./approval";
import type { WorkerMessage } from "./message";
import { planRun, type SessionLookup, type WorkerRun, type WorkerSession } from "./plan";
import type { WorkerEvent } from "./progress";
import { questionNote, questionOutcomeNote, type QuestionOutcome, type QuestionRequest } from "./question";
import type { RepoTarget } from "./target";
import type { WorkQueue } from "./work-queue";
import type { RestoreResult, WorkspaceResult } from "./workspace";

export type SessionStore = SessionLookup & {
  set(threadId: string, session: WorkerSession): Promise<void>;
  /** 手代が動いたことを記録する。worktree の片付けは、この時刻から動きの無い期間を測る（ADR-0015） */
  touch(threadId: string): Promise<void>;
};

export type Workspaces = {
  prepare(target: RepoTarget, id: string): Promise<WorkspaceResult>;
  restore(cwd: string): Promise<RestoreResult>;
};

const TARGET_USAGE =
  "どのリポジトリで動くかを、最初の行の先頭に `[<org>/<repo>]` の形で書いてください（例: `[<org>/<repo>] README を直して`）。" +
  "base のブランチを変えたいときは `[<org>/<repo>@<branch>]` と書けます。";

export type ReplyStream = { push(event: WorkerEvent): void; finish(): Promise<void> };

export type ApprovalCard = { settle(outcome: ApprovalOutcome): Promise<void> };

/** 手代の出来事のうち、番頭に知らせるもの。途中経過は含めない（ADR-0007）。 */
export type WorkerObserver = {
  finished(threadId: string, outcome: WorkerOutcome): void;
  awaitingApproval(threadId: string, request: ApprovalRequest): void;
};

/** 手代の相談の行き先。受け取らないスレッドの相談には undefined を返す。 */
export type QuestionDesk = {
  ask(threadId: string, request: QuestionRequest, options: { timeoutMs: number; signal: AbortSignal }): Promise<QuestionOutcome> | undefined;
};

export type DelegateResult = { ok: true; done: Promise<void> } | { ok: false; error: string };

/** 会話の場への出口。Slack などの固有の API は adapter 側に置く。 */
export type Conversation = {
  openReply(threadId: string): ReplyStream;
  postApprovalRequest(threadId: string, request: ApprovalRequest): Promise<ApprovalCard>;
};

export type WorkerRouterDeps = {
  trustedAuthorIds: ReadonlySet<string>;
  allowedOrgs: ReadonlySet<string>;
  sessions: SessionStore;
  newSessionId: () => string;
  workspaces: Workspaces;
  runWorker: (run: WorkerRun, prompt: string, hooks: RunHooks) => Promise<WorkerOutcome>;
  conversation: Conversation;
  queue: WorkQueue;
  approvals: ApprovalBook;
  approvalTimeoutMs: number;
  observer?: WorkerObserver;
  questions?: QuestionDesk;
};

/** run を始めたのが番頭の依頼か、主人の投稿か。 */
type RunOrigin = "delegate" | "owner";

const RESTARTING = "banto を再起動しています。少し待ってから、もう一度送ってください。";

function recreatedNote(sessionId: string): string {
  return `しばらく動きが無かったので片付けていた作業場所を、ブランチ \`banto/${sessionId}\` から作り直して続けます。コミットしていなかったものや、依存のインストールなど git の外のものは残っていません。`;
}

export class WorkerRouter {
  private stopping = false;

  constructor(private readonly deps: WorkerRouterDeps) {}

  async handle(message: WorkerMessage): Promise<void> {
    if (!acceptsMessage(message, this.deps.trustedAuthorIds)) return;
    if (this.stopping) {
      const reply = new LazyReply(this.deps.conversation, message.threadId);
      reply.push({ kind: "text", text: RESTARTING });
      return reply.finish();
    }
    // 始めるか続けるかをキューの中で決める理由: worktree を用意している間に届いた返信も、
    // 対応を保存したあとに同じスレッドの続きとして扱えるようにするため
    await this.deps.queue.run(message.threadId, async () => {
      const plan = planRun(message, this.deps);
      const reply = new LazyReply(this.deps.conversation, message.threadId);
      switch (plan.kind) {
        case "ignore":
          return;
        case "ask-target":
          reply.push({ kind: "text", text: TARGET_USAGE });
          return reply.finish();
        case "refuse-org":
          reply.push({ kind: "text", text: refuseOrgMessage(plan.org) });
          return reply.finish();
        case "resume":
          return this.resume(message.threadId, plan.session, plan.prompt, reply);
        case "start":
          return this.start(message.threadId, plan.sessionId, plan.target, plan.prompt, reply, "owner");
      }
    });
  }

  /** 新しい仕事を断り始め、動いている手代がすべて終わったら解決する。 */
  shutdown(): Promise<void> {
    this.stopping = true;
    return this.deps.queue.idle();
  }

  /** 番頭の依頼で、記録の投稿をしたスレッドに手代を始める。会話の場の投稿を経由しない（ADR-0007）。 */
  delegate(threadId: string, target: RepoTarget, prompt: string): DelegateResult {
    if (this.stopping) return { ok: false, error: RESTARTING };
    // 依頼でも許可リストを確かめる理由: 番頭は会話の場の文を読んで動くので、番頭を通して他人が push できる org で手代を動かされないようにするため
    if (!this.deps.allowedOrgs.has(target.org.toLowerCase())) return { ok: false, error: refuseOrgMessage(target.org) };
    const sessionId = this.deps.newSessionId();
    const done = this.deps.queue.run(threadId, () =>
      this.start(threadId, sessionId, target, prompt, new LazyReply(this.deps.conversation, threadId), "delegate"),
    );
    return { ok: true, done };
  }

  private async start(threadId: string, sessionId: string, target: RepoTarget, prompt: string, reply: LazyReply, origin: RunOrigin): Promise<void> {
    const workspace = await this.deps.workspaces.prepare(target, sessionId);
    if (!workspace.ok) {
      reply.push({ kind: "text", text: `手代を動かせませんでした: ${workspace.error}` });
      this.deps.observer?.finished(threadId, { ok: false, error: workspace.error });
      return reply.finish();
    }
    const session = { sessionId, cwd: workspace.cwd };
    // 手代を動かす前に対応を保存する理由: 失敗しても、どこで失敗したかを同じスレッドで続けて尋ねられるようにするため
    await this.deps.sessions.set(threadId, session);
    return this.runWorker(threadId, { kind: "start", ...session }, prompt, reply, origin);
  }

  private async resume(threadId: string, session: WorkerSession, prompt: string, reply: LazyReply): Promise<void> {
    const restored = await this.deps.workspaces.restore(session.cwd);
    if (!restored.ok) {
      reply.push({ kind: "text", text: `手代を動かせませんでした: ${restored.error}` });
      this.deps.observer?.finished(threadId, { ok: false, error: restored.error });
      return reply.finish();
    }
    // 作り直したことを伝える理由: 片付けで失われた git の外のもの（依存のインストールなど）を、主人と手代が前提にしないようにするため
    if (restored.recreated) await this.note(reply, recreatedNote(session.sessionId));
    return this.runWorker(threadId, { kind: "resume", ...session }, prompt, reply, "owner");
  }

  private async runWorker(threadId: string, run: WorkerRun, prompt: string, reply: LazyReply, origin: RunOrigin): Promise<void> {
    const outcome = await this.deps
      .runWorker(run, prompt, {
        onEvent: (event) => reply.push(event),
        askApproval: async (request, signal) => {
          // カードの前で返信を閉じる理由: 開いたままだと、判断のあとの報告がカードより上の古い返信に書き足され、見落とされるため
          await reply.finish();
          this.deps.observer?.awaitingApproval(threadId, request);
          return this.askOwner(threadId, request, signal);
        },
        askQuestion: async (request, signal) => {
          // スレッドではなく run の起点で決める理由: 番頭が頼んだスレッドでも、主人が直接返信して続けた run は主人が見ており、
          // 主人の意図で動いている run の相談を番頭が引き取ると、主人の判断を番頭が代わることになるため
          if (origin !== "delegate") return undefined;
          const outcome = this.deps.questions?.ask(threadId, request, { timeoutMs: this.deps.approvalTimeoutMs, signal });
          if (outcome === undefined) return undefined;
          // 待つ前に返信を閉じる理由は承認と同じ: 答えのあとの報告が、相談より上の古い返信に書き足されて見落とされるため
          await reply.finish();
          // スレッドにも残す理由: 主人がスレッドを見て、番頭が何を答えたかを確かめ、割り込めるようにするため（ADR-0007）
          await this.note(reply, questionNote(request));
          const settled = await outcome;
          await this.note(reply, questionOutcomeNote(settled));
          return settled;
        },
      })
      .catch((error: unknown): WorkerOutcome => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    if (!outcome.ok) reply.push({ kind: "text", text: `手代が失敗しました: ${outcome.error}` });
    await reply.finish();
    this.deps.observer?.finished(threadId, outcome);
    // 終わったときだけ記録する理由: 動いている間と承認・相談待ちの間は、キューが片付けを止めるため
    await this.deps.sessions.touch(threadId);
  }

  private async note(reply: LazyReply, text: string): Promise<void> {
    reply.push({ kind: "text", text });
    await reply.finish();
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

function refuseOrgMessage(org: string): string {
  return `\`${org}\` は手代に任せる org の許可リスト（BANTO_WORKER_ALLOWED_ORGS）にありません。`;
}
