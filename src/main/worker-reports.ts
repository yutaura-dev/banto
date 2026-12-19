import { MAIN_ANSWER_MARK, visibleText, type QuestionOutcome, type QuestionRequest, type WorkerQuestion } from "../worker/question";
import type { QuestionDesk, WorkerObserver } from "../worker/router";
import type { DelegatedRuns } from "./delegated-runs";
import { escape } from "./prompt";
import type { ToolResult } from "./tools";

export type QuestionLogEvent = "received" | "answer-rejected" | "settled";

export type DelegatedWorkersDeps = {
  push: (text: string) => void;
  /** 番頭のセッションが動いているか。止まっているあいだに届いた相談は、番頭に回さない */
  isMainRunning: () => boolean;
  /** 相談の行方の記録。質問と答えの本文は渡さない */
  log?: (event: QuestionLogEvent, fields: Record<string, unknown>) => void;
  /** 終わっていない run の記録。banto が止まったあとに、止まった手代を番頭に知らせるのに使う */
  runs?: DelegatedRuns;
  /** run の記録に失敗したときの知らせ。手代は止めない */
  onRecordError?: (error: unknown) => void;
};

const INTERRUPTED_REPORT =
  "banto が落ちたか再起動したため、この手代の run は途中で止まりました。最後の報告はありません。" +
  "どこまで進んだかは、手代のスレッドと、作っていたブランチや PR で確かめてください。";

type PendingQuestion = { threadId: string; questions: WorkerQuestion[]; finish: (outcome: QuestionOutcome) => void };

type AnswerRejection = "not-pending" | "thread-mismatch" | "answer-count";

/**
 * 番頭が頼んだ手代の完了・承認待ち・相談を、番頭のセッションに渡す（ADR-0007）。
 * 主人が #worker で直接始めた手代は渡さない。主人は自分で見ており、番頭が #main に重ねて書くと騒がしいため
 */
export class DelegatedWorkers {
  private readonly delegated = new Set<string>();
  // 番頭に渡した相談だけをここに置く理由: answer の道具で答えられるのを、番頭が受け取った相談に限るため
  private readonly pending = new Map<string, PendingQuestion>();
  private cancelled = false;
  private readonly log: (event: QuestionLogEvent, fields: Record<string, unknown>) => void;
  private readonly onRecordError: (error: unknown) => void;

  constructor(private readonly deps: DelegatedWorkersDeps) {
    this.log = deps.log ?? ((event, fields) => console.log("worker question", { event, ...fields }));
    this.onRecordError = deps.onRecordError ?? ((error) => console.error("recording delegated runs failed", { error }));
  }

  track(threadId: string): void {
    this.delegated.add(threadId);
    this.record(this.deps.runs?.add(threadId));
  }

  /**
   * 前の banto が終わらせられなかった run を、途中で止まったと番頭に知らせ、記録から消す。
   * 起動したときに、手代を新しく頼む前に一度だけ呼ぶ。
   */
  async reportInterrupted(): Promise<void> {
    const runs = this.deps.runs;
    if (runs === undefined) return;
    for (const threadId of runs.list()) {
      this.deps.push(report(threadId, "interrupted", INTERRUPTED_REPORT));
      await runs.remove(threadId);
    }
  }

  readonly observer: WorkerObserver = {
    finished: (threadId, outcome) => {
      if (!this.delegated.has(threadId)) return;
      this.record(this.deps.runs?.remove(threadId));
      this.deps.push(outcome.ok ? report(threadId, "done", outcome.result) : report(threadId, "failed", outcome.error));
    },
    awaitingApproval: (threadId, request) => {
      if (!this.delegated.has(threadId)) return;
      this.deps.push(`<worker-approval-pending thread_id="${escape(threadId)}" tool="${escape(request.toolName)}" />`);
    },
  };

  readonly questions: QuestionDesk = {
    ask: (threadId, request, { timeoutMs, signal }) => {
      if (!this.delegated.has(threadId)) return undefined;
      const fields = { threadId, questionId: request.id, questions: request.questions.length };
      // 取り消しを先に見る理由: 再起動の途中に番頭へ回すと、答えられない相談が番頭のセッションに残るため
      if (this.cancelled) {
        this.log("settled", { ...fields, outcome: "cancelled", elapsedMs: 0 });
        return Promise.resolve({ kind: "cancelled" });
      }
      // 止まっている番頭に回さない理由: 番頭は答えられず、手代は期限まで黙って止まるため。主人のカードなら主人が答えられる
      if (!this.deps.isMainRunning()) return undefined;
      this.log("received", fields);
      const outcome = this.wait(threadId, request, timeoutMs, signal);
      this.deps.push(formatQuestion(threadId, request));
      return outcome;
    },
  };

