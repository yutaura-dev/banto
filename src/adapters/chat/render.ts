import { Actions, Button, Card, CardText, type CardElement, type StreamChunk } from "chat";
import type { ApprovalRequest } from "../../worker/agent";
import type { ApprovalOutcome } from "../../worker/approval";
import type { WorkerEvent } from "../../worker/progress";

export const APPROVE_ACTION_ID = "banto-approve";
export const DENY_ACTION_ID = "banto-deny";

const INPUT_PREVIEW_LIMIT = 1500;

export function toStreamChunk(event: WorkerEvent): StreamChunk {
  switch (event.kind) {
    case "text":
      return { type: "markdown_text", text: `${event.text}\n\n` };
    case "tool-started":
      return { type: "task_update", id: event.id, title: event.name, details: event.summary, status: "in_progress" };
    case "tool-finished":
      return { type: "task_update", id: event.id, title: event.name, status: event.ok ? "complete" : "error" };
  }
}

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
  const full = JSON.stringify(request.input, null, 2).replaceAll("`", "`\u{200b}");
  const shown = "```\n" + full.slice(0, INPUT_PREVIEW_LIMIT) + "\n```";
  const omitted = full.length - INPUT_PREVIEW_LIMIT;
  // 省いたことを明記する理由: 見えていない部分まで確かめたつもりで許可させないため
  return omitted > 0 ? `${shown}\n⚠️ 入力が長いため、末尾の ${omitted} 文字を表示していません` : shown;
}
