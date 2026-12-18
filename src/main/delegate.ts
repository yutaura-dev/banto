import { denialMessage, type ApprovalOutcome } from "../worker/approval";
import type { DelegateResult } from "../worker/router";
import { parseTarget, type RepoTarget } from "../worker/target";
import type { InputOrigin } from "./session";
import type { ToolResult } from "./tools";

export type DelegateDeps = {
  /** #worker に依頼をトップレベルで投稿し、そのスレッドの ID を返す */
  postRequest: (text: string) => Promise<string>;
  /** 依頼のスレッドに一言残す */
  noteInThread: (threadId: string, text: string) => Promise<void>;
  delegate: (threadId: string, target: RepoTarget, prompt: string) => DelegateResult;
  /** 手代の報告を番頭に戻す対象として覚える */
  track: (threadId: string) => void;
  /** いま番頭が扱っている入力の出どころ */
  currentOrigin: () => InputOrigin | undefined;
  /** 主人に #main のカードで、この依頼で手代を始めてよいか尋ねる */
  askOwner: (request: { repo: string; prompt: string }) => Promise<ApprovalOutcome>;
};

/**
 * 番頭の delegate の道具。#worker に依頼を記録として投稿し、そのスレッドで手代を始める（ADR-0007）。
 * きっかけが主人の投稿でないときは、主人がカードで許可したときだけ始める（ADR-0011）。
 * SDK の承認に任せず道具の中で尋ねる理由: 番頭は auto で動き、delegate は allowedTools に入っているので、
 * 手代の報告に書かれた依頼に番頭が従っても、SDK の側では誰にも尋ねられないため
 */
export function createDelegateHandler({ postRequest, noteInThread, delegate, track, currentOrigin, askOwner }: DelegateDeps) {
  return async ({ repo, prompt }: { repo: string; prompt: string }): Promise<ToolResult> => {
    // 主人が #worker に書くのと同じ形にしてから読む理由: リポジトリの指定の検査を、主人の投稿と同じ規則で行うため
    const request = `[${repo}] ${prompt.trim()}`;
    const parsed = parseTarget(request);
    if (parsed.kind !== "target") {
      return failure(`repo は "<org>/<repo>" か "<org>/<repo>@<branch>"、prompt は空でない文で指定してください: ${repo}`);
    }
    // 出どころが分からないときも尋ねる理由: 主人の投稿だと確かめられたときだけ、確認を省くため
    if (currentOrigin() !== "owner") {
      const outcome = await askOwner({ repo, prompt: parsed.prompt });
      if (outcome.kind !== "allow") {
        return failure(`${denialMessage(outcome)}。手代の知らせをきっかけにした依頼のため主人に確かめましたが、許可されませんでした。別の手で同じことをしないでください`);
      }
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
