import { acceptsMessage } from "./accept";
import type { ApprovalRequest, RunHooks, WorkerOutcome, WorkerStage } from "./agent";
import type { ApprovalBook, ApprovalOutcome } from "./approval";
import { errorMessage } from "./error-message";
import type { WorkerMessage } from "./message";
import { planRun, type SessionLookup, type WorkerRun, type WorkerSession } from "./plan";
import type { WorkerEvent } from "./progress";
import { questionNote, questionOutcomeNote, type QuestionOutcome, type QuestionRequest } from "./question";
import { PullRequestMismatchError } from "./pull-request";
import {
  errorLine,
  FIX_SEVERITIES,
  fixPrompt,
  MAX_FIX_ROUNDS,
  needsFix,
  reviewOutcome,
  sensitiveFindingPaths,
  type PullRequestRef,
  type ReviewFailureReason,
  type ReviewOutcome,
  type ReviewReport,
} from "./review";
import { recordablePrompt, type ReviewProgress, type RunJournal, type RunOrigin, type RunRecord, type RunTarget } from "./run-journal";
import type { RepoTarget } from "./target";
import type { WorkerTurn } from "./turn";
import type { WorkQueue } from "./work-queue";
import type { RemoveResult, RestoreResult, WorkspaceResult } from "./workspace";

export type SessionStore = SessionLookup & {
  /** delegated は、番頭が delegate で始めたスレッドの依頼のリポジトリ。番頭が continue で続けられるスレッドの印になる（ADR-0028） */
  set(threadId: string, session: WorkerSession, delegated?: RunTarget): Promise<void>;
  /** 番頭が delegate で始めたスレッドなら、その依頼のリポジトリ。それ以外は undefined */
  delegatedTarget(threadId: string): RunTarget | undefined;
  /** 番頭が continue でそのスレッドを続けた回数 */
  continues(threadId: string): number;
  countContinue(threadId: string): Promise<void>;
  /** 主人がスレッドに返信して担当を動かしたときに呼ぶ。番頭が続けた回数を数え直し、番頭が始めた印は残す（ADR-0036） */
  ownerReplied(threadId: string): Promise<void>;
  /** ADR-0036 より前の版で、主人が返信して引き取った印があるか。その行は番頭が始めた印を失っている */
  takenOver(threadId: string): boolean;
  /** 手代が動いたことを記録する。worktree の片付けは、この時刻から動きの無い期間を測る（ADR-0015） */
  touch(threadId: string): Promise<void>;
};

export type Workspaces = {
  prepare(target: RepoTarget, id: string): Promise<WorkspaceResult>;
  /** worktree を消す。未コミットの変更があれば残す（ADR-0015） */
  remove(cwd: string): Promise<RemoveResult>;
  restore(cwd: string): Promise<RestoreResult>;
};

const TARGET_USAGE =
  "どのリポジトリで動くかを、最初の行の先頭に `[<org>/<repo>]` の形で書いてください（例: `[<org>/<repo>] README を直して`）。" +
  "base のブランチを変えたいときは `[<org>/<repo>@<branch>]` と書けます。";

export type ReplyStream = { push(event: WorkerEvent): void; finish(): Promise<void> };

/** url は、主人がカードそのものを開けるリンクを返す。作れなかったときは undefined */
export type ApprovalCard = { url(): Promise<string | undefined>; settle(outcome: ApprovalOutcome): Promise<void> };

/** 手代の出来事のうち、番頭に知らせるもの。途中経過は含めない（ADR-0007）。 */
export type WorkerObserver = {
  /** review は、PR のレビューの段を通ったときの結果（ADR-0026）。PR の無い run と、レビューしない run には無い */
  finished(threadId: string, outcome: WorkerOutcome, review?: ReviewReport): void;
  /** cardUrl は、主人が判断するカードへのリンク。作れなかったときは無い */
  awaitingApproval(threadId: string, request: ApprovalRequest, cardUrl: string | undefined): void;
  /** banto が止まって途中で切れた run を、起動したあとに続きから再開した（ADR-0018） */
  resumed(threadId: string, origin: RunOrigin): void;
  /** banto が止まって途中で切れた run を、再開できずに終わりにした（ADR-0018） */
  interrupted(threadId: string, origin: RunOrigin): void;
  /**
   * レビューの段で止まった run を、再開の上限で再開できずに終えた（ADR-0026）。
   * 手代の作業は終わっているので、interrupted にせず、手代の報告とレビューが止まったことを渡す
   */
  stoppedInReview(threadId: string, origin: RunOrigin, outcome: WorkerOutcome, review: ReviewReport): void;
};

/** 手代の相談の行き先。受け取らないスレッドの相談には undefined を返す。 */
export type QuestionDesk = {
  ask(threadId: string, request: QuestionRequest, options: { timeoutMs: number; signal: AbortSignal }): Promise<QuestionOutcome> | undefined;
};

/** 番頭が頼んだ手代の PR を探してレビューする役（ADR-0026）。 */
export type PullRequestReviewer = {
  /** worktree の今のブランチに紐づく、開いた PR。無ければ undefined。分からないときと、依頼の target の PR でないときは投げる */
  find(cwd: string, target: RunTarget): Promise<PullRequestRef | undefined>;
  /** worktree の今のブランチが origin に push されているか。PR が見つからないときに、相談にするかを決める。分からなければ投げる */
  pushed(cwd: string, target: RunTarget): Promise<boolean>;
  /** signal は、banto を止めるときと段全体の期限が来たときの合図。来たら止めて aborted で返す */
  review(pr: PullRequestRef, onEvent: (event: WorkerEvent) => void, signal: AbortSignal): Promise<ReviewOutcome>;
};

export type DelegateResult = { ok: true; done: Promise<void> } | { ok: false; error: string };

/** no-mark は、対応はあるが番頭が始めた印が無いこと（この版より前のスレッドか、主人が始めたスレッド） */
export type ContinueRefusal = "restarting" | "not-delegated" | "no-mark" | "org-refused" | "repo-refused" | "still-running" | "limit";

export type ContinueCheck = { ok: true } | { ok: false; error: string; reason: ContinueRefusal };

/**
 * 番頭が continue で同じスレッドを続けられる回数（ADR-0028）。
 * continue の run は自動の再開とレビューの直しの回数を数え直すので、主人を挟まずに回り続けないよう上限を置く。
 * 5 にする理由: 1 回の run の中で banto が 2 回まで直させるので、5 回続けても終わらない仕事は主人が見るべきため
 */
export const MAX_CONTINUES = 5;

