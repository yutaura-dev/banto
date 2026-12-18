import type { StreamChunk } from "chat";

// task_update の details が 1 回で送れる長さ
const DETAILS_LIMIT = 256;

export type Pacing = {
  minIntervalMs: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

export const realPacing = (minIntervalMs: number): Pacing => ({
  minIntervalMs,
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
});

/**
 * 押し込まれたチャンクを、会話の場へ流す AsyncIterable にする。
 * カードの更新は前の更新から minIntervalMs あけ、待つあいだに届いた更新は畳んで 1 回にする。
 * 間引く理由: Slack はカードの更新ごとに chat.appendStream を 1 回呼び、手代が何人も同時に動くと
 * レート制限（Tier 4）に届くため。文章は Slack の SDK が溜めてから送るので、待たせない。
 */
export class ChunkChannel implements AsyncIterable<StreamChunk> {
  private buffered: StreamChunk[] = [];
  private wake: (() => void) | undefined;
  private closed = false;
  private lastCardAt = Number.NEGATIVE_INFINITY;

  constructor(private readonly pacing: Pacing) {}

  push(chunk: StreamChunk): void {
    this.buffered.push(chunk);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<StreamChunk> {
    while (true) {
      if (this.buffered.length === 0) {
        if (this.closed) return;
        await new Promise<void>((resolve) => (this.wake = resolve));
        this.wake = undefined;
        continue;
      }
      // 閉じたあとは待たない理由: 承認のカードの前で返信を閉じるので、待つとそのぶん主人に尋ねるのが遅れるため
      if (!this.closed && this.buffered.some(isCard)) {
        const wait = this.lastCardAt + this.pacing.minIntervalMs - this.pacing.now();
        if (wait > 0) await this.pacing.sleep(wait);
      }
      const batch = coalesceChunks(this.buffered);
      this.buffered = [];
      for (const chunk of batch) {
        if (isCard(chunk)) this.lastCardAt = this.pacing.now();
        yield chunk;
      }
    }
  }
}

/** 同じカードへの更新を 1 つに畳み、続けて届いた文章をつなげる。違うものどうしの順番は変えない。 */
export function coalesceChunks(chunks: readonly StreamChunk[]): StreamChunk[] {
  const result: StreamChunk[] = [];
  for (const chunk of chunks) {
    const last = result.at(-1);
    if (chunk.type === "markdown_text" && last?.type === "markdown_text") {
      result[result.length - 1] = { ...last, text: last.text + chunk.text };
      continue;
    }
    if (chunk.type === "task_update") {
      const index = result.findIndex((earlier) => earlier.type === "task_update" && earlier.id === chunk.id);
      const earlier = result[index];
      if (earlier?.type === "task_update") {
        const details = (earlier.details ?? "") + (chunk.details ?? "");
        if (details.length <= DETAILS_LIMIT) {
          result[index] = { ...chunk, ...(details === "" ? {} : { details }) };
          continue;
        }
      }
    }
    result.push(chunk);
  }
  return result;
}

function isCard(chunk: StreamChunk): boolean {
  return chunk.type === "task_update" || chunk.type === "plan_update";
}
