import { MAIN_ANSWER_MARK, type QuestionOutcome, type QuestionRequest, type WorkerQuestion } from "../worker/question";
import type { QuestionDesk, WorkerObserver } from "../worker/router";
import { escape } from "./prompt";
import type { ToolResult } from "./tools";

export type DelegatedWorkersDeps = {
  push: (text: string) => void;
  /** 番頭のセッションが動いているか。止まっているあいだに届いた相談は、番頭に回さない */
  isMainRunning: () => boolean;
};

type PendingQuestion = { questions: WorkerQuestion[]; finish: (outcome: QuestionOutcome) => void };

/**
 * 番頭が頼んだ手代の完了・承認待ち・相談を、番頭のセッションに渡す（ADR-0007）。
 * 主人が #worker で直接始めた手代は渡さない。主人は自分で見ており、番頭が #main に重ねて書くと騒がしいため
 */
export class DelegatedWorkers {
  private readonly delegated = new Set<string>();
  // 番頭に渡した相談だけをここに置く理由: answer の道具で答えられるのを、番頭が受け取った相談に限るため
  private readonly pending = new Map<string, PendingQuestion>();

  private readonly push: (text: string) => void;
  private readonly isMainRunning: () => boolean;
  private cancelled = false;

  constructor(deps: DelegatedWorkersDeps) {
    this.push = deps.push;
    this.isMainRunning = deps.isMainRunning;
  }

  track(threadId: string): void {
    this.delegated.add(threadId);
  }

  readonly observer: WorkerObserver = {
    finished: (threadId, outcome) => {
      if (!this.delegated.has(threadId)) return;
      const [status, body] = outcome.ok ? ["done", outcome.result] : ["failed", outcome.error];
      this.push(`<worker-report thread_id="${escape(threadId)}" status="${status}">\n${escape(body)}\n</worker-report>`);
    },
    awaitingApproval: (threadId, request) => {
      if (!this.delegated.has(threadId)) return;
      this.push(`<worker-approval-pending thread_id="${escape(threadId)}" tool="${escape(request.toolName)}" />`);
    },
  };

  readonly questions: QuestionDesk = {
    ask: (threadId, request, { timeoutMs, signal }) => {
      if (!this.delegated.has(threadId)) return undefined;
      // 取り消しを先に見る理由: 再起動の途中に番頭へ回すと、答えられない相談が番頭のセッションに残るため
      if (this.cancelled) return Promise.resolve({ kind: "cancelled" });
      // 止まっている番頭に回さない理由: 番頭は答えられず、手代は期限まで黙って止まるため。主人のカードなら主人が答えられる
      if (!this.isMainRunning()) return undefined;
      const outcome = this.wait(request, timeoutMs, signal);
      this.push(formatQuestion(threadId, request));
      return outcome;
    },
  };

  /** 番頭の answer の道具。answers は質問の順に並べた答え。 */
  answer = async ({ question_id, answers }: { question_id: string; answers: string[] }): Promise<ToolResult> => {
    const pending = this.pending.get(question_id);
    if (pending === undefined) {
      return failure(`question_id ${question_id} の相談は答えを待っていません（受け取っていない ID か、答え済み・期限切れ・取り消し済みです）`);
    }
    if (answers.length !== pending.questions.length || answers.some((answer) => answer.trim() === "")) {
      return failure(`答えは質問の順に ${pending.questions.length} 個、どれも空でない文で渡してください`);
    }
    // 質問の文を鍵にする理由: AskUserQuestion の answers は質問の文 → 答えの形で、手代はその形で答えを読むため
    pending.finish({ kind: "answered", answers: Object.fromEntries(pending.questions.map((q, i) => [q.question, `${answers[i] ?? ""}${MAIN_ANSWER_MARK}`])) });
    return { content: [{ type: "text", text: "手代に答えを返しました" }] };
  };

  /** banto を止めるときに、待っている相談をすべて取り消す。 */
  cancelQuestions(): void {
    this.cancelled = true;
    for (const { finish } of [...this.pending.values()]) finish({ kind: "cancelled" });
  }

  private wait(request: QuestionRequest, timeoutMs: number, signal: AbortSignal): Promise<QuestionOutcome> {
    return new Promise((resolve) => {
      const onAbort = () => finish({ kind: "expired" });
      const finish = (outcome: QuestionOutcome) => {
        if (!this.pending.has(request.id)) return;
        this.pending.delete(request.id);
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        resolve(outcome);
      };
      this.pending.set(request.id, { questions: request.questions, finish });
      const timer = setTimeout(() => finish({ kind: "expired" }), timeoutMs);
      if (signal.aborted) finish({ kind: "expired" });
      else signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

function formatQuestion(threadId: string, request: QuestionRequest): string {
  const body = request.questions
    .map((q, i) => {
      const how = q.multiSelect ? "複数選べる" : "1 つ選ぶ";
      const options = q.options.map((option) => `   - ${escape(option.label)}: ${escape(option.description)}\n`).join("");
      return `${i + 1}. [${escape(q.header)}] ${escape(q.question)}（${how}）\n${options}`;
    })
    .join("");
  return `<worker-question thread_id="${escape(threadId)}" question_id="${escape(request.id)}">\n${body}</worker-question>`;
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
