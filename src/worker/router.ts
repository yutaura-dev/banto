import { acceptsMessage } from "./accept";
import type { PermissionDecision, RunHooks, WorkerOutcome } from "./agent";
import { ONE_CALL_ONLY, pendingDenial, RECORD_NOT_INSTRUCTION, type ApprovalSettlement, type Requester, type RequestResult } from "./approval-desk";
import type { WorkerMessage } from "./message";
import { planRun, type SessionLookup, type WorkerRun, type WorkerSession } from "./plan";
import type { WorkerEvent } from "./progress";
import { DELEGATED_QUESTION_DENIAL, OWNER_QUESTION_DENIAL, questionNote, questionOutcomeNote, type QuestionOutcome, type QuestionRequest } from "./question";
import type { RunJournal, RunOrigin, RunRecord } from "./run-journal";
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

/** 手代の出来事のうち、番頭に知らせるもの。途中経過は含めない（ADR-0007）。 */
export type WorkerObserver = {
  /** awaitingApproval は、主人の承認を待ったまま run を終えたか。決着すると続きから再開する（ADR-0027） */
  finished(threadId: string, outcome: WorkerOutcome, awaitingApproval: boolean): void;
  /** cardUrl は、主人が判断するカードへのリンク。作れなかったときは無い */
  awaitingApproval(threadId: string, toolName: string, cardUrl: string | undefined): void;
  /** banto が止まって途中で切れた run を、起動したあとに続きから再開した（ADR-0018） */
  resumed(threadId: string, origin: RunOrigin): void;
  /** banto が止まって途中で切れた run を、再開できずに終わりにした（ADR-0018） */
  interrupted(threadId: string, origin: RunOrigin): void;
};

/** 手代の相談の行き先。受け取らないスレッドの相談には undefined を返す。 */
export type QuestionDesk = {
  ask(threadId: string, request: QuestionRequest, options: { timeoutMs: number; signal: AbortSignal }): Promise<QuestionOutcome> | undefined;
};

export type DelegateResult = { ok: true; done: Promise<void> } | { ok: false; error: string };

/** 会話の場への出口。Slack などの固有の API は adapter 側に置く。 */
export type Conversation = {
  openReply(threadId: string): ReplyStream;
};

/** 主人の承認の受付（ApprovalDesk）のうち、手代が使う部分 */
export type WorkerApprovals = {
  request(requester: Requester, toolName: string, input: Record<string, unknown>, context?: string): Promise<RequestResult>;
  pendingCount(requester: Requester): number;
  grantCount(requester: Requester): number;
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
  approvals: WorkerApprovals;
  /**
   * worktree の状態を表す文字列（worktree-state.ts）。承認の中身に含め、カードを出したあとに作業場所が変われば許可を効かせない（ADR-0027）。
   * 渡さなければ入力だけで突き合わせる
   */
  worktreeState?: (cwd: string) => Promise<string>;
  /** 番頭への相談を待つ長さ。相談は今は待つ形のままなので、承認の期限とは分ける（ADR-0027） */
  questionTimeoutMs: number;
  observer?: WorkerObserver;
  questions?: QuestionDesk;
  /** 終わっていない run の記録。banto が止まったあとに、続きから再開するのに使う（ADR-0018） */
  runs?: RunJournal;
  /** run の記録に失敗したときの知らせ。手代は止めない */
  onRecordError?: (error: unknown) => void;
};

/** 起動したときに、前の banto が終わらせられなかった run をどうしたか。 */
export type RecoveredRun =
  | { threadId: string; kind: "resumed"; done: Promise<void> }
  | { threadId: string; kind: "interrupted"; reason: "no-session" | "resume-limit" };

/** run が最後まで動いたか、banto の再起動で相談を取り消されて切れたか。 */
type RunEnd = "finished" | "cut-by-restart";

// 1 回にする理由: 手代の出力そのものが banto を落とすなら、再開するたびにまた落ち、止まっては再開するのを繰り返すため。
// 1 回で足りない落ち方は、番頭や主人が中身を見てから頼み直す
const MAX_AUTO_RESUMES = 1;

const RESTARTING = "banto を再起動しています。少し待ってから、もう一度送ってください。";

const CONTINUE_AFTER_RESTART =
  "banto が落ちたか再起動したため、あなたの作業は途中で止まりました。同じセッションと作業ディレクトリで、続きから進めてください。\n" +
  "まず作業の状態を確かめてください: git status、今のブランチ、コミットと push が済んでいるか、PR があるか（gh pr view）。" +
  "どこまで済んでいるかを確かめてから、残りの仕事を進めてください。済んだことをやり直さないでください。\n" +
  "止まる前に相談の答えを待っていた操作は、まだ実行されていません。要るなら、もう一度試してください。" +
  "主人の承認のカードは再起動をまたいで残っており、許可されていれば同じ入力で呼び直すと通ります。";