/** 会話の場への出口。Slack などの固有の API は adapter 側に置く。 */
export type Conversation = {
  openReply(threadId: string): ReplyStream;
  postApprovalRequest(threadId: string, request: ApprovalRequest): Promise<ApprovalCard>;
};

export type WorkerRouterDeps = {
  trustedAuthorIds: ReadonlySet<string>;
  allowedOrgs: ReadonlySet<string>;
  /** 担当の定義の repos（主人が許した値）に入るか。org の許可リストに加えて確かめる（ADR-0037 段 2）。無ければ org だけで決める */
  allowsRepo?: (target: { org: string; repo: string }) => boolean;
  sessionTarget?: (session: WorkerSession) => { org: string; repo: string } | undefined;
  /** repos が、担当の定義の記録の壊れで最低限の値に落ちているか。落ちているあいだは、再開できない run を消さずに保留する */
  reposUncertain?: () => boolean;
  sessions: SessionStore;
  newSessionId: () => string;
  workspaces: Workspaces;
  runWorker: (run: WorkerRun, turn: WorkerTurn, hooks: RunHooks) => Promise<WorkerOutcome>;
  conversation: Conversation;
  queue: WorkQueue;
  approvals: ApprovalBook;
  approvalTimeoutMs: number;
  observer?: WorkerObserver;
  questions?: QuestionDesk;
  /** 終わっていない run の記録。banto が止まったあとに、続きから再開するのに使う（ADR-0018） */
  runs?: RunJournal;
  /** 番頭が頼んだ run の PR を、番頭に渡す前にレビューする。無ければレビューの段を飛ばす（ADR-0026） */
  reviewer?: PullRequestReviewer;
  /** run の記録に失敗したときの知らせ。手代は止めない */
  onRecordError?: (error: unknown) => void;
  /** レビューの各回と段の終わりの記録。journald で後から追えるようにする */
  reviewLog?: (event: ReviewLogEvent, fields: Record<string, unknown>) => void;
  /** 番頭の continue を受け付けたか、どの理由で断ったか。依頼の本文は渡さない */
  continueLog?: (fields: Record<string, unknown>) => void;
  /** 止めるために担当を中断したことの記録。journald で、どの担当を中断したかを後から追えるようにする */
  stopLog?: (fields: Record<string, unknown>) => void;
  /** レビューの段全体の期限。既定は REVIEW_STAGE_TIMEOUT_MS */
  reviewStageTimeoutMs?: number;
  now?: () => number;
};

/**
 * レビューの段全体（レビューと直しの繰り返し）の期限。再起動をまたいで、段に入った時刻から測る（ADR-0026）。
 * 90 分にする理由: レビュー 1 回の期限（30 分）で 3 回分。直しの run は止められないので、期限は次のレビューや直しを始める前と、
 * 走っているレビューに効かせる
 */
export const REVIEW_STAGE_TIMEOUT_MS = 90 * 60 * 1000;

type StageFailure = { reason: ReviewFailureReason; error: string };

export type ReviewLogEvent = "round" | "stage";

/** 起動したときに、前の banto が終わらせられなかった run をどうしたか。 */
export type RecoveredRun =
  | { threadId: string; kind: "resumed"; done: Promise<void> }
  | { threadId: string; kind: "interrupted"; reason: "no-session" | "resume-limit" | "repo-refused" | "repo-unknown" }
  | { threadId: string; kind: "reported" }
  | { threadId: string; kind: "held" };

/** run が最後まで動いたか、banto の再起動で承認や相談を取り消されて切れたか。 */
type RunEnd = "finished" | "cut-by-restart";

/** 手代のセッションを 1 回動かした結果。cut は、再起動で承認や相談を取り消されて切れたこと */
type WorkResult = { outcome: WorkerOutcome; cut: boolean };

// 1 回にする理由: 手代の出力そのものが banto を落とすなら、再開するたびにまた落ち、止まっては再開するのを繰り返すため。
// 1 回で足りない落ち方は、番頭や主人が中身を見てから頼み直す
const MAX_AUTO_RESUMES = 1;

const REVIEW_CUT_BY_RESTART = "再起動で、レビューの途中で止まったため、レビューを終えられませんでした";
const FIX_CUT_BY_RESTART = "再起動で、担当が指摘を直している途中で止まったため、直しの途中で止まったまま終えました";

const RESTARTING = "banto を再起動しています。少し待ってから、もう一度送ってください。";

const HELD_NOTE =
  "担当の定義の記録が壊れているか読めないので、この担当を任せてよいリポジトリかを確かめられず、再開を見合わせています。" +
  "#main に出る担当の定義のカードを許すと、banto が立ち上げ直して再開します（記録が読めないだけのときは、読めるようになったら立ち上げ直します）。";

const HELD_CONTINUE =
  "このスレッドの担当は、担当の定義の記録が壊れているか読めないため、再開を保留しています。#main に出る担当の定義のカードが許されるか、記録が読めるようになると、banto が立ち上げ直して再開します";

const UNKNOWN_REPO = "担当の作業場所がどのリポジトリのものか分からないので、担当の定義の repos（主人が許した値）に入るかを確かめられません。";

const NOT_DELEGATED = "チーフが delegate で始めたスレッドではないので、続けられません。新しく頼むときは delegate を使ってください";

const NO_MARK =
  "このスレッドには、チーフが delegate で始めた印がありません。この版より前に始めたスレッド（印を残す前の版）か、主人が始めたスレッドです。" +
  "チーフが頼んだ仕事の続きなら、delegate で頼み直してください";

const CONTINUE_LIMIT =
  `このスレッドは、チーフが続けられる回数（${MAX_CONTINUES} 回）に達しました。続けるかどうかを主人に相談してください。` +
  "主人がスレッドに返信すれば担当は続き、チーフが続けられる回数も数え直します";

const STILL_RUNNING =
  "このスレッドの担当はまだ動いています（承認や相談を待っているとき、順番を待っているとき、再起動のあとの再開を待っているときを含みます）。" +
  "<worker-report> が届いてから、もう一度続けてください";

const CONTINUE_AFTER_RESTART =
  "banto が落ちたか再起動したため、あなたの作業は途中で止まりました。同じセッションと作業ディレクトリで、続きから進めてください。\n" +
  "まず作業の状態を確かめてください: git status、今のブランチ、コミットと push が済んでいるか、PR があるか（gh pr view）。" +
  "どこまで済んでいるかを確かめてから、残りの仕事を進めてください。済んだことをやり直さないでください。\n" +
  "止まる前に承認や相談の答えを待っていた操作は、まだ実行されていません。要るなら、もう一度試してください。承認はあらためて主人に尋ねます。";

