import { describe, expect, it } from "bun:test";
import type { StreamChunk } from "chat";
import { ChunkChannel, coalesceChunks } from "../../../src/adapters/chat/chunk-channel";

function task(id: string, title: string, status: "in_progress" | "complete", details?: string): StreamChunk {
  return { type: "task_update", id, title, status, ...(details === undefined ? {} : { details }) };
}

describe("coalesceChunks", () => {
  it("同じカードへの更新は 1 つにまとめ、見出しと状態は最後のもの、行はつなげたものにする", () => {
    expect(coalesceChunks([task("p", "Read を実行中", "in_progress", "▸ Read\n"), task("p", "Grep を実行中", "in_progress", "▸ Grep\n")])).toEqual([
      task("p", "Grep を実行中", "in_progress", "▸ Read\n▸ Grep\n"),
    ]);
  });

  it("続けて届いた文章は 1 つにつなげる", () => {
    expect(
      coalesceChunks([
        { type: "markdown_text", text: "a" },
        { type: "markdown_text", text: "b" },
      ]),
    ).toEqual([{ type: "markdown_text", text: "ab" }]);
  });

  it("違うカードと文章の順番は変えない", () => {
    const chunks: StreamChunk[] = [task("p1", "完了", "complete"), { type: "markdown_text", text: "読みました" }, task("p2", "考え中…", "in_progress")];

    expect(coalesceChunks(chunks)).toEqual(chunks);
  });

  it("つなげると 1 回で送れる行の上限を超えるときは、まとめない", () => {
    const long = `${"x".repeat(200)}\n`;

    expect(coalesceChunks([task("p", "a", "in_progress", long), task("p", "b", "in_progress", long)])).toHaveLength(2);
  });
});

function fakeClock() {
  let now = 0;
  const waits: number[] = [];
  return {
    now: () => now,
    sleep: async (ms: number) => {
      waits.push(ms);
      now += ms;
    },
    advance: (ms: number) => void (now += ms),
    waits,
  };
}

async function take(iterator: AsyncIterator<StreamChunk>): Promise<StreamChunk | undefined> {
  const next = await iterator.next();
  return next.done ? undefined : next.value;
}

describe("ChunkChannel", () => {
  it("読み手が追いつく前に届いた更新は、まとめて渡す", async () => {
    const channel = new ChunkChannel({ minIntervalMs: 2000, ...fakeClock() });
    channel.push(task("p", "考え中…", "in_progress"));
    channel.push(task("p", "Read を実行中", "in_progress", "▸ Read\n"));
    channel.close();

    const received: StreamChunk[] = [];
    for await (const chunk of channel) received.push(chunk);

    expect(received).toEqual([task("p", "Read を実行中", "in_progress", "▸ Read\n")]);
  });

  it("カードの更新は、前の更新から間をあけて渡す", async () => {
    const clock = fakeClock();
    const channel = new ChunkChannel({ minIntervalMs: 2000, ...clock });
    const iterator = channel[Symbol.asyncIterator]();
    channel.push(task("p", "考え中…", "in_progress"));
    await take(iterator);
    clock.advance(500);

    channel.push(task("p", "Read を実行中", "in_progress"));
    await take(iterator);

    expect(clock.waits).toEqual([1500]);
  });

  it("文章だけのときは待たずに渡す", async () => {
    const clock = fakeClock();
    const channel = new ChunkChannel({ minIntervalMs: 2000, ...clock });
    const iterator = channel[Symbol.asyncIterator]();
    channel.push(task("p", "考え中…", "in_progress"));
    await take(iterator);

    channel.push({ type: "markdown_text", text: "読みます" });
    await take(iterator);

    expect(clock.waits).toEqual([]);
  });

  it("閉じたあとの残りは、待たずに渡しきる", async () => {
    const clock = fakeClock();
    const channel = new ChunkChannel({ minIntervalMs: 2000, ...clock });
    const iterator = channel[Symbol.asyncIterator]();
    channel.push(task("p", "考え中…", "in_progress"));
    await take(iterator);

    channel.push(task("p", "考えました", "complete"));
    channel.close();

    expect(await take(iterator)).toEqual(task("p", "考えました", "complete"));
    expect(await take(iterator)).toBeUndefined();
    expect(clock.waits).toEqual([]);
  });
});
