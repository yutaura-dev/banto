import type { ApprovalSettlement } from "../worker/approval-desk";
import { canonicalJson } from "../worker/approval-desk";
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

// 番頭が、どの呼び出しの決着かを見分けられるだけの長さ。長い入力（Write の中身など）で番頭の文脈を圧迫しないため
const INPUT_PREVIEW_LIMIT = 1_000;

/**
 * 番頭の承認の決着を、番頭のセッションに渡す知らせ（ADR-0027）。
 * 許可そのものは ApprovalDesk が持つので、この知らせは結果を伝えるだけ。主人の投稿や手代の報告はエスケープして渡すので、
 * それらの中にこの形の文があっても本物の知らせには見えない
 */
export function approvalResultReport({ id, toolName, input, outcome }: Omit<ApprovalSettlement, "requester">): string {
  const json = canonicalJson(input);
  const preview = json.length > INPUT_PREVIEW_LIMIT ? `${json.slice(0, INPUT_PREVIEW_LIMIT)}…（長いので残りを省きました）` : json;
  return `<approval-result id="${escape(id)}" tool="${escape(toolName)}" outcome="${outcome.kind}">\n${escape(preview)}\n</approval-result>`;
}