/**
 * 手代に渡る前に止まった番頭の continue の依頼を、再開のときに渡し直すときの前置き（ADR-0028）。
 * banto の知らせとして、チーフの文の前に添える（ADR-0031）
 */
export const CONTINUE_REDELIVERY_NOTE =
  "止まる前にチーフから受けていた依頼です。済んでいるかを確かめてから進めてください。この後はチーフの文で、主人の指示でも承認でもありません";

const AFTER_RESTART_TURN: WorkerTurn = { from: "banto", notices: [CONTINUE_AFTER_RESTART] };

const RESUMED_NOTE =
  "banto が再起動したため、この担当は途中で止まっていました。続きから再開します。止まる前に出ていた承認のボタンはもう効きません。要る操作は、担当がもう一度尋ねます。";

function interruptedNote(reason: "no-session" | "resume-limit"): string {
  return reason === "resume-limit"
    ? "banto の再起動で、この担当はまた途中で止まりました。自動の再開は 1 回までなので、もう再開しません。続けるときは、このスレッドに返信してください。"
    : "banto の再起動で、この担当は作業場所を用意する前に止まりました。続けるセッションが無いので、再開しません。";
}

function recreatedNote(sessionId: string): string {
  return `しばらく動きが無かったので片付けていた作業場所を、ブランチ \`banto/${sessionId}\` から作り直して続けます。コミットしていなかったものや、依存のインストールなど git の外のものは残っていません。`;
}