  /** 番頭の answer の道具。answers は質問の順に並べた答え。 */
  answer = async ({ thread_id, question_id, answers }: { thread_id: string; question_id: string; answers: string[] }): Promise<ToolResult> => {
    const pending = this.pending.get(question_id);
    if (pending === undefined) {
      this.reject(question_id, "not-pending");
      return failure(`question_id ${question_id} の相談は答えを待っていません（受け取っていない ID か、答え済み・期限切れ・取り消し済みです）`);
    }
    // スレッドも合わせて確かめる理由: 別の手代の相談の ID を取り違えて答えると、その手代が違う前提で進んでしまうため
    if (pending.threadId !== thread_id) {
      this.reject(question_id, "thread-mismatch", pending);
      return failure(`question_id ${question_id} は thread_id ${thread_id} の相談ではありません。<worker-question> の thread_id と question_id の組で答えてください`);
    }
    if (answers.length !== pending.questions.length || answers.some((answer) => answer.trim() === "")) {
      this.reject(question_id, "answer-count", pending);
      return failure(`答えは質問の順に ${pending.questions.length} 個、どれも空でない文で渡してください`);
    }
    // 質問の文を鍵にする理由: AskUserQuestion の answers は質問の文 → 答えの形で、手代はその形で答えを読むため
    pending.finish({ kind: "answered", answers: Object.fromEntries(pending.questions.map((q, i) => [q.question, `${answers[i] ?? ""}${MAIN_ANSWER_MARK}`])) });
    return { content: [{ type: "text", text: "手代に答えを返しました" }] };
  };

  /** banto を止めるときに、待っている相談をすべて取り消し、このあとの相談も受け付けない。 */
  cancelQuestions(): void {
    this.cancelled = true;
    for (const { finish } of [...this.pending.values()]) finish({ kind: "cancelled" });
  }

  private record(writing: Promise<void> | undefined): void {
    // 待たない理由: 記録は banto が止まったときのための控えで、書けなくても手代の仕事と番頭への知らせは進めるため
    writing?.catch(this.onRecordError);
  }

  private reject(questionId: string, reason: AnswerRejection, pending?: PendingQuestion): void {
    this.log("answer-rejected", { threadId: pending?.threadId, questionId, reason });
  }

  private wait(threadId: string, request: QuestionRequest, timeoutMs: number, signal: AbortSignal): Promise<QuestionOutcome> {
    const startedAt = Date.now();
    return new Promise((resolve) => {
      const onAbort = () => finish({ kind: "aborted" });
      const finish = (outcome: QuestionOutcome) => {
        if (!this.pending.has(request.id)) return;
        this.pending.delete(request.id);
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.log("settled", {
          threadId,
          questionId: request.id,
          questions: request.questions.length,
          outcome: outcome.kind,
          elapsedMs: Date.now() - startedAt,
        });
        // 期限切れと中断だけ知らせる理由: 番頭が主人に問い合わせていたら、答えても届かないことを番頭が知らないまま主人を待たせるため。
        // 取り消しは banto が止まるときなので、番頭のセッションも止まる
        if (outcome.kind === "expired" || outcome.kind === "aborted") {
          this.deps.push(`<worker-question-closed thread_id="${escape(threadId)}" question_id="${escape(request.id)}" reason="${outcome.kind}" />`);
        }
        resolve(outcome);
      };
      this.pending.set(request.id, { threadId, questions: request.questions, finish });
      const timer = setTimeout(() => finish({ kind: "expired" }), timeoutMs);
      if (signal.aborted) finish({ kind: "aborted" });
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

function report(threadId: string, status: "done" | "failed" | "interrupted", body: string): string {
  return `<worker-report thread_id="${escape(threadId)}" status="${status}">\n${escape(body)}\n</worker-report>`;
}

function formatQuestion(threadId: string, request: QuestionRequest): string {
  const body = request.questions
    .map((q, i) => {
      const how = q.multiSelect ? "複数選べる" : "1 つ選ぶ";
      const options = q.options.map((option) => `   - ${shown(option.label)}: ${shown(option.description)}\n`).join("");
      return `${i + 1}. [${shown(q.header)}] ${shown(q.question)}（${how}）\n${options}`;
    })
    .join("");
  return `<worker-question thread_id="${escape(threadId)}" question_id="${escape(request.id)}">\n${body}</worker-question>`;
}

// 改行を消す理由: 手代が質問の中に改行を入れると、番号つきの別の質問や選択肢を装えるため
function shown(text: string): string {
  return escape(visibleText(text));
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
