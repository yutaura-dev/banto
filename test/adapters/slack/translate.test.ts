import { describe, expect, it } from "bun:test";
import { parseThreadId, toWorkerMessage } from "../../../src/adapters/slack/translate";

const WORKER_CHANNEL = "C-worker";

function event(overrides: Record<string, unknown> = {}) {
  return { type: "message", channel: WORKER_CHANNEL, user: "U-owner", text: "調べて", ts: "100.000", ...overrides };
}

describe("toWorkerMessage", () => {
  it("トップレベルの投稿は、自分の ts をスレッドとしてスレッドを始める", () => {
    expect(toWorkerMessage(event(), WORKER_CHANNEL)).toEqual({
      threadId: `${WORKER_CHANNEL}:100.000`,
      authorId: "U-owner",
      text: "調べて",
      startsThread: true,
    });
  });

  it("スレッドへの返信は、親の ts のスレッドの続きになる", () => {
    const message = toWorkerMessage(event({ ts: "200.000", thread_ts: "100.000" }), WORKER_CHANNEL);

    expect(message).toMatchObject({ threadId: `${WORKER_CHANNEL}:100.000`, startsThread: false });
  });

  it("手代のチャンネル以外の投稿は扱わない", () => {
    expect(toWorkerMessage(event({ channel: "C-other" }), WORKER_CHANNEL)).toBeUndefined();
  });

  it("編集・削除・参加などの subtype 付きの出来事は扱わない", () => {
    expect(toWorkerMessage(event({ subtype: "message_changed" }), WORKER_CHANNEL)).toBeUndefined();
  });

  it("bot の投稿は扱わない", () => {
    expect(toWorkerMessage(event({ bot_id: "B-1" }), WORKER_CHANNEL)).toBeUndefined();
  });

  it("投稿者か本文が無い出来事は扱わない", () => {
    expect(toWorkerMessage(event({ user: undefined }), WORKER_CHANNEL)).toBeUndefined();
    expect(toWorkerMessage(event({ text: undefined }), WORKER_CHANNEL)).toBeUndefined();
  });
});

describe("parseThreadId", () => {
  it("スレッド ID からチャンネルと親の ts を取り出す", () => {
    expect(parseThreadId(`${WORKER_CHANNEL}:100.000`)).toEqual({ channel: WORKER_CHANNEL, threadTs: "100.000" });
  });

  it("形の違うスレッド ID はエラーにする", () => {
    expect(() => parseThreadId("no-separator")).toThrow();
  });
});