const RESUMED_NOTE =
  "banto が再起動したため、この手代は途中で止まっていました。続きから再開します。止まる前に出ていた承認のカードは、そのまま押せます。";

const WORKER_APPROVAL_FOLLOW_UP =
  "決着すると、このスレッドの続きとして結果が届きます。許可されたら、同じ入力でもう一度呼んでください（許可は同じ入力の 1 回だけに効きます）。" +
  "ほかにやることが無くなったら、何の承認を待っているかを短く書いてターンを終えてください。待つために sleep したり、同じ呼び出しを繰り返したりしないでください";

/**
 * 承認の決着を、再開する手代に伝える文（ADR-0027）。許可そのものは ApprovalDesk が持つので、この文で何かが通るわけではない。
 * 入力の本文を書かない理由: 入力は手代が書いたもので、それを主人の言葉の中に写すと、手代の文が主人の指示に見えるため。
 * どの呼び出しかは、断ったときの返事にあった承認の ID で分かる
 */
export function approvalResultPrompt({ id, toolName, outcome }: Omit<ApprovalSettlement, "requester">): string {
  const target = `（承認の ID: ${id}、道具: ${toolName}）`;
  switch (outcome.kind) {
    case "allow":
      return (
        `${ONE_CALL_ONLY}${RECORD_NOT_INSTRUCTION}\n主人が承認のカードで、断られた呼び出しを許可しました${target}。` +
        "その呼び出しをまだ実行していなければ、断られたときと同じ道具を同じ入力でもう一度呼んで、続きを進めてください。すでに済ませていれば、繰り返さないでください。" +
        "作業場所の状態がカードを出したときと変わっていると、許可は効かず、新しいカードになります"
      );
    case "deny":
      return (
        `${RECORD_NOT_INSTRUCTION}\n主人が承認のカードで、断られた呼び出しを拒否しました${target}。この操作は行わず、別の手で同じことをしようとしないでください。` +
        "ほかに残っている作業があれば進め、最後に、何をしなかったかを報告してください"
      );
    case "expired":
      return (
        `${RECORD_NOT_INSTRUCTION}\n主人の答えが無いまま、断られた呼び出しの承認の期限が切れました${target}。この操作は行っていません。` +
        "まだ要るなら、もう一度呼ぶと新しいカードが出ます。要らなければ、ほかの作業を進めて報告してください"
      );
  }
}

function interruptedNote(reason: "no-session" | "resume-limit"): string {
  return reason === "resume-limit"
    ? "banto の再起動で、この手代はまた途中で止まりました。自動の再開は 1 回までなので、もう再開しません。続けるときは、このスレッドに返信してください。"
    : "banto の再起動で、この手代は作業場所を用意する前に止まりました。続けるセッションが無いので、再開しません。";
}

function recreatedNote(sessionId: string): string {
  return `しばらく動きが無かったので片付けていた作業場所を、ブランチ \`banto/${sessionId}\` から作り直して続けます。コミットしていなかったものや、依存のインストールなど git の外のものは残っていません。`;
}

