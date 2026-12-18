import type { WorkerObserver } from "../worker/router";
import { escape } from "./prompt";

/**
 * 番頭が頼んだ手代の完了と承認待ちを、番頭のセッションに渡す（ADR-0007）。
 * 主人が #worker で直接始めた手代は渡さない。主人は自分で見ており、番頭が #main に重ねて書くと騒がしいため
 */
export class DelegatedWorkers {
  private readonly delegated = new Set<string>();

  constructor(private readonly push: (text: string) => void) {}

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
}
