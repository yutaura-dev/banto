import { Actions, Button, Card, CardText, type CardElement } from "chat";
import type { ApprovalRequest } from "../../worker/agent";
import type { ApprovalOutcome } from "../../worker/approval";

export const APPROVE_ACTION_ID = "banto-approve";
export const DENY_ACTION_ID = "banto-deny";

export const INPUT_PREVIEW_LIMIT = 1500;

export function describeOutcome(outcome: ApprovalOutcome): string {
  switch (outcome.kind) {
    case "allow":
      return "✅ 主人が許可しました";
    case "deny":
      return "❌ 主人が拒否しました";
    case "expired":
      return "⌛ 判断がないまま期限が切れました（実行していません）";
    case "cancelled":
      return "🔁 banto の再起動のため取り消しました（実行していません）";
  }
}

export function approvalCard(request: ApprovalRequest, ownerId: string): CardElement {
  return Card({
    title: approvalTitle(request),
    children: [
      // カードそのものでメンションする理由: 通知からカードへ直接飛べるようにするため。別の投稿でリンクを渡すと、iPhone ではスレッドの先頭で開いてしまう
      CardText(`<@${ownerId}>`),
      CardText(inputPreview(request)),
      Actions([
        // visibleTo は見た目を絞るだけで、押せる人の判定は ApprovalBook が持つ
        Button({ id: APPROVE_ACTION_ID, label: "許可", style: "primary", value: request.id, visibleTo: [ownerId] }),
        Button({ id: DENY_ACTION_ID, label: "拒否", style: "danger", value: request.id, visibleTo: [ownerId] }),
      ]),
    ],
  });
}

export function settledApprovalCard(request: ApprovalRequest, outcome: ApprovalOutcome): CardElement {
  return Card({ title: approvalTitle(request), children: [CardText(inputPreview(request)), CardText(describeOutcome(outcome))] });
}

function approvalTitle(request: ApprovalRequest): string {
  return `${request.toolName} を実行してよいですか？`;
}

function inputPreview(request: ApprovalRequest): string {
  // 連続するバッククォートを崩す理由: 入力がコードブロックを閉じると、その後ろの文がカードの地の文に見え、判断を偽装できるため
  // & < > をエスケープする理由: 入力に <!channel> や <url|文字> があると、コードブロックの中でもメンションやリンクとして効き、カードの見た目を偽装できるため。
  // & を先に置き換える理由: 後から置き換えると、< を置き換えた &lt; の & まで二重にエスケープしてしまうため
  const full = JSON.stringify(request.input, null, 2).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("`", "`\u{200b}");
  const shown = "```\n" + full.slice(0, INPUT_PREVIEW_LIMIT) + "\n```";
  const omitted = full.length - INPUT_PREVIEW_LIMIT;
  // 省いたことを明記する理由: 見えていない部分まで確かめたつもりで許可させないため
  return omitted > 0 ? `${shown}\n⚠️ 入力が長いため、末尾の ${omitted} 文字を表示していません` : shown;
}
