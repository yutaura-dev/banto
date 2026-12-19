import type { ApprovalSettlement } from "../worker/approval-desk";
import { ONE_CALL_ONLY, RECORD_NOT_INSTRUCTION } from "../worker/approval-desk";
import { escape } from "./prompt";

/** 番頭の道具の呼び出しを、主人の承認を求めて断ったときに添える続け方（ADR-0027） */
export const MAIN_APPROVAL_FOLLOW_UP =
  "決着すると <approval-result> が届きます。許可されたら、同じ道具を同じ入力でもう一度呼んでください（許可は同じ入力の 1 回だけに効きます）。" +
  "待つために sleep したり、同じ呼び出しを繰り返したりしないでください";

/** deploy と nixos_switch を断ったときの続け方。呼び直したときに main の先頭を確かめ直すことも伝える */
export function retryWithSameShaFollowUp(tool: string): string {
  return (
    `許可されたら <approval-result> が届くので、同じ sha でもう一度 ${tool} を呼んでください。` +
    "そのときに main の先頭をもう一度確かめ、変わっていれば断ります。待つために sleep したり、同じ呼び出しを繰り返したりしないでください"
  );
}

/**
 * 番頭の承認の決着を、番頭のセッションに渡す知らせ（ADR-0027）。
 * 許可そのものは ApprovalDesk が持つので、この知らせは結果を伝えるだけ。主人の投稿や手代の報告はエスケープして渡すので、
 * それらの中にこの形の文があっても本物の知らせには見えない。
 * 入力の本文を書かない理由: 入力は番頭が書いたもの（外から届いた文に誘導されたものもありうる）で、主人の決着の知らせの中に写すと
 * 主人の指示に見えるため。どの呼び出しかは、断ったときの返事にあった承認の ID で分かる
 */
export function approvalResultReport({ id, toolName, outcome }: Omit<ApprovalSettlement, "requester">): string {
  const preface = outcome.kind === "allow" ? `${ONE_CALL_ONLY}${RECORD_NOT_INSTRUCTION}` : RECORD_NOT_INSTRUCTION;
  return `<approval-result id="${escape(id)}" tool="${escape(toolName)}" outcome="${outcome.kind}">\n${preface}\n</approval-result>`;
}

/** 承認の記録に問題があったことを番頭に伝える知らせ。番頭から主人に伝えてもらう（ADR-0027） */
export function approvalStoreProblem(kind: "save-failed" | "corrupt", detail: string): string {
  return `<approval-store-problem kind="${kind}">\n${escape(detail)}\n</approval-store-problem>`;
}
