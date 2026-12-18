import type { StreamChunk } from "chat";
import type { WorkerEvent } from "../../worker/progress";

const THINKING_TITLE = "考え中…";
// 1 行の長さ。task_update の details は 1 回 256 文字までで、日本語の多い行ではすぐに届くため、短く切る
const LINE_LIMIT = 120;
// 1 枚のカードに積む行の上限。経過と本文は Slack の 1 メッセージの枠を分け合い、経過で使い切ると本文が送れなくなるため
const MAX_LINES_PER_CARD = 30;
const LINES_OMITTED = "…ここから先の道具は省きます\n";

type Status = "in_progress" | "complete";

/**
 * 手代の途中経過を、会話の場のタスクカードに変える。
 * ツールごとにカードを立てず、文章と文章のあいだを 1 枚のカードにまとめる。
 * カードを 1 枚にする理由: Slack はカードの更新ごとに API を 1 回呼ぶので、id をまとめておくと、
 * 送る前に同じカードへの更新を 1 回に畳めるため（ChunkChannel）。1 メッセージに置けるブロックの数にも上限がある。
 */
export class ProgressCard {
  private cardNumber = 0;
  private open: { id: string; title: string; tools: number; lines: number } | undefined;

  push(event: WorkerEvent): StreamChunk[] {
    switch (event.kind) {
      case "thinking":
        return this.update(THINKING_TITLE);
      case "tool-started": {
        const card = this.ensureOpen();
        card.tools++;
        return this.update(`${event.name} を実行中`, `▸ ${event.name} ${oneLine(event.summary)}`);
      }
      case "tool-finished":
        return event.ok ? [] : this.update(`${event.name} が失敗しました`, `✗ ${event.name} が失敗しました`);
      case "text":
        // 文章の前でカードを閉じる理由: 閉じないと、文章のあとのツールが文章より上のカードに積まれ、読む順と動いた順がずれるため
        return [...this.finish(), { type: "markdown_text", text: `${event.text}\n\n` }];
    }
  }

  /** 開いているカードを、何をしたかの要約を見出しにした完了の形にする。 */
  finish(): StreamChunk[] {
    const card = this.open;
    if (card === undefined) return [];
    this.open = undefined;
    const title = card.tools === 0 ? "考えました" : `道具を ${card.tools} 回使いました`;
    return [task(card.id, title, "complete")];
  }

  private ensureOpen() {
    this.open ??= { id: `progress-${++this.cardNumber}`, title: "", tools: 0, lines: 0 };
    return this.open;
  }

  private update(title: string, line?: string): StreamChunk[] {
    const card = this.ensureOpen();
    const details = line === undefined ? undefined : this.admit(card, line);
    if (title === card.title && details === undefined) return [];
    card.title = title;
    return [task(card.id, title, "in_progress", details)];
  }

  private admit(card: { lines: number }, line: string): string | undefined {
    card.lines++;
    if (card.lines < MAX_LINES_PER_CARD) return `${line}\n`;
    return card.lines === MAX_LINES_PER_CARD ? LINES_OMITTED : undefined;
  }
}

function task(id: string, title: string, status: Status, details?: string): StreamChunk {
  return { type: "task_update", id, title, status, ...(details === undefined ? {} : { details }) };
}

function oneLine(text: string): string {
  // バッククォートを落とす理由: details は markdown として描かれ、閉じていないバッククォートが後ろの行をコードとして飲み込むため
  const flat = text.replaceAll("`", "").replace(/\s+/g, " ").trim();
  return flat.length > LINE_LIMIT ? `${flat.slice(0, LINE_LIMIT)}…` : flat;
}
