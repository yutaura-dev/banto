import type { ContinueCheck, DelegateResult } from "../worker/router";
import type { ToolResult } from "./tools";

export type ContinueDeps = {
  /** そのスレッドを続けられるか。手代は動かさない */
  check: (threadId: string) => ContinueCheck;
  /** 依頼のスレッドに番頭の名前で一言残す */
  noteInThread: (threadId: string, text: string) => Promise<void>;
  /** そのスレッドの手代を、番頭からの依頼として続ける */
  continueThread: (threadId: string, prompt: string) => DelegateResult;
  /** 手代の報告を番頭に戻す対象として覚える */
  track: (threadId: string) => void;
};

/** 番頭の continue の道具。番頭が delegate で始めたスレッドの手代を、同じセッションで続けさせる（ADR-0028）。 */
export function createContinueHandler({ check, noteInThread, continueThread, track }: ContinueDeps) {
  return async ({ thread_id, prompt }: { thread_id: string; prompt: string }): Promise<ToolResult> => {
    const request = prompt.trim();
    if (request === "") return failure("prompt は空でない文で指定してください");
    // 残す前に確かめる理由: 続けられない依頼をスレッドに残すと、主人が手代に渡ったと読み違えるため
    const checked = check(thread_id);
    if (!checked.ok) return failure(`担当を続けられませんでした: ${checked.error}`);
    try {
      // 動かす前に残す理由: 受け渡しは会話の場に記録として残し、主人が番頭の頼んだことを見て割り込めるようにするため（ADR-0007）
      await noteInThread(thread_id, `チーフから続きを頼みます。\n\n${request}`);
    } catch (error) {
      return failure(`担当のスレッドに依頼を残せなかったので、担当を動かしませんでした: ${error instanceof Error ? error.message : String(error)}`);
    }
    // 残しているあいだに主人の返信などで手代が動き出していれば、ここで断られる
    const started = continueThread(thread_id, request);
    if (!started.ok) {
      await noteInThread(thread_id, `上の依頼では、担当を続けられませんでした: ${started.error}`).catch(() => {});
      return failure(`担当を続けられませんでした: ${started.error}`);
    }
    // 覚え直す理由: 再起動で番頭が頼んだスレッドのメモリの記録は消えているので、続けた run の報告と相談を番頭に戻すため
    track(thread_id);
    return { content: [{ type: "text", text: `担当を続けました（thread_id: ${thread_id}）。終わったら <worker-report> で知らせます` }] };
  };
}

function failure(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}
