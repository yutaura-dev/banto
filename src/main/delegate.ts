import type { DelegateResult } from "../worker/router";
import { parseTarget, type RepoTarget } from "../worker/target";
import type { ToolResult } from "./tools";

export type DelegateDeps = {
  /** #worker に依頼をトップレベルで投稿し、そのスレッドの ID を返す */
  postRequest: (text: string) => Promise<string>;
  /** 依頼のスレッドに一言残す */
  noteInThread: (threadId: string, text: string) => Promise<void>;
  delegate: (threadId: string, target: RepoTarget, prompt: string) => DelegateResult;
  /** 手代の報告を番頭に戻す対象として覚える */
  track: (threadId: string) => void;
};

/** 番頭の delegate の道具。#worker に依頼を記録として投稿し、そのスレッドで手代を始める（ADR-0007）。 */
export function createDelegateHandler({ postRequest, noteInThread, delegate, track }: DelegateDeps) {
  return async ({ repo, prompt }: { repo: string; prompt: string }): Promise<ToolResult> => {
    // 主人が #worker に書くのと同じ形にしてから読む理由: リポジトリの指定の検査を、主人の投稿と同じ規則で行うため
    const request = `[${repo}] ${prompt.trim()}`;
    const parsed = parseTarget(request);
    if (parsed.kind !== "target") {
      return failure(`repo は "<org>/<repo>" か "<org>/<repo>@<branch>"、prompt は空でない文で指定してください: ${repo}`);
    }
    let threadId: string;
    try {
      threadId = await postRequest(request);
    } catch (error) {
      return failure(`#worker に依頼を投稿できませんでした: ${error instanceof Error ? error.message : String(error)}`);
    }
    const started = delegate(threadId, parsed.target, parsed.prompt);
    if (!started.ok) {
      await noteInThread(threadId, `手代を始められませんでした: ${started.error}`);
      return failure(`手代を始められませんでした: ${started.error}`);
    }
    track(threadId);
    return { content: [{ type: "text", text: `手代を始めました（thread_id: ${threadId}）。終わったら <worker-report> で知らせます` }] };
  };
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