export class WorkerRouter {
  private stopping = false;
  /** スレッドごとの、積まれてまだ始まっていない承認の決着のあとの再開の数 */
  private readonly queuedApprovalResumes = new Map<string, number>();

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
          return this.tracked(this.begin(message.threadId, "owner"), () => this.resume(message.threadId, plan.session, plan.prompt, reply, "owner"));
        case "start":
          return this.tracked(this.begin(message.threadId, "owner"), () =>
            this.start(message.threadId, plan.sessionId, plan.target, plan.prompt, reply, "owner"),
          );
      }
    });
  }

  /**
   * 主人の承認が決着したとき、そのスレッドのセッションを続きから再開して結果を伝える（ADR-0027）。
   * 届けたら true を返す。止め始めたあとは動かさずに false を返し、立ち上がり直したあとに承認の受付が届け直す
   */
  async continueAfterApproval(threadId: string, origin: RunOrigin, prompt: string): Promise<boolean> {
    const session = this.deps.sessions.get(threadId);
    // 届けたとみなす理由: 続けるセッションの無いスレッドには、届け直しても再開できないため
    if (session === undefined) return true;
    if (this.stopping) return false;
    this.queuedApprovalResumes.set(threadId, (this.queuedApprovalResumes.get(threadId) ?? 0) + 1);
    await this.deps.queue.run(threadId, () => {
      this.queuedApprovalResumes.set(threadId, (this.queuedApprovalResumes.get(threadId) ?? 1) - 1);
      if (this.queuedApprovalResumes.get(threadId) === 0) this.queuedApprovalResumes.delete(threadId);
      // キューの中で記録する理由: 前の run が動いているあいだに記録すると、前の run の終わりがこの記録を消してしまうため。
      // 再開の回数を引き継ぐ理由: 再起動で切れた run の記録を 0 に戻すと、落ち続ける run を何度も自動で再開してしまうため
      const previous = this.deps.runs?.list().find((record) => record.threadId === threadId);
      const record = this.begin(threadId, origin, previous?.resumes ?? 0);
      return this.tracked(record, () => this.resume(threadId, session, prompt, new LazyReply(this.deps.conversation, threadId), origin));
    });
    return true;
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
    // キューに積む前に記録する理由: 同時に動ける数が埋まって順番を待っている間に落ちても、番頭に知らせられるようにするため
    const record = this.begin(threadId, "delegate");
    const done = this.deps.queue.run(threadId, () =>
      this.tracked(record, () => this.start(threadId, sessionId, target, prompt, new LazyReply(this.deps.conversation, threadId), "delegate")),
    );
    return { ok: true, done };
  }

  /**
   * 前の banto が終わらせられなかった run を、同じスレッドのセッションで続きから再開する（ADR-0018）。
   * 再開できないものは、止まったことをスレッドと番頭に知らせて記録から消す。
   * 起動したときに、手代を新しく始める前に一度だけ呼ぶ。再開した run の終わりは待たない。
   */
  async recover(): Promise<RecoveredRun[]> {
    const recovered: RecoveredRun[] = [];
    for (const { threadId, origin, resumes } of this.deps.runs?.list() ?? []) {
      const session = this.deps.sessions.get(threadId);
      const reply = new LazyReply(this.deps.conversation, threadId);
      if (session === undefined || resumes >= MAX_AUTO_RESUMES) {
        const reason = session === undefined ? "no-session" : "resume-limit";
        this.record(this.deps.runs?.remove(threadId));
        this.deps.observer?.interrupted(threadId, origin);
        await this.note(reply, interruptedNote(reason));
        recovered.push({ threadId, kind: "interrupted", reason });
        continue;
      }
      const record = this.begin(threadId, origin, resumes + 1);
      this.deps.observer?.resumed(threadId, origin);
      await this.note(reply, RESUMED_NOTE);
      const done = this.deps.queue.run(threadId, () => this.tracked(record, () => this.resume(threadId, session, CONTINUE_AFTER_RESTART, reply, origin)));
      recovered.push({ threadId, kind: "resumed", done });
    }
    return recovered;
  }

  private begin(threadId: string, origin: RunOrigin, resumes = 0): RunRecord {
    const record = { threadId, origin, resumes };
    this.record(this.deps.runs?.add(record));
    return record;
  }

  /** run を動かし、最後まで動いたら記録から消す。再起動で切れた run は、立ち上がり直したあとに再開できるよう残す。 */
  private async tracked(record: RunRecord, run: () => Promise<RunEnd>): Promise<void> {
    let end: RunEnd = "finished";
    try {
      end = await run();
    } finally {
      // 投げたときも消す理由: 壊れて終わった run を、次にいつか再起動したときに思い出したように再開しないため
      if (end === "finished") this.record(this.deps.runs?.remove(record.threadId));
    }
  }

  private record(writing: Promise<void> | undefined): void {
    // 待たない理由: 記録は banto が止まったときのための控えで、書けなくても手代の仕事は進めるため
    writing?.catch(this.deps.onRecordError ?? ((error: unknown) => console.error("recording worker runs failed", { error })));
  }

  private async start(threadId: string, sessionId: string, target: RepoTarget, prompt: string, reply: LazyReply, origin: RunOrigin): Promise<RunEnd> {
    const workspace = await this.deps.workspaces.prepare(target, sessionId);
    if (!workspace.ok) {
      reply.push({ kind: "text", text: `手代を動かせませんでした: ${workspace.error}` });
      this.deps.observer?.finished(threadId, { ok: false, error: workspace.error }, false);
      await reply.finish();
      return "finished";
    }
    const session = { sessionId, cwd: workspace.cwd };
    // 手代を動かす前に対応を保存する理由: 失敗しても、どこで失敗したかを同じスレッドで続けて尋ねられるようにするため
    await this.deps.sessions.set(threadId, session);
    return this.runWorker(threadId, { kind: "start", ...session }, prompt, reply, origin);
  }

  private async resume(threadId: string, session: WorkerSession, prompt: string, reply: LazyReply, origin: RunOrigin): Promise<RunEnd> {
    const restored = await this.deps.workspaces.restore(session.cwd);
    if (!restored.ok) {
      reply.push({ kind: "text", text: `手代を動かせませんでした: ${restored.error}` });
      this.deps.observer?.finished(threadId, { ok: false, error: restored.error }, false);
      await reply.finish();
      return "finished";
    }
    // 作り直したことを伝える理由: 片付けで失われた git の外のもの（依存のインストールなど）を、主人と手代が前提にしないようにするため
    if (restored.recreated) await this.note(reply, recreatedNote(session.sessionId));
    return this.runWorker(threadId, { kind: "resume", ...session }, prompt, reply, origin);
  }

  private async runWorker(threadId: string, run: WorkerRun, prompt: string, reply: LazyReply, origin: RunOrigin): Promise<RunEnd> {
    // 再起動で取り消された相談があれば、その操作は行われないまま run が終わるので、終わったとは扱わない
    let cutByRestart = false;
    const requester: Requester = { kind: "worker", threadId, origin };
    const cwd = run.cwd;
    const outcome = await this.deps
      .runWorker(run, prompt, {
        onEvent: (event) => reply.push(event),
        requestApproval: async (toolName, input) => {
          // カードの前で返信を閉じる理由: 開いたままだと、カードのあとの途中経過がカードより上の古い返信に書き足され、見落とされるため
          await reply.finish();
          return this.requestApproval(requester, cwd, toolName, input);
        },
        unroutedQuestionDenial: origin === "delegate" ? DELEGATED_QUESTION_DENIAL : OWNER_QUESTION_DENIAL,
        askQuestion: async (request, signal) => {
          // スレッドではなく run の起点で決める理由: 番頭が頼んだスレッドでも、主人が直接返信して続けた run は主人が見ており、
          // 主人の意図で動いている run の相談を番頭が引き取ると、主人の判断を番頭が代わることになるため
          if (origin !== "delegate") return undefined;
          const outcome = this.deps.questions?.ask(threadId, request, { timeoutMs: this.deps.questionTimeoutMs, signal });
          if (outcome === undefined) return undefined;
          // 待つ前に返信を閉じる理由は承認と同じ: 答えのあとの報告が、相談より上の古い返信に書き足されて見落とされるため
          await reply.finish();
          // スレッドにも残す理由: 主人がスレッドを見て、番頭が何を答えたかを確かめ、割り込めるようにするため（ADR-0007）
          await this.note(reply, questionNote(request));
          const settled = await outcome;
          if (settled.kind === "cancelled") cutByRestart = true;
          await this.note(reply, questionOutcomeNote(settled));
          return settled;
        },
      })
      .catch((error: unknown): WorkerOutcome => ({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    if (!outcome.ok) reply.push({ kind: "text", text: `手代が失敗しました: ${outcome.error}` });
    await reply.finish();
    // 切れた run を番頭に「終わった」と知らせない理由: 立ち上がり直したあとに再開するので、番頭はその知らせを待てばよいため
    if (!cutByRestart) this.deps.observer?.finished(threadId, outcome, this.awaitingApproval(requester));
    // 終わったときだけ記録する理由: 動いている間と相談待ちの間は、キューが片付けを止めるため
    await this.deps.sessions.touch(threadId);
    return cutByRestart ? "cut-by-restart" : "finished";
  }

  private async note(reply: LazyReply, text: string): Promise<void> {
    reply.push({ kind: "text", text });
    await reply.finish();
  }

  /**
   * 承認を待っているとみなすか。カードが決着していないときのほか、決着のあとの再開が積まれているときと、許可がまだ使われていないときも含む。
   * 含める理由: どれも、このあとにこのスレッドが続きから動くので、番頭が「終わった」と主人に伝えないため
   */
  private awaitingApproval(requester: Requester & { kind: "worker" }): boolean {
    return (
      this.deps.approvals.pendingCount(requester) > 0 ||
      (this.queuedApprovalResumes.get(requester.threadId) ?? 0) > 0 ||
      this.deps.approvals.grantCount(requester) > 0
    );
  }

  /** 待たずに返す。許可が無ければカードを出して断り、決着は continueAfterApproval で届ける（ADR-0027） */
  private async requestApproval(requester: Requester & { kind: "worker" }, cwd: string, toolName: string, input: Record<string, unknown>): Promise<PermissionDecision> {
    const context = await this.deps.worktreeState?.(cwd);
    const result = await this.deps.approvals.request(requester, toolName, input, context);
    if (result.kind === "granted") return { behavior: "allow" };
    // カードを新しく出したときだけ知らせる理由: 番頭が主人に、スレッドではなく押すべきカードそのもののリンクを渡せるようにするため。
    // 同じ中身を求め済みのときは、もう知らせてある
    if (result.kind === "asked") this.deps.observer?.awaitingApproval(requester.threadId, toolName, result.url);
    return { behavior: "deny", message: pendingDenial(result, WORKER_APPROVAL_FOLLOW_UP) };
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