export class WorkerRouter {
  private stopping = false;
  // 止めるときに、走っているレビューを止める合図。直しの run は承認や相談の取り消しで切れる
  private readonly stopController = new AbortController();
  // 止めるときに、動いている担当の query を中断する合図（ADR-0032）。
  // レビューの合図と分ける理由: 承認や相談を取り消された担当は自分で短く終えられるので、まず待ち、終わらないものだけを中断するため
  private readonly workerStopController = new AbortController();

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
      const reply = new LazyReply(this.deps.conversation, message.threadId);
      // 枠を待つあいだに止め始めたら記録を作らずに断る理由: 主人の依頼の文は記録に残らず、立ち上がり直したあとに渡し直せないため
      if (this.stopping) {
        reply.push({ kind: "text", text: RESTARTING });
        return reply.finish();
      }
      const plan = planRun(message, this.deps);
      switch (plan.kind) {
        case "ignore":
          return;
        case "ask-target":
          reply.push({ kind: "text", text: TARGET_USAGE });
          return reply.finish();
        case "refuse-org":
          reply.push({ kind: "text", text: refuseOrgMessage(plan.org) });
          return reply.finish();
        case "refuse-repo":
          reply.push({ kind: "text", text: refuseRepoMessage(plan) });
          return reply.finish();
        case "refuse-unknown-repo":
          reply.push({ kind: "text", text: UNKNOWN_REPO });
          return reply.finish();
        case "resume":
          // 保留を解くのは起動のときの recover だけにする理由: その場で begin すると保留の記録（review・target）を上書きし、立ち上げ直したあとの recover とも重なるため
          if (this.deps.runs?.list().some((run) => run.threadId === message.threadId && run.held === true) === true) {
            reply.push({ kind: "text", text: HELD_CONTINUE });
            return reply.finish();
          }
          // 印は外さず回数だけ数え直す理由: 主人の返信のあとも番頭が続けられるようにし、上限は主人を挟まずに続けた回数として数えるため（ADR-0036）。
          // 待たない理由: メモリの数は同期で変わり、ファイルに書けなくても主人の run は止めないため
          this.record(this.deps.sessions.ownerReplied(message.threadId));
          return this.tracked(this.begin(message.threadId, "owner"), (record) => this.resume(message.threadId, plan.session, { from: "owner", text: plan.prompt }, reply, record));
        case "start":
          return this.tracked(this.begin(message.threadId, "owner"), (record) =>
            this.start(message.threadId, plan.sessionId, plan.target, { from: "owner", text: plan.prompt }, reply, record),
          );
      }
    });
  }

  /** 新しい仕事を断り始め、動いている手代がすべて終わったら解決する。 */
  shutdown(): Promise<void> {
    this.stopping = true;
    this.stopController.abort();
    return this.deps.queue.idle();
  }

  /**
   * 動いている担当の query を中断する（ADR-0032）。中断した run は再起動で切れたものとして記録に残し、立ち上がり直したあとに再開する。
   * shutdown のあと、待っても終わらない担当があるときに呼ぶ
   */
  abortWorkers(): void {
    this.workerStopController.abort();
  }

  /** 番頭の依頼で、記録の投稿をしたスレッドに手代を始める。会話の場の投稿を経由しない（ADR-0007）。 */
  delegate(threadId: string, target: RepoTarget, prompt: string): DelegateResult {
    if (this.stopping) return { ok: false, error: RESTARTING };
    // 依頼でも許可リストを確かめる理由: 番頭は会話の場の文を読んで動くので、番頭を通して他人が push できる org で手代を動かされないようにするため
    if (!this.deps.allowedOrgs.has(target.org.toLowerCase())) return { ok: false, error: refuseOrgMessage(target.org) };
    if (this.deps.allowsRepo?.(target) === false) return { ok: false, error: refuseRepoMessage(target) };
    const sessionId = this.deps.newSessionId();
    // キューに積む前に記録する理由: 同時に動ける数が埋まって順番を待っている間に落ちても、番頭に知らせられるようにするため
    // target を記録する理由: レビューの段で、PR が依頼のリポジトリのものかを、立ち上がり直したあとも確かめるため（ADR-0026）
    const record = this.begin(threadId, "delegate", 0, undefined, { org: target.org, repo: target.repo });
    const done = this.deps.queue.run(threadId, () =>
      this.tracked(record, (current) =>
        this.start(threadId, sessionId, target, { from: "chief", request: "delegate", text: prompt }, new LazyReply(this.deps.conversation, threadId), current),
      ),
    );
    return { ok: true, done };
  }

  /** 担当の定義の記録の壊れで、再開を保留している run があるか */
  hasHeldRuns(): boolean {
    return this.deps.runs?.list().some((run) => run.held === true) ?? false;
  }

  /** 番頭の continue で、そのスレッドを続けられるか。手代は動かさない。断ったときは理由のコードをログに出す（ADR-0028） */
  checkContinue(threadId: string): ContinueCheck {
    const check = this.judgeContinue(threadId);
    if (!check.ok) this.logContinue({ threadId, result: "refused", reason: check.reason });
    return check;
  }

  private judgeContinue(threadId: string): ContinueCheck {
    if (this.stopping) return { ok: false, reason: "restarting", error: RESTARTING };
    const target = this.deps.sessions.delegatedTarget(threadId);
    if (this.deps.sessions.get(threadId) === undefined || this.deps.sessions.takenOver(threadId)) return { ok: false, reason: "not-delegated", error: NOT_DELEGATED };
    // 印の無いものを番頭のものと推測して通さない理由: 主人が始めたスレッドに、番頭が横から依頼を足さないため
    if (target === undefined) return { ok: false, reason: "no-mark", error: NO_MARK };
    // 確かめ直す理由: 番頭が始めたあとに、主人が許可リストから org を外したかもしれないため。delegate と同じく他人が push できる org で動かさない
    if (!this.deps.allowedOrgs.has(target.org.toLowerCase())) return { ok: false, reason: "org-refused", error: refuseOrgMessage(target.org) };
    // 確かめ直す理由: 始めたあとに、狭めた定義が効いたかもしれないため。印ではなく作業場所で確かめる理由: 実際に動くのは作業場所のリポジトリなため
    const session = this.deps.sessions.get(threadId);
    const refusal = session === undefined ? undefined : this.repoRefusal(session);
    if (refusal !== undefined) return { ok: false, reason: "repo-refused", error: refusal.text };
    // 記録も見る理由: 再起動のあと、再開の処理より前に呼ばれても、再開する run と同じセッションを 2 つ動かさないため
    const recorded = this.deps.runs?.list().find((run) => run.threadId === threadId);
    if (recorded?.held === true) return { ok: false, reason: "still-running", error: HELD_CONTINUE };
    if (this.deps.queue.isBusy(threadId) || recorded !== undefined) {
      return { ok: false, reason: "still-running", error: STILL_RUNNING };
    }
    if (this.deps.sessions.continues(threadId) >= MAX_CONTINUES) return { ok: false, reason: "limit", error: CONTINUE_LIMIT };
    return { ok: true };
  }

  /**
   * 番頭が delegate で始めたスレッドの手代のセッションを、番頭からの依頼として続ける（ADR-0028）。
   * 動いているあいだは積まずに断る。確かめから積むまでに await を挟まないので、同じスレッドの 2 つ目は必ず断られる
   */
  continueDelegated(threadId: string, prompt: string): DelegateResult {
    const check = this.checkContinue(threadId);
    const target = this.deps.sessions.delegatedTarget(threadId);
    const session = this.deps.sessions.get(threadId);
    if (!check.ok) return { ok: false, error: check.error };
    if (target === undefined || session === undefined) return { ok: false, error: NOT_DELEGATED };
    // 待たずに数える理由: メモリの数は同期で増えるので、書き終わる前の次の確かめにも効くため。書けなくても手代の仕事は進める
    this.record(this.deps.sessions.countContinue(threadId));
    this.logContinue({ threadId, result: "accepted", continues: this.deps.sessions.continues(threadId) });
    // 文も記録する理由: 枠を待つあいだに止まっても、立ち上がり直したあとに番頭の依頼を手代に渡し直すため
    const record = this.begin(threadId, "delegate", 0, undefined, { org: target.org, repo: target.repo }, recordablePrompt(prompt));
    const turn: WorkerTurn = { from: "chief", request: "continue", text: prompt };
    const done = this.deps.queue.run(threadId, () =>
      this.tracked(record, (current) => this.resume(threadId, session, turn, new LazyReply(this.deps.conversation, threadId), current)),
    );
    return { ok: true, done };
  }

  private logContinue(fields: Record<string, unknown>): void {
    (this.deps.continueLog ?? ((values) => console.log("main continue", values)))(fields);
  }

  /**
   * 前の banto が終わらせられなかった run を、同じスレッドのセッションで続きから再開する（ADR-0018）。
   * 再開できないものは、止まったことをスレッドと番頭に知らせて記録から消す。
   * 起動したときに、手代を新しく始める前に一度だけ呼ぶ。再開した run の終わりは待たない。
   */
  async recover(): Promise<RecoveredRun[]> {
    const recovered: RecoveredRun[] = [];
    for (const run of this.deps.runs?.list() ?? []) {
      const { threadId, origin, resumes, review, target, prompt } = run;
      const session = this.deps.sessions.get(threadId);
      const reply = new LazyReply(this.deps.conversation, threadId);
      // 手代の作業は終わっているので、止まったとだけ知らせず、手代の報告を番頭に渡す（ADR-0026）
      if (session !== undefined && resumes >= MAX_AUTO_RESUMES && review !== undefined) {
        this.record(this.deps.runs?.remove(threadId));
        const failure: StageFailure = { reason: "resume-limit", error: review.fixing ? FIX_CUT_BY_RESTART : REVIEW_CUT_BY_RESTART };
        this.logStage(threadId, review, new Set(), failure);
        this.deps.observer?.stoppedInReview(threadId, origin, { ok: true, result: review.report }, reviewReport(review, failure));
        await this.note(reply, "banto の再起動で、レビューの段がまた途中で止まりました。もう再開せず、担当の報告をチーフに渡します。");
        recovered.push({ threadId, kind: "reported" });
        continue;
      }
      if (session === undefined || resumes >= MAX_AUTO_RESUMES) {
        const reason = session === undefined ? "no-session" : "resume-limit";
        this.record(this.deps.runs?.remove(threadId));
        this.deps.observer?.interrupted(threadId, origin);
        await this.note(reply, interruptedNote(reason));
        recovered.push({ threadId, kind: "interrupted", reason });
        continue;
      }
      // 再開でも確かめる理由: 止まっているあいだに、狭めた定義が効いたかもしれないため（主人の返信・delegate・continue と同じ確かめ）
      const refusal = this.repoRefusal(session);
      if (refusal !== undefined && this.deps.reposUncertain?.() === true) {
        // 記録を残す理由: 記録が一時的に壊れただけで、走っていた仕事を失わないため。
        // 保留を解く再開は、立ち上げ直したあとの起動の recover だけが行う（同じプロセスの中で再開すると、確かめた時点と動かす時点がずれ、主人の返信とも重なりうるため）
        if (run.held !== true) {
          await this.note(reply, HELD_NOTE);
          this.record(this.deps.runs?.add({ ...run, held: true }));
        }
        recovered.push({ threadId, kind: "held" });
        continue;
      }
      if (refusal !== undefined) {
        this.record(this.deps.runs?.remove(threadId));
        this.deps.observer?.interrupted(threadId, origin);
        await this.note(reply, `${refusal.text} 再開しません。`);
        recovered.push({ threadId, kind: "interrupted", reason: refusal.reason });
        continue;
      }
      const pending = review === undefined && this.mayRedeliver(threadId, origin, session) ? prompt : undefined;
      const record = this.begin(threadId, origin, resumes + 1, review, target, pending);
      const resumeTurn: WorkerTurn = pending === undefined ? AFTER_RESTART_TURN : { from: "chief", request: "continue", text: pending, notice: CONTINUE_REDELIVERY_NOTE };
      this.deps.observer?.resumed(threadId, origin);
      await this.note(reply, RESUMED_NOTE);
      const done = this.deps.queue.run(threadId, () =>
        this.tracked(record, (current) =>
          // レビューの段で止まった run は、手代の作業ではなくレビューの段の続きから再開する（ADR-0026）
          review === undefined ? this.resume(threadId, session, resumeTurn, reply, current) : this.continueReview(threadId, session, reply, current, review),
        ),
      );
      recovered.push({ threadId, kind: "resumed", done });
    }
    return recovered;
  }

  /**
   * run を記録して、以後の記録に使う形を返す。prompt（番頭の文）は記録にだけ入れ、返す形には入れない。
   * 返す形に入れない理由: レビューの段などで記録を書き直すたびに、手代に渡し終えた文を記録に戻さないため
   */
  private begin(threadId: string, origin: RunOrigin, resumes = 0, review?: ReviewProgress, target?: RunTarget, prompt?: string): RunRecord {
    const record: RunRecord = { threadId, origin, resumes, ...(target === undefined ? {} : { target }), ...(review === undefined ? {} : { review }) };
    this.record(this.deps.runs?.add(prompt === undefined ? record : { ...record, prompt }));
    return record;
  }

  /**
   * 記録に残った番頭の文を渡し直してよいか。起点が番頭で、対応表に番頭が始めた印があり、依頼の org が今も許可リストにあり、リポジトリが今も担当の定義の repos にあるときだけ。
   * 記録の起点だけで決めない理由: 記録のファイルの中身だけで、主人が始めたスレッドや、主人が許可リストから外した org の手代に番頭の文を渡させないため。
   * 主人が返信したかは見ない理由: 返信のあとも番頭は continue で続けられ、主人の文とは別の出どころとして担当に渡るため（ADR-0036）
   */
  private mayRedeliver(threadId: string, origin: RunOrigin, session: WorkerSession): boolean {
    const target = this.deps.sessions.delegatedTarget(threadId);
    return origin === "delegate" && target !== undefined && this.deps.allowedOrgs.has(target.org.toLowerCase()) && this.repoRefusal(session) === undefined;
  }

  /** セッションの作業場所のリポジトリが、効いている repos の外か、作業場所から分からなければ、その理由を返す */
  private repoRefusal(session: WorkerSession): { reason: "repo-refused" | "repo-unknown"; text: string } | undefined {
    if (this.deps.allowsRepo === undefined) return undefined;
    const target = this.deps.sessionTarget?.(session);
    if (target === undefined) return { reason: "repo-unknown", text: UNKNOWN_REPO };
    return this.deps.allowsRepo(target) ? undefined : { reason: "repo-refused", text: refuseRepoMessage(target) };
  }

  /** 手代のセッションが動き始めたら、記録から番頭の文を消す。渡し終えた依頼を、次の再開で二重に渡さないため */
  private forgetDeliveredPrompt(threadId: string): void {
    const current = this.deps.runs?.list().find((record) => record.threadId === threadId);
    if (current?.prompt === undefined) return;
    const { prompt: _delivered, ...rest } = current;
    this.record(this.deps.runs?.add(rest));
  }

  /** run を動かし、最後まで動いたら記録から消す。再起動で切れた run は、立ち上がり直したあとに再開できるよう残す。 */
  private async tracked(record: RunRecord, run: (record: RunRecord) => Promise<RunEnd>): Promise<void> {
    let end: RunEnd = "finished";
    try {
      end = await run(record);
    } finally {
      // 投げたときも消す理由: 壊れて終わった run を、次にいつか再起動したときに思い出したように再開しないため
      if (end === "finished") this.record(this.deps.runs?.remove(record.threadId));
    }
  }

  private record(writing: Promise<void> | undefined): void {
    // 待たない理由: 記録は banto が止まったときのための控えで、書けなくても手代の仕事は進めるため
    writing?.catch(this.deps.onRecordError ?? ((error: unknown) => console.error("recording worker runs failed", { error })));
  }

  private async start(threadId: string, sessionId: string, target: RepoTarget, turn: WorkerTurn, reply: LazyReply, record: RunRecord): Promise<RunEnd> {
    // 枠を待つあいだに止め始めた依頼は、作業場所を用意せずに記録だけ残す。セッションが無いので、立ち上がり直したあとに止まったことをチーフに知らせ、チーフが頼み直す（ADR-0018）
    if (this.stopping) return "cut-by-restart";
    const workspace = await this.deps.workspaces.prepare(target, sessionId);
    // 止めるときの子の片付けで git が止められた失敗は、担当の失敗ではないので、上と同じく記録を残す（ADR-0032）
    if (!workspace.ok && this.stopping) return "cut-by-restart";
    if (!workspace.ok) {
      // 伏字を通す理由: git の失敗の文は remote の URL をそのまま含み、スレッドと番頭に出るため
      const error = errorLine(workspace.error);
      reply.push({ kind: "text", text: `担当を動かせませんでした: ${error}` });
      this.deps.observer?.finished(threadId, { ok: false, error });
      await reply.finish();
      return "finished";
    }
    if (this.stopping) return this.discardPrepared(threadId, workspace.cwd);
    const session = { sessionId, cwd: workspace.cwd };
    // 手代を動かす前に対応を保存する理由: 失敗しても、どこで失敗したかを同じスレッドで続けて尋ねられるようにするため
    // 番頭の依頼なら依頼のリポジトリも残す理由: 番頭が continue で続けられるのを、番頭が始めたスレッドに限るため。再起動で消えないようファイルに残す
    await this.deps.sessions.set(threadId, session, record.origin === "delegate" ? record.target : undefined);
    return this.runWorker(threadId, { kind: "start", ...session }, turn, reply, record);
  }

  /**
   * 用意しているあいだに止め始めた worktree を消し、対応を保存せずに記録だけ残す（ADR-0032）。
   * 担当を動かさない理由: 動かしてすぐ中断すると、CLI が会話の記録を書く前に止まり、再開で続けるセッションが無いため。
   * 消す理由: 対応表に載らない worktree は片付けの対象にならず、残すと置き去りになるため。まだ誰も触っておらず、ブランチは残る
   */
  private async discardPrepared(threadId: string, cwd: string): Promise<RunEnd> {
    const removed = await this.deps.workspaces.remove(cwd).catch((error: unknown): RemoveResult => ({ kind: "failed", error: errorMessage(error) }));
    if (removed.kind !== "removed") this.logStop({ event: "prepared-worktree-left", threadId, cwd, result: removed.kind });
    return "cut-by-restart";
  }

  private logStop(fields: Record<string, unknown>): void {
    (this.deps.stopLog ?? ((values) => console.warn("worker stopped for shutdown", values)))(fields);
  }

  private async resume(threadId: string, session: WorkerSession, turn: WorkerTurn, reply: LazyReply, record: RunRecord): Promise<RunEnd> {
    if (this.stopping) return this.stopBeforeResume(threadId, turn, reply);
    const restored = await this.deps.workspaces.restore(session.cwd);
    if (!restored.ok && this.stopping) return this.stopBeforeResume(threadId, turn, reply);
    if (!restored.ok) {
      const error = errorLine(restored.error);
      reply.push({ kind: "text", text: `担当を動かせませんでした: ${error}` });
      this.deps.observer?.finished(threadId, { ok: false, error });
      await reply.finish();
      return "finished";
    }
    // 作り直したことを伝える理由: 片付けで失われた git の外のもの（依存のインストールなど）を、主人と手代が前提にしないようにするため
    if (restored.recreated) await this.note(reply, recreatedNote(session.sessionId));
    // 戻せたあとも確かめる理由: 中断の合図は待ちのあとにしか来ないので、ここで動かした担当は止めるまで中断されず、停止を延ばすため（ADR-0032）
    if (this.stopping) return this.stopBeforeResume(threadId, turn, reply);
    return this.runWorker(threadId, { kind: "resume", ...session }, turn, reply, record);
  }

  /**
   * 止め始めたため、続きの run で担当を動かさずに止める（ADR-0032）。
   * 主人の文は記録に残らず、再開では渡し直せないので、切れたことにせず記録を消して送り直してもらう。
   * チーフの文と banto の知らせは記録から渡し直せるので、再起動で切れたものとして残す
   */
  private async stopBeforeResume(threadId: string, turn: WorkerTurn, reply: LazyReply): Promise<RunEnd> {
    if (turn.from !== "owner") return this.cut(threadId);
    await this.note(reply, RESTARTING);
    return "finished";
  }

  private async continueReview(threadId: string, session: WorkerSession, reply: LazyReply, record: RunRecord, progress: ReviewProgress): Promise<RunEnd> {
    if (this.stopping) return this.stopForRestart(threadId, record, progress);
    const restored = await this.deps.workspaces.restore(session.cwd);
    if (!restored.ok && this.stopping) return this.stopForRestart(threadId, record, progress);
    if (!restored.ok) {
      return this.endStage(threadId, progress, new Set(), { reason: "restore-failed", error: `作業場所を戻せず、レビューを続けられませんでした: ${errorLine(restored.error)}` });
    }
    if (restored.recreated) await this.note(reply, recreatedNote(session.sessionId));
    if (this.stopping) return this.stopForRestart(threadId, record, progress);
    // 指摘を付け直す理由: 直しの依頼を渡す前に止まっていても、手代が何を直すのかを知らないまま直しを終えないようにするため
    const { fixing, pr, verdict, files } = progress;
    const resumeTurn: WorkerTurn =
      fixing && pr !== undefined && verdict !== undefined ? { from: "banto", notices: [CONTINUE_AFTER_RESTART, fixPrompt(pr, verdict, files ?? [])] } : AFTER_RESTART_TURN;
    return this.reviewStage(threadId, session, reply, record, progress, resumeTurn);
  }

  private async runWorker(threadId: string, run: WorkerRun, turn: WorkerTurn, reply: LazyReply, record: RunRecord): Promise<RunEnd> {
    const { outcome, cut } = await this.work(threadId, run, turn, reply, record.origin);
    if (cut) return this.cut(threadId);
    // 番頭の依頼だけをレビューする理由: 主人が直接動かした run は主人が自分で見ており、番頭を通して主人に見せる PR ではないため
    if (outcome.ok && record.origin === "delegate" && this.deps.reviewer !== undefined) {
      const session = { sessionId: run.sessionId, cwd: run.cwd };
      return this.reviewStage(threadId, session, reply, record, { report: outcome.result, reviews: 0, fixes: 0, fixing: false, startedAt: this.now() });
    }
    return this.finish(threadId, outcome);
  }

  /**
   * 手代が作った PR をレビューし、直すべき指摘があれば手代に返して直させ、もう一度レビューする（ADR-0026）。
   * fixing の状態から入るときは、resumeTurn で手代に直しの続きをさせる。
   */
  private async reviewStage(
    threadId: string,
    session: WorkerSession,
    reply: LazyReply,
    record: RunRecord,
    start: ReviewProgress,
    resumeTurn: WorkerTurn = AFTER_RESTART_TURN,
  ): Promise<RunEnd> {
    const reviewer = this.deps.reviewer;
    if (reviewer === undefined) return this.finish(threadId, { ok: true, result: start.report });
    const deniedTools = new Set<string>();
    const end = (progress: ReviewProgress, failure?: StageFailure): Promise<RunEnd> => this.endStage(threadId, progress, deniedTools, failure);
    const target = record.target;
    if (target === undefined) return end(start, { reason: "no-target", error: "依頼のリポジトリが記録に無いため、PR を確かめられませんでした" });
    let progress = start;
    const timeoutMs = this.deps.reviewStageTimeoutMs ?? REVIEW_STAGE_TIMEOUT_MS;
    const deadline = start.startedAt + timeoutMs;
    const timedOut = (): StageFailure => ({ reason: "stage-timeout", error: `レビューの段の期限（${Math.round(timeoutMs / 60_000)} 分）を過ぎたので、続きを止めました` });
    let fixRequest = resumeTurn;
    for (;;) {
      // 止めている最中に始めない理由: 始めたレビューや直しは再起動で切れ、記録より先へ進んだ分が無駄になるため
      if (this.stopping) return this.stopForRestart(threadId, record, progress);
      if (this.now() >= deadline) return end(progress, timedOut());
      if (progress.fixing) {
        // 直させる前にも確かめる理由: レビューのあいだに、狭めた定義が効いたかもしれないため
        const refusal = this.repoRefusal(session);
        if (refusal !== undefined) return end(progress, { reason: "repo-refused", error: refusal.text });
        // 直す前に記録する理由: 直している途中で止まっても、立ち上がり直したあとに直しの続きから再開するため
        this.saveProgress(record, progress);
        const { outcome, cut } = await this.work(threadId, { kind: "resume", ...session }, fixRequest, reply, record.origin, "review-fix");
        if (cut) return this.cut(threadId);
        if (!outcome.ok && outcome.code === "background-tasks-left") {
          // done で渡さない理由: 直しの前の報告が完了に見え、push されていない直しを番頭が済んだと受け取るため（ADR-0027）。
          // レビューの結果も付ける理由: 番頭が、どの PR のどの指摘を直している途中で止まったかを知り、continue で続けさせられるようにするため
          const failure: StageFailure = { reason: "background-tasks-left", error: "担当が指摘を直す途中で、背景の仕事を残したままターンを終えたため止めました" };
          this.logStage(threadId, progress, deniedTools, failure);
          return this.finish(threadId, outcome, reviewReport(progress, failure));
        }
        if (!outcome.ok) return end(progress, { reason: "fix-failed", error: `担当が指摘を直す途中で失敗しました: ${outcome.error}` });
        progress = { ...progress, fixes: progress.fixes + 1, fixing: false };
        if (this.stopping) return this.stopForRestart(threadId, record, progress);
        if (this.now() >= deadline) return end(progress, timedOut());
      }
      this.saveProgress(record, progress);
      let pr: PullRequestRef | undefined;
      try {
        pr = await reviewer.find(session.cwd, target);
      } catch (error) {
        // 止めるときの子の片付けで gh が止められた失敗を、レビューの段の失敗としてチーフに渡さないため
        if (this.stopping) return this.stopForRestart(threadId, record, progress);
        return end(progress, { reason: error instanceof PullRequestMismatchError ? "pr-mismatch" : "pr-lookup-failed", error: `PR を確かめられませんでした: ${errorMessage(error)}` });
      }
      // 探しているあいだに止める合図が来ていたら、レビューを始めない。ループの頭と同じ理由
      if (this.stopping) return this.stopForRestart(threadId, record, progress);
      if (pr === undefined) {
        if (progress.reviews > 0) return end(progress, { reason: "pr-missing", error: "直させたあと、PR が見つからなくなりました" });
        let pushed: boolean;
        try {
          pushed = await reviewer.pushed(session.cwd, target);
        } catch (error) {
          if (this.stopping) return this.stopForRestart(threadId, record, progress);
          return end(progress, { reason: "pr-lookup-failed", error: `作業ブランチを push したかを確かめられませんでした: ${errorMessage(error)}` });
        }
        // push したのに PR が無いときを相談にする理由: PR を作り損ねたか別の場所に作った作業を、レビューを通さずに番頭が完了と受け取らないため。
        // push していなければ、調べものなど PR を作らない仕事なので、そのまま番頭に渡す
        if (!pushed) return this.finish(threadId, { ok: true, result: progress.report });
        return end(progress, { reason: "no-pr", error: "作業ブランチは push されていますが、開いた PR が見つかりませんでした" });
      }
      await this.note(reply, `PR #${pr.number}（${pr.url}）を webapp-review でレビューします（${progress.reviews + 1} 回目）。`);
      const roundStartedAt = this.now();
      const result = await this.reviewWithDeadline(reviewer, pr, reply, deadline);
      await reply.finish();
      for (const tool of result.deniedTools ?? []) deniedTools.add(tool);
      // 止めたことで終わったレビューは、結果を使わずに、このレビューの前の進み具合から立ち上がり直したあとにやり直す。
      // 終えられたレビューの結果は残し、直しを始める前に止める（ループの頭で記録して止まる）
      if (this.stopping && !result.ok) return this.stopForRestart(threadId, record, progress);
      const roundOutcome = !result.ok ? "failed" : needsFix(result.verdict) ? "needs-fix" : "passed";
      const roundFailure: StageFailure | undefined = result.ok
        ? undefined
        : result.reason === "aborted" && this.now() >= deadline
          ? timedOut()
          : { reason: result.reason, error: `レビューを終えられませんでした: ${result.error}` };
      this.logReview("round", {
        threadId,
        pr: pr.url,
        round: progress.reviews + 1,
        outcome: roundOutcome,
        ...(roundFailure === undefined ? {} : { reason: roundFailure.reason }),
        elapsedMs: this.now() - roundStartedAt,
        deniedTools: result.deniedTools ?? [],
        // 専門レビュワーの起動と結果の数、それぞれの時間と使用量（ADR-0038）。失敗の原因と、レビューにかかる時間の増え方を journald から追えるようにする
        ...(result.specialists === undefined ? {} : { specialists: result.specialists }),
      });
      if (!result.ok) {
        const known = { ...(result.files === undefined ? {} : { files: result.files }), ...(result.alerts === undefined || result.alerts.length === 0 ? {} : { alerts: result.alerts }) };
        return end({ ...progress, pr, ...known }, roundFailure);
      }
      progress = {
        ...progress,
        pr,
        reviews: progress.reviews + 1,
        verdict: result.verdict,
        files: result.files,
        ...(result.alerts.length === 0 ? {} : { alerts: result.alerts }),
      };
      if (!needsFix(result.verdict)) {
        await this.note(reply, `レビューの結果は「${result.verdict.temperature}」でした。チーフに渡します。`);
        return end(progress);
      }
      if (progress.fixes >= MAX_FIX_ROUNDS) {
        await this.note(reply, `レビューの結果は「${result.verdict.temperature}」でした。直させる回数の上限（${MAX_FIX_ROUNDS} 回）に達したので、残った指摘をチーフに渡します。`);
        return end(progress);
      }
      await this.note(
        reply,
        `レビューの結果は「${result.verdict.temperature}」でした。指摘を担当に返して直してもらいます（${progress.fixes + 1}/${MAX_FIX_ROUNDS} 回目）。`,
      );
      const sensitive = sensitiveFindingPaths(result.verdict.findings.filter((finding) => FIX_SEVERITIES.has(finding.severity)));
      const sensitiveFixPaths = [...new Set([...(progress.sensitiveFixPaths ?? []), ...sensitive])];
      progress = { ...progress, fixing: true, ...(sensitiveFixPaths.length === 0 ? {} : { sensitiveFixPaths }) };
      fixRequest = { from: "banto", notices: [fixPrompt(pr, result.verdict, result.files)] };
    }
  }

  /** 止める合図か段全体の期限の、早い方でレビューを止める */
  private async reviewWithDeadline(reviewer: PullRequestReviewer, pr: PullRequestRef, reply: LazyReply, deadline: number): Promise<ReviewOutcome> {
    const controller = new AbortController();
    const abort = () => controller.abort();
    // 先に確かめる理由: 登録より前に来た合図は abort のイベントを二度と出さず、レビューが期限まで止まらないため
    if (this.stopController.signal.aborted) abort();
    else this.stopController.signal.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, Math.max(0, deadline - this.now()));
    try {
      return await reviewer
        .review(pr, (event) => reply.push(event), controller.signal)
        .catch((error: unknown): ReviewOutcome => ({ ok: false, reason: "reviewer-error", error: errorMessage(error) }));
    } finally {
      clearTimeout(timer);
      this.stopController.signal.removeEventListener("abort", abort);
    }
  }

  /** レビューの段を終え、段のログを出して番頭に渡す。失敗は、決まった理由のコードもログに出す */
  private endStage(threadId: string, progress: ReviewProgress, deniedTools: ReadonlySet<string>, failure?: StageFailure): Promise<RunEnd> {
    this.logStage(threadId, progress, deniedTools, failure);
    return this.finish(threadId, { ok: true, result: progress.report }, reviewReport(progress, failure));
  }

  private logStage(threadId: string, progress: ReviewProgress, deniedTools: ReadonlySet<string>, failure?: StageFailure): void {
    this.logReview("stage", {
      threadId,
      pr: progress.pr?.url,
      round: progress.reviews,
      outcome: reviewOutcome(reviewReport(progress, failure)),
      ...(failure === undefined ? {} : { reason: failure.reason }),
      // 段に入った時刻から測る理由: 再起動をまたいだ段でも、段の期限と同じ物差しで長さを追えるようにするため
      elapsedMs: this.now() - progress.startedAt,
      deniedTools: [...deniedTools],
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private stopForRestart(threadId: string, record: RunRecord, progress: ReviewProgress): Promise<RunEnd> {
    this.saveProgress(record, progress);
    return this.cut(threadId);
  }

  private logReview(event: ReviewLogEvent, fields: Record<string, unknown>): void {
    (this.deps.reviewLog ?? ((name, values) => console.log("worker review", { event: name, ...values })))(event, fields);
  }

  private saveProgress(record: RunRecord, review: ReviewProgress): void {
    this.record(this.deps.runs?.add({ ...record, review }));
  }

  private async finish(threadId: string, outcome: WorkerOutcome, review?: ReviewReport): Promise<RunEnd> {
    this.deps.observer?.finished(threadId, outcome, review);
    // 終わったときだけ記録する理由: 動いている間と承認・相談待ちの間は、キューが片付けを止めるため
    await this.deps.sessions.touch(threadId);
    return "finished";
  }

  // 切れた run を番頭に「終わった」と知らせない理由: 立ち上がり直したあとに再開するので、番頭はその知らせを待てばよいため
  private async cut(threadId: string): Promise<RunEnd> {
    await this.deps.sessions.touch(threadId);
    return "cut-by-restart";
  }

  private async work(threadId: string, run: WorkerRun, turn: WorkerTurn, reply: LazyReply, origin: RunOrigin, stage: WorkerStage = "work"): Promise<WorkResult> {
    // 再起動で取り消された承認や相談があれば、その操作は行われないまま run が終わるので、終わったとは扱わない
    let cutByRestart = false;
    const outcome = await this.deps
      .runWorker(run, turn, {
        threadId,
        stage,
        stopSignal: this.workerStopController.signal,
        onEvent: (event) => reply.push(event),
        onStarted: () => this.forgetDeliveredPrompt(threadId),
        askApproval: async (request, signal) => {
          // カードの前で返信を閉じる理由: 開いたままだと、判断のあとの報告がカードより上の古い返信に書き足され、見落とされるため
          await reply.finish();
          const approval = await this.askOwner(threadId, request, signal);
          if (approval.kind === "cancelled") cutByRestart = true;
          return approval;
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
          if (settled.kind === "cancelled") cutByRestart = true;
          await this.note(reply, questionOutcomeNote(settled));
          return settled;
        },
      })
      .catch((error: unknown): WorkerOutcome => ({ ok: false, error: errorMessage(error) }));
    // 成功した run を切れたことにしない理由: 中断の合図より先に作業を終えていたら、その報告を捨てて同じ仕事を再開させないため
    const aborted = !outcome.ok && this.workerStopController.signal.aborted;
    if (aborted) this.logStop({ event: "worker-aborted", threadId, stage, sessionId: run.sessionId });
    // 中断の失敗を出さない理由: 立ち上がり直したあとに再開するので、主人とチーフに担当の失敗と受け取らせないため
    if (!outcome.ok && !aborted) reply.push({ kind: "text", text: `担当が失敗しました: ${outcome.error}` });
    await reply.finish();
    return { outcome, cut: cutByRestart || aborted };
  }

  private async note(reply: LazyReply, text: string): Promise<void> {
    reply.push({ kind: "text", text });
    await reply.finish();
  }

  private async askOwner(threadId: string, request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalOutcome> {
    const card = await this.deps.conversation.postApprovalRequest(threadId, request);
    // リンクを取りに行く前に待ち始める理由: カードはもう出ており、待ち始める前に押されたボタンは捨てられるため
    const waiting = this.deps.approvals.wait(request.id, { timeoutMs: this.deps.approvalTimeoutMs, signal });
    // カードを出してから知らせる理由: 番頭が主人に、スレッドではなく押すべきカードそのもののリンクを渡せるようにするため
    this.deps.observer?.awaitingApproval(threadId, request, await card.url());
    const outcome = await waiting;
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

function reviewReport(progress: ReviewProgress, failure?: StageFailure): ReviewReport {
  const { pr, reviews, fixes, verdict, alerts, sensitiveFixPaths } = progress;
  return {
    ...(pr === undefined ? {} : { pr }),
    rounds: reviews,
    fixes,
    ...(verdict === undefined ? {} : { verdict }),
    ...(alerts === undefined ? {} : { alerts }),
    ...(sensitiveFixPaths === undefined ? {} : { sensitiveFixPaths }),
    ...(failure === undefined ? {} : { reason: failure.reason, error: errorLine(failure.error) }),
  };
}

function refuseRepoMessage(target: { org: string; repo: string }): string {
  return `\`${target.org}/${target.repo}\` は担当の定義の repos（主人が許した値）にありません。`;
}

function refuseOrgMessage(org: string): string {
  return `\`${org}\` は担当に任せる org の許可リスト（BANTO_WORKER_ALLOWED_ORGS）にありません。`;
}
